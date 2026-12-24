//! Lifetime of a visible, manually opened Windows help window.
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};

const FILES: &str = "ASSISTANT_FILES";

// An unnamed non-inheritable lifetime guard only for this launch. Windows
// also ends the Assistant if SBK itself is terminated unexpectedly.
pub(super) fn lifetime_guard() -> Result<OwnedHandle, &'static str> {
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
