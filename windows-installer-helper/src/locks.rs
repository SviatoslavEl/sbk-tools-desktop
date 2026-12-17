use std::path::Path;

use std::io;
use std::time::Duration;

// Only actual Windows sharing and byte-range locks are transient here.
// Bound both an individual wait and the total delay across the entire tree.
pub(crate) struct RetryBudget {
    remaining_ms: u64,
}

impl RetryBudget {
    pub fn new() -> Self {
        Self { remaining_ms: 5000 }
    }

    pub fn run<T>(&mut self, mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
        let mut delays = [50, 100, 200, 400, 500, 750].into_iter();
        loop {
            let error = match operation() {
                Ok(value) => return Ok(value),
                Err(error) if matches!(error.raw_os_error(), Some(32 | 33)) => error,
                Err(error) => return Err(error),
            };
            let Some(delay) = delays.next().filter(|&ms| self.remaining_ms >= ms) else {
                return Err(error);
            };
            self.remaining_ms -= delay;
            std::thread::sleep(Duration::from_millis(delay));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Access {
    Replace,
    KeepDirectory,
}

/// A directory which stays in both versions can keep its identity while we
/// replace its contents. The same exception never applies to a file.
#[cfg(windows)]
pub(crate) fn inspect(
    path: &Path,
    can_keep_dir: bool,
    retries: &mut RetryBudget,
) -> Result<Access, String> {
    windows::inspect(path, can_keep_dir, retries)
}

#[cfg(not(windows))]
pub(crate) fn inspect(
    _path: &Path,
    _can_keep_dir: bool,
    _retries: &mut RetryBudget,
) -> Result<Access, String> {
    Ok(Access::Replace)
}

#[cfg(any(windows, test))]
fn process_label(application: &str, service: &str, pid: u32) -> String {
    let clean = |value: &str| value.split_whitespace().collect::<Vec<_>>().join(" ");
    let application = clean(application);
    let service = clean(service);
    match (application.is_empty(), service.is_empty()) {
        (false, true) => format!("{application} (PID {pid})"),
        (false, false) => format!("{application} (служба {service}, PID {pid})"),
        (true, false) => format!("Служба {service} (PID {pid})"),
        (true, true) => format!("Процесс с неизвестным именем (PID {pid})"),
    }
}

#[cfg(any(windows, test))]
fn replacement_error(path: &Path, code: u32, system_error: &str, diagnosis: &str) -> String {
    let advice = match code {
        32 | 33 => {
            "Сохраните работу, закройте СБК Инструменты и LibreOffice. Закройте окна Проводника с файлами этой папки и повторите установку."
        }
        5 => "Проверьте права на изменение этой папки или выберите другую папку с правами записи.",
        _ => "Устраните причину ошибки и повторите установку.",
    };
    let display = path.display().to_string();
    let display = if let Some(unc) = display.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        display.strip_prefix(r"\\?\").unwrap_or(&display).to_owned()
    };
    format!(
        "Не удалось обновить компонент программы.\n{display}\nОшибка Windows {code}: {system_error}\n{advice}\n{diagnosis}\nУстановщик не завершает процессы автоматически."
    )
}

#[cfg(windows)]
mod windows {
    use super::{Access, RetryBudget, process_label, replacement_error};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INVALID_NAME, ERROR_MORE_DATA, ERROR_SUCCESS, GetLastError,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::RestartManager::{
        CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RmEndSession, RmGetList, RmRegisterResources,
        RmStartSession,
    };

    pub(super) fn inspect(
        path: &Path,
        can_keep_dir: bool,
        retries: &mut RetryBudget,
    ) -> Result<Access, String> {
        // Canonical paths support long Windows paths and satisfy Restart
        // Manager's full-path requirement. Preserve the original in the UI.
        let probe_path = std::fs::canonicalize(path)
            .or_else(|_| std::path::absolute(path))
            .unwrap_or_else(|_| path.to_path_buf());
        let mut wide: Vec<u16> = probe_path.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err(replacement_error(
                path,
                ERROR_INVALID_NAME,
                "Путь содержит недопустимый нулевой символ.",
                "Определение использующего путь процесса не выполнялось.",
            ));
        }
        wide.push(0);

        // DELETE is only the requested access right. OPEN_EXISTING and the
        // absence of DELETE_ON_CLOSE leave all files and directories untouched.
        let probe = || {
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    DELETE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS,
                    null_mut(),
                )
            };
            if handle != INVALID_HANDLE_VALUE {
                unsafe { CloseHandle(handle) };
                return Ok(Access::Replace);
            }
            // Capture before querying metadata or running diagnostics.
            let code = unsafe { GetLastError() };
            if can_keep_dir && matches!(code, 32 | 33) {
                return Ok(Access::KeepDirectory);
            }
            Err(std::io::Error::from_raw_os_error(code as i32))
        };
        let error = match retries.run(probe) {
            Ok(access) => return Ok(access),
            Err(error) => error,
        };
        let code = error.raw_os_error().unwrap() as u32;
        let system_error = error.to_string();
        let diagnosis = match std::fs::metadata(&probe_path) {
            Ok(metadata) if metadata.is_file() => diagnose_file(&wide),
            Ok(metadata) if metadata.is_dir() => {
                "Эту папку необходимо заменить целиком. Windows не указала, какая программа её использует.".to_owned()
            }
            _ => "Процесс, использующий путь, определить не удалось: тип объекта недоступен.".to_owned(),
        };
        Err(replacement_error(path, code, &system_error, &diagnosis))
    }

