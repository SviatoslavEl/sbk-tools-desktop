//! User-initiated sessions. The provider owns its UI, authentication, remote
//! transport and consent. The app manages the isolated operator window,
//! browser handoff for sign-in and the destination for explicit downloads.
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "macos")]
mod downloads;
#[cfg(any(windows, test))]
mod host_config;
#[cfg(any(target_os = "macos", test))]
mod login;
mod profile;
mod saved;
#[cfg(windows)]
pub(crate) mod windows_client;
#[cfg(windows)]
mod windows_running;
use profile::ServerProfile;

const LABEL: &str = "device-operator";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    RustDesk,
    Kontur,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Target {
    Operator,
    Browser,
    Client,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SavedMode {
    #[default]
    Desktop,
    FileTransfer,
}

fn validate_open(
    provider: Provider,
    target: Target,
    profile: Option<&ServerProfile>,
    bookmark_revision: Option<uuid::Uuid>,
    saved_mode: Option<SavedMode>,
) -> Result<(), String> {
    if saved_mode.is_some() && bookmark_revision.is_none() {
        return Err("Сначала сохраните компьютер.".into());
    }
    if bookmark_revision.is_some()
        && !(matches!(target, Target::Operator)
            && provider == Provider::RustDesk
            && profile.is_some())
    {
        return Err("Сохранённый компьютер доступен только на настроенном сервере во встроенном окне RustDesk.".into());
    }
    if let Some(config) = profile {
        config.validate(provider, target)?;
    }
    Ok(())
}

impl Provider {
    fn operator(self) -> &'static str {
        match self {
            Self::RustDesk => "https://rustdesk.com/web/",
            Self::Kontur => "https://dostup.kontur.ru/operator",
        }
    }

    fn client(self) -> &'static str {
        match self {
            Self::RustDesk => "https://rustdesk.com/download",
            Self::Kontur => "https://help.kontur.ru/dostup",
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn permits(self, url: &tauri::Url, login: bool) -> bool {
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        let host = url.host_str().unwrap_or_default();
        match self {
            Self::RustDesk => matches!(host, "rustdesk.com" | "www.rustdesk.com"),
            Self::Kontur => {
                host == "dostup.kontur.ru"
                    || (login
                        && matches!(
                            host,
                            "identity.kontur.ru"
                                | "auth.kontur.ru"
                                | "id.kontur.ru"
                                | "passport.kontur.ru"
                        ))
            }
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn permits_download(self, url: &tauri::Url) -> bool {
        // WebKit can initiate downloads without passing through on_navigation.
        match url.scheme() {
            "blob" => tauri::Url::parse(url.path()).is_ok_and(|inner| self.permits(&inner, false)),
            _ => self.permits(url, false),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum Notice {
    #[cfg(target_os = "macos")]
    BrowserRequired,
    #[cfg(target_os = "macos")]
    LoginFailed,
    #[cfg(target_os = "macos")]
    DownloadFailed,
}

// Never expose the provider URL, query parameters, credentials, IDs or filenames
// in the application, diagnostics, AI context or shared workspace.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct Status {
    platform: &'static str,
    window: Option<Provider>,
    revision: u64,
    received: u64,
    notice: Option<Notice>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            platform: std::env::consts::OS,
            window: None,
            revision: 0,
            received: 0,
            notice: None,
        }
    }
}

#[derive(Default)]
pub(crate) struct DeviceAccess(Mutex<Status>);

#[tauri::command]
pub(crate) fn device_access_status(app: AppHandle) -> Status {
    app.state::<DeviceAccess>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn update(app: &AppHandle, change: impl FnOnce(&mut Status)) -> Status {
    let access = app.state::<DeviceAccess>();
    let snapshot = {
        let mut status = access.0.lock().unwrap_or_else(|e| e.into_inner());
        change(&mut status);
        status.revision += 1;
        status.clone()
    };
    let _ = app.emit_to("main", "device-access-changed", &snapshot);
    snapshot
}

pub(crate) fn destroyed(app: &AppHandle, label: &str) {
    match label {
        "main" => {
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.destroy();
            }
        }
        LABEL => {
            update(app, |s| {
                s.window = None;
                s.notice = None;
            });
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
fn open_operator(
    app: &AppHandle,
    provider: Provider,
    profile: Option<&ServerProfile>,
    bookmark_revision: Option<uuid::Uuid>,
    mode: SavedMode,
) -> Result<(), String> {
    use tauri::webview::{DownloadEvent, NewWindowResponse};
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    if let Some(window) = app.get_webview_window(LABEL) {
        if bookmark_revision.is_some() {
            return Err("Сначала закройте текущее окно подключения.".into());
        }
        if device_access_status(app.clone()).window != Some(provider) {
            return Err("Сначала закройте окно другого сервиса.".into());
        }
        return window
            .unminimize()
            .and_then(|_| window.show())
            .and_then(|_| window.set_focus())
            .map_err(|_| "Окно закрывается. Повторите подключение.".into());
    }
    let bookmark = bookmark_revision
        .map(|r| saved::launch(app, profile, r, mode))
        .transpose()?;
    let url = match &bookmark {
        Some(launch) => launch.url.clone(),
        None => tauri::Url::parse(provider.operator()).map_err(|_| "Адрес сервиса недоступен.")?,
    };
    let navigation_app = app.clone();
    let popup_app = app.clone();
    let login = std::sync::Arc::new(login::Prompts::default());
    let profile_script = profile.map(ServerProfile::script).transpose()?;
    let title = match provider {
        Provider::RustDesk if mode == SavedMode::FileTransfer => {
            "Передача файлов · RustDesk — СБК Инструменты"
        }
        Provider::RustDesk => "Мои устройства · RustDesk — СБК Инструменты",
        Provider::Kontur => "Мои устройства · Контур.Админ — СБК Инструменты",
    };
    update(app, |s| {
        s.window = Some(provider);
        s.notice = None;
    });
    let pending = downloads::Pending::default();
    let mut operator = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url));
    if let Some(launch) = &bookmark {
        operator = operator.data_store_identifier(launch.store);
    } else {
        operator = operator.incognito(true);
    }
    if provider == Provider::RustDesk {
        if let Some(script) = profile_script {
            operator = operator.initialization_script(script);
        }
        // Keep the transfer and RustDesk heartbeat alive while using other
        // windows. This applies only to the lifetime of the operator webview.
        operator = operator
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
            // Restore the desktop focus before interpreting physical Control keys.
            .initialization_script(include_str!("device_access/rustdesk-clipboard.js"))
            .initialization_script(include_str!("device_access/rustdesk-mac.js"))
            .initialization_script(include_str!("device_access/rustdesk-upload.js"))
            .initialization_script(include_str!("device_access/rustdesk-reconnect.js"));
    }
    let result = operator
        .title(title)
        .inner_size(1152., 760.)
        .min_inner_size(720., 500.)
        .center()
        .devtools(false)
        .on_navigation(move |url| {
            // The navigation callback holds the local lease for the lifetime
            // of the saved WebView, also across two instances of SBK.
            if provider.permits(url, true)
                && bookmark
                    .as_ref()
                    .is_none_or(|b| saved::allows_page(url, &b.url))
            {
                return true;
            }
            update(&navigation_app, |s| {
                s.notice = Some(Notice::BrowserRequired)
            });
            false
        })
        .on_new_window(move |url, _| {
            if let Some(identity) = login::provider_for(provider, &url) {
                login::confirm(&popup_app, &login, identity, url);
            } else {
                update(&popup_app, |s| s.notice = Some(Notice::BrowserRequired));
            }
            // The operator stays on the page polling RustDesk. Even accepted
            // sign-in URLs never load in this webview or a child webview.
            NewWindowResponse::Deny
        })
        .on_download(move |webview, event| {
            let app = webview.app_handle();
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let allowed =
                        provider.permits_download(&url) && pending.start(&url, destination).is_ok();
                    if !allowed {
                        update(app, |s| s.notice = Some(Notice::DownloadFailed));
                    }
                    allowed
                }
                DownloadEvent::Finished { success, url, path } => {
                    let saved = provider.permits_download(&url)
                        && pending.finish(&url, success, path.as_deref());
                    let snapshot = update(app, |s| {
                        if saved {
                            s.received += 1;
                            s.notice = None;
                        } else {
                            s.notice = Some(Notice::DownloadFailed);
                        }
                    });
                    if let Some(window) = app.get_webview_window(LABEL) {
                        let outcome = if saved {
                            format!("Получено на Mac — {}", snapshot.received)
                        } else {
                            "Не удалось сохранить файл на Mac".to_owned()
                        };
                        let _ = window.set_title(&format!("{title} · {outcome}"));
                    }
                    true
                }
                _ => false,
            }
        })
        .build();
    if result.is_err() {
        destroyed(app, LABEL);
        return Err("Не удалось открыть встроенное окно. Откройте сервис в браузере.".into());
    }
    // A close of the main window during construction must not leave the
    // operator (or an editor lock) running on its own.
    if app.get_webview_window("main").is_none() {
        destroyed(app, "main");
    }
    Ok(())
}

// The application's dispatcher runs these commands off the GUI thread.
// There are no caller-controlled URLs, paths, command lines or credentials.
#[tauri::command]
pub(crate) fn device_access_open(
    app: AppHandle,
    provider: Provider,
    target: Target,
    profile: Option<ServerProfile>,
    bookmark_revision: Option<uuid::Uuid>,
    saved_mode: Option<SavedMode>,
) -> Result<Status, String> {
    validate_open(
        provider,
        target,
        profile.as_ref(),
        bookmark_revision,
        saved_mode,
    )?;
    match target {
        Target::Operator => {
            #[cfg(target_os = "macos")]
            open_operator(
                &app,
                provider,
                profile.as_ref(),
                bookmark_revision,
                saved_mode.unwrap_or_default(),
            )?;
            #[cfg(not(target_os = "macos"))]
            return Err("Для управления откройте сервис в браузере.".into());
        }
        Target::Client | Target::Browser => {
            let url = match target {
                Target::Client => provider.client(),
                _ => provider.operator(),
            };
            app.opener().open_url(url, None::<&str>).map_err(
                |_| "Не удалось открыть официальный сайт. Проверьте браузер по умолчанию.",
            )?;
        }
    }
    Ok(device_access_status(app))
}

#[tauri::command]
pub(crate) fn device_access_saved(
    app: AppHandle,
    profile: Option<ServerProfile>,
) -> Result<saved::Summary, String> {
    saved::status(&app, profile.as_ref())
}

fn require_closed(app: &AppHandle) -> Result<(), String> {
    if device_access_status(app.clone()).window.is_some() || app.get_webview_window(LABEL).is_some()
    {
        return Err("Сначала закройте окно подключения.".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn device_access_save(
    app: AppHandle,
    profile: ServerProfile,
    name: String,
    peer_id: String,
) -> Result<saved::Summary, String> {
    require_closed(&app)?;
    saved::save(&app, &profile, name, peer_id)
}

#[tauri::command]
pub(crate) async fn device_access_forget(
    app: AppHandle,
    bookmark_revision: uuid::Uuid,
) -> Result<saved::Summary, String> {
    require_closed(&app)?;
    saved::forget(&app, bookmark_revision).await
}

#[tauri::command]
pub(crate) fn device_access_close(app: AppHandle) -> Result<Status, String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window
            .destroy()
            .map_err(|_| "Не удалось закрыть окно. Закройте его вручную.")?;
    }
    // Destroyed is authoritative, including when the window was closed
    // through the title bar instead of the button in the main window.
    Ok(device_access_status(app))
}

#[tauri::command]
pub(crate) fn device_access_downloads(app: AppHandle) -> Result<Status, String> {
    #[cfg(target_os = "macos")]
    {
        downloads::reveal(&app)?;
        Ok(device_access_status(app))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Проверьте загрузки в браузере.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Provider::{Kontur, RustDesk};

    #[test]
    fn file_transfer_requires_a_bookmark_and_the_embedded_rustdesk_profile() {
        let mode = Some(serde_json::from_str::<SavedMode>(r#""fileTransfer""#).unwrap());
        assert_eq!(mode, Some(SavedMode::FileTransfer));
        assert_eq!(SavedMode::default(), SavedMode::Desktop);
        assert!(serde_json::from_str::<SavedMode>(r#""file-transfer/123456""#).is_err());
        let revision = Some(uuid::Uuid::new_v4());
        let profile: ServerProfile = serde_json::from_value(serde_json::json!({
            "host":"rd.example.org","key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        }))
        .unwrap();
        let server = Some(&profile);
        assert!(validate_open(RustDesk, Target::Operator, server, revision, mode).is_ok());
        assert!(validate_open(RustDesk, Target::Operator, server, revision, None).is_ok());
        assert!(validate_open(RustDesk, Target::Operator, None, None, None).is_ok());
        for (provider, target, config, bookmark) in [
            (RustDesk, Target::Operator, server, None),
            (RustDesk, Target::Operator, None, revision),
            (Kontur, Target::Operator, server, revision),
            (RustDesk, Target::Client, server, revision),
            (RustDesk, Target::Browser, server, revision),
        ] {
            assert!(validate_open(provider, target, config, bookmark, mode).is_err());
        }
    }

    #[test]
    fn only_fixed_services_and_actions_can_be_requested() {
        for p in [RustDesk, Kontur] {
            let name = serde_json::to_string(&p).unwrap();
            assert_eq!(serde_json::from_str::<Provider>(&name).unwrap(), p);
            let operator = tauri::Url::parse(p.operator()).unwrap();
            assert!(p.permits(&operator, true));
            assert_ne!(p.operator(), p.client());
        }
        for input in [
            "https://example.org",
            "javascript:alert(1)",
            "file:///etc/hosts",
            "run",
        ] {
            let arg = serde_json::to_string(input).unwrap();
            assert!(serde_json::from_str::<Target>(&arg).is_err());
            assert!(serde_json::from_str::<Provider>(&arg).is_err());
        }
    }

    #[test]
    fn providers_are_isolated_and_login_domains_cannot_save_files() {
        let auth = tauri::Url::parse("https://auth.kontur.ru/login").unwrap();
        assert!(Kontur.permits(&auth, true));
        assert!(!Kontur.permits_download(&auth));
        assert!(!RustDesk.permits(&auth, true));
        for (own, other, url) in [
            (RustDesk, Kontur, "blob:https://rustdesk.com/a"),
            (Kontur, RustDesk, "blob:https://dostup.kontur.ru/b"),
            (Kontur, RustDesk, "https://dostup.kontur.ru/file"),
        ] {
            let url = tauri::Url::parse(url).unwrap();
            assert!(own.permits_download(&url));
            assert!(!other.permits_download(&url));
        }
    }

    #[test]
    fn reject_untrusted_addresses_including_opaque_downloads() {
        for url in [
            "https://dostup.kontur.ru.fake.invalid/",
            "https://rustdesk.com@localhost/",
            "https://evil@rustdesk.com/",
            "https://rustdesk.com:4443/",
            "http://rustdesk.com/web/",
            "http://localhost:1420/",
            "tauri://localhost/",
            "file:///tmp/test",
            "blob:null/abc",
            "data:text/html,test",
            "blob:https://auth.kontur.ru/a",
            "blob:https://rustdesk.com.evil.example/a",
            "blob:http://rustdesk.com/b",
            "blob:blob:https://rustdesk.com/a",
        ] {
            let url = tauri::Url::parse(url).unwrap();
            for provider in [Kontur, RustDesk] {
                assert!(!provider.permits(&url, true), "{url}");
                assert!(!provider.permits_download(&url), "{url}");
            }
        }
    }

    #[test]
    fn status_exposes_only_window_and_transfer_counts() {
        let status = Status {
            window: Some(Provider::RustDesk),
            ..Status::default()
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "platform": std::env::consts::OS, "window": "rustdesk", "notice": null,
                "received": 0, "revision": 0
            })
        );
    }
}
