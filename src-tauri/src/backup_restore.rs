//! Directory replacement with recoverable rollback. Never delete the old copy
//! to make room for a rollback, and retain the entire stage after any failure.
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
};

const PENDING: &str = ".sbk-restore-pending";

/// A single metadata lookup on a normal share. Never treat a network or
/// permission error as evidence of a damaged database or a completed restore.
pub(crate) fn check_write_allowed(root: &Path) -> Result<(), String> {
    probe_claim(root).map(|_| ())
}

/// The independent copy is checked at session and initialization boundaries.
/// The active editor owns both locks, so ordinary writes and status polling
/// do not need a second network round trip.
pub(crate) fn check_open_allowed(root: &Path) -> Result<(), String> {
    let primary = probe_claim(root)?;
    let reserve = probe_claim(&root.join("backups"))?;
    if matches!(primary, ClaimState::Empty) || matches!(reserve, ClaimState::Empty) {
        // Older versions only left a primary directory. Its last file may have
        // been removed by hand. Do not initialize a missing mandatory database
        // in that case, but keep a complete seven-module legacy set usable.
        for module in crate::MODULES {
            if module == "commercial-proposals" {
                continue;
            }
            let database = crate::database::database_path(root, module)?;
            if !fs::metadata(database).is_ok_and(|m| m.is_file() && m.len() > 0) {
                return Err(format!(
                    "Не удалось подтвердить наличие базы раздела {module} после восстановления. Запись отключена. Проверьте подключение и страховочную копию в backups или выберите другую рабочую папку."
                ));
            }
        }
    }
    Ok(())
}

enum ClaimState {
    Absent,
    Empty,
}

fn probe_claim(root: &Path) -> Result<ClaimState, String> {
    let path = root.join(PENDING);
    let unknown = |error: std::io::Error| {
        format!(
            "Не удалось проверить состояние восстановления ({error}). Запись приостановлена. Проверьте подключение и повторите вход."
        )
    };
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(windows)]
            if !matches!(e.raw_os_error(), Some(2 | 3)) {
                return Err(unknown(e));
            }
            Ok(ClaimState::Absent)
        }
        Err(e) => Err(unknown(e)),
        Ok(meta) if meta.is_dir() => {
            // An empty directory can remain if cleanup stopped *after* our
            // operation file was removed. It must not disable a complete set.
            if fs::read_dir(&path)
                .and_then(|mut entries| entries.next().transpose())
                .map_err(unknown)?
                .is_none()
            {
                return Ok(ClaimState::Empty);
            }
            Err(format!(
                "Восстановление ещё не завершено. Запись отключена. Если операция прервалась, попросите владельца проверить данные и страховочную копию в backups. Пути есть в файле операции, если он сохранился в {}. После проверки и снятия защиты переподключитесь и войдите в режим редактора. Можно выбрать другую рабочую папку.",
                path.display()
            ))
        }
        Ok(_) => Err(unknown(std::io::Error::other(
            "неожиданный тип служебного каталога",
        ))),
    }
}

/// Publish a populated directory before moving any live data. The unique child
/// is the only file this operation may remove, even after an interrupted SMB
/// connection. Neither a stale process nor a retry may erase another journal.
struct RestoreClaim {
    directory: PathBuf,
    file: PathBuf,
    expected: Vec<u8>,
}

impl RestoreClaim {
    fn begin(root: &Path, stage: &Path, journal: &Path, backup: &str) -> Result<Self, String> {
        let name = format!("{}.json", uuid::Uuid::new_v4());
        let info = serde_json::json!({"journal":journal, "safetyBackup":backup});
        let expected = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
        Self::publish(root, stage, Path::new(&name), expected)
    }

