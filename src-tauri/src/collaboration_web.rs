//! Temporary encrypted chat snapshots on the HTTPS relay chosen by the user.
//! Neither the invitation secret nor cleartext is part of this API.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{Client, Method, Request, Response, StatusCode, Url, header};
use std::io;
use std::net::{Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use zeroize::Zeroizing;

const MAX_BYTES: usize = 96 * 1024;
const CONFIG: &str =
    "Укажите HTTPS-адрес публичного сервера совместной работы без пути и параметров.";
const INVALID: &str = "Не удалось проверить данные сеанса совместной работы.";
const UNAVAILABLE: &str =
    "Сервер совместной работы недоступен. Проверьте подключение и повторите попытку.";
const BUSY: &str = "Место в сеансе уже занято. Создайте новое приглашение.";
const LOST: &str = "Сеанс завершён или изменился. Создайте новое приглашение.";
const LIMITED: &str = "Сервер ограничил число запросов. Повторите попытку позже.";

pub(crate) fn client() -> Result<&'static Client, String> {
    // Reuse TLS for polling. No cookies, proxy, redirects or retries of writes.
    static CLIENT: OnceLock<Result<Client, &'static str>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .https_only(true)
                .dns_resolver(Arc::new(PublicDns))
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .no_proxy()
                .no_gzip()
                .no_brotli()
                .no_deflate()
                .no_zstd()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(15))
                .pool_max_idle_per_host(1)
                .pool_idle_timeout(Duration::from_secs(10))
                .build()
                .map_err(|_| UNAVAILABLE)
        })
        .as_ref()
        .map_err(|err| err.to_string())
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// Restrict both IP literals and DNS results to public IPv4 unicast. There is
// no fallback to another resolver, protocol, port, proxy or address family.
fn public_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_documentation()
        && !matches!(
            ip.octets(),
            [0 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [192, 0, 0, _]
                | [192, 88, 99, _]
                | [198, 18..=19, ..]
        )
}

fn checked_addresses(addrs: impl Iterator<Item = SocketAddr>) -> io::Result<Vec<SocketAddr>> {
    let v4: Vec<_> = addrs.filter(SocketAddr::is_ipv4).collect();
    if v4.is_empty()
        || !v4.iter().all(
            |addr| matches!(addr, SocketAddr::V4(v) if v.port() == 443 && public_ipv4(*v.ip())),
        )
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(v4)
}

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        // Absolute name disables search-list expansion. Connect to the checked
        // addresses themselves while keeping the original hostname for TLS.
        let host = format!("{}.", name.as_str());
        Box::pin(async move {
            let checked = tauri::async_runtime::spawn_blocking(move || {
                // A system lookup can outlast the HTTP timeout.
                let _permit = crate::network_diagnostics::enter_operation()
                    .map_err(|_| io::ErrorKind::Interrupted)?;
                checked_addresses((host.as_str(), 443).to_socket_addrs()?)
            })
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::Interrupted))??;
            Ok(Box::new(checked.into_iter()) as Addrs)
        })
    }
}

fn domain(host: &str) -> bool {
    let Some((_, tld)) = host.rsplit_once('.') else {
        return false;
    };
    host.len() <= 253
        && tld.len() >= 2
        && (tld.bytes().all(|b| b.is_ascii_alphabetic()) || tld.starts_with("xn--"))
        && !matches!(
            tld,
            "local"
                | "localhost"
                | "localdomain"
                | "lan"
                | "internal"
                | "home"
                | "corp"
                | "intranet"
                | "test"
                | "invalid"
                | "example"
                | "arpa"
                | "onion"
        )
        && host.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(crate) fn origin_url(raw: &str) -> Result<Url, String> {
    // Parse the raw authority first so URL normalization cannot hide user info,
    // a path, an unusual port or a non-canonical IPv4 literal.
    let authority = raw
        .strip_suffix('/')
        .unwrap_or(raw)
        .strip_prefix("https://")
        .ok_or(CONFIG)?;
    let host = authority.strip_suffix(":443").unwrap_or(authority);
    if host.len() > 253 || !host.is_ascii() {
        return Err(CONFIG.into());
    }
    let valid = match host.parse::<Ipv4Addr>() {
        Ok(ip) => public_ipv4(ip),
        Err(_) => domain(&host.to_ascii_lowercase()),
    };
    if !valid {
        return Err(CONFIG.into());
    }
    let url = Url::parse(raw).map_err(|_| CONFIG)?;
    if !url
        .host_str()
        .is_some_and(|parsed| host.eq_ignore_ascii_case(parsed))
        || url.port_or_known_default() != Some(443)
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(CONFIG.into());
    }
    Ok(url)
}

