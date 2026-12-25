//! One short-lived, single-use preview process, never a document server.
//! No selected path or workspace data is supplied until scanner_run admits a job.
use super::{
    configure_scanner_process_group, network_diagnostics, scanner_runtime_root,
    scanner_worker_command, verify_packaged_runtime,
};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

struct Preview {
    worker: PathBuf,
    runtime: PathBuf,
    child: Child,
}

// Opening the scanner extends a dashboard standby or replaces an expired
// one. Old timers, React remounts and late verification cannot start another
// process after the foreground preview (or app shutdown) has won the race.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Phase {
    Cold,
    Dashboard,
    Scanner,
    Finished,
}

struct Slot<T> {
    phase: Phase,
    preview: Option<T>,
}

impl<T> Slot<T> {
    const fn new() -> Self {
        Self {
            phase: Phase::Cold,
            preview: None,
        }
    }

    fn prepare(&mut self, phase: Phase, launch: impl FnOnce() -> Option<T>) -> bool {
        if self.phase >= phase {
            return false;
        }
        self.phase = phase;
        if self.preview.is_none() {
            self.preview = launch();
        }
        self.preview.is_some()
    }

    fn expire(&mut self, phase: Phase) -> Option<T> {
        if self.phase != phase {
            return None;
        }
        self.preview.take()
    }

    fn take(&mut self) -> Option<T> {
        self.phase = Phase::Finished;
        self.preview.take()
    }
}

static SLOT: Mutex<Slot<Preview>> = Mutex::new(Slot::new());
const LIFETIME: Duration = Duration::from_secs(120);

fn spawn(mut command: Command, runtime: PathBuf) -> Option<Preview> {
    let worker = PathBuf::from(command.get_program());
    configure_scanner_process_group(&mut command);
    let child = command
        .current_dir(&runtime)
        .env("SCANDOCUMENT_RESOURCE_ROOT", &runtime)
        .args(["preview", "--standby"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    Some(Preview {
        worker,
        runtime,
        child,
    })
}

fn retire(mut child: Child) {
    // EOF means cancellation, including when the app exits. Let the one-file
    // launcher remove its private extraction instead of killing its wrapper.
    drop(child.stdin.take());
    tauri::async_runtime::spawn_blocking(move || {
        let _ = child.wait_with_output();
    });
}

pub(super) fn stop() {
    if let Some(preview) = SLOT.lock().ok().and_then(|mut slot| slot.take()) {
        retire(preview.child);
    }
}

#[tauri::command]
pub(super) async fn scanner_prepare_preview(app: tauri::AppHandle, background: bool) {
    let phase = if background {
        Phase::Dashboard
    } else {
        Phase::Scanner
    };
    let _ = tauri::async_runtime::spawn_blocking(move || {
        // Returning to the dashboard or reopening the tool must not even
        // probe the installation again after the slot was consumed.
        if !SLOT.lock().is_ok_and(|slot| slot.phase < phase) {
            return;
        }
        let Ok((command, true)) = scanner_worker_command() else {
            return;
        };
        let Some(runtime) = scanner_runtime_root(&app) else {
            return;
        };
        let Ok(program) = verify_packaged_runtime(Path::new(command.get_program()), &runtime)
        else {
            return;
        };
        let command = Command::new(program);
        let Ok(mut slot) = SLOT.lock() else { return };
        if network_diagnostics::gate().connected()
            && slot.prepare(phase, || spawn(command, runtime))
        {
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(LIFETIME).await;
                if let Some(preview) = SLOT.lock().ok().and_then(|mut slot| slot.expire(phase)) {
                    retire(preview.child);
                }
            });
        }
    })
    .await;
}

impl Preview {
    fn assign(mut self, worker: &Path, runtime: &Path, config: &Path) -> Result<Child, Child> {
        // Only the path of a backend-owned job file goes down the pipe. Keep
        // the message bounded even if the worker has not finished starting.
        let path = config.to_str().filter(|s| s.len() <= 4096);
        if config.is_absolute()
            && worker == self.worker
            && runtime == self.runtime
            && matches!(self.child.try_wait(), Ok(None))
            && let Some(path) = path
            && let Some(mut stdin) = self.child.stdin.take()
            && stdin.write_all(path.as_bytes()).is_ok()
        {
            return Ok(self.child);
        }
        Err(self.child)
    }
}