    // Only the session's diagnostic bookkeeping is changed. In particular,
    // RmShutdown/RmRestart and any process-termination API are never called.
    struct RestartSession(u32);

    impl Drop for RestartSession {
        fn drop(&mut self) {
            unsafe { RmEndSession(self.0) };
        }
    }

    fn diagnostic_failure(operation: &str, code: u32) -> String {
        format!(
            "Процесс, использующий файл, определить не удалось: {operation}, ошибка Windows {code}: {}.",
            std::io::Error::from_raw_os_error(code as i32)
        )
    }

    fn from_wide(value: &[u16]) -> String {
        let end = value
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(value.len());
        String::from_utf16_lossy(&value[..end])
    }

    fn diagnose_file(wide_path: &[u16]) -> String {
        let mut session_handle = 0;
        let mut session_key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
        let result = unsafe { RmStartSession(&mut session_handle, 0, session_key.as_mut_ptr()) };
        if result != ERROR_SUCCESS {
            return diagnostic_failure("RmStartSession", result);
        }
        let session = RestartSession(session_handle);
        let files = [wide_path.as_ptr()];
        let result =
            unsafe { RmRegisterResources(session.0, 1, files.as_ptr(), 0, null(), 0, null()) };
        if result != ERROR_SUCCESS {
            return diagnostic_failure("RmRegisterResources", result);
        }

        let mut entries = Vec::<RM_PROCESS_INFO>::new();
        // The process list can grow between calls. Bound both retries and
        // memory usage; a failed diagnostic never turns the preflight into OK.
        for _ in 0..4 {
            let mut needed = 0;
            let mut count = entries.len() as u32;
            let mut reboot_reasons = 0;
            let buffer = if entries.is_empty() {
                null_mut()
            } else {
                entries.as_mut_ptr()
            };
            let result = unsafe {
                RmGetList(
                    session.0,
                    &mut needed,
                    &mut count,
                    buffer,
                    &mut reboot_reasons,
                )
            };
            if result == ERROR_MORE_DATA {
                if needed == 0 || needed > 4096 {
                    return "Процесс, использующий файл, определить не удалось: Restart Manager вернул неподдерживаемый размер списка.".to_owned();
                }
                entries.resize(needed as usize, RM_PROCESS_INFO::default());
                continue;
            }
            if result != ERROR_SUCCESS {
                return diagnostic_failure("RmGetList", result);
            }
            if count as usize > entries.len() {
                return "Процесс, использующий файл, определить не удалось: Restart Manager вернул неполный список.".to_owned();
            }
            let mut labels: Vec<String> = entries[..count as usize]
                .iter()
                .map(|entry| {
                    process_label(
                        &from_wide(&entry.strAppName),
                        &from_wide(&entry.strServiceShortName),
                        entry.Process.dwProcessId,
                    )
                })
                .collect();
            labels.sort();
            labels.dedup();
            if labels.is_empty() {
                return "Windows не указала, какая программа использует файл.".to_owned();
            }
            let omitted = labels.len().saturating_sub(16);
            labels.truncate(16);
            let mut description = format!(
                "Windows сообщает, что файл используют: {}.",
                labels.join("; ")
            );
            if omitted > 0 {
                description.push_str(&format!(" Ещё процессов: {omitted}."));
            }
            return description;
        }
        "Процесс, использующий файл, определить не удалось: список процессов изменился во время проверки. Повторите установку.".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_locks_retry_without_masking_permissions_or_exceeding_budget() {
        let mut retries = RetryBudget { remaining_ms: 100 };
        let mut attempts = 0;
        retries
            .run(|| {
                attempts += 1;
                if attempts == 1 {
                    Err(io::Error::from_raw_os_error(32))
                } else {
                    Ok(())
                }
            })
            .unwrap();
        assert_eq!(attempts, 2);
        for (code, expected) in [(5, 1), (33, 2), (32, 1)] {
            let mut count = 0;
            let error = retries
                .run(|| {
                    count += 1;
                    Err::<(), _>(io::Error::from_raw_os_error(code))
                })
                .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(code));
            assert_eq!(count, expected);
        }
    }

