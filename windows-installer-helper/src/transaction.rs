use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    INSTALL_MARKER, assistant, diagnostic, locks, unpack, verify_existing_install, verify_payload,
};

// Only application-owned roots may enter the transaction. In particular, neither
// the installation directory itself nor ProductData is renamed or removed.
pub(crate) const PAYLOAD_ROOTS: &[&str] = &[
    "SBK-Tools-Fast.exe",
    "sbk-scanner-worker.exe",
    "scanner-runtime",
    "webview2-runtime",
    "LICENSE",
    "THIRD_PARTY_LICENSES.md",
];
const PENDING_MARKER: &str = ".sbk-tools-fast-update-pending";

fn normalize_destination(destination: &Path) -> Result<PathBuf, String> {
    let absolute = if destination.is_absolute() {
        destination.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| format!("Не удалось определить текущую папку: {error}"))?
            .join(destination)
    };
    let name = absolute
        .file_name()
        .ok_or("Нельзя устанавливать программу в корень диска")?;
    let parent = absolute
        .parent()
        .ok_or("Не указана родительская папка установки")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Не удалось создать папку {}: {error}", parent.display()))?;
    let parent = fs::canonicalize(parent)
        .map_err(|error| format!("Не удалось открыть папку {}: {error}", parent.display()))?;
    let destination = parent.join(name);
    reject_link(&destination)?;
    if destination.exists() {
        fs::canonicalize(&destination).map_err(|error| {
            format!(
                "Не удалось определить папку установки {}: {error}",
                destination.display()
            )
        })
    } else {
        Ok(destination)
    }
}

fn acquire_install_lock(destination: &Path) -> Result<File, String> {
    // Persistent file + OS lock: do not unlink it on release, which could allow
    // two waiters to lock different inodes. The OS releases the lock on a crash.
    let key = destination.to_string_lossy().to_lowercase();
    let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    let path = destination
        .parent()
        .unwrap()
        .join(format!(".sbk-tools-fast-installer-lock-{hash}"));
    reject_link(&path)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|error| {
            format!(
                "Не удалось зарезервировать обновление {}: {error}",
                destination.display()
            )
        })?;
    file.try_lock().map_err(|error| format!("Другой установщик уже работает с папкой {} или блокировка недоступна: {error}. Дождитесь его завершения и повторите.", destination.display()))?;
    Ok(file)
}

