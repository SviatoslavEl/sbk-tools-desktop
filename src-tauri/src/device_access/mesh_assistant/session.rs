use super::super::{windows_client::ensure_local, windows_running::in_current_session};
use super::{EXE, FILES, Profile, invitation::Invitation, ordinary, verify};
use std::fs::{self, File};
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::process::{Child, Command};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};

pub(super) fn directory() -> Result<PathBuf, &'static str> {
    let own = std::env::current_exe().map_err(|_| FILES)?;
    ensure_local(&own).map_err(|_| FILES)?;
    let dir = own.parent().ok_or(FILES)?.join("MeshCentral Assistant");
    ordinary(&dir, true)?;
    ensure_local(&dir.canonicalize().map_err(|_| FILES)?).map_err(|_| FILES)?;
    Ok(dir)
}

// An unnamed non-inheritable lifetime guard only for this launch. Windows
// also ends the Assistant if SBK itself is terminated unexpectedly.
fn lifetime_guard() -> Result<OwnedHandle, &'static str> {
    // SAFETY: null name and attributes request the defaults. The unique,
    // successful handle is immediately transferred to OwnedHandle.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(FILES);
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: this POD contains only scalar fields and zero means no limits.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the live guard, structure, class and complete size match.
    if unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(FILES);
    }
    Ok(job)
}

pub(super) struct Session {
    child: Child,
    pub origin: String,
    _guard: OwnedHandle,
    _profile: Profile,
    _verified: File,
}

impl Session {
    pub fn open(app: &AppHandle, invitation: Invitation) -> Result<Self, &'static str> {
        if in_current_session(|name| name.eq_ignore_ascii_case(EXE)).map_err(|_| FILES)? {
            return Err("ALREADY_RUNNING");
        }
        let dir = directory()?;
        let verified = verify(&dir)?;
        let log_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|_| FILES)?
            .join("MeshCentral Assistant");
        ensure_local(&log_dir).map_err(|_| FILES)?;
        fs::create_dir_all(&log_dir).map_err(|_| FILES)?;
        ordinary(&log_dir, true)?;
        ensure_local(&log_dir.canonicalize().map_err(|_| FILES)?).map_err(|_| FILES)?;
        let guard = lifetime_guard()?;
        let profile = Profile::create(&dir, invitation.profile.as_bytes())?;
        // Never start the request on the user's behalf. No URL, profile
        // text, password or user-provided argument reaches the command line.
        let mut child = Command::new(dir.join(EXE))
            .current_dir(log_dir)
            .args(["-visible", "-noupdate"])
            .spawn()
            .map_err(|_| FILES)?;
        // SAFETY: the two owned handles are both live, for this new process only.
        if unsafe { AssignProcessToJobObject(guard.as_raw_handle(), child.as_raw_handle()) } == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(FILES);
        }
        Ok(Self {
            child,
            origin: invitation.origin,
            _guard: guard,
            _profile: profile,
            _verified: verified,
        })
    }

    pub fn finished(&mut self) -> Result<bool, &'static str> {
        self.child
            .try_wait()
            .map(|s| s.is_some())
            .map_err(|_| FILES)
    }

    pub fn stop(&mut self) -> Result<(), &'static str> {
        const STOP: &str =
            "Не удалось завершить MeshCentral Assistant. Закройте его окно на Windows.";
        if self.finished()? {
            return Ok(());
        }
        if self.child.kill().is_err() && !self.finished()? {
            return Err(STOP);
        }
        self.child.wait().map(|_| ()).map_err(|_| STOP)
    }
}
