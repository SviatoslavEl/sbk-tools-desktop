//! Windows opens the existing client normally in the current user's session.
//! No arguments, services, Windows logon entries or changes to RustDesk.
use super::{host_config::Client, windows_running::is_running};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf, Prefix};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, GetDriveTypeW};
use windows_sys::Win32::System::WindowsProgramming::DRIVE_FIXED;

const LOCAL: &str = "Выберите RustDesk.exe на локальном диске этого компьютера.";
const MISSING: &str = "Файл RustDesk недоступен. Проверьте путь или выберите приложение заново.";
const PICK: &str = "Сначала выберите приложение RustDesk.";
const STORAGE: &str = "Не удалось открыть локальные настройки RustDesk.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Inspect,
    Choose,
    Enable,
    Disable,
}

#[derive(Serialize)]
pub(crate) struct Preferences {
    path: Option<String>,
    enabled: bool,
    running: bool,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|d| d.join("rustdesk").join("windows-client-v1.json"))
        .map_err(|_| STORAGE.into())
}

fn ensure_local(path: &Path) -> Result<(), String> {
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(LOCAL.into());
    };
    let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
        return Err(LOCAL.into());
    };
    let root = [drive as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a NUL-terminated drive root, never a UNC path.
    if !path.is_absolute() || unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return Err(LOCAL.into());
    }
    Ok(())
}

fn open_client(path: &Path) -> Result<File, String> {
    ensure_local(path)?;
    let canonical = path.canonicalize().map_err(|_| MISSING)?;
    ensure_local(&canonical)?;
    if !canonical
        .file_name()
        .zip(path.file_name())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
    {
        return Err(LOCAL.into());
    }
    // Hold a read-only handle through verification and process creation.
    File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .map_err(|_| MISSING.into())
}

fn choose(app: &AppHandle) -> Result<Option<Client>, String> {
    let main = app.get_webview_window("main").ok_or(STORAGE)?;
    let mut picker = app
        .dialog()
        .file()
        .set_parent(&main)
        .set_title("Выберите ваш клиент RustDesk для Windows")
        .add_filter("RustDesk", &["exe"]);
    if let Some(root) = std::env::var_os("ProgramFiles") {
        let dir = PathBuf::from(root).join("RustDesk");
        if ensure_local(&dir).is_ok() && dir.join("RustDesk.exe").is_file() {
            picker = picker.set_directory(dir).set_file_name("RustDesk.exe");
        }
    }
    let Some(choice) = picker.blocking_pick_file() else {
        return Ok(None);
    };
    let path = choice.into_path().map_err(|_| LOCAL)?;
    let mut handle = open_client(&path)?;
    Client::selected(path, &mut handle).map(Some)
}

fn preferences(client: Option<&Client>) -> Result<Preferences, String> {
    let path = client.map(|c| c.path.as_path());
    Ok(Preferences {
        path: path.map(|p| p.to_string_lossy().into_owned()),
        enabled: client.is_some_and(|c| c.enabled),
        running: is_running(path.unwrap_or(Path::new("RustDesk.exe")))?,
    })
}

#[tauri::command]
pub(crate) fn device_access_windows_settings(
    app: AppHandle,
    action: Action,
) -> Result<Preferences, String> {
    let config = config_path(&app)?;
    match action {
        Action::Inspect => (),
        Action::Choose => {
            if let Some(client) = choose(&app)? {
                // A different executable never inherits permission to start automatically.
                client.save(&config)?;
            }
        }
        Action::Enable | Action::Disable => {
            let mut client = Client::load(&config)?.ok_or(PICK)?;
            client.enabled = matches!(action, Action::Enable);
            if client.enabled {
                client.verify(&mut open_client(&client.path)?)?;
            }
            client.save(&config)?;
        }
    }
    preferences(Client::load(&config)?.as_ref())
}

fn launch(config: &Path, automatic: bool) -> Result<(), String> {
    launch_with(config, automatic, is_running, open_visible_client)
}