pub(super) fn reject_link(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            #[cfg(windows)]
            let reparse = {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let reparse = false;
            if metadata.file_type().is_symlink() || reparse {
                return Err(format!(
                    "Обновление остановлено: компонент {} является ссылкой или точкой перенаправления. База и внешние файлы не изменялись.",
                    path.display()
                ));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Не удалось проверить {}: {error}", path.display())),
    }
}

fn verify_replaceable_tree(
    path: &Path,
    inspect: &mut impl FnMut(&Path, bool) -> Result<(), String>,
) -> Result<(), String> {
    reject_link(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Не удалось проверить {}: {error}", path.display())),
    };
    // Check descendants as well: renaming a directory can fail because of a
    // loaded DLL or open child file. Report that exact path before unpacking.
    if metadata.is_dir() {
        let entries = fs::read_dir(path)
            .map_err(|error| format!("Не удалось прочитать {}: {error}", path.display()))?;
        for entry in entries {
            let entry = entry
                .map_err(|error| format!("Не удалось прочитать {}: {error}", path.display()))?;
            verify_replaceable_tree(&entry.path(), inspect)?;
        }
    } else if !metadata.is_file() {
        return Err(format!(
            "Неподдерживаемый компонент программы: {}",
            path.display()
        ));
    }
    inspect(path, metadata.is_dir())
}

type StableDirs = BTreeSet<PathBuf>;

fn check_destination(
    destination: &Path,
    staging: Option<&Path>,
    retries: &mut locks::RetryBudget,
) -> Result<StableDirs, String> {
    reject_link(destination)?;
    let pending = destination.join(PENDING_MARKER);
    reject_link(&pending)?;
    if pending.exists() {
        return Err(format!(
            "Предыдущее обновление не завершено. Не запускайте программу и не удаляйте служебные папки. Файлы для восстановления указаны в {}. ProductData остаётся на месте.",
            pending.display()
        ));
    }
    verify_existing_install(destination)?;
    let mut stable = StableDirs::new();
    let mut inspect = |path: &Path, is_dir: bool| {
        // Preflight rejects locked files immediately. Directory handles are
        // relevant only when planning the final swap, once both trees exist.
        if is_dir && staging.is_none() {
            return Ok(());
        }
        let relative = path.strip_prefix(destination).map_err(|e| e.to_string())?;
        let runtime_dir = is_dir
            && (relative.starts_with("scanner-runtime")
                || relative.starts_with("webview2-runtime"));
        if locks::inspect(path, runtime_dir, retries)? == locks::Access::KeepDirectory {
            if !staging.is_some_and(|root| root.join(relative).is_dir()) {
                // Removed directories and directory-to-file transitions still
                // require exclusive replace access, even if the contents match.
                locks::inspect(path, false, retries)?;
                return Ok(());
            }
            diagnostic(&format!(
                "Keeping busy runtime directory in place: {}",
                path.display()
            ));
            keep_branch(&mut stable, relative);
        }
        Ok(())
    };
    for name in PAYLOAD_ROOTS.iter().copied().chain([INSTALL_MARKER]) {
        verify_replaceable_tree(&destination.join(name), &mut inspect)?;
    }
    for component in assistant::COMPONENTS {
        if component.owned(destination)? {
            verify_replaceable_tree(&destination.join(component.directory), &mut inspect)?;
        } else if let Some(incoming) = staging
            && component.present(incoming)?
            && component.present(destination)?
        {
            return Err(format!(
                "Папка {} уже существует и не принадлежит этой установке СБК. Сохраните её в другом месте и повторите обновление.",
                component.directory
            ));
        }
    }
    // NSIS writes these after the payload transaction. Do not defer a known
    // lock on them until the new application files have already been installed.
    verify_replaceable_tree(&destination.join("uninstall.exe"), &mut inspect)?;
    reject_link(&destination.join("licenses"))?;
    verify_replaceable_tree(&destination.join("licenses/NSIS-COPYING"), &mut inspect)?;
    Ok(stable)
}

pub(crate) fn preflight(destination: &Path) -> Result<(), String> {
    let destination = normalize_destination(destination)?;
    let _lock = acquire_install_lock(&destination)?;
    diagnostic(&format!(
        "Preflight (stable directory): {}",
        destination.display()
    ));
    check_destination(&destination, None, &mut locks::RetryBudget::new()).map(|_| ())
}

fn cleanup(path: &Path) {
    if let Err(error) = fs::remove_dir_all(path) {
        diagnostic(&format!(
            "Cleanup left recoverable directory {}: {error}",
            path.display()
        ));
    }
}

fn rename_with_retry(
    from: &Path,
    to: &Path,
    retries: &mut locks::RetryBudget,
) -> Result<(), String> {
    retries.run(|| fs::rename(from, to)).map_err(|error| {
        format!(
            "Не удалось переместить компонент {} в {}: {error}",
            from.display(),
            to.display()
        )
    })
}

fn keep_branch(stable: &mut StableDirs, relative: &Path) {
    for parent in relative
        .ancestors()
        .take_while(|p| !p.as_os_str().is_empty())
    {
        stable.insert(parent.to_owned());
    }
}

// Split only the branches that lead to an occupied directory. All other
// subtrees are still moved as a unit. Plan old and new names independently
// to cover files added or retired in this version, including empty folders.
fn components(root: &Path, stable: &StableDirs) -> Result<Vec<PathBuf>, String> {
    let mut pending: Vec<PathBuf> = PAYLOAD_ROOTS
        .iter()
        .copied()
        .chain([INSTALL_MARKER])
        .map(PathBuf::from)
        .rev()
        .collect();
    let mut parts = Vec::new();
    let mut kept = 0;
    while let Some(relative) = pending.pop() {
        let path = root.join(&relative);
        reject_link(&path)?;
        if !stable.contains(&relative) {
            parts.push(relative);
            continue;
        }
        kept += 1;
        let entries = fs::read_dir(&path)
            .map_err(|e| format!("Не удалось прочитать {}: {e}", path.display()))?;
        for entry in entries {
            let name = entry
                .map_err(|e| format!("Не удалось прочитать {}: {e}", path.display()))?
                .file_name();
            pending.push(relative.join(name));
        }
    }
    if kept != stable.len() {
        return Err(
            "Состав папок программы изменился во время проверки. Повторите установку.".to_string(),
        );
    }
    // The pinned 3.1.1 installer-repair payload predates the assistant. Plan
    // each tree separately so adding or retiring the folder is reversible.
    for component in assistant::COMPONENTS {
        if component.owned(root)? {
            parts.push(PathBuf::from(component.directory));
        }
    }
    Ok(parts)
}

fn replace_roots(
    staging: &Path,
    destination: &Path,
    backup: &Path,
    stable: &StableDirs,
    rename: &mut impl FnMut(&Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let mut backed_up = Vec::new();
    let mut installed = Vec::new();
    let operation: Result<(), String> = (|| {
        let previous = components(destination, stable)?;
        let incoming = components(staging, stable)?;
        for dir in stable {
            fs::create_dir(backup.join(dir)).map_err(|error| {
                format!(
                    "Не удалось создать резервную папку {}: {error}",
                    backup.join(dir).display()
                )
            })?;
        }
        // Remove the old entry point first; never expose a new executable with
        // an old runtime. On rollback the old executable is restored last.
        for name in previous {
            let from = destination.join(&name);
            if from
                .try_exists()
                .map_err(|error| format!("Не удалось проверить {}: {error}", from.display()))?
            {
                rename(&from, &backup.join(&name))?;
                backed_up.push(name);
            }
        }
        let mut incoming = incoming.into_iter();
        let entry_point = incoming.next().expect("fixed entry point");
        for name in incoming.chain([entry_point]) {
            if destination
                .join(&name)
                .try_exists()
                .map_err(|e| e.to_string())?
            {
                return Err(format!(
                    "Во время обновления появился файл {}. Он не был заменён.",
                    destination.join(&name).display()
                ));
            }
            rename(&staging.join(&name), &destination.join(&name))?;
            installed.push(name);
        }
        Ok(())
    })();
    if let Err(error) = operation {
        let mut rollback_errors = Vec::new();
        for name in installed.iter().rev() {
            if let Err(rollback) = rename(&destination.join(name), &staging.join(name)) {
                rollback_errors.push(rollback);
            }
        }
        for name in backed_up.iter().rev() {
            if name == Path::new(PAYLOAD_ROOTS[0]) && !rollback_errors.is_empty() {
                rollback_errors.push(format!("Исполняемый файл оставлен в {}: восстановление остальных компонентов не завершено", backup.join(name).display()));
                continue;
            }
            if destination.join(name).exists() {
                rollback_errors.push(format!(
                    "Нельзя восстановить {}: путь занят; прежний компонент сохранён в {}",
                    destination.join(name).display(),
                    backup.join(name).display()
                ));
            } else if let Err(rollback) = rename(&backup.join(name), &destination.join(name)) {
                rollback_errors.push(rollback);
            }
        }
        if !rollback_errors.is_empty() {
            return Err(format!(
                "{error}\nАвтоматический возврат файлов программы не завершён: {}\nНе удаляйте {} и {}. ProductData не перемещалась и не удалялась.",
                rollback_errors.join("; "),
                backup.display(),
                staging.display()
            ));
        }
        // Caller may clean up only after this marker is successfully removed.
        fs::remove_file(destination.join(PENDING_MARKER)).map_err(|marker_error| format!("{error}\nПрежние компоненты восстановлены, но не удалось снять маркер незавершённого обновления: {marker_error}. Сохранены {} и {}.", backup.display(), staging.display()))?;
        cleanup(staging);
        cleanup(backup);
        return Err(format!(
            "{error}\nПрежние файлы программы восстановлены. ProductData и пользовательские файлы не изменялись. Закройте указанный компонент и повторите установку."
        ));
    }
    Ok(())
}

pub(crate) fn install(
    archive: &Path,
    destination: &Path,
    bundle: assistant::Bundle,
) -> Result<(), String> {
    let destination = normalize_destination(destination)?;
    let _lock = acquire_install_lock(&destination)?;
    diagnostic(&format!(
        "Preflight before extraction: {}",
        destination.display()
    ));
    let mut retries = locks::RetryBudget::new();
    check_destination(&destination, None, &mut retries)?;
    let suffix = Uuid::new_v4();
    let parent = destination.parent().unwrap();
    let staging = parent.join(format!(".sbk-tools-fast-installing-{suffix}"));
    let backup = parent.join(format!(".sbk-tools-fast-previous-{suffix}"));
    fs::create_dir(&staging).map_err(|error| {
        format!(
            "Не удалось подготовить установку {}: {error}",
            staging.display()
        )
    })?;
    diagnostic(&format!(
        "Staging: {}; backup: {}",
        staging.display(),
        backup.display()
    ));
    let prepared = unpack(archive, &staging)
        .and_then(|()| verify_payload(&staging))
        .and_then(|()| {
            fs::write(
                staging.join(INSTALL_MARKER),
                bundle.installation_marker(&staging)?,
            )
            .map_err(|error| format!("Не удалось записать маркер установки: {error}"))
        })
        .and_then(|()| check_destination(&destination, Some(&staging), &mut retries));
    let stable = prepared.inspect_err(|_| cleanup(&staging))?;
    fs::create_dir_all(&destination).map_err(|error| {
        format!(
            "Не удалось открыть папку установки {}: {error}",
            destination.display()
        )
    })?;
    fs::create_dir(&backup).map_err(|error| {
        format!(
            "Не удалось подготовить сохранение прежних компонентов {}: {error}",
            backup.display()
        )
    })?;
    let pending = destination.join(PENDING_MARKER);
    let journal = format!(
        "SBK Tools interrupted update\nDestination: {}\nPrevious application components: {}\nNew application components: {}\nProductData is unchanged. Do not delete these directories.\n",
        destination.display(),
        backup.display(),
        staging.display()
    );
    let mut marker = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&pending)
        .map_err(|error| {
            format!(
                "Не удалось зарезервировать обновление {}: {error}",
                pending.display()
            )
        })?;
    marker
        .write_all(journal.as_bytes())
        .and_then(|()| marker.sync_all())
        .map_err(|error| {
            format!(
                "Не удалось сохранить журнал {}: {error}. Файлы программы ещё не изменены.",
                pending.display()
            )
        })?;
    drop(marker);
    replace_roots(&staging, &destination, &backup, &stable, &mut |from, to| {
        rename_with_retry(from, to, &mut retries)
    })?;
    // Keep all recovery files if even completion bookkeeping fails.
    fs::remove_file(&pending).map_err(|error| format!("Новые файлы программы установлены, но завершение обновления не подтверждено: {error}. Сохранены {} и {}. Не удаляйте их.", backup.display(), pending.display()))?;
    cleanup(&staging);
    cleanup(&backup);
    diagnostic(
        "Application components replaced; installation directory, ProductData and unknown user files kept in place",
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    fn rename_checked(from: &Path, to: &Path) -> Result<(), String> {
        rename_with_retry(from, to, &mut locks::RetryBudget::new())
    }

    fn fixture() -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("sbk-update-unit-{}", Uuid::new_v4()));
        let destination = root.join("installed");
        let staging = root.join("new");
        let backup = root.join("previous");
        for path in [&destination, &staging, &backup] {
            fs::create_dir_all(path).unwrap();
        }
        for name in PAYLOAD_ROOTS.iter().copied().chain([INSTALL_MARKER]) {
            fs::write(destination.join(name), b"old").unwrap();
            fs::write(staging.join(name), b"new").unwrap();
        }
        fs::create_dir(destination.join("ProductData")).unwrap();
        fs::write(destination.join("ProductData/keep.db"), b"database").unwrap();
        fs::write(destination.join("setup.exe"), b"keep installer").unwrap();
        fs::write(destination.join(PENDING_MARKER), b"test journal").unwrap();
        (root, destination, staging, backup)
    }

    #[test]
    fn older_installations_never_claim_independently_created_assistant_folders() {
        let (root, destination, staging, backup) = fixture();
        fs::remove_file(destination.join(PENDING_MARKER)).unwrap();
        let folder = destination.join(assistant::MESH.directory);
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("user.txt"), b"keep").unwrap();
        assert!(!assistant::MESH.owned(&destination).unwrap());
        assert!(assistant::MESH.check_uninstall(&destination).is_err());
        // A payload that doesn't have the component may still repair the app.
        check_destination(&destination, Some(&staging), &mut locks::RetryBudget::new()).unwrap();
        replace_roots(
            &staging,
            &destination,
            &backup,
            &StableDirs::new(),
            &mut rename_checked,
        )
        .unwrap();
        assert_eq!(fs::read(folder.join("user.txt")).unwrap(), b"keep");
        fs::create_dir(staging.join(assistant::MESH.directory)).unwrap();
        assert!(
            check_destination(&destination, Some(&staging), &mut locks::RetryBudget::new())
                .unwrap_err()
                .contains("не принадлежит")
        );
        assert_eq!(fs::read(folder.join("user.txt")).unwrap(), b"keep");
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn repair_preserves_user_enotdesk_and_new_install_rejects_collision() {
        let (root, destination, staging, backup) = fixture();
        fs::remove_file(destination.join(PENDING_MARKER)).unwrap();
        fs::write(destination.join(INSTALL_MARKER), assistant::MARKER).unwrap();
        let package = assistant::ENOTDESK;
        let existing = destination.join(package.directory);
        fs::create_dir(&existing).unwrap();
        fs::write(existing.join("notes.txt"), b"keep").unwrap();
        assert!(!package.owned(&destination).unwrap());
        assert!(package.check_uninstall(&destination).is_err());
        assert!(
            assistant::Bundle::MeshAndEnotDesk
                .installation_marker(&staging)
                .is_err()
        );
        let staged = staging.join(package.directory);
        fs::create_dir(&staged).unwrap();
        assert!(
            assistant::Bundle::Repair
                .installation_marker(&staging)
                .is_err()
        );
        let error = check_destination(&destination, Some(&staging), &mut locks::RetryBudget::new())
            .unwrap_err();
        assert!(error.contains("EnotDesk") && error.contains("не принадлежит"));
        fs::remove_dir(staged).unwrap();
        let marker = assistant::Bundle::Repair
            .installation_marker(&staging)
            .unwrap();
        fs::write(staging.join(INSTALL_MARKER), marker).unwrap();
        let stable =
            check_destination(&destination, Some(&staging), &mut locks::RetryBudget::new())
                .unwrap();
        replace_roots(
            &staging,
            &destination,
            &backup,
            &stable,
            &mut rename_checked,
        )
        .unwrap();
        assert_eq!(fs::read(existing.join("notes.txt")).unwrap(), b"keep");
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        assert!(!backup.join(package.directory).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn enotdesk_rejects_redirects_during_update_and_uninstall() {
        let (root, destination, staging, _) = fixture();
        let package = assistant::ENOTDESK;
        std::os::unix::fs::symlink(
            destination.join("ProductData"),
            staging.join(package.directory),
        )
        .unwrap();
        assert!(package.check_uninstall(&staging).is_err());
        assert!(components(&staging, &StableDirs::new()).is_err());
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reject_incomplete_or_modified_assistant_during_staging_update_and_uninstall() {
        let (root, destination, staging, _) = fixture();
        assert_eq!(
            assistant::Bundle::Repair
                .installation_marker(&staging)
                .unwrap(),
            b"SBK Tools Fast\n"
        );
        assert!(
            assistant::Bundle::Mesh
                .installation_marker(&staging)
                .is_err()
        );
        let staged = staging.join(assistant::MESH.directory);
        fs::create_dir(&staged).unwrap();
        assert!(
            assistant::Bundle::Repair
                .installation_marker(&staging)
                .is_err()
        );
        assert!(
            assistant::Bundle::Mesh
                .installation_marker(&staging)
                .is_err()
        );
        fs::write(staged.join("LICENSE"), vec![b'x'; 11_352]).unwrap();
        fs::write(staged.join("MeshCentralAssistant.exe"), vec![0; 2_358_544]).unwrap();
        assert!(
            assistant::Bundle::Mesh
                .installation_marker(&staging)
                .is_err()
        );
        fs::write(destination.join(INSTALL_MARKER), assistant::MARKER).unwrap();
        let installed = destination.join(assistant::MESH.directory);
        fs::rename(staged, &installed).unwrap();
        assert!(assistant::MESH.check_uninstall(&destination).is_err());
        assert!(components(&destination, &StableDirs::new()).is_err());
        assert!(installed.join("LICENSE").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn assistant_rejects_directory_links() {
        let (root, destination, staging, _) = fixture();
        std::os::unix::fs::symlink(
            destination.join("ProductData"),
            staging.join(assistant::MESH.directory),
        )
        .unwrap();
        assert!(
            assistant::Bundle::Mesh
                .installation_marker(&staging)
                .is_err()
        );
        assert!(assistant::MESH.check_uninstall(&staging).is_err());
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stable_root_keeps_user_data_and_installer_while_replacing_only_program_files() {
        let (root, destination, staging, backup) = fixture();
        replace_roots(
            &staging,
            &destination,
            &backup,
            &StableDirs::new(),
            &mut rename_checked,
        )
        .unwrap();
        for name in PAYLOAD_ROOTS {
            assert_eq!(fs::read(destination.join(name)).unwrap(), b"new");
        }
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        assert_eq!(
            fs::read(destination.join("setup.exe")).unwrap(),
            b"keep installer"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn held_locale_directories_survive_success_and_every_rollback() {
        let locales = [
            Path::new("scanner-runtime/resources/office/windows/program/resource/as/LC_MESSAGES"),
            Path::new("scanner-runtime/resources/office/windows/program/resource/fr/LC_MESSAGES"),
        ];
        let mut stable = StableDirs::new();
        for dir in locales {
            keep_branch(&mut stable, dir);
        }
        // First run succeeds. Then fail each possible move once, including
        // newly added files, retired files and the final executable.
        let mut fail_at = None;
        loop {
            let (root, destination, staging, backup) = fixture();
            for (tree, version, extra) in [
                (&destination, "old", "obsolete.mo"),
                (&staging, "new", "added.mo"),
            ] {
                fs::remove_file(tree.join("scanner-runtime")).unwrap();
                for dir in locales {
                    let path = tree.join(dir);
                    fs::create_dir_all(&path).unwrap();
                    fs::write(path.join("sc.mo"), version).unwrap();
                    fs::write(path.join(extra), version).unwrap();
                }
                let sibling = tree.join("scanner-runtime/resources/other");
                fs::create_dir(&sibling).unwrap();
                fs::write(sibling.join("test"), version).unwrap();
            }
            let mut moves = 0;
            let result =
                replace_roots(&staging, &destination, &backup, &stable, &mut |from, to| {
                    assert!(locales.iter().all(|dir| destination.join(dir).is_dir()));
                    if moves > 0 {
                        assert!(!destination.join(PAYLOAD_ROOTS[0]).exists());
                    }
                    moves += 1;
                    if Some(moves) == fail_at {
                        return Err("interrupted update".to_owned());
                    }
                    rename_checked(from, to)
                });
            let check = |tree: &Path, version: &str| {
                for dir in locales {
                    let path = tree.join(dir);
                    assert_eq!(fs::read_to_string(path.join("sc.mo")).unwrap(), version);
                    assert_eq!(path.join("obsolete.mo").exists(), version == "old");
                    assert_eq!(path.join("added.mo").exists(), version == "new");
                }
                for file in [
                    PAYLOAD_ROOTS[0],
                    INSTALL_MARKER,
                    "scanner-runtime/resources/other/test",
                ] {
                    assert_eq!(fs::read_to_string(tree.join(file)).unwrap(), version);
                }
            };
            if let Some(n) = fail_at {
                assert!(result.unwrap_err().contains("interrupted update"));
                assert!(!destination.join(PENDING_MARKER).exists());
                check(&destination, "old");
                fail_at = (n > 1).then_some(n - 1);
            } else {
                result.unwrap();
                check(&destination, "new");
                check(&backup, "old");
                fail_at = Some(moves);
            }
            assert_eq!(
                fs::read(destination.join("ProductData/keep.db")).unwrap(),
                b"database"
            );
            assert_eq!(
                fs::read(destination.join("setup.exe")).unwrap(),
                b"keep installer"
            );
            fs::remove_dir_all(root).unwrap();
            if fail_at.is_none() {
                break;
            }
        }
    }

    #[test]
    fn every_single_rename_failure_restores_the_old_program_and_keeps_data() {
        let operations = (PAYLOAD_ROOTS.len() + 1) * 2;
        for fail_at in 0..operations {
            let (root, destination, staging, backup) = fixture();
            let mut count = 0;
            let mut rename = |from: &Path, to: &Path| {
                let fail = count == fail_at;
                count += 1;
                if fail {
                    Err(io::Error::from_raw_os_error(32).to_string())
                } else {
                    rename_checked(from, to)
                }
            };
            assert!(
                replace_roots(
                    &staging,
                    &destination,
                    &backup,
                    &StableDirs::new(),
                    &mut rename
                )
                .is_err()
            );
            for name in PAYLOAD_ROOTS.iter().copied().chain([INSTALL_MARKER]) {
                assert_eq!(
                    fs::read(destination.join(name)).unwrap(),
                    b"old",
                    "operation {fail_at}, {name}"
                );
            }
            assert_eq!(
                fs::read(destination.join("ProductData/keep.db")).unwrap(),
                b"database"
            );
            assert_eq!(
                fs::read(destination.join("setup.exe")).unwrap(),
                b"keep installer"
            );
            assert!(!destination.join(PENDING_MARKER).exists());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn failed_rollback_preserves_recovery_files_and_blocks_another_update() {
        let (root, destination, staging, backup) = fixture();
        let mut rename = |from: &Path, to: &Path| {
            if from.starts_with(&staging) || from.starts_with(&backup) {
                Err("synthetic sharing violation".into())
            } else {
                rename_checked(from, to)
            }
        };
        assert!(
            replace_roots(
                &staging,
                &destination,
                &backup,
                &StableDirs::new(),
                &mut rename
            )
            .unwrap_err()
            .contains("возврат")
        );
        assert!(backup.join("SBK-Tools-Fast.exe").exists());
        assert!(staging.join("SBK-Tools-Fast.exe").exists());
        assert!(destination.join(PENDING_MARKER).exists());
        assert!(
            check_destination(&destination, None, &mut locks::RetryBudget::new())
                .unwrap_err()
                .contains("Предыдущее обновление")
        );
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn partially_blocked_rollback_never_restores_a_launchable_mixed_version() {
        let (root, destination, staging, backup) = fixture();
        let mut rename = |from: &Path, to: &Path| {
            if (from == staging.join("webview2-runtime"))
                || (from == destination.join("scanner-runtime")
                    && to == staging.join("scanner-runtime"))
            {
                Err("synthetic sharing violation".into())
            } else {
                rename_checked(from, to)
            }
        };
        let error = replace_roots(
            &staging,
            &destination,
            &backup,
            &StableDirs::new(),
            &mut rename,
        )
        .unwrap_err();
        assert!(error.contains("возврат"));
        assert!(!destination.join("SBK-Tools-Fast.exe").exists());
        assert_eq!(fs::read(backup.join("SBK-Tools-Fast.exe")).unwrap(), b"old");
        assert!(destination.join(PENDING_MARKER).exists());
        assert_eq!(
            fs::read(destination.join("ProductData/keep.db")).unwrap(),
            b"database"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn destination_lock_excludes_a_second_installer() {
        let root = std::env::temp_dir().join(format!("sbk-update-lock-unit-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let destination = root.join("app");
        let first = acquire_install_lock(&destination).unwrap();
        assert!(acquire_install_lock(&destination).is_err());
        drop(first);
        drop(acquire_install_lock(&destination).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
