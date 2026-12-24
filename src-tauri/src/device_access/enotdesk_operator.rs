//! An operator page opened explicitly by the local user. Its window has no
//! SBK capabilities, injected scripts, saved logins or native file bridge.
use crate::{collaboration_web, network_diagnostics};
use reqwest::{StatusCode, header};
use serde::Deserialize;
use std::sync::Mutex;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const PREFIX: &str = "enotdesk-operator-";
const ADDRESS: &str =
    "Укажите публичный HTTPS-адрес сервера EnotDesk без пути, параметров и данных входа.";
const UNAVAILABLE: &str =
    "Сервер EnotDesk недоступен. Проверьте адрес, подключение и сертификат HTTPS.";
const INCOMPATIBLE: &str =
    "Сервер не подтвердил готовность консоли EnotDesk. Проверьте адрес и версию сервера.";
const RETRY: &str = "Окно EnotDesk открывается или закрывается. Повторите попытку.";
const HEALTH_LIMIT: usize = 16 * 1024;

fn server_url(raw: &str) -> Result<Url, String> {
    // Split the raw authority first. Normalization by Url would otherwise
    // collapse a path such as /../ and accept alternative IP notations.
    let authority = raw
        .strip_suffix('/')
        .unwrap_or(raw)
        .strip_prefix("https://")
        .ok_or(ADDRESS)?;
    if authority.len() > 259 || authority.contains('/') {
        return Err(ADDRESS.into());
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, digits)) => {
            let port = digits.parse::<u16>().map_err(|_| ADDRESS)?;
            if port == 0 || port.to_string() != digits {
                return Err(ADDRESS.into());
            }
            (host, Some(port))
        }
        None => (authority, None),
    };
    let mut url = collaboration_web::origin_url(&format!("https://{host}")).map_err(|_| ADDRESS)?;
    url.set_port(port).map_err(|_| ADDRESS)?;
    Ok(url)
}

pub(crate) fn origin(address: &str) -> Result<String, String> {
    Ok(server_url(address)?.origin().ascii_serialization())
}

#[derive(Deserialize)]
struct Health {
    ok: bool,
    version: String,
    #[serde(rename = "operatorUi")]
    operator_ui: u32,
}

fn ready(bytes: &[u8]) -> bool {
    bytes.len() <= HEALTH_LIMIT
        && serde_json::from_slice::<Health>(bytes).is_ok_and(|health| {
            health.ok && health.operator_ui >= 1 && !health.version.trim().is_empty()
        })
}

