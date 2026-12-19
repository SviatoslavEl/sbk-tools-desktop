use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use windows_sys::Win32::Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;

const CHECK_FAILED: &str = "Не удалось проверить, запущен ли RustDesk в вашем сеансе Windows.";

fn session_id(pid: u32) -> Option<u32> {
    let mut session = 0;
    // SAFETY: session is writable for the duration of the call.
    (unsafe { ProcessIdToSessionId(pid, &mut session) } != 0).then_some(session)
}

// A process name is only a hint to avoid duplicate launches. It does not
// establish the identity of an executable or the visibility of its window.
pub(super) fn is_running(selected: &Path) -> Result<bool, String> {
    let selected = selected.file_name().ok_or(CHECK_FAILED)?.to_string_lossy();
    in_current_session(|name| matches_client(name, &selected))
}

pub(super) fn in_current_session(matches: impl Fn(&str) -> bool) -> Result<bool, String> {
    let current = session_id(std::process::id())
        .filter(|id| *id != 0)
        .ok_or(CHECK_FAILED)?;

    // SAFETY: TH32CS_SNAPPROCESS ignores the PID. The valid snapshot handle
    // is transferred once to OwnedHandle, which closes it on every exit.
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(CHECK_FAILED.into());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };

    // SAFETY: PROCESSENTRY32W contains integers and an inline UTF-16 buffer.
    // Its size is set before enumeration, and the snapshot stays open.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        let name = entry
            .szExeFile
            .split(|c| *c == 0)
            .next()
            .unwrap_or_default();
        if matches(&String::from_utf16_lossy(name))
            && session_id(entry.th32ProcessID) == Some(current)
        {
            return Ok(true);
        }
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    if unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
        Ok(false)
    } else {
        Err(CHECK_FAILED.into())
    }
}

fn matches_client(name: &str, selected: &str) -> bool {
    if name.eq_ignore_ascii_case(selected) || name.eq_ignore_ascii_case("rustdesk.exe") {
        return true;
    }
    name.to_ascii_lowercase()
        .strip_prefix("rustdesk-")
        .and_then(|tail| tail.strip_suffix(".exe"))
        .is_some_and(|version| version.starts_with(|c: char| c.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::matches_client;

    #[test]
    fn recognizes_selected_and_other_client_versions() {
        let selected = "RustDesk-portable.exe";
        assert!(matches_client("rustdesk-PORTABLE.EXE", selected));
        assert!(matches_client("RustDesk.exe", selected));
        assert!(matches_client("RustDesk-1.4.4-x86_64.EXE", selected));
        assert!(!matches_client("RustDesk-helper.exe", selected));
        assert!(!matches_client("other-rustdesk-1.4.exe", selected));
        assert!(!matches_client("rustdesk-1.4.exe.bak", selected));
    }
}