    fn publish(root: &Path, stage: &Path, name: &Path, expected: Vec<u8>) -> Result<Self, String> {
        let directory = root.join(PENDING);
        let prepared = stage.join("claim");
        crate::atomic_write(&prepared.join(name), &expected)?;
        check_write_allowed(root)?;
        // remove_dir can remove an empty shell only, never a live claim.
        if directory.is_dir() {
            fs::remove_dir(&directory)
                .map_err(|e| format!("Не удалось подготовить защиту восстановления: {e}"))?;
        }
        let result = crate::publication::publish_no_replace(&prepared, &directory);
        let claim = Self {
            file: directory.join(name),
            directory,
            expected,
        };
        claim.confirm_publication(result)
    }

    fn confirm_publication(self, result: std::io::Result<()>) -> Result<Self, String> {
        if let Err(error) = result {
            // SMB can lose a successful reply. No live move has been attempted
            // yet. Only retire our own confirmed claim, never a competing one.
            let reason = self.finish().err().unwrap_or_default();
            return Err(format!(
                "Не удалось подтвердить защиту рабочей папки. Замена данных не начиналась. {error} {reason}"
            ));
        }
        self.check_identity()?;
        Ok(self)
    }

    fn check_identity(&self) -> Result<(), String> {
        if !fs::symlink_metadata(&self.directory).is_ok_and(|m| m.is_dir())
            || !fs::symlink_metadata(&self.file)
                .is_ok_and(|m| m.is_file() && m.len() == self.expected.len() as u64)
            || !fs::read(&self.file).is_ok_and(|bytes| bytes == self.expected)
        {
            return Err(format!(
                "Не удалось подтвердить принадлежность журнала в {}. Проверьте подключение и журнал восстановления.",
                self.directory.display()
            ));
        }
        Ok(())
    }

    fn finish(self) -> Result<(), String> {
        self.check_identity()?;
        fs::remove_file(&self.file).map_err(|e| {
            format!(
                "Не удалось снять защиту восстановления в {}: {e}",
                self.directory.display()
            )
        })?;
        let _ = fs::remove_dir(&self.directory);
        // Keep the stage and report the remaining block if the folder contains
        // another entry. In particular, never remove an unrelated journal.
        check_write_allowed(self.directory.parent().ok_or("Недоступна рабочая папка")?)
    }
}

/// Keep two independent operation records until the entire swap or rollback
/// has been confirmed. A missing root marker is not a completion signal.
struct RestoreGuards {
    primary: RestoreClaim,
    reserve: RestoreClaim,
}

impl RestoreGuards {
    fn begin(root: &Path, stage: &Path, journal: &Path, backup: &str) -> Result<Self, String> {
        let backups = root.join("backups");
        check_write_allowed(&backups)?;
        let primary = RestoreClaim::begin(root, stage, journal, backup)?;
        let name = primary.file.file_name().expect("generated UUID filename");
        let reserve = match RestoreClaim::publish(
            &backups,
            stage,
            Path::new(name),
            primary.expected.clone(),
        ) {
            Ok(claim) => claim,
            Err(error) => {
                // No replacement started. Release only this operation's root
                // record, even if a different reserve appeared concurrently.
                let details = primary.finish().err().unwrap_or_default();
                return Err(format!(
                    "Не удалось создать вторую запись защиты в backups. Замена данных не начиналась. {error} {details}"
                ));
            }
        };
        primary.check_identity()?;
        Ok(Self { primary, reserve })
    }

    fn finish(self) -> Result<(), String> {
        // Retire the root marker last, so earlier clients remain protected.
        self.primary.check_identity()?;
        let backups = self
            .reserve
            .directory
            .parent()
            .ok_or("Недоступна папка копий")?
            .to_owned();
        self.reserve.finish()?;
        self.primary.finish()?;
        check_write_allowed(&backups)
    }
}

fn rollback_move(
    from: &Path,
    to: &Path,
    rename: &mut impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // One retry is safe only with the original source still present and an
    // unoccupied destination. The actual rename also refuses replacement.
    if let Err(error) = rename(from, to) {
        if fs::symlink_metadata(from).is_ok_and(|m| m.is_dir())
            && fs::symlink_metadata(to).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return rename(from, to);
        }
        return Err(error);
    }
    Ok(())
}

