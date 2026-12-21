//! Manual, isolated operator webview. No client installation, automatic login,
//! clipboard bridge, main-window IPC, or RustDesk profile is inherited.
use super::downloads;
use crate::network_diagnostics;
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const PREFIX: &str = "mesh-portal-";
const RETRY: &str = "Окно MeshCentral закрывается. Повторите попытку.";
const ADDRESS: &str = "Укажите публичный HTTPS-адрес сервера MeshCentral без пути и данных входа.";

#[derive(Clone, Copy, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Notice {
    Blocked,
    DownloadFailed,
}

#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    platform: &'static str,
    open: bool,
    origin: Option<String>,
    received: u64,
    notice: Option<Notice>,
    revision: u64,
    #[serde(skip)]
    generation: u64,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            platform: std::env::consts::OS,
            open: false,
            origin: None,
            received: 0,
            notice: None,
            revision: 0,
            generation: 0,
        }
    }
}

impl Status {
    fn label(&self) -> String {
        format!("{PREFIX}{}", self.generation)
    }
    fn begin(&mut self, origin: String) {
        self.generation += 1;
        self.open = true;
        self.origin = Some(origin);
        self.received = 0;
        self.notice = None;
    }
    fn finish(&mut self) {
        self.open = false;
        self.origin = None;
        self.notice = None;
    }
    fn current(&self, generation: u64) -> bool {
        self.open && self.generation == generation
    }
}

#[derive(Default)]
pub(crate) struct Portal(Mutex<Status>);

fn snapshot(app: &AppHandle) -> Status {
    app.state::<Portal>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn update(app: &AppHandle, generation: Option<u64>, change: impl FnOnce(&mut Status)) -> Status {
    let next = {
        let portal = app.state::<Portal>();
        let mut status = portal.0.lock().unwrap_or_else(|e| e.into_inner());
        if generation.is_some_and(|id| !status.current(id)) {
            return status.clone();
        }
        change(&mut status);
        status.revision += 1;
        status.clone()
    };
    let _ = app.emit_to("main", "mesh-portal-changed", &next);
    next
}

#[tauri::command]
pub(crate) fn mesh_portal_status(app: AppHandle) -> Status {
    snapshot(&app)
}

pub(crate) fn destroyed(app: &AppHandle, label: &str) {
    if label == "main" {
        let _ = close(app);
    } else if let Some(id) = label
        .strip_prefix(PREFIX)
        .and_then(|s| s.parse::<u64>().ok())
    {
        update(app, Some(id), Status::finish);
    }
}

pub(crate) fn close(app: &AppHandle) -> Result<(), String> {
    let state = snapshot(app);
    if state.open {
        if let Some(window) = app.get_webview_window(&state.label()) {
            window
                .destroy()
                .map_err(|_| "Закройте окно MeshCentral вручную.".to_string())?;
        }
        // Also cancel a window still being built. Late events for the old
        // generation cannot clear a new one, even if its origin is identical.
        update(app, Some(state.generation), Status::finish);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn mesh_portal_close(app: AppHandle) -> Result<Status, String> {
    close(&app)?;
    Ok(snapshot(&app))
}

#[tauri::command]
pub(crate) fn mesh_portal_downloads(app: AppHandle) -> Result<Status, String> {
    downloads::reveal(&app)?;
    Ok(snapshot(&app))
}

fn permits(origin: &str, url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.origin().ascii_serialization() == origin
}

fn permits_download(origin: &str, url: &Url) -> bool {
    if url.scheme() == "blob" {
        Url::parse(url.path()).is_ok_and(|base| permits(origin, &base))
    } else {
        permits(origin, url)
    }
}

fn document_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if stem.is_empty()
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.chars().count() == 4
            && stem.ends_with([
                '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³',
            ]))
    {
        return false;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "pdf"
                    | "doc"
                    | "docx"
                    | "ppt"
                    | "pptx"
                    | "xls"
                    | "xlsx"
                    | "odt"
                    | "ods"
                    | "odp"
                    | "rtf"
                    | "txt"
                    | "csv"
                    | "json"
                    | "xml"
                    | "log"
                    | "jpg"
                    | "jpeg"
                    | "png"
                    | "heic"
                    | "heif"
                    | "tif"
                    | "tiff"
                    | "webp"
                    | "zip"
                    | "7z"
                    | "rar"
            )
        })
}

fn available(app: &AppHandle, id: u64) -> bool {
    network_diagnostics::gate().connected() && snapshot(app).current(id)
}