pub(super) fn acquire(worker: &Path, runtime: &Path, config: &Path) -> Option<Child> {
    let preview = SLOT.lock().ok()?.take()?;
    match preview.assign(worker, runtime, config) {
        Ok(child) => Some(child),
        Err(child) => {
            retire(child);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn immediate_preview_prevents_a_late_warm_start() {
        let mut slot = Slot::<u8>::new();
        assert!(slot.take().is_none());
        assert!(!slot.prepare(Phase::Dashboard, || panic!("late dashboard")));
        assert!(!slot.prepare(Phase::Scanner, || panic!("late scanner")));
    }

    #[test]
    fn opening_the_scanner_extends_an_existing_timer_without_a_duplicate_worker() {
        let mut slot = Slot::new();
        assert!(slot.prepare(Phase::Dashboard, || Some(1)));
        assert!(slot.prepare(Phase::Scanner, || panic!("duplicate")));
        assert!(!slot.prepare(Phase::Scanner, || panic!("replayed effect")));
        assert!(slot.expire(Phase::Dashboard).is_none());
        assert_eq!(slot.take(), Some(1));
        assert!(slot.expire(Phase::Scanner).is_none());
    }

    #[test]
    fn late_entry_can_retry_expired_dashboard_once_but_never_loops() {
        let mut slot = Slot::new();
        assert!(slot.prepare(Phase::Dashboard, || Some(1)));
        assert_eq!(slot.expire(Phase::Dashboard), Some(1));
        assert!(!slot.prepare(Phase::Dashboard, || panic!("remount")));
        assert!(slot.prepare(Phase::Scanner, || Some(2)));
        assert_eq!(slot.expire(Phase::Scanner), Some(2));
        assert!(!slot.prepare(Phase::Scanner, || panic!("timeout loop")));
        assert!(slot.take().is_none());
    }

    #[test]
    fn only_a_failed_start_before_acceptance_may_retry() {
        const EVENTS: &str = "SBK_TEST_STANDBY_EVENTS";
        if let Ok(events) = std::env::var(EVENTS) {
            println!("\n{events}");
            std::process::exit(1);
        }
        let mut guard = crate::ScannerJobGuard {
            jobs: Default::default(),
            job_id: "standby-test".to_string(),
            config_path: std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()),
            preview_outputs: Vec::new(),
            keep_outputs: false,
        };
        let mut run = |events: &str, standby| {
            let child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "scanner_warmup::tests::only_a_failed_start_before_acceptance_may_retry",
                    "--nocapture",
                ])
                .env(EVENTS, events)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            crate::receive_scanner_job(
                child,
                "preview",
                &std::sync::atomic::AtomicBool::new(false),
                None,
                &mut guard,
                standby,
                |_| {},
            )
        };
        assert_eq!(run("", true).unwrap(), None);
        assert_eq!(run(r#"{"type":"previewReady"}"#, true).unwrap(), None);
        assert!(run("", false).is_err());
        assert!(run(r#"{"type":"previewAccepted"}"#, true).is_err());
        assert_eq!(
            run(
                r#"{"type":"previewAccepted"}
{"type":"error","message":"PDF повреждён"}"#,
                true
            )
            .unwrap_err(),
            "PDF повреждён"
        );
    }

    #[cfg(unix)]
    fn waiting() -> Preview {
        let child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        Preview {
            worker: "/app/worker".into(),
            runtime: "/app/runtime".into(),
            child,
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_one_request_receives_the_standby_and_its_utf8_config_path() {
        let mut slot = Slot::new();
        assert!(slot.prepare(Phase::Scanner, || Some(waiting())));
        let standby = slot.take().unwrap();
        assert!(slot.take().is_none());
        let path = Path::new("/local/предпросмотр с пробелами.json");
        let child = standby
            .assign(Path::new("/app/worker"), Path::new("/app/runtime"), path)
            .unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, path.as_os_str().as_encoded_bytes());
    }

    #[cfg(unix)]
    #[test]
    fn different_runtime_never_receives_the_job() {
        let child = waiting()
            .assign(
                Path::new("/app/worker"),
                Path::new("/other"),
                Path::new("/config"),
            )
            .unwrap_err();
        let output = child.wait_with_output().unwrap();
        assert!(output.stdout.is_empty());
    }
}