pub(crate) struct RestoreStage {
    root: PathBuf,
    path: PathBuf,
    cleanup: bool,
}

#[derive(Serialize)]
struct Swap {
    staged: PathBuf,
    target: PathBuf,
    original: PathBuf,
    rejected: PathBuf,
    existed: bool,
    moved_old: bool,
    installed_new: bool,
}

impl Swap {
    // Rename acknowledgements alone cannot describe the on-disk state after
    // loss of connectivity. A null flag means that the path is inconclusive.
    fn observed(&self) -> serde_json::Value {
        let directory = |path: &Path| match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() => Some(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
            _ => None,
        };
        let target = directory(&self.target);
        let original = directory(&self.original);
        let staged = directory(&self.staged);
        let rejected = directory(&self.rejected);
        let installed = match (target, staged, rejected) {
            (Some(false), _, _) | (_, Some(true), _) | (_, _, Some(true)) => Some(false),
            (Some(true), Some(false), Some(false)) if original == Some(self.existed) => Some(true),
            _ => None,
        };
        let mut item = serde_json::json!(self);
        item["moved_old"] = serde_json::json!(original);
        item["installed_new"] = serde_json::json!(installed);
        item["observed"] = serde_json::json!({"target":target,"original":original,"staged":staged,"rejected":rejected});
        item
    }
}

impl RestoreStage {
    pub(crate) fn new(path: PathBuf, root: &Path) -> Self {
        Self {
            root: root.to_owned(),
            path,
            cleanup: true,
        }
    }

    pub(crate) fn install(
        &mut self,
        replacements: Vec<(PathBuf, PathBuf, PathBuf)>,
        safety_backup: &str,
    ) -> Result<(), String> {
        self.install_with(
            replacements,
            safety_backup,
            &mut crate::publication::publish_no_replace,
        )
    }

