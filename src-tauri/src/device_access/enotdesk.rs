//! User-facing launchers only. The standalone, unmodified support client
//! owns the server selection, consent, session, and all session credentials.
use super::enotdesk_operator as operator;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

#[cfg(any(windows, test))]
#[path = "../../../scripts/enotdesk_files.rs"]
mod distribution;

#[derive(Default)]
pub(crate) struct Help {
    opening: AtomicBool,
    #[cfg(windows)]
    portable: std::sync::Mutex<Option<windows::Client>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    platform: &'static str,
    operator_open: bool,
    operator_origin: Option<String>,
    help_available: bool,
    help_running: bool,
    // Address requested in SBK. Only the user sees the selection in EnotDesk.
    requested_origin: Option<String>,
}

const BUSY: &str = "Сначала закройте другое окно EnotDesk или дождитесь его открытия.";
const MISSING: &str = "Для разовой помощи нужна установленная версия СБК для Windows с проверенным клиентом EnotDesk.";

struct Opening<'a>(&'a AtomicBool);
impl Drop for Opening<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
impl Help {
    fn reserve(&self) -> Result<Opening<'_>, String> {
        self.opening
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| BUSY)?;
        Ok(Opening(&self.opening))
    }

    fn requested_origin(&self) -> Result<Option<String>, String> {
        #[cfg(windows)]
        {
            let mut active = self.portable.lock().map_err(|_| BUSY)?;
            if let Some(device) = active.as_mut() {
                if !device.finished()? {
                    return Ok(Some(device.requested_origin.clone()));
                }
                active.take();
            }
        }
        Ok(None)
    }
}

#[tauri::command]
pub(crate) fn enotdesk_status(app: AppHandle) -> Result<Status, String> {
    let operator_origin = operator::status(&app);
    let requested_origin = app.state::<Help>().requested_origin()?;
    Ok(Status {
        platform: std::env::consts::OS,
        operator_open: operator_origin.is_some(),
        operator_origin,
        #[cfg(windows)]
        help_available: windows::directory().is_ok(),
        #[cfg(not(windows))]
        help_available: false,
        help_running: requested_origin.is_some(),
        requested_origin,
    })
}

#[tauri::command]
pub(crate) async fn enotdesk_open_operator(
    app: AppHandle,
    address: String,
) -> Result<Status, String> {
    let state = app.state::<Help>();
    let _opening = state.reserve()?;
    if state.requested_origin()?.is_some() {
        return Err(BUSY.into());
    }
    operator::open(app.clone(), address).await?;
    enotdesk_status(app.clone())
}

#[tauri::command]
pub(crate) fn enotdesk_close_operator(app: AppHandle) -> Result<Status, String> {
    operator::close(&app)?;
    enotdesk_status(app)
}

#[tauri::command]
pub(crate) async fn enotdesk_open_help(app: AppHandle, address: String) -> Result<Status, String> {
    let origin = operator::origin(&address)?;
    #[cfg(not(windows))]
    {
        let _ = (app, origin);
        Err(MISSING.into())
    }
    #[cfg(windows)]
    {
        let state = app.state::<Help>();
        let _opening = state.reserve()?;
        if operator::status(&app).is_some() || state.requested_origin()?.is_some() {
            return Err(BUSY.into());
        }
        let _permit = crate::network_diagnostics::enter_operation()?;
        operator::check_server(&origin).await?;
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || windows::open(&handle, origin))
            .await
            .map_err(|_| MISSING)??;
        enotdesk_status(app.clone())
    }
}

pub(crate) fn stop_help(app: &AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        let state = app.state::<Help>();
        let mut active = state.portable.lock().map_err(|_| BUSY)?;
        // Drop the lifetime guard only for the process tree we started.
        active.take();
    }
    #[cfg(not(windows))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub(crate) fn enotdesk_close_help(app: AppHandle) -> Result<Status, String> {
    stop_help(&app)?;
    enotdesk_status(app)
}

#[cfg(any(windows, test))]
mod package {
    use super::{MISSING, distribution::FILES};
    use sha2::{Digest, Sha256};
    use std::{
        fs::{self, File},
        path::Path,
    };