fn launch_with(
    config: &Path,
    automatic: bool,
    running: impl FnOnce(&Path) -> Result<bool, String>,
    start: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    // Serialize duplicate startup requests across copies of SBK on this PC.
    if automatic && !Client::load(config)?.is_some_and(|c| c.enabled) {
        return Ok(());
    }
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(config.with_extension("lock"))
        .map_err(|_| STORAGE)?;
    fs2::FileExt::lock_exclusive(&lock).map_err(|_| STORAGE)?;
    let client = Client::load(config)?.ok_or(PICK)?;
    if (automatic && !client.enabled) || running(&client.path)? {
        return Ok(());
    }
    let mut file = open_client(&client.path)?;
    client.verify(&mut file)?;
    start(&client.path)
}

fn open_visible_client(path: &Path) -> Result<(), String> {
    let mut child = std::process::Command::new(path)
        .current_dir(path.parent().ok_or(LOCAL)?)
        .spawn()
        .map_err(
            |_| "Windows не удалось открыть RustDesk. Проверьте, что клиент запускается вручную.",
        )?;
    // The operator owns the new visible window even if SBK is closed.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn device_access_windows_open(app: AppHandle) -> Result<Preferences, String> {
    let config = config_path(&app)?;
    launch(&config, false)?;
    preferences(Client::load(&config)?.as_ref())
}

pub(crate) fn on_start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(_permit) = crate::network_diagnostics::enter_operation() else {
            return;
        };
        let result = config_path(&app).and_then(|path| launch(&path, true));
        if let Err(message) = result {
            if let Some(main) = app.get_webview_window("main") {
                app.dialog()
                    .message(format!(
                        "{message}\n\nПроверьте «Настройки» → «Мои устройства»."
                    ))
                    .title("СБК не запустила RustDesk")
                    .parent(&main)
                    .show(|_| {});
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn startup_respects_consent_running_process_and_file_replacement() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("rustdesk-1.4.4-x86_64.exe");
        let config = dir.join("client.json");
        fs::write(&path, b"inert fixture").unwrap();
        let mut client = Client::selected(path.clone(), &mut open_client(&path).unwrap()).unwrap();
        client.save(&config).unwrap();
        let calls = std::cell::Cell::new(0);
        let start = |p: &Path| {
            assert_eq!(p, path.as_path());
            calls.set(calls.get() + 1);
            Ok(())
        };
        launch_with(&config, true, |_| Ok(false), start).unwrap();
        assert_eq!(calls.get(), 0);
        launch_with(&config, false, |_| Ok(false), start).unwrap();
        assert_eq!(calls.get(), 1);
        client.enabled = true;
        client.save(&config).unwrap();
        launch_with(&config, true, |_| Ok(false), start).unwrap();
        assert_eq!(calls.get(), 2);
        launch_with(&config, true, |_| Ok(true), start).unwrap();
        fs::write(&path, b"changed").unwrap();
        assert!(launch_with(&config, true, |_| Ok(false), start).is_err());
        fs::remove_file(&path).unwrap();
        assert!(launch_with(&config, true, |_| Ok(false), start).is_err());
        assert_eq!(calls.get(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_network_paths_and_never_opens_unselected_client() {
        for p in [
            r"\\example.invalid\test\RustDesk.exe",
            r"\\?\UNC\server\folder\RustDesk.exe",
            r"C:RustDesk.exe",
            r"RustDesk.exe",
        ] {
            assert!(ensure_local(Path::new(p)).is_err());
        }
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = dir.join("client.json");
        assert!(launch(&config, true).is_ok());
        assert!(!dir.exists());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("RustDesk.exe");
        fs::write(&path, b"inert fixture").unwrap();
        let client = Client::selected(path.clone(), &mut open_client(&path).unwrap()).unwrap();
        client.save(&config).unwrap();
        assert!(launch(&config, true).is_ok());
        assert!(!config.with_extension("lock").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