/// Check only the public status document. No logins, redirect following or
/// body text from the remote server in diagnostics. The shared HTTPS client
/// rejects non-public DNS results and does not use a browser's cookie store.
pub(crate) async fn check_server(origin: &str) -> Result<(), String> {
    let mut url = server_url(origin)?;
    let _operation = network_diagnostics::enter_operation()?;
    url.set_path("/api/v1/health");
    let mut response = collaboration_web::client()
        .map_err(|_| UNAVAILABLE)?
        .get(url.clone())
        .header(header::ACCEPT, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status() != StatusCode::OK
        || response.url() != &url
        || !response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        || response
            .content_length()
            .is_some_and(|len| len > HEALTH_LIMIT as u64)
    {
        return Err(INCOMPATIBLE.into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if chunk.len() > HEALTH_LIMIT - body.len() {
            return Err(INCOMPATIBLE.into());
        }
        body.extend_from_slice(&chunk);
    }
    if !ready(&body) {
        return Err(INCOMPATIBLE.into());
    }
    if !network_diagnostics::gate().connected() {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

fn permits(origin: &str, url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.origin().ascii_serialization() == origin
        && matches!(url.path(), "/operator" | "/operator/")
        && url.query().is_none()
        && url.fragment().is_none()
}

#[derive(Clone)]
struct Window {
    label: String,
    origin: String,
    shown: bool,
}

#[derive(Default)]
pub(crate) struct Portal(Mutex<Option<Window>>);

impl Portal {
    // Never hold the mutex while doing GUI or network work. A late close
    // event or server response can only affect the original window.
    fn reserve(&self, origin: String) -> Result<Window, String> {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(window) = &*current {
            if window.origin != origin {
                return Err("Для смены сервера закройте текущее окно EnotDesk.".into());
            }
            if !window.shown {
                return Err(RETRY.into());
            }
            return Ok(window.clone());
        }
        let window = Window {
            label: format!("{PREFIX}{}", uuid::Uuid::new_v4()),
            origin,
            shown: false,
        };
        *current = Some(window.clone());
        Ok(window)
    }

    fn snapshot(&self) -> Option<Window> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn opened(&self, label: &str) -> bool {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(window) = current.as_mut().filter(|w| w.label == label) {
            window.shown = true;
            return true;
        }
        false
    }

    fn finish(&self, label: &str) -> bool {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_ref().is_some_and(|w| w.label == label) {
            *current = None;
            return true;
        }
        false
    }
}

pub(crate) fn status(app: &AppHandle) -> Option<String> {
    app.state::<Portal>()
        .snapshot()
        .filter(|w| w.shown)
        .map(|w| w.origin)
}

fn notify(app: &AppHandle) {
    let _ = app.emit_to("main", "enotdesk-operator-changed", ());
}

fn finish(app: &AppHandle, label: &str) {
    if app.state::<Portal>().finish(label) {
        notify(app);
    }
}

pub(crate) fn destroyed(app: &AppHandle, label: &str) {
    if label == "main" {
        let _ = close(app);
    } else if label.starts_with(PREFIX) {
        finish(app, label);
    }
}

pub(crate) fn close(app: &AppHandle) -> Result<(), String> {
    if let Some(active) = app.state::<Portal>().snapshot() {
        if let Some(window) = app.get_webview_window(&active.label) {
            window
                .destroy()
                .map_err(|_| "Закройте окно EnotDesk вручную.".to_string())?;
        }
        finish(app, &active.label);
    }
    Ok(())
}

fn active(app: &AppHandle, label: &str) -> bool {
    network_diagnostics::gate().connected()
        && app
            .state::<Portal>()
            .snapshot()
            .is_some_and(|w| w.label == label)
}

pub(crate) async fn open(app: AppHandle, address: String) -> Result<(), String> {
    if !cfg!(any(windows, target_os = "macos"))
        || !network_diagnostics::gate().connected()
        || app.get_webview_window("main").is_none()
    {
        return Err("Сейчас нельзя открыть консоль EnotDesk.".into());
    }
    let mut url = server_url(&address)?;
    let window = app
        .state::<Portal>()
        .reserve(url.origin().ascii_serialization())?;
    if window.shown {
        let existing = app.get_webview_window(&window.label).ok_or(RETRY)?;
        return existing
            .unminimize()
            .and_then(|_| existing.show())
            .and_then(|_| existing.set_focus())
            .map_err(|_| RETRY.into());
    }

    url.set_path("/operator");
    let result = match check_server(&window.origin).await {
        Ok(()) => build(&app, &window, url),
        Err(error) => Err(error),
    };
    if result.is_err() {
        finish(&app, &window.label);
    }
    result
}

fn build(app: &AppHandle, window: &Window, url: Url) -> Result<(), String> {
    if !active(app, &window.label) || app.get_webview_window("main").is_none() {
        return Err(RETRY.into());
    }
    let nav = app.clone();
    let allowed = window.clone();
    let builder = WebviewWindowBuilder::new(app, &window.label, WebviewUrl::External(url));
    #[cfg(windows)]
    let builder = builder.data_directory(
        app.path()
            .app_local_data_dir()
            .map_err(|_| RETRY)?
            .join("enotdesk-operator"),
    );
    #[cfg(target_os = "macos")]
    let builder = builder.allow_link_preview(false);
    let built = builder
        .incognito(true)
        .general_autofill_enabled(false)
        .devtools(false)
        .title(format!("EnotDesk · {} — СБК Инструменты", window.origin))
        .inner_size(1150., 760.)
        .min_inner_size(760., 500.)
        .center()
        .on_navigation(move |next| active(&nav, &allowed.label) && permits(&allowed.origin, next))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|_| "Не удалось открыть отдельное окно EnotDesk.")?;
    if !network_diagnostics::gate().connected()
        || app.get_webview_window("main").is_none()
        || !app.state::<Portal>().opened(&window.label)
    {
        let _ = built.destroy();
        return Err(RETRY.into());
    }
    notify(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const SITE: &str = "https://desk.example.org";

    #[test]
    fn public_origins_allow_an_explicit_port_only() {
        assert_eq!(origin("https://DESK.example.org:443/").unwrap(), SITE);
        assert_eq!(
            origin("https://1.1.1.1:8443").unwrap(),
            "https://1.1.1.1:8443"
        );
        assert_eq!(
            origin("https://desk.example.org:9443/").unwrap(),
            format!("{SITE}:9443")
        );
        for bad in [
            "http://desk.example.org",
            "https://localhost",
            "https://ipc.localhost",
            "https://10.2.3.4:8443",
            "https://2130706433",
            "https://[::1]",
            "https://169.254.169.254",
            "https://desk.example.org//",
            "https://desk.example.org/../",
            "https://desk.example.org/.",
            "https://desk.example.org/:8443",
            "https://desk.example.org/portal",
            "https://desk.example.org:",
            "https://desk.example.org:0",
            "https://desk.example.org:65536",
            "https://desk.example.org:00443",
            "https://desk.example.org:443:444",
            "https://desk.example.org:+443",
            "https://desk.example.org?",
            "https://desk.example.org#",
            "https://user:pw@desk.example.org",
            "https://@desk.example.org",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn requires_a_ready_operator_ui() {
        assert!(ready(
            br#"{"ok":true,"version":"0.6.30","operatorUi":1,"extra":false}"#
        ));
        for body in [
            r#"{"ok":false,"version":"0.6.30","operatorUi":1}"#,
            r#"{"ok":true,"version":"0.6.30","operatorUi":0}"#,
            r#"{"ok":true,"version":"0.6.30","operatorUi":"1"}"#,
            r#"{"ok":true,"version":" ","operatorUi":1}"#,
            r#"{"ok":true,"version":"0.6.30"}"#,
            "<html></html>",
        ] {
            assert!(!ready(body.as_bytes()));
        }
        let mut huge = vec![b' '; HEALTH_LIMIT];
        huge.extend_from_slice(br#"{"ok":true,"version":"1","operatorUi":1}"#);
        assert!(!ready(&huge));
    }

    #[test]
    fn restrict_navigation_to_the_selected_console() {
        assert!(permits(
            SITE,
            &Url::parse("https://desk.example.org:443/operator").unwrap()
        ));
        for bad in [
            "https://other.example.org/operator",
            "http://desk.example.org/operator",
            "https://user@desk.example.org/operator",
            "https://desk.example.org:8443/operator",
            "https://desk.example.org/downloads",
            "https://desk.example.org/operator?token=bad",
            "https://desk.example.org/operator#invite",
            "blob:https://desk.example.org/operator",
            "tauri://localhost/operator",
            "file:///operator",
            "data:text/html,hi",
        ] {
            assert!(!permits(SITE, &Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[test]
    fn one_window_only_and_cancellation_during_startup() {
        let portal = Portal::default();
        let first = portal.reserve(SITE.into()).unwrap();
        assert!(!first.shown);
        assert!(portal.reserve(SITE.into()).is_err());
        assert!(portal.finish(&first.label));
        let next = portal.reserve(SITE.into()).unwrap();
        assert_ne!(first.label, next.label);
        assert!(!portal.opened(&first.label));
        assert!(portal.opened(&next.label));
        assert!(portal.reserve(SITE.into()).unwrap().shown);
        assert!(portal.reserve("https://other.example.org".into()).is_err());
        assert!(!portal.finish(&first.label));
        assert!(portal.finish(&next.label));
        assert!(portal.snapshot().is_none());
    }
}