    pub(super) fn regular(path: &Path, dir: bool) -> Result<(), String> {
        let meta = fs::symlink_metadata(path).map_err(|_| MISSING)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(MISSING.into());
            }
        }
        if (dir && meta.is_dir()) || (!dir && meta.is_file()) {
            Ok(())
        } else {
            Err(MISSING.into())
        }
    }

    // Reject unrecognised DLLs and server presets. Keep the executable open
    // without sharing for write/delete through process creation.
    pub(super) fn verified(dir: &Path) -> Result<File, String> {
        regular(dir, true)?;
        let mut count = 0;
        for entry in fs::read_dir(dir).map_err(|_| MISSING)? {
            let entry = entry.map_err(|_| MISSING)?;
            let (_, size, _) = FILES
                .iter()
                .find(|f| entry.file_name() == f.0)
                .ok_or(MISSING)?;
            regular(&entry.path(), false)?;
            if entry.metadata().map_err(|_| MISSING)?.len() != *size {
                return Err(MISSING.into());
            }
            count += 1;
        }
        if count != FILES.len() {
            return Err(MISSING.into());
        }
        let mut options = File::options();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
        }
        let mut file = options
            .read(true)
            .open(dir.join(FILES[0].0))
            .map_err(|_| MISSING)?;
        let mut hash = Sha256::new();
        if std::io::copy(&mut file, &mut hash).map_err(|_| MISSING)? != FILES[0].1
            || format!("{:x}", hash.finalize()) != FILES[0].2
        {
            return Err(MISSING.into());
        }
        Ok(file)
    }
}

#[cfg(windows)]
mod windows {
    use super::{BUSY, Help, MISSING, distribution::FILES, package};
    use crate::{
        device_access::{
            helper_lifetime::lifetime_guard, windows_client::ensure_local,
            windows_running::in_current_session,
        },
        network_diagnostics,
    };
    use std::{
        os::windows::io::{AsRawHandle, OwnedHandle},
        path::PathBuf,
        process::{Child, Command},
    };
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

    pub(super) struct Client {
        child: Child,
        pub(super) requested_origin: String,
        _job: OwnedHandle,
    }
    impl Client {
        pub(super) fn finished(&mut self) -> Result<bool, String> {
            self.child
                .try_wait()
                .map(|s| s.is_some())
                .map_err(|_| BUSY.into())
        }
    }

    pub(super) fn directory() -> Result<PathBuf, String> {
        let app = std::env::current_exe().map_err(|_| MISSING)?;
        ensure_local(&app).map_err(|_| MISSING)?;
        let dir = app.parent().ok_or(MISSING)?.join("EnotDesk");
        package::regular(&dir, true)?;
        ensure_local(&dir.canonicalize().map_err(|_| MISSING)?).map_err(|_| MISSING)?;
        package::regular(&dir.join(FILES[0].0), false)?;
        Ok(dir)
    }

    pub(super) fn open(app: &AppHandle, requested_origin: String) -> Result<(), String> {
        if in_current_session(|n| {
            n.eq_ignore_ascii_case(FILES[0].0) || n.eq_ignore_ascii_case("EnotDesk.exe")
        })? {
            return Err("EnotDesk уже запущен. Для разовой помощи используйте открытое окно или закройте его.".into());
        }
        let dir = directory()?;
        let _file = package::verified(&dir)?;
        let job = lifetime_guard().map_err(|_| MISSING)?;
        if app.get_webview_window("main").is_none() {
            return Err(BUSY.into());
        }
        let state = app.state::<Help>();
        let mut active = state.portable.lock().map_err(|_| BUSY)?;
        if active.is_some() || !network_diagnostics::gate().connected() {
            return Err(BUSY.into());
        }
        // No arguments, services, pairing, credentials, or silent mode. The
        // official UI shows which server will receive the user's help request.
        let mut child = Command::new(dir.join(FILES[0].0))
            .current_dir(&dir)
            .spawn()
            .map_err(
                |_| "Не удалось открыть EnotDesk. Проверьте разрешение на запуск в Windows.",
            )?;
        // SAFETY: both owned handles are live and refer only to this launch.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(MISSING.into());
        }
        *active = Some(Client {
            child,
            requested_origin,
            _job: job,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_windows_release_after_failure() {
        let state = Help::default();
        let lock = state.reserve().unwrap();
        assert!(state.reserve().is_err());
        drop(lock);
        assert!(state.reserve().is_ok());
    }
    #[test]
    fn rejects_empty_package_and_untrusted_companions() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        assert!(package::verified(&dir).is_err());
        std::fs::write(dir.join("enotdesk-server.txt"), "wrong").unwrap();
        assert!(package::verified(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn verify_local_release_if_supplied() {
        if let Some(dir) = std::env::var_os("SBK_ENOTDESK_FIXTURE") {
            package::verified(std::path::Path::new(&dir)).unwrap();
        }
    }
}
