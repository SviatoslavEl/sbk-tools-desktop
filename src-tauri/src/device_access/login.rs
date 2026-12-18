//! The RustDesk web client polls its own server for the result of a browser
//! login. Never proxy the callback or copy browser storage into the operator.
use super::Provider;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Url;

#[cfg(test)]
mod tests;

const CALLBACK: &str = "https://admin.rustdesk.com/api/oidc/callback";

fn identity_scope(identity: &str, scope: &str) -> bool {
    match scope {
        "openid" | "email" | "profile" => true,
        "https://www.googleapis.com/auth/userinfo.profile"
        | "https://www.googleapis.com/auth/userinfo.email" => identity == "Google",
        "read:user" | "user:email" => identity == "GitHub",
        "User.Read" | "https://graph.microsoft.com/User.Read" => identity == "Microsoft",
        _ => false,
    }
}

// This is a separate allowlist for a single outbound action. These origins
// must never become operator pages, download origins or Tauri IPC callers.
pub(super) fn provider_for(operator: Provider, url: &Url) -> Option<&'static str> {
    if operator != Provider::RustDesk
        || url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 8192
    {
        return None;
    }
    let identity = match (url.host_str()?, url.path()) {
        ("accounts.google.com", "/o/oauth2/v2/auth" | "/o/oauth2/auth") => "Google",
        ("github.com", "/login/oauth/authorize") => "GitHub",
        ("login.microsoftonline.com", "/common/oauth2/v2.0/authorize") => "Microsoft",
        _ => return None,
    };
    let mut keys = BTreeSet::new();
    for (key, value) in url.query_pairs() {
        if value.trim().is_empty() || value.chars().any(char::is_control) {
            return None;
        }
        let allowed = match key.as_ref() {
            "redirect_uri" => value == CALLBACK,
            "response_type" => value == "code",
            "code_challenge_method" => value == "S256",
            "scope" => value
                .split_ascii_whitespace()
                .all(|s| identity_scope(identity, s)),
            "client_id" | "state" | "nonce" | "code_challenge" => true,
            _ => false,
        };
        if !allowed || !keys.insert(key) {
            return None;
        }
    }
    (keys.len() == 8).then_some(identity)
}

// WKWebView can deliver the same popup twice. Keep only a temporary digest
// in this window. A closed window must invalidate its unfinished dialog.
#[derive(Default)]
pub(super) struct Prompts(Mutex<PromptState>);

#[derive(Default)]
struct PromptState {
    showing: bool,
    last: Option<([u8; 32], Instant)>,
}

impl Prompts {
    fn begin(&self, url: &Url, now: Instant) -> bool {
        let digest: [u8; 32] = Sha256::digest(url.as_str()).into();
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.showing
            || state.last.is_some_and(|(previous, time)| {
                digest == previous && now.duration_since(time) < Duration::from_secs(10)
            })
        {
            return false;
        }
        state.showing = true;
        state.last = Some((digest, now));
        true
    }

    fn finish(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).showing = false;
    }
}

#[cfg(target_os = "macos")]
fn open_in_browser(url: &Url) -> bool {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    // Pass the original URL directly to macOS, never in a subprocess argument.
    let original = NSString::from_str(url.as_str());
    NSURL::URLWithString(&original).is_some_and(|target| {
        target.absoluteString().as_ref() == Some(&original)
            && NSWorkspace::sharedWorkspace().openURL(&target)
    })
}

#[cfg(target_os = "macos")]
pub(super) fn confirm(
    app: &tauri::AppHandle,
    prompts: &std::sync::Arc<Prompts>,
    identity: &'static str,
    url: Url,
) {
    use super::{LABEL, Notice, update};
    use crate::network_diagnostics;
    use std::sync::Arc;
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    if !network_diagnostics::gate().connected() {
        update(app, |s| s.notice = Some(Notice::LoginFailed));
        return;
    }
    if !prompts.begin(&url, Instant::now()) {
        return;
    }
    let active = Arc::downgrade(prompts);
    let handle = app.clone();
    update(app, |s| s.notice = None);
    app.dialog()
        .message("Подтвердите вход в браузере и вернитесь в это окно СБК. Не закрывайте его до окончания сеанса.")
        .title(format!("Вход в RustDesk через {identity}"))
        .parent(&window)
        .buttons(MessageDialogButtons::OkCancelCustom("Открыть браузер".into(), "Отмена".into()))
        .show(move |accepted| {
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                let Some(prompts) = active.upgrade() else { return };
                prompts.finish();
                if !accepted || app.get_webview_window(LABEL).is_none() {
                    return;
                }
                if !network_diagnostics::enter_operation().is_ok_and(|_permit| open_in_browser(&url)) {
                    update(&app, |s| s.notice = Some(Notice::LoginFailed));
                }
            });
        });
}