#[tauri::command]
pub(crate) fn mesh_portal_open(app: AppHandle, origin: String) -> Result<Status, String> {
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("Для подключения нужен Mac или Windows.".into());
    }
    let mut url = crate::collaboration_web::origin_url(&origin).map_err(|_| ADDRESS)?;
    let origin = url.origin().ascii_serialization();
    let state = snapshot(&app);
    if state.open {
        if state.origin.as_deref() != Some(&origin) {
            return Err("Для смены сервера закройте текущее окно MeshCentral.".into());
        }
        let window = app.get_webview_window(&state.label()).ok_or(RETRY)?;
        window
            .unminimize()
            .and_then(|_| window.show())
            .and_then(|_| window.set_focus())
            .map_err(|_| RETRY)?;
        return Ok(snapshot(&app));
    }
    if !network_diagnostics::gate().connected() || app.get_webview_window("main").is_none() {
        return Err("Запуск MeshCentral сейчас недоступен.".into());
    }
    url.set_query(Some("lang=ru"));
    let title = format!(
        "MeshCentral · {} — СБК Инструменты",
        url.host_str().ok_or(ADDRESS)?
    );
    let nav = app.clone();
    let popup = app.clone();
    let allowed = origin.clone();
    let pending = downloads::Pending::default();
    #[cfg(windows)]
    let profile = app
        .path()
        .app_local_data_dir()
        .map_err(|_| RETRY)?
        .join("mesh-portal");
    let opening = update(&app, None, |s| s.begin(origin.clone()));
    let id = opening.generation;
    let builder = WebviewWindowBuilder::new(&app, opening.label(), WebviewUrl::External(url));
    #[cfg(target_os = "macos")]
    let builder = builder.initialization_script(include_str!("meshcentral-download.js").replace(
        r#""__SBK_ORIGIN__""#,
        &serde_json::Value::String(origin.clone()).to_string(),
    ));
    #[cfg(windows)]
    let builder = builder.data_directory(profile);
    let built = builder
        .incognito(true)
        .general_autofill_enabled(false)
        .devtools(false)
        .title(title)
        .inner_size(1150., 760.)
        .min_inner_size(760., 500.)
        .center()
        .on_navigation(move |next| {
            if available(&nav, id) && permits(&allowed, next) {
                return true;
            }
            update(&nav, Some(id), |s| s.notice = Some(Notice::Blocked));
            false
        })
        .on_new_window(move |_, _| {
            update(&popup, Some(id), |s| s.notice = Some(Notice::Blocked));
            NewWindowResponse::Deny
        })
        .on_download(move |webview, event| {
            let app = webview.app_handle();
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let allowed = available(app, id)
                        && permits_download(&origin, &url)
                        && document_name(destination)
                        && pending.start(&url, destination).is_ok();
                    if !allowed {
                        update(app, Some(id), |s| s.notice = Some(Notice::DownloadFailed));
                    }
                    allowed
                }
                DownloadEvent::Finished { url, success, path } => {
                    let saved = permits_download(&origin, &url)
                        && pending.finish(&url, success, path.as_deref());
                    update(app, Some(id), |s| {
                        if saved {
                            s.received += 1;
                            s.notice = None;
                        } else {
                            s.notice = Some(Notice::DownloadFailed);
                        }
                    });
                    true
                }
                _ => false,
            }
        })
        .build();
    let Ok(window) = built else {
        update(&app, Some(id), Status::finish);
        return Err(
            "Не удалось открыть отдельное окно MeshCentral. Проверьте системный веб-компонент."
                .into(),
        );
    };
    if !available(&app, id) || app.get_webview_window("main").is_none() {
        let _ = window.destroy();
        update(&app, Some(id), Status::finish);
        return Err(RETRY.into());
    }
    Ok(snapshot(&app))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SITE: &str = "https://desk.example.org";
    #[test]
    fn exact_origin_without_credentials_or_external_downloads() {
        let good = Url::parse("https://desk.example.org:443/login?lang=ru").unwrap();
        assert!(permits(SITE, &good));
        let blob = Url::parse("blob:https://desk.example.org/data").unwrap();
        assert!(!permits(SITE, &blob));
        assert!(permits_download(SITE, &blob));
        for other in [
            "http://desk.example.org/",
            "https://desk.example.org.evil.net/",
            "https://evil@desk.example.org/",
            "https://desk.example.org:444/",
            "blob:null/data",
            "blob:https://other.example.org/a",
            "blob:blob:https://desk.example.org/a",
            "file:///tmp/login",
            "tauri://localhost",
            "data:text/plain,test",
            "https://rustdesk.com/web/",
        ] {
            let url = Url::parse(other).unwrap();
            assert!(
                !permits(SITE, &url) && !permits_download(SITE, &url),
                "{other}"
            );
        }
    }
    #[test]
    fn documents_and_archives_only() {
        for file in [
            "Договор 1.PDF",
            "Мой_файл.txt",
            "Копия.zip",
            "итог.xlsx",
            "фото.heic",
        ] {
            assert!(document_name(Path::new(file)));
        }
        for file in [
            "autorun",
            "report.pdf.exe",
            "link.lnk",
            "login.html",
            "AUX.pdf",
            "lpt1.txt",
            "COM³.txt",
            ".txt",
            "payload.cmd",
            "trial.ps1",
            "test.msi",
        ] {
            assert!(!document_name(Path::new(file)), "{file}");
        }
    }
    #[test]
    fn clean_status_and_new_session_generation() {
        let mut s = Status::default();
        assert!(!s.open);
        s.begin(SITE.into());
        let id = s.generation;
        assert!(s.current(id));
        assert_ne!(s.label(), super::super::LABEL);
        s.received = 2;
        s.notice = Some(Notice::Blocked);
        s.finish();
        assert!(!s.current(id));
        assert!(s.origin.is_none());
        s.begin(SITE.into());
        assert!(!s.current(id));
        assert_eq!(s.received, 0);
        let wire = serde_json::to_value(s).unwrap();
        assert_eq!(wire.as_object().unwrap().len(), 6);
        assert!(wire.get("generation").is_none());
    }
}
