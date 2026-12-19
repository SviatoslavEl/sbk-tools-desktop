//! Only the user's Assistant invitation is requested. Treat the response as
//! bounded text, never as code. No cookies, installers or remote .msh options.
use crate::collaboration_web::{client, origin_url};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{StatusCode, Url, header};
use zeroize::Zeroizing;

const BAD: &str = "BAD_INVITE";
const EXPIRED: &str = "EXPIRED_INVITE";
const OFFLINE: &str = "SERVER_UNAVAILABLE";
const MAX_PAGE: usize = 256 * 1024;

pub(super) struct Invitation {
    pub origin: String,
    pub group: String,
    pub profile: Zeroizing<String>,
}

fn endpoint(origin: &str, invitation: &str) -> Result<Url, &'static str> {
    let mut url = origin_url(origin).map_err(|_| BAD)?;
    let (server, code) = invitation.split_once("/agentinvite?c=").ok_or(BAD)?;
    if server.ends_with('/') || origin_url(server).map_err(|_| BAD)? != url {
        return Err(BAD);
    }
    let raw = code.trim_end_matches('=');
    if !(32..=2048).contains(&raw.len())
        || code.len() - raw.len() > 2
        || !raw
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"@$_-".contains(&c))
    {
        return Err(BAD);
    }
    url.set_path("/agentinvite");
    // Stable, unminified invitation page of the official web UI.
    url.set_query(Some(&format!("c={code}&lang=en&minify=0")));
    Ok(url)
}

fn identifier(input: &str) -> Option<String> {
    use std::fmt::Write;
    if input.len() != 64
        || !input
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'@' | b'$'))
    {
        return None;
    }
    let bytes = STANDARD
        .decode(input.replace('@', "+").replace('$', "/"))
        .ok()?;
    let mut hex = String::with_capacity(96);
    for b in bytes {
        write!(hex, "{b:02X}").ok()?;
    }
    Some(hex)
}

fn field<'a>(page: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    let mut fields = page
        .lines()
        .filter_map(|line| line.trim().strip_prefix(prefix));
    let value = fields.next()?.split_once(suffix)?.0;
    fields.next().is_none().then_some(value)
}