fn endpoint(origin: &str, room: &str, slot: &str) -> Result<Url, String> {
    if !hex(room, 32) || !matches!(slot, "host" | "guest") {
        return Err(INVALID.into());
    }
    let mut url = origin_url(origin)?;
    url.set_path(&format!("/sbk-cowork/v1/{room}/{slot}"));
    Ok(url)
}

fn validate(data: &str) -> Result<(), String> {
    // Same envelope as the shared-folder exchange: IV, tag and ciphertext.
    if data.len() > MAX_BYTES || !STANDARD.decode(data).is_ok_and(|bytes| bytes.len() >= 29) {
        return Err(INVALID.into());
    }
    Ok(())
}

enum Action {
    Get,
    Put { data: String, create: bool },
    Remove,
}

fn request(url: Url, token: &str, action: Action) -> Result<Request, String> {
    if !hex(token, 64) {
        return Err(INVALID.into());
    }
    let mut req = match action {
        Action::Get => Request::new(Method::GET, url),
        Action::Remove => Request::new(Method::DELETE, url),
        Action::Put { data, create } => {
            validate(&data)?;
            let mut req = Request::new(Method::PUT, url);
            let condition = if create {
                header::IF_NONE_MATCH
            } else {
                header::IF_MATCH
            };
            req.headers_mut()
                .insert(condition, header::HeaderValue::from_static("*"));
            req.headers_mut().insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static("text/plain"),
            );
            *req.body_mut() = Some(data.into());
            req
        }
    };
    let bearer = Zeroizing::new(format!("Bearer {token}"));
    let mut auth = header::HeaderValue::from_str(&bearer).map_err(|_| INVALID)?;
    auth.set_sensitive(true);
    req.headers_mut().insert(header::AUTHORIZATION, auth);
    req.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(req)
}

fn transport_error(err: reqwest::Error) -> String {
    // Never return the raw error, URL, headers or relay error body to the UI.
    if err.is_timeout() {
        "SBK_COLLAB_TIMEOUT".into()
    } else {
        UNAVAILABLE.into()
    }
}

