//! Windows attended support only. No installation, saved pairing, URI handler,
//! service, logon task, host credentials or automatic request for help.
mod invitation;

use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const EXE: &str = "MeshCentralAssistant.exe";
const SIZE: u64 = 2_358_544;
const SHA256: &str = "b4a974f75435a50b2ebdcdc862eeb5ac310a4b68b44a8b3bce8e46b9e60dcb99";
const FILES: &str = "ASSISTANT_FILES";

fn read_only(path: &Path) -> Result<File, &'static str> {
    let mut options = File::options();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        options.share_mode(FILE_SHARE_READ);
    }
    options.read(true).open(path).map_err(|_| FILES)
}

fn ordinary(path: &Path, directory: bool) -> Result<(), &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| FILES)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FILES);
        }
    }
    if (directory && meta.is_dir()) || (!directory && meta.is_file()) {
        Ok(())
    } else {
        Err(FILES)
    }
}

fn verify(dir: &Path) -> Result<File, &'static str> {
    ordinary(dir, true)?;
    // No adjacent configuration, certificates, DLLs or user-provided executables.
    for entry in fs::read_dir(dir).map_err(|_| FILES)? {
        let name = entry.map_err(|_| FILES)?.file_name();
        if name != EXE && name != "LICENSE" {
            return Err(FILES);
        }
    }
    ordinary(&dir.join("LICENSE"), false)?;
    let path = dir.join(EXE);
    ordinary(&path, false)?;
    let mut file = read_only(&path)?;
    if file.metadata().map_err(|_| FILES)?.len() != SIZE {
        return Err(FILES);
    }
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).map_err(|_| FILES)?;
    if format!("{:x}", digest.finalize()) != SHA256 {
        return Err(FILES);
    }
    Ok(file)
}

// The standard assistant reads only the profile adjacent to its executable.
// Never replace a file from another installation or a different SBK process.
struct Profile {
    path: PathBuf,
    lock: Option<File>,
    fingerprint: [u8; 32],
}

impl Profile {
    fn create(dir: &Path, content: &[u8]) -> Result<Self, &'static str> {
        let path = dir.join(EXE).with_extension("msh");
        let mut writer = File::create_new(&path).map_err(|_| FILES)?;
        let result = writer.write_all(content).and_then(|_| writer.sync_all());
        drop(writer);
        if result.is_err() {
            let _ = fs::remove_file(&path);
            return Err(FILES);
        }
        let mut profile = Self {
            path,
            lock: None,
            fingerprint: Sha256::digest(content).into(),
        };
        ordinary(&profile.path, false)?;
        let mut file = read_only(&profile.path)?;
        if !profile.matches(&mut file) {
            return Err(FILES);
        }
        profile.lock = Some(file);
        Ok(profile)
    }

    fn matches(&self, file: &mut File) -> bool {
        let mut h = Sha256::new();
        std::io::copy(&mut file.take(4096), &mut h).is_ok() && h.finalize()[..] == self.fingerprint
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let owned = ordinary(&self.path, false).is_ok()
            && read_only(&self.path).is_ok_and(|mut f| self.matches(&mut f));
        drop(self.lock.take());
        if owned {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(windows)]
mod session;
#[cfg(windows)]
use crate::network_diagnostics;
#[cfg(windows)]
use session::Session;
#[cfg(windows)]
use std::sync::Mutex;
#[cfg(windows)]
use tauri::{AppHandle, Manager};

#[cfg(windows)]
#[derive(Default)]
pub(crate) struct Support(Mutex<Control>);

#[cfg(windows)]
#[derive(Default)]
struct Control {
    active: Option<Session>,
    generation: u64,
    pending: bool,
}

#[cfg(windows)]
#[derive(serde::Serialize)]
pub(crate) struct Status {
    running: bool,
    origin: Option<String>,
    bundled: bool,
}

#[cfg(windows)]
impl Control {
    fn status(&mut self) -> Result<Status, String> {
        if let Some(session) = self.active.as_mut()
            && session.finished()?
        {
            self.active = None;
        }
        Ok(Status {
            running: self.active.is_some(),
            origin: self.active.as_ref().map(|s| s.origin.clone()),
            bundled: self.active.is_some()
                || session::directory().is_ok_and(|d| d.join(EXE).is_file()),
        })
    }
}

#[cfg(windows)]
fn with_control<T>(
    app: &AppHandle,
    f: impl FnOnce(&mut Control) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.try_state::<Support>().ok_or(FILES)?;
    let mut control = state.0.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut control)
}