fn parse(url: &Url, page: &str) -> Option<Invitation> {
    if field(page, "var showAgents = parseInt('", "');")? != "8" {
        return None;
    }
    let link = field(page, "var magenturl = '", "';")?.strip_prefix("mc://")?;
    let mut parts = link.split(',');
    let host = url.host_str()?;
    let name = parts.next()?;
    if !name
        .strip_suffix(":443")
        .unwrap_or(name)
        .eq_ignore_ascii_case(host)
    {
        return None;
    }
    let server = identifier(parts.next()?)?;
    let group_id = identifier(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    // encodeURIComponent never emits a literal +, & or =. Reject display
    // controls so a group name cannot add or reorder lines in the dialog.
    let encoded = field(page, "var groupName = decodeURIComponent('", "');")?;
    if encoded.len() > 1800 || encoded.contains(['&', '+', '=']) {
        return None;
    }
    let mut group_query = url.clone();
    group_query.set_query(Some(&format!("name={encoded}")));
    let group = group_query.query_pairs().next()?.1.into_owned();
    if group.trim().is_empty() || group.chars().count() > 128 ||
        group.chars().any(|c| c.is_control() || matches!(c, '\u{061c}'|'\u{200b}'..='\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2060}'..='\u{206f}'|'\u{feff}'|'\u{fffd}')) {
        return None;
    }
    // Assistant's 0x02 displays the request window. 0x01 (always connected)
    // is deliberately absent. Keep the verified bundled version unchanged.
    let profile = Zeroizing::new(format!(
        "MeshID=0x{group_id}\r\nServerID={server}\r\nMeshServer=wss://{host}:443/agent.ashx\r\nAutoConnect=2\r\nDisableUpdate=1\r\n"
    ));
    Some(Invitation {
        origin: url.origin().ascii_serialization(),
        group,
        profile,
    })
}

pub(super) async fn check(origin: &str, invitation: &str) -> Result<Invitation, &'static str> {
    let url = endpoint(origin, invitation)?;
    let mut response = client()
        .map_err(|_| OFFLINE)?
        .get(url.clone())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT, "text/html")
        .send()
        .await
        .map_err(|_| OFFLINE)?;
    if matches!(response.status(), StatusCode::NOT_FOUND | StatusCode::GONE) {
        return Err(EXPIRED);
    }
    if response.status() != StatusCode::OK
        || response
            .content_length()
            .is_some_and(|n| n > MAX_PAGE as u64)
        || !response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .is_some_and(|t| t.trim().eq_ignore_ascii_case("text/html"))
            })
    {
        return Err(OFFLINE);
    }
    let mut bytes = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| OFFLINE)? {
        if chunk.len() > MAX_PAGE - bytes.len() {
            return Err(BAD);
        }
        bytes.extend_from_slice(&chunk);
    }
    parse(&url, std::str::from_utf8(&bytes).map_err(|_| BAD)?).ok_or(BAD)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SITE: &str = "https://support.example.org";
    const CODE: &str = "aBcd9@$_-0123456789012345678901234567890==";

    #[test]
    fn only_a_user_provided_matching_public_invitation() {
        let path = format!("/agentinvite?c={CODE}");
        let url = endpoint(SITE, &format!("{SITE}:443{path}")).unwrap();
        assert_eq!(url.path(), "/agentinvite");
        assert_eq!(url.query_pairs().next().unwrap().1, CODE);
        assert!(endpoint(SITE, &format!("https://other.example.org{path}")).is_err());
        for bad in [
            "https://support.example.org:444",
            "https://user@support.example.org",
            "http://support.example.org",
            "https://127.0.0.1",
            "https://support.example.org/a/..",
            "https://10.2.3.4",
        ] {
            assert!(endpoint(SITE, &format!("{bad}{path}")).is_err());
            assert!(endpoint(bad, &format!("{bad}{path}")).is_err());
        }
        for other in [
            "/agentinvite?m=x",
            "/agentinvite?c=x",
            "/meshagents?id=10006",
            &format!("{path}&more=1"),
            &format!("{path}#x"),
            &format!("{path}\n"),
        ] {
            assert!(endpoint(SITE, &format!("{SITE}{other}")).is_err());
        }
        // No network access for rejected input, even without an async runtime.
        assert_eq!(
            tauri::async_runtime::block_on(check(SITE, "bad")).err(),
            Some(BAD)
        );
    }

    #[test]
    fn only_assistant_data_and_no_extra_options() {
        let url = Url::parse(SITE).unwrap();
        let server = "@".repeat(64);
        let id = "$".repeat(64);
        let page = format!(
            "var showAgents = parseInt('8'); // Assistant\n  var magenturl = 'mc://support.example.org,{server},{id}';\nvar groupName = decodeURIComponent('%D0%A1%D0%91%D0%9A');\nAutoConnect=1"
        );
        let p = parse(&url, &page).unwrap();
        assert_eq!(p.origin, SITE);
        assert_eq!(p.group, "СБК");
        assert_eq!(
            *p.profile,
            format!(
                "MeshID=0x{}\r\nServerID={}\r\nMeshServer=wss://support.example.org:443/agent.ashx\r\nAutoConnect=2\r\nDisableUpdate=1\r\n",
                "FF".repeat(48),
                "FBEFBE".repeat(16)
            )
        );
        for bad in [
            page.replace("'8'", "'0'"),
            page.replace("'8'", "'9'"),
            page.replace("support.", "other."),
            page.replace(&id, "xyz"),
            page.replace(&id, &format!("{id},x")),
            page.replace(&server, "code"),
            page.replace("%D0", "%0A%D0"),
            page.replace("%D0", "%E2%80%AE%D0"),
            format!("{page}\n{page}"),
        ] {
            assert!(parse(&url, &bad).is_none());
        }
    }
}