    #[test]
    fn process_description_preserves_name_and_pid() {
        assert_eq!(
            process_label("СБК Инструменты", "", 42),
            "СБК Инструменты (PID 42)"
        );
        assert_eq!(
            process_label("", "BackupSvc", 77),
            "Служба BackupSvc (PID 77)"
        );
        assert_eq!(
            process_label("Indexer", "Search", 7),
            "Indexer (служба Search, PID 7)"
        );
    }

    #[test]
    fn unnamed_process_is_not_guessed() {
        assert_eq!(
            process_label("  ", "", 19),
            "Процесс с неизвестным именем (PID 19)"
        );
        assert_eq!(
            process_label("Editor\r\n Instance", "", 8),
            "Editor Instance (PID 8)"
        );
    }

    #[test]
    fn sharing_violations_show_normal_local_and_network_paths() {
        for (input, expected) in [
            (r"\\?\C:\СБК\sc.mo", r"C:\СБК\sc.mo"),
            (r"\\?\UNC\server\folder\sc.mo", r"\\server\folder\sc.mo"),
        ] {
            let message = replacement_error(Path::new(input), 32, "busy", "");
            assert_eq!(message.lines().nth(1), Some(expected));
            assert!(message.contains("LibreOffice"));
            assert!(!message.contains("права на изменение"));
        }
    }

    #[test]
    fn failure_keeps_path_code_and_uncertain_diagnosis() {
        let path = Path::new(r"C:\СБК Инструменты\scanner-runtime\worker.dll");
        let message = replacement_error(path, 32, "Sharing violation", "Владелец не определён.");
        assert!(message.contains(&path.display().to_string()));
        assert!(message.contains("Ошибка Windows 32: Sharing violation"));
        assert!(message.contains("Владелец не определён."));
        assert!(message.contains("не завершает процессы автоматически"));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_does_not_emulate_windows_locks_or_require_an_existing_path() {
        assert_eq!(
            inspect(
                Path::new("nonexistent-windows-lock-probe"),
                true,
                &mut RetryBudget::new()
            )
            .unwrap(),
            Access::Replace
        );
    }
}