#[cfg(windows)]
#[tauri::command]
pub(crate) fn mesh_assistant_status(app: AppHandle) -> Result<Status, String> {
    with_control(&app, Control::status)
}

#[cfg(windows)]
pub(crate) fn stop(app: &AppHandle) -> Result<(), String> {
    with_control(app, |state| {
        state.generation += 1;
        state.pending = false;
        if let Some(session) = state.active.as_mut() {
            session.stop()?;
        }
        state.active = None;
        Ok(())
    })
}

#[cfg(windows)]
#[tauri::command]
pub(crate) fn mesh_assistant_stop(app: AppHandle) -> Result<Status, String> {
    stop(&app)?;
    mesh_assistant_status(app)
}

#[cfg(windows)]
fn confirm(app: &AppHandle, invite: &invitation::Invitation) -> Result<bool, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let main = app.get_webview_window("main").ok_or(FILES)?;
    if !network_diagnostics::gate().connected() {
        return Ok(false);
    }
    Ok(app.dialog().message(format!(
        "Сервер  {}\nГруппа  «{}»\n\nПроверьте адрес и убедитесь, что доверяете оператору. Откроется окно MeshCentral Assistant. После «Запросить помощь» сервер увидит этот компьютер.\n\nИспользуйте только сервер с обязательным подтверждением управления и доступа к файлам. Файловый сеанс даёт доступ ко всем вашим файлам. Для завершения закройте Ассистент.",
        invite.origin,invite.group
    )).parent(&main).title("Разовая помощь на этом компьютере")
    .buttons(MessageDialogButtons::OkCancelCustom("Открыть Ассистент".into(),"Отмена".into())).blocking_show())
}

#[cfg(windows)]
#[tauri::command]
pub(crate) async fn mesh_assistant_open(
    app: AppHandle,
    origin: String,
    invitation: String,
) -> Result<Status, String> {
    let invitation = zeroize::Zeroizing::new(invitation);
    let id = with_control(&app, |state| {
        if state.pending || state.status()?.running {
            return Err("ALREADY_RUNNING".into());
        }
        state.generation += 1;
        state.pending = true;
        Ok(state.generation)
    })?;
    let result = async {
        let checked = {
            let _permit = network_diagnostics::enter_operation()?;
            invitation::check(&origin, &invitation).await?
        };
        let started = std::time::Instant::now();
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if !with_control(&handle, |c| Ok(c.generation == id && c.pending))?
                || !confirm(&handle, &checked)?
            {
                return mesh_assistant_status(handle);
            }
            let _permit = network_diagnostics::enter_operation()?;
            with_control(&handle, |state| {
                if state.generation != id
                    || !state.pending
                    || state.active.is_some()
                    || handle.get_webview_window("main").is_none()
                    || !network_diagnostics::gate().connected()
                {
                    return Err("SERVER_UNAVAILABLE".into());
                }
                if started.elapsed().as_secs() >= 60 {
                    return Err("EXPIRED_INVITE".into());
                }
                state.active = Some(Session::open(&handle, checked)?);
                let monitor = handle.clone();
                // Reap the owned process and release the temporary profile even
                // if the user moved to a different tool and closed its panel.
                if std::thread::Builder::new()
                    .name("assistant-window".into())
                    .spawn(move || {
                        loop {
                            std::thread::sleep(std::time::Duration::from_secs(1));
                            if !with_control(&monitor, |s| {
                                if s.generation != id || s.active.is_none() {
                                    return Ok(false);
                                }
                                Ok(s.status()?.running)
                            })
                            .unwrap_or(false)
                            {
                                break;
                            }
                        }
                    })
                    .is_err()
                {
                    state.active = None;
                    return Err(FILES.into());
                }
                state.status()
            })
        })
        .await
        .map_err(|_| FILES)?
    }
    .await;
    with_control(&app, |s| {
        if s.generation == id {
            s.pending = false;
        }
        Ok(())
    })?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_files_only_and_no_unrelated_profile_replaced() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("LICENSE"), "license").unwrap();
        File::create_new(dir.join(EXE))
            .unwrap()
            .set_len(SIZE)
            .unwrap();
        assert!(verify(&dir).is_err());
        let path = dir.join(EXE).with_extension("msh");
        fs::write(&path, "existing").unwrap();
        assert!(Profile::create(&dir, b"new").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"existing");
        fs::remove_file(&path).unwrap();
        let profile = Profile::create(&dir, b"test").unwrap();
        assert!(verify(&dir).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"test");
        assert!(Profile::create(&dir, b"other").is_err());
        drop(profile);
        assert!(!path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