    fn install_with(
        &mut self,
        replacements: Vec<(PathBuf, PathBuf, PathBuf)>,
        safety_backup: &str,
        rename: &mut impl FnMut(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<(), String> {
        let mut swaps: Vec<Swap> = replacements
            .into_iter()
            .enumerate()
            .map(|(index, (staged, target, original))| {
                Ok(Swap {
                    existed: target.try_exists().map_err(|e| {
                        format!(
                            "Не удалось проверить исходный раздел {}: {e}",
                            target.display()
                        )
                    })?,
                    staged,
                    target,
                    original,
                    rejected: self.path.join(format!("not-applied-{index}")),
                    moved_old: false,
                    installed_new: false,
                })
            })
            .collect::<Result<_, String>>()?;
        // Publish the complete path map before changing the working data. It is
        // diagnostic recovery information, not an authorization mechanism.
        let journal = self.path.join("restore-recovery.json");
        let record = serde_json::json!({"status": "prepared", "safetyBackup": safety_backup, "replacements": swaps});
        crate::atomic_write(
            &journal,
            &serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?,
        )?;
        // Preserve the journal even when publication succeeded on the server
        // but the client never received its acknowledgement.
        self.cleanup = false;
        let claim = RestoreGuards::begin(&self.root, &self.path, &journal, safety_backup)
            .map_err(|e| format!("{e} Журнал восстановления: {}", journal.display()))?;
        for index in 0..swaps.len() {
            let applied = (|| {
                let swap = &mut swaps[index];
                if swap.existed {
                    rename(&swap.target, &swap.original).map_err(|e| {
                        format!(
                            "Не удалось сохранить исходный раздел {}: {e}",
                            swap.target.display()
                        )
                    })?;
                    swap.moved_old = true;
                }
                rename(&swap.staged, &swap.target).map_err(|e| {
                    format!("Не удалось применить раздел {}: {e}", swap.target.display())
                })?;
                swap.installed_new = true;
                Ok::<_, String>(())
            })();
            if let Err(error) = applied {
                let mut failures = Vec::new();
                for swap in swaps[..=index].iter_mut().rev() {
                    if swap.installed_new {
                        if let Err(e) = rollback_move(&swap.target, &swap.rejected, rename) {
                            failures.push(format!(
                                "Не удалось отложить новую версию {}: {e}",
                                swap.target.display()
                            ));
                            continue;
                        }
                        swap.installed_new = false;
                    }
                    if swap.moved_old {
                        if let Err(e) = rollback_move(&swap.original, &swap.target, rename) {
                            failures.push(format!(
                                "Не удалось вернуть оригинал {}: {e}",
                                swap.original.display()
                            ));
                        } else {
                            swap.moved_old = false;
                        }
                    }
                }
                // A failed network rename can still have moved its source.
                // Keep the guard unless the original layout is confirmed.
                let failed = &swaps[index];
                if failures.is_empty()
                    && (failed.target.try_exists().ok() != Some(failed.existed)
                        || failed.original.try_exists().ok() != Some(false))
                {
                    failures.push("Не удалось подтвердить возврат исходного раздела".into());
                }
                if failures.is_empty()
                    && let Err(reason) = claim.finish()
                {
                    failures.push(reason);
                }
                let rollback_status = if failures.is_empty() {
                    "Исходные данные возвращены".to_owned()
                } else {
                    format!("Откат не завершён: {}", failures.join("; "))
                };
                let replacements: Vec<_> = swaps.iter().map(Swap::observed).collect();
                let record = serde_json::json!({"status": "failed", "error": error, "rollback": rollback_status, "safetyBackup": safety_backup, "replacements": replacements});
                // Keep the prepared path map even if writing the failure report
                // fails; never replace the only recovery journal.
                let journal_error = crate::atomic_write(
                    &self.path.join("restore-failure.json"),
                    &serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?,
                )
                .err();
                return Err(format!(
                    "{error}. {rollback_status}. Каталог восстановления сохранён: {}. Страховочная копия: {safety_backup}.{}",
                    self.path.display(),
                    journal_error
                        .map(|e| format!(" Не удалось обновить журнал: {e}"))
                        .unwrap_or_default()
                ));
            }
        }
        claim
            .finish()
            .map_err(|e| format!("Данные заменены. {e} Журнал восстановления: {}. Страховочная копия: {safety_backup}", journal.display()))?;
        self.cleanup = true;
        Ok(())
    }
}

impl Drop for RestoreStage {
    fn drop(&mut self) {
        if self.cleanup {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, RestoreStage, Vec<(PathBuf, PathBuf, PathBuf)>) {
        let root = std::env::temp_dir().join(format!("sbk-restore-test-{}", uuid::Uuid::new_v4()));
        let stage = root.join("stage");
        fs::create_dir_all(root.join("workspace/backups")).unwrap();
        let mut replacements = Vec::new();
        for name in ["staff", "contracts"] {
            let target = root.join("workspace").join(name);
            let staged = stage.join(name);
            let original = stage.join("rollback").join(name);
            fs::create_dir_all(&target).unwrap();
            fs::create_dir_all(&staged).unwrap();
            fs::create_dir_all(original.parent().unwrap()).unwrap();
            fs::write(target.join("data"), format!("old-{name}")).unwrap();
            fs::write(staged.join("data"), format!("new-{name}")).unwrap();
            replacements.push((staged, target, original));
        }
        (
            root.clone(),
            RestoreStage::new(stage, &root.join("workspace")),
            replacements,
        )
    }

    #[test]
    fn every_forward_failure_restores_originals_and_preserves_recovery_stage() {
        for failed_at in 1..=4 {
            let (root, mut stage, replacements) = fixture();
            let mut calls = 0;
            let error = stage
                .install_with(replacements, "safety.sbkbackup", &mut |from, to| {
                    calls += 1;
                    if calls == failed_at {
                        Err(std::io::Error::other("injected forward failure"))
                    } else {
                        fs::rename(from, to)
                    }
                })
                .unwrap_err();
            assert!(error.contains("Исходные данные возвращены"));
            check_open_allowed(&root.join("workspace")).unwrap();
            drop(stage);
            for name in ["staff", "contracts"] {
                assert_eq!(
                    fs::read_to_string(root.join("workspace").join(name).join("data")).unwrap(),
                    format!("old-{name}")
                );
            }
            assert!(root.join("stage/restore-recovery.json").is_file());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn failed_reverse_rename_never_destroys_originals_or_recovery_journal() {
        for reverse_failure in 5..=7 {
            let (root, mut stage, replacements) = fixture();
            let mut calls = 0;
            let error = stage
                .install_with(replacements, "safety.sbkbackup", &mut |from, to| {
                    calls += 1;
                    if calls == 4 || calls == reverse_failure || calls == reverse_failure + 1 {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "injected rename failure",
                        ))
                    } else {
                        fs::rename(from, to)
                    }
                })
                .unwrap_err();
            assert!(error.contains("Откат не завершён"));
            assert!(check_write_allowed(&root.join("workspace")).is_err());
            let failed: serde_json::Value =
                serde_json::from_slice(&fs::read(root.join("stage/restore-failure.json")).unwrap())
                    .unwrap();
            assert_eq!(failed["status"], "failed");
            assert_eq!(failed["safetyBackup"], "safety.sbkbackup");
            assert_eq!(failed["replacements"].as_array().unwrap().len(), 2);
            drop(stage);
            for name in ["staff", "contracts"] {
                let expected = format!("old-{name}");
                let live = fs::read_to_string(root.join("workspace").join(name).join("data")).ok();
                let old =
                    fs::read_to_string(root.join("stage/rollback").join(name).join("data")).ok();
                assert!(live.as_deref() == Some(&expected) || old.as_deref() == Some(&expected));
            }
            assert!(root.join("stage/restore-recovery.json").is_file());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn transient_rollback_error_retries_once_and_restores_the_originals() {
        for failed_at in 5..=7 {
            let (root, mut stage, replacements) = fixture();
            let mut calls = 0;
            let error = stage
                .install_with(replacements, "safety.sbkbackup", &mut |from, to| {
                    calls += 1;
                    if calls == 4 || calls == failed_at {
                        return Err(std::io::Error::other("temporary denial"));
                    }
                    crate::publication::publish_no_replace(from, to)
                })
                .unwrap_err();
            assert_eq!(calls, 8);
            assert!(error.contains("Исходные данные возвращены"));
            drop(stage);
            let live = root.join("workspace");
            check_write_allowed(&live).unwrap();
            for name in ["staff", "contracts"] {
                assert_eq!(
                    fs::read_to_string(live.join(name).join("data")).unwrap(),
                    format!("old-{name}")
                );
            }
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn conflicting_directory_is_never_overwritten_during_rollback() {
        let (root, mut stage, replacements) = fixture();
        let mut calls = 0;
        stage
            .install_with(replacements, "safety.sbkbackup", &mut |from, to| {
                calls += 1;
                if calls == 4 {
                    fs::create_dir(to)?;
                    fs::write(to.join("external"), b"keep")?;
                    return Err(std::io::Error::other("conflict"));
                }
                crate::publication::publish_no_replace(from, to)
            })
            .unwrap_err();
        drop(stage);
        assert!(check_write_allowed(&root.join("workspace")).is_err());
        assert_eq!(
            fs::read(root.join("workspace/contracts/external")).unwrap(),
            b"keep"
        );
        assert_eq!(
            fs::read(root.join("stage/rollback/contracts/data")).unwrap(),
            b"old-contracts"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_stale_operation_cannot_clear_a_different_recovery_claim() {
        let (root, stage, _) = fixture();
        let workspace = root.join("workspace");
        let first = RestoreClaim::begin(
            &workspace,
            &stage.path,
            &stage.path.join("journal"),
            "backup",
        )
        .unwrap();
        let pending = workspace.join(PENDING);
        fs::rename(&pending, root.join("saved")).unwrap();
        fs::create_dir(&pending).unwrap();
        let other = pending.join("other.json");
        fs::write(&other, b"other").unwrap();
        assert!(first.finish().is_err());
        assert!(
            RestoreClaim::begin(
                &workspace,
                &stage.path,
                &stage.path.join("journal"),
                "backup"
            )
            .is_err()
        );
        assert_eq!(fs::read(&other).unwrap(), b"other");
        assert!(check_write_allowed(&workspace).is_err());
        drop(stage);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn lost_publish_reply_retires_only_the_original_unmodified_claim() {
        for replaced in [false, true] {
            let (root, stage, _) = fixture();
            let workspace = root.join("workspace");
            let journal = stage.path.join("restore-recovery.json");
            let claim = RestoreClaim::begin(&workspace, &stage.path, &journal, "backup").unwrap();
            let identity = claim.file.clone();
            if replaced {
                fs::write(&identity, b"other journal").unwrap();
            }
            assert!(
                claim
                    .confirm_publication(Err(std::io::Error::other("lost reply")))
                    .is_err()
            );
            if replaced {
                assert_eq!(fs::read(identity).unwrap(), b"other journal");
                assert!(check_write_allowed(&workspace).is_err());
            } else {
                check_write_allowed(&workspace).unwrap();
            }
            drop(stage);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn unrelated_metadata_keeps_the_journal_and_never_reports_hidden_success() {
        let (root, mut stage, replacements) = fixture();
        let other = root.join("workspace").join(PENDING).join(".DS_Store");
        let reason = stage
            .install_with(replacements, "backup", &mut |from, to| {
                if !other.exists() {
                    fs::write(&other, b"keep")?;
                }
                crate::publication::publish_no_replace(from, to)
            })
            .unwrap_err();
        drop(stage);
        assert!(reason.contains("Данные заменены"));
        assert!(root.join("stage/restore-recovery.json").is_file());
        assert_eq!(fs::read(other).unwrap(), b"keep");
        assert!(check_write_allowed(&root.join("workspace")).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_move_report_describes_the_actual_paths_after_a_lost_reply() {
        for lost in [1, 2] {
            let (root, mut stage, replacements) = fixture();
            let mut count = 0;
            stage
                .install_with(replacements, "backup", &mut |from, to| {
                    count += 1;
                    crate::publication::publish_no_replace(from, to)?;
                    if count == lost {
                        return Err(std::io::Error::other("lost reply"));
                    }
                    Ok(())
                })
                .unwrap_err();
            drop(stage);
            let report: serde_json::Value =
                serde_json::from_slice(&fs::read(root.join("stage/restore-failure.json")).unwrap())
                    .unwrap();
            let first = &report["replacements"][0];
            assert_eq!(first["moved_old"], true);
            assert_eq!(first["installed_new"], lost == 2);
            assert_eq!(first["observed"]["target"], lost == 2);
            assert!(check_write_allowed(&root.join("workspace")).is_err());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn lost_primary_before_restart_does_not_authorize_an_incomplete_restore() {
        for module in ["staff", "commercial-proposals"] {
            let (root, editor) = crate::backup_regression_tests::fixture("reserve-guard");
            crate::backup_regression_tests::linked_example(&root);
            let safety = crate::create_backup_impl(&editor, None).unwrap();
            let target = root.join(module);
            let stage_path = root.with_extension("restore");
            let mut stage = RestoreStage::new(stage_path.clone(), &root);
            let original = stage_path.join("rollback").join(module);
            let staged = stage_path.join(module);
            fs::create_dir_all(&staged).unwrap();
            fs::create_dir_all(original.parent().unwrap()).unwrap();
            let old = fs::read(target.join("data.sqlite3")).unwrap();
            let mut calls = 0;
            let error = stage
                .install_with(
                    vec![(staged, target.clone(), original.clone())],
                    &safety.path,
                    &mut |from, to| {
                        calls += 1;
                        if calls == 1 {
                            return crate::publication::publish_no_replace(from, to);
                        }
                        Err(std::io::Error::other("move and rollback blocked"))
                    },
                )
                .unwrap_err();
            assert!(error.contains("Откат не завершён"));
            assert_eq!(calls, 4);
            drop(stage);
            let primary = root.join(PENDING);
            let file = fs::read_dir(&primary)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name();
            let reserve = root.join("backups").join(PENDING).join(&file);
            let bytes = fs::read(&reserve).unwrap();
            assert_eq!(bytes, fs::read(primary.join(file)).unwrap());
            let data: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(data["safetyBackup"], safety.path);
            assert!(Path::new(data["journal"].as_str().unwrap()).is_file());
            // Simulate external removal of the entire primary directory. No
            // other process has seen either record yet.
            fs::remove_dir_all(primary).unwrap();
            editor.recheck_after_failed_restore();
            assert!(!editor.is_editor());
            drop(editor);
            let viewer = crate::workspace::open_workspace_at(root.clone(), false, true).unwrap();
            assert!(viewer.recovery_view && !viewer.can_write());
            assert!(viewer.access_message().contains("backups"));
            assert!(crate::switch_workspace_mode_inner(&viewer, true, "").is_err());
            assert!(crate::reconnect_workspace_read_only(&viewer).is_err());
            assert!(crate::initialize_module(&root, module).is_err());
            assert!(crate::workspace::prepare_workspace_location(&root).is_err());
            assert!(crate::workspace::ensure_workspace(&root).is_err());
            assert!(!target.exists());
            assert_eq!(fs::read(original.join("data.sqlite3")).unwrap(), old);
            assert_eq!(
                crate::verify_archive(viewer.runtime_root(), Path::new(&safety.path))
                    .unwrap()
                    .missing_links,
                0
            );
            fs::rename(original, &target).unwrap();
            // Merely returning one directory cannot prove a consistent set.
            assert!(crate::switch_workspace_mode_inner(&viewer, true, "").is_err());
            assert_eq!(fs::read(reserve).unwrap(), bytes);
            drop(viewer);
            fs::remove_dir_all(stage_path).unwrap();
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn missing_backup_parent_aborts_before_swap_and_retires_own_primary() {
        let (root, mut stage, replacements) = fixture();
        let workspace = root.join("workspace");
        fs::remove_dir(workspace.join("backups")).unwrap();
        let reason = stage
            .install_with(replacements, "backup", &mut |_, _| {
                panic!("unexpected move")
            })
            .unwrap_err();
        assert!(reason.contains("Замена данных не начиналась"));
        assert!(!workspace.join(PENDING).exists());
        check_open_allowed(&workspace).unwrap();
        drop(stage);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reserve_replacement_never_reports_success_or_retires_another_operation() {
        let (root, mut stage, replacements) = fixture();
        let workspace = root.join("workspace");
        let reserve = workspace.join("backups").join(PENDING);
        let reason = stage
            .install_with(replacements, "backup", &mut |from, to| {
                let other = fs::read_dir(&reserve)?.next().unwrap()?.path();
                fs::write(other, b"other journal")?;
                crate::publication::publish_no_replace(from, to)
            })
            .unwrap_err();
        assert!(reason.contains("Данные заменены"));
        drop(stage);
        assert!(workspace.join(PENDING).is_dir());
        assert!(root.join("stage/restore-recovery.json").is_file());
        let other = fs::read_dir(reserve)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(fs::read(other).unwrap(), b"other journal");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn success_cleans_only_finished_stage() {
        let (root, mut stage, replacements) = fixture();
        stage.install(replacements, "safety.sbkbackup").unwrap();
        drop(stage);
        assert!(!root.join("stage").exists());
        assert!(!root.join("workspace").join(PENDING).exists());
        assert!(!root.join("workspace/backups").join(PENDING).exists());
        for name in ["staff", "contracts"] {
            assert_eq!(
                fs::read_to_string(root.join("workspace").join(name).join("data")).unwrap(),
                format!("new-{name}")
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}