async fn response(mut reply: Response, reading: bool) -> Result<Option<String>, String> {
    match reply.status() {
        StatusCode::NOT_FOUND if reading => return Ok(None),
        StatusCode::NO_CONTENT if !reading => return Ok(None),
        StatusCode::OK if reading => (),
        StatusCode::CONFLICT => return Err(BUSY.into()),
        StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::PRECONDITION_FAILED => {
            return Err(LOST.into());
        }
        StatusCode::TOO_MANY_REQUESTS => return Err(LIMITED.into()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            return Err("Сервер отклонил доступ. Проверьте приглашение.".into());
        }
        _ => return Err(UNAVAILABLE.into()),
    }
    if reply
        .content_length()
        .is_some_and(|len| len > MAX_BYTES as u64)
    {
        return Err(INVALID.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(transport_error)? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err(INVALID.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let data = String::from_utf8(bytes).map_err(|_| INVALID)?;
    validate(&data)?;
    Ok(Some(data))
}

async fn exchange(
    origin: String,
    room: String,
    slot: String,
    token: String,
    action: Action,
) -> Result<Option<String>, String> {
    let token = Zeroizing::new(token);
    // Keep an admission permit until the last byte is consumed, including
    // for async commands whose original dispatch permit is already gone.
    let _permit = crate::network_diagnostics::enter_operation()?;
    let url = endpoint(&origin, &room, &slot)?;
    let reading = matches!(action, Action::Get);
    let req = request(url, &token, action)?;
    drop(token);
    let reply = client()?.execute(req).await.map_err(transport_error)?;
    response(reply, reading).await
}

#[tauri::command]
pub(crate) fn collaboration_web_origin() -> Option<String> {
    origin_url(option_env!("SBK_COLLAB_ORIGIN")?)
        .ok()
        .map(|url| url.origin().ascii_serialization())
}

#[tauri::command]
pub(crate) async fn collaboration_web_get(
    origin: String,
    room: String,
    slot: String,
    token: String,
) -> Result<Option<String>, String> {
    exchange(origin, room, slot, token, Action::Get).await
}

#[tauri::command]
pub(crate) async fn collaboration_web_put(
    origin: String,
    room: String,
    slot: String,
    data: String,
    token: String,
    create: bool,
) -> Result<(), String> {
    exchange(origin, room, slot, token, Action::Put { data, create })
        .await
        .map(|_| ())
}

#[tauri::command]
pub(crate) async fn collaboration_web_remove(
    origin: String,
    room: String,
    slot: String,
    token: String,
) -> Result<(), String> {
    exchange(origin, room, slot, token, Action::Remove)
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://relay.example.org:443/";
    const ROOM: &str = "0123456789abcdef0123456789abcdef";
    const TOKEN: &str = "b9c1c2a197b691d8cf3124df48770024c5627f66bfe7c3986f3a90c9adaeee52";

    #[test]
    fn reuses_the_client_and_never_admits_a_web_exchange_as_local() {
        assert!(std::ptr::eq(client().unwrap(), client().unwrap()));
        for cmd in [
            "collaboration_web_get",
            "collaboration_web_put",
            "collaboration_web_remove",
        ] {
            assert!(!crate::network_diagnostics::local_command(cmd));
        }
    }

    #[test]
    fn only_a_bare_https_origin_and_two_slots() {
        for slot in ["host", "guest"] {
            let url = endpoint(ORIGIN, ROOM, slot).unwrap();
            assert_eq!(
                url.as_str(),
                format!("https://relay.example.org/sbk-cowork/v1/{ROOM}/{slot}")
            );
        }
        assert!(origin_url("https://Relay.Example.org").is_ok());
        assert!(origin_url("https://1.1.1.1").is_ok());
        for raw in [
            "",
            "http://example.org",
            "https://",
            "https://relay.example.org:8443",
            "https://relay.example.org:0443",
            "https://relay.example.org?",
            "https://relay.example.org#",
            "https://relay.example.org/../",
            "https://relay.example.org//",
            "https://@relay.example.org",
            "https://user:pass@relay.example.org",
            "https://localhost",
            "https://a.Local",
            "https://my.Home.arpa",
            "https://internal",
            "https://first..org",
            "https://first.org.",
            "https://first-.org",
            "https://-first.org",
            "https://127.1",
            "https://2130706433",
            "https://0x7f.0.0.1",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://a@b",
            "https://@b",
            "https://user:pass@b",
            "https://a/../",
            "https://a//",
            "https://a:0",
            "https://a/path",
            "https://a?secret",
            "https://a#fragment",
            "https://a\nb",
            "https://a\\b",
        ] {
            assert_eq!(endpoint(raw, ROOM, "host").unwrap_err(), CONFIG);
        }
        for slot in ["", "Host", "guest?x", "../guest", "host/"] {
            assert_eq!(endpoint(ORIGIN, ROOM, slot).unwrap_err(), INVALID);
        }
        for room in [
            &ROOM[1..],
            &ROOM.to_uppercase(),
            &format!("/{}", &ROOM[1..]),
            &format!("{ROOM}a"),
        ] {
            assert_eq!(endpoint(ORIGIN, room, "guest").unwrap_err(), INVALID);
        }
    }

    #[test]
    fn restrict_literal_and_resolved_destinations_including_mixed_answers() {
        let public: SocketAddr = "1.1.1.1:443".parse().unwrap();
        for ip in [
            "0.0.0.0",
            "10.8.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "172.16.0.1",
            "172.31.0.1",
            "192.168.22.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.1",
            "198.18.2.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(origin_url(&format!("https://{ip}")).is_err());
            let local = format!("{ip}:443").parse().unwrap();
            assert!(checked_addresses([public, local].into_iter()).is_err());
            assert!(checked_addresses([local].into_iter()).is_err());
        }
        let v6 = "[::1]:443".parse().unwrap();
        assert!(checked_addresses([v6].into_iter()).is_err());
        assert_eq!(
            checked_addresses([v6, public].into_iter()).unwrap(),
            [public]
        );
        assert!(checked_addresses(["1.1.1.1:80".parse().unwrap()].into_iter()).is_err());
    }

    #[test]
    fn credentials_are_sensitive_header_only_and_put_is_conditional() {
        let url = endpoint(ORIGIN, ROOM, "host").unwrap();
        for token in [
            "",
            ROOM,
            &TOKEN[1..],
            &TOKEN.to_uppercase(),
            &format!("{}\n", &TOKEN[1..]),
        ] {
            assert_eq!(
                request(url.clone(), token, Action::Get).unwrap_err(),
                INVALID
            );
        }
        for (action, method) in [(Action::Get, Method::GET), (Action::Remove, Method::DELETE)] {
            let req = request(url.clone(), TOKEN, action).unwrap();
            assert_eq!(req.method(), method);
            assert_eq!(req.url(), &url);
            assert_eq!(
                req.headers()[header::AUTHORIZATION],
                format!("Bearer {TOKEN}")
            );
            assert!(req.headers()[header::AUTHORIZATION].is_sensitive());
            assert!(!format!("{req:?}").contains(TOKEN));
            assert!(req.body().is_none());
        }
        let data = STANDARD.encode([1; 29]);
        for create in [true, false] {
            let req = request(
                url.clone(),
                TOKEN,
                Action::Put {
                    data: data.clone(),
                    create,
                },
            )
            .unwrap();
            assert_eq!(req.method(), Method::PUT);
            assert_eq!(req.headers()[header::CONTENT_TYPE], "text/plain");
            assert_eq!(req.headers().contains_key(header::IF_NONE_MATCH), create);
            assert_eq!(req.headers().contains_key(header::IF_MATCH), !create);
            assert_eq!(
                req.headers()[if create {
                    header::IF_NONE_MATCH
                } else {
                    header::IF_MATCH
                }],
                "*"
            );
            assert_eq!(req.body().unwrap().as_bytes().unwrap(), data.as_bytes());
        }
    }

    fn reply(status: u16, data: String) -> Response {
        tauri::http::Response::builder()
            .status(status)
            .body(data)
            .unwrap()
            .into()
    }

    #[test]
    fn bounded_opaque_data_both_directions() {
        tauri::async_runtime::block_on(async {
            let max = STANDARD.encode(vec![1; MAX_BYTES / 4 * 3]);
            assert_eq!(
                response(reply(200, max.clone()), true).await.unwrap(),
                Some(max.clone())
            );
            for data in [
                String::new(),
                "plain text".repeat(6),
                STANDARD.encode([0; 28]),
                format!("{max}YWJj"),
                format!("{}\n", STANDARD.encode([1; 64])),
            ] {
                let url = endpoint(ORIGIN, ROOM, "host").unwrap();
                assert_eq!(
                    request(
                        url,
                        TOKEN,
                        Action::Put {
                            data: data.clone(),
                            create: true
                        }
                    )
                    .unwrap_err(),
                    INVALID
                );
                assert_eq!(response(reply(200, data), true).await.unwrap_err(), INVALID);
            }
        });
    }

    #[test]
    fn status_is_strict_and_server_error_bodies_never_reach_the_ui() {
        tauri::async_runtime::block_on(async {
            let fake = |code| reply(code, TOKEN.to_owned());
            assert_eq!(response(fake(404), true).await.unwrap(), None);
            assert_eq!(response(fake(204), false).await.unwrap(), None);
            assert_eq!(response(fake(409), false).await.unwrap_err(), BUSY);
            assert_eq!(response(fake(412), false).await.unwrap_err(), LOST);
            assert_eq!(response(fake(429), true).await.unwrap_err(), LIMITED);
            assert!(response(fake(204), true).await.is_err());
            assert!(response(fake(200), false).await.is_err());
            assert!(response(fake(404), false).await.is_err());
            for status in [201, 202, 301, 302, 307, 308, 401, 403, 500] {
                let message = response(fake(status), true).await.unwrap_err();
                assert!(!message.contains(TOKEN));
            }
        });
    }

    // Explicit live QA only. Use the same HTTPS, DNS and TLS policy as the app.
    // Never use an existing invitation or include request details in test output.
    #[test]
    #[ignore = "requires SBK_QA_LIVE=1 and SBK_QA_ORIGIN for an authorized HTTPS relay"]
    fn live_https_relay() -> Result<(), &'static str> {
        if std::env::var("SBK_QA_LIVE").as_deref() != Ok("1") {
            return Err("Live QA was not enabled.");
        }
        let origin = std::env::var("SBK_QA_ORIGIN").map_err(|_| "Missing test origin.")?;
        origin_url(&origin).map_err(|_| "Invalid test origin.")?;

        let random = || uuid::Uuid::new_v4().simple().to_string();
        let room = random();
        let token = Zeroizing::new(random() + &random());
        let other = Zeroizing::new(random() + &random());
        let first = STANDARD.encode([1; 32]);
        let next = STANDARD.encode([2; 48]);
        let get = |slot: &str, credential: &str| {
            collaboration_web_get(origin.clone(), room.clone(), slot.into(), credential.into())
        };
        let put = |slot: &str, data: &str, create| {
            collaboration_web_put(
                origin.clone(),
                room.clone(),
                slot.into(),
                data.into(),
                token.to_string(),
                create,
            )
        };
        tauri::async_runtime::block_on(async {
            let created = put("host", &first, true).await;
            if matches!(&created, Err(message) if message == BUSY) {
                return Err("Room already exists. Stopped without modifying it.");
            }
            // Return errors from this inner future so every exit, including
            // a lost create acknowledgement, reaches authenticated cleanup.
            let result = async {
                created.map_err(|_| "Could not create the test room.")?;
                if get("host", &other)
                    .await
                    .map_err(|_| "Access check failed.")?
                    .is_some()
                {
                    return Err("Invalid credential was accepted.");
                }
                if get("host", &token)
                    .await
                    .map_err(|_| "Read failed.")?
                    .as_ref()
                    != Some(&first)
                {
                    return Err("Initial envelope mismatch.");
                }
                put("guest", &first, true)
                    .await
                    .map_err(|_| "Guest registration failed.")?;
                put("host", &next, false)
                    .await
                    .map_err(|_| "Update failed.")?;
                if get("host", &token)
                    .await
                    .map_err(|_| "Update read failed.")?
                    .as_ref()
                    != Some(&next)
                    || get("guest", &token)
                        .await
                        .map_err(|_| "Guest read failed.")?
                        .as_ref()
                        != Some(&first)
                {
                    return Err("Updated envelope or guest slot mismatch.");
                }
                Ok(())
            }
            .await;
            collaboration_web_remove(
                origin.clone(),
                room.clone(),
                "host".into(),
                token.to_string(),
            )
            .await
            .map_err(|_| "Could not confirm room cleanup.")?;
            for slot in ["host", "guest"] {
                if get(slot, &token)
                    .await
                    .map_err(|_| "Cleanup check failed.")?
                    .is_some()
                {
                    return Err("A slot remained after cleanup.");
                }
            }
            result
        })
    }

    // Optional integration fixture. It never uses the OS DNS resolver or trust
    // store. The certificate is transient and the relay dies on stdin EOF.
    #[test]
    #[ignore = "requires python3 and openssl; binds an ephemeral loopback port"]
    fn local_https_relay() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        const FIXTURE: &str = r#"
import base64, os, pathlib, runpy, ssl, subprocess, sys, tempfile, threading
Server = runpy.run_path('server/cowork/relay.py')['Server']
Server.address = ('127.0.0.1', 0)
scratch = pathlib.Path('tmp/devices-check/https-qa').resolve()
scratch.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=scratch) as root:
    folder = pathlib.Path(root)
    os.environ['HOME'] = root
    os.environ['RANDFILE'] = str(folder / '.rnd')
    (folder / 'test.conf').write_text('''[req]
distinguished_name = names
x509_extensions = cert
prompt = no
[names]
CN = relay.example.org
[cert]
basicConstraints = critical,CA:FALSE
subjectAltName = DNS:relay.example.org
''')
    subprocess.run(['openssl', 'req', '-newkey', 'rsa:2048', '-x509', '-sha256',
        '-days', '1', '-nodes', '-config', 'test.conf', '-keyout', 'key.pem',
        '-out', 'cert.pem'], cwd=root, check=True, capture_output=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(folder / 'cert.pem', folder / 'key.pem')
    public_cert = base64.b64encode((folder / 'cert.pem').read_bytes()).decode()
with Server() as relay:
    relay.socket = tls.wrap_socket(relay.socket, server_side=True)
    worker = threading.Thread(target=relay.serve_forever, args=(0.05,), daemon=True)
    worker.start()
    print(relay.server_address[1], public_cert, flush=True)
    sys.stdin.buffer.read(1)
    relay.shutdown()
    worker.join()
"#;
        struct LocalOnly(SocketAddr);
        impl Resolve for LocalOnly {
            fn resolve(&self, _: Name) -> Resolving {
                let addr = self.0;
                Box::pin(async move { Ok(Box::new(std::iter::once(addr)) as Addrs) })
            }
        }

        let mut fixture = Command::new("python3")
            .current_dir(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap(),
            )
            .args(["-I", "-B", "-c", FIXTURE])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut setup = String::new();
        BufReader::new(fixture.stdout.take().unwrap())
            .read_line(&mut setup)
            .unwrap();
        let (port, pem) = setup
            .trim_end()
            .split_once(' ')
            .expect("test TLS relay did not start");
        let local = SocketAddr::from((Ipv4Addr::LOCALHOST, port.parse::<u16>().unwrap()));
        assert!(checked_addresses(std::iter::once(local)).is_err());
        let cert = reqwest::Certificate::from_pem(&STANDARD.decode(pem).unwrap()).unwrap();
        let http = Client::builder()
            .https_only(true)
            .no_proxy()
            .dns_resolver(Arc::new(LocalOnly(local)))
            .tls_certs_only([cert])
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();

        async fn send(
            client: &Client,
            slot: &str,
            token: &str,
            action: Action,
        ) -> Result<Option<String>, String> {
            let url = endpoint(ORIGIN, ROOM, slot)?;
            let req = request(url, token, action)?;
            let reading = req.method() == Method::GET;
            let reply = client.execute(req).await.map_err(transport_error)?;
            response(reply, reading).await
        }
        let run = tauri::async_runtime::block_on(async {
            let wrong = endpoint("https://other.example.org", ROOM, "host")?;
            let wrong_name = http.execute(request(wrong, TOKEN, Action::Get)?).await;
            assert!(wrong_name.unwrap_err().is_connect());

            let host = STANDARD.encode(vec![8; MAX_BYTES / 4 * 3]);
            let guest = STANDARD.encode([9; 32]);
            let put = |data: &String, create| Action::Put {
                data: data.clone(),
                create,
            };
            assert_eq!(send(&http, "host", TOKEN, Action::Get).await?, None);
            send(&http, "host", TOKEN, put(&host, true)).await?;
            assert_eq!(
                send(&http, "host", TOKEN, Action::Get).await?.as_ref(),
                Some(&host)
            );
            assert_eq!(
                send(&http, "host", &"f".repeat(64), Action::Get).await?,
                None
            );
            send(&http, "guest", TOKEN, put(&guest, true)).await?;
            assert_eq!(
                send(&http, "guest", TOKEN, put(&guest, true))
                    .await
                    .unwrap_err(),
                BUSY
            );
            assert_eq!(
                send(&http, "guest", TOKEN, Action::Get).await?.as_ref(),
                Some(&guest)
            );
            send(&http, "host", TOKEN, put(&guest, false)).await?;
            assert_eq!(
                send(&http, "host", TOKEN, Action::Get).await?.as_ref(),
                Some(&guest)
            );
            send(&http, "guest", TOKEN, Action::Remove).await?;
            assert_eq!(send(&http, "host", TOKEN, Action::Get).await?, None);
            assert_eq!(send(&http, "guest", TOKEN, Action::Get).await?, None);
            assert_eq!(
                send(&http, "host", TOKEN, put(&host, false))
                    .await
                    .unwrap_err(),
                LOST
            );
            Ok::<(), String>(())
        });
        drop(fixture.stdin.take());
        assert!(fixture.wait().unwrap().success());
        run.unwrap();
    }
}
