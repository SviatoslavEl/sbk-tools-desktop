use super::*;
use crate::workspace::ensure_workspace;

pub(super) fn fixture(label: &str) -> (PathBuf, Workspace) {
    let root = std::env::temp_dir().join(format!("sbk-backup-{label}-{}", Uuid::new_v4()));
    ensure_workspace(&root).unwrap();
    let workspace = Workspace::for_test(root.clone(), true);
    (root, workspace)
}

#[test]
fn older_workspace_new_module_read_is_empty_without_creating_or_migrating_anything() {
    let (root, workspace) = fixture("optional-module");
    fs::remove_dir(root.join("commercial-proposals")).unwrap();
    for module in MODULES
        .into_iter()
        .filter(|module| *module != "commercial-proposals")
    {
        drop(open_database(&root, module).unwrap());
    }
    // A previous, fully retired operation may leave an empty directory.
    fs::create_dir(root.join(".sbk-restore-pending")).unwrap();
    let before = snapshot(&root);
    assert!(validate_workspace_layout(&root).is_ok());
    assert!(
        open_optional_database_read_only(&root, "commercial-proposals")
            .unwrap()
            .is_none()
    );
    // Validate the same read-only module loop used at startup.
    for module in MODULES {
        let _ = open_optional_database_read_only(&root, module).unwrap();
    }
    assert_eq!(snapshot(&root), before);
    assert!(!root.join("commercial-proposals").exists());
    assert!(
        open_optional_database_read_only(&root.join("offline"), "commercial-proposals").is_err()
    );
    assert!(open_optional_database_read_only(&root, "invalid-module").is_err());
    // Initialization adds only the new module, leaving all old DB bytes intact.
    initialize_module(&root, "commercial-proposals").unwrap();
    assert!(
        open_optional_database_read_only(&root, "commercial-proposals")
            .unwrap()
            .is_some()
    );
    for (path, bytes) in before {
        assert_eq!(snapshot_file(&root, &root.join(path)).unwrap(), bytes);
    }
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn malformed_optional_module_is_not_treated_as_a_missing_old_module() {
    let (root, workspace) = fixture("optional-corrupt");
    fs::write(
        root.join("commercial-proposals/data.sqlite3"),
        b"not sqlite",
    )
    .unwrap();
    let invalid = open_optional_database_read_only(&root, "commercial-proposals")
        .unwrap()
        .expect("present corrupt database must not become empty optional data");
    assert!(
        invalid
            .query_row("SELECT COUNT(*) FROM records", [], |row| row
                .get::<_, i64>(0))
            .is_err()
    );
    drop(invalid);
    fs::remove_file(root.join("commercial-proposals/data.sqlite3")).unwrap();
    fs::remove_dir(root.join("commercial-proposals")).unwrap();
    fs::write(root.join("commercial-proposals"), b"not a directory").unwrap();
    assert!(open_optional_database_read_only(&root, "commercial-proposals").is_err());
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn seven_module_backup_restores_old_records_without_removing_new_module_data() {
    let (root, workspace) = fixture("legacy-seven");
    let legacy: Vec<String> = MODULES
        .into_iter()
        .filter(|module| *module != "commercial-proposals")
        .map(str::to_owned)
        .collect();
    assert_eq!(legacy.len(), 7);
    let mut files = BTreeMap::new();
    for module in MODULES {
        let connection = open_database(&root, module).unwrap();
        connection.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES ('qa','Original','{}','then','then')", []).unwrap();
    }
    let path = root.join("old-seven.sbkbackup");
    let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
    for module in &legacy {
        let relative = format!("{module}/data.sqlite3");
        let source = root.join(&relative);
        files.insert(
            relative.clone(),
            BackupFileMeta {
                size_bytes: fs::metadata(&source).unwrap().len(),
                sha256: sha256_file(&source).unwrap(),
            },
        );
        zip.start_file(relative, SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&fs::read(source).unwrap()).unwrap();
    }
    let manifest = BackupManifest {
        product: "sbk-tools-desktop".into(),
        backup_format_version: 2,
        schema_version: SCHEMA_VERSION,
        created_at: Utc::now().to_rfc3339(),
        modules: legacy.clone(),
        files,
    };
    zip.start_file("manifest.json", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    zip.finish().unwrap();
    validate_backup_container(&path).unwrap();
    for module in MODULES {
        let connection = open_database(&root, module).unwrap();
        connection
            .execute("UPDATE records SET title='Changed'", [])
            .unwrap();
    }
    let proposal_before = fs::read(root.join("commercial-proposals/data.sqlite3")).unwrap();
    restore_backup_impl(&workspace, &path).unwrap();
    for module in &legacy {
        let connection = open_database_read_only(&root, module).unwrap();
        let title: String = connection
            .query_row("SELECT title FROM records WHERE id='qa'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, "Original");
    }
    assert_eq!(
        fs::read(root.join("commercial-proposals/data.sqlite3")).unwrap(),
        proposal_before
    );
    assert!(fs::read_dir(root.join("backups")).unwrap().any(|entry| {
        entry
            .unwrap()
            .path()
            .extension()
            .is_some_and(|ext| ext == "sbkbackup")
    }));
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn full_restore_and_its_safety_copy_round_trip_all_modules_and_attachments() {
    let (root, workspace) = fixture("full-restore");
    let attachment = root.join("attachments/procurement/qa/Документ 304.txt");
    let extra = attachment.with_file_name("new.txt");
    fs::create_dir_all(attachment.parent().unwrap()).unwrap();

    for module in MODULES {
        let db = open_database(&root, module).unwrap();
        db.execute(
            "INSERT INTO records(id,title,payload,created_at,updated_at)
             VALUES ('qa',?1,'{}','then','then')",
            [module],
        )
        .unwrap();
        db.execute_batch(
            r#"INSERT INTO drafts(key,payload,updated_at) VALUES ('draft','{"v":1}','then');
               INSERT INTO history(record_id,action,snapshot,created_at)
               VALUES ('qa','created','{"v":1}','then');"#,
        )
        .unwrap();
    }
    fs::write(&attachment, "original").unwrap();
    let original = create_backup_impl(&workspace, None).unwrap();
    let original_path = Path::new(&original.path);
    let original_hash = sha256_file(original_path).unwrap();

    for module in MODULES {
        open_database(&root, module)
            .unwrap()
            .execute_batch(
                r#"UPDATE records SET archived=1;
                   UPDATE drafts SET payload='{"v":2}';
                   INSERT INTO history(record_id,action,snapshot,created_at)
                   VALUES ('qa','archived','{"v":2}','now');"#,
            )
            .unwrap();
    }
    fs::write(&attachment, "changed").unwrap();
    fs::write(&extra, "new attachment").unwrap();

    let check = |archived: bool, payload: &str, history_count: i64, document: &str| {
        workspace.require_editor().unwrap();
        for module in MODULES {
            let db = open_database_read_only(&root, module).unwrap();
            let matching: i64 = db
                .query_row(
                    "SELECT count(*) FROM records WHERE id='qa' AND title=?1 AND archived=?2
                     AND (SELECT payload FROM drafts WHERE key='draft')=?3
                     AND (SELECT count(*) FROM history WHERE record_id='qa')=?4
                     AND (SELECT snapshot FROM history WHERE record_id='qa' ORDER BY id DESC LIMIT 1)=?3",
                    params![module, archived, payload, history_count],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(matching, 1, "{module}");
        }
        assert_eq!(fs::read_to_string(&attachment).unwrap(), document);
        assert_eq!(sha256_file(original_path).unwrap(), original_hash);
    };
    restore_backup_impl(&workspace, original_path).unwrap();
    check(false, r#"{"v":1}"#, 1, "original");
    assert!(!extra.try_exists().unwrap());

    let safety: Vec<_> = fs::read_dir(root.join("backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path != original_path && path.extension().is_some_and(|s| s == "sbkbackup"))
        .collect();
    assert_eq!(safety.len(), 1);
    restore_backup_impl(&workspace, &safety[0]).unwrap();
    check(true, r#"{"v":2}"#, 2, "changed");
    assert_eq!(fs::read_to_string(extra).unwrap(), "new attachment");
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn losing_the_editor_lease_blocks_restore_before_safety_backup_or_data_changes() {
    let (root, workspace) = fixture("restore-lost-editor");
    workspace.require_editor().unwrap();
    open_database(&root, "staff")
        .unwrap()
        .execute(
            "INSERT INTO records(id,title,payload,created_at,updated_at)
             VALUES ('qa','Original','{}','then','then')",
            [],
        )
        .unwrap();
    let original = create_backup_impl(&workspace, None).unwrap();
    let path = Path::new(&original.path);
    validate_backup_container(path).unwrap();
    open_database(&root, "staff")
        .unwrap()
        .execute("UPDATE records SET title='Newer edit' WHERE id='qa'", [])
        .unwrap();

    // Simulate losing the lease after the command's initial authorization.
    workspace.release_editor_on_exit().unwrap();
    let denied = workspace.require_editor().unwrap_err();
    let before = snapshot(&root);
    assert_eq!(restore_backup_impl(&workspace, path).unwrap_err(), denied);
    assert_eq!(fs::read_dir(root.join("backups")).unwrap().count(), 1);
    assert!(snapshot(&root) == before, "restore changed workspace files");
    let title: String = open_database_read_only(&root, "staff")
        .unwrap()
        .query_row("SELECT title FROM records WHERE id='qa'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(title, "Newer edit");
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn damaged_or_unreadable_pins_abort_rotation_without_deleting_any_backup() {
    for broken_directory in [false, true] {
        let (root, workspace) = fixture("pins");
        let backups = root.join("backups");
        let names: HashSet<String> = ["a.sbkbackup", "b.sbkbackup", "c.sbkbackup"]
            .into_iter()
            .map(String::from)
            .collect();
        for name in &names {
            fs::write(backups.join(name), b"synthetic").unwrap();
        }
        write_pinned_backups(&root, &names).unwrap();
        assert_eq!(pinned_backups(&root).unwrap(), names);
        if broken_directory {
            fs::remove_file(backups.join("pinned.json")).unwrap();
            fs::create_dir(backups.join("pinned.json")).unwrap();
        } else {
            fs::write(backups.join("pinned.json"), b"[").unwrap();
        }
        assert!(rotate_backups_impl(&root, 1, 3650).is_err());
        for name in &names {
            assert_eq!(fs::read(backups.join(name)).unwrap(), b"synthetic");
        }
        drop(workspace);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn absent_pins_are_allowed_only_in_a_readable_existing_backup_directory() {
    let (root, workspace) = fixture("missing-pins");
    assert!(pinned_backups(&root).unwrap().is_empty());
    fs::remove_dir(root.join("backups")).unwrap();
    assert!(pinned_backups(&root).is_err());
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn every_backup_budget_rejects_creation_before_publication() {
    let limits = [
        BackupLimits {
            entries: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            file_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            unpacked_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            manifest_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            archive_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            compression_ratio: 1,
            ..BACKUP_LIMITS
        },
    ];
    for (index, limit) in limits.into_iter().enumerate() {
        let (root, workspace) = fixture(&format!("budget-{index}"));
        assert!(
            create_backup_with_limits(&workspace, Some("staff".into()), limit).is_err(),
            "budget {index}"
        );
        assert_eq!(
            fs::read_dir(root.join("backups")).unwrap().count(),
            0,
            "failed backup or plaintext partial leaked"
        );
        drop(workspace);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn generated_backup_passes_the_same_gate_used_by_verify_and_restore() {
    let (root, workspace) = fixture("valid");
    let connection = open_database(&root, "staff").unwrap();
    connection.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES ('qa','QA','{}','now','now')", []).unwrap();
    drop(connection);
    let backup = create_backup_impl(&workspace, Some("staff".into())).unwrap();
    let path = Path::new(&backup.path);
    validate_backup_container(path).unwrap();
    // The identical container is rejected consistently for each narrower budget.
    for limit in [
        BackupLimits {
            entries: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            file_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            unpacked_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            manifest_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            archive_bytes: 1,
            ..BACKUP_LIMITS
        },
        BackupLimits {
            compression_ratio: 1,
            ..BACKUP_LIMITS
        },
    ] {
        assert!(validate_backup_container_with_limits(path, limit).is_err());
    }
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn budget_boundaries_are_inclusive_and_zero_compressed_size_is_not_a_bypass() {
    let limits = BackupLimits {
        archive_bytes: 100,
        unpacked_bytes: 10,
        file_bytes: 6,
        manifest_bytes: 10,
        entries: 2,
        compression_ratio: 2,
    };
    assert!(limits.entries(2).is_ok());
    assert!(limits.entries(3).is_err());
    let mut total = 0;
    limits.add_file(&mut total, 6, Some(3)).unwrap();
    limits.add_file(&mut total, 4, Some(2)).unwrap();
    assert!(limits.add_file(&mut total, 1, Some(1)).is_err());
    assert!(limits.add_file(&mut 0, 7, None).is_err());
    assert!(limits.add_file(&mut 0, 1, Some(0)).is_err());
    assert!(limits.add_file(&mut 0, 0, Some(0)).is_ok());
    let mut maximum = u64::MAX;
    assert!(limits.add_file(&mut maximum, 1, None).is_err());
}

#[cfg(windows)]
fn is_snapshot_lock_path(relative: &Path) -> bool {
    if relative == Path::new(".workspace.edit.lock")
        || relative == Path::new(".workspace.edit.guard")
    {
        return true;
    }
    let parts: Vec<_> = relative.components().collect();
    parts.len() == 3
        && parts[0].as_os_str() == "runtime-cache"
        && parts[2].as_os_str() == ".instance.lock"
        && parts[1]
            .as_os_str()
            .to_str()
            .and_then(|name| name.strip_prefix("instance-"))
            .is_some_and(|id| Uuid::parse_str(id).is_ok())
}

#[cfg(windows)]
fn read_locked_snapshot_file(path: &Path) -> std::io::Result<Vec<u8>> {
    use std::ffi::c_void;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileMappingW(
            file: *mut c_void,
            attributes: *const c_void,
            protection: u32,
            maximum_size_high: u32,
            maximum_size_low: u32,
            name: *const u16,
        ) -> *mut c_void;
        fn MapViewOfFile(
            mapping: *mut c_void,
            access: u32,
            offset_high: u32,
            offset_low: u32,
            bytes: usize,
        ) -> *mut c_void;
        fn UnmapViewOfFile(address: *const c_void) -> i32;
    }

    // Test-only read-only mapping preserves exact byte comparisons without
    // releasing the live editor's lock. LockFileEx explicitly permits mapped
    // reads even when a new ReadFile handle receives ERROR_LOCK_VIOLATION.
    // https://learn.microsoft.com/windows/win32/api/fileapi/nf-fileapi-lockfileex
    let file = File::open(path)?;
    let length = usize::try_from(file.metadata()?.len())
        .map_err(|_| std::io::Error::other("Snapshot lock file is too large"))?;
    if length == 0 {
        return Ok(Vec::new());
    }
    if length > 64 * 1024 {
        return Err(std::io::Error::other(
            "Unexpectedly large snapshot lock file",
        ));
    }
    let raw_mapping = unsafe {
        CreateFileMappingW(
            file.as_raw_handle(),
            std::ptr::null(),
            0x02, // PAGE_READONLY
            0,
            0,
            std::ptr::null(),
        )
    };
    if raw_mapping.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let mapping = unsafe { OwnedHandle::from_raw_handle(raw_mapping) };
    let view = unsafe { MapViewOfFile(mapping.as_raw_handle(), 0x04, 0, 0, length) }; // FILE_MAP_READ
    if view.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let bytes = unsafe { std::slice::from_raw_parts(view.cast::<u8>(), length).to_vec() };
    if unsafe { UnmapViewOfFile(view) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(bytes)
}

fn snapshot_file(root: &Path, path: &Path) -> std::io::Result<Vec<u8>> {
    let _ = root; // Used by the Windows-only, exact lock-file fallback below.
    match fs::read(path) {
        #[cfg(windows)]
        Err(error)
            if error.raw_os_error() == Some(33)
                && path.strip_prefix(root).is_ok_and(is_snapshot_lock_path) =>
        {
            read_locked_snapshot_file(path)
        }
        result => result,
    }
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    WalkDir::new(root)
        .into_iter()
        .map(Result::unwrap)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| {
            (
                entry.path().strip_prefix(root).unwrap().to_path_buf(),
                snapshot_file(root, entry.path()).unwrap(),
            )
        })
        .collect()
}

#[test]
fn snapshot_keeps_locked_token_bytes_detects_changes_and_preserves_lock() {
    use fs2::FileExt;
    use std::io::{Seek, SeekFrom};

    let root = std::env::temp_dir().join(format!("sbk-snapshot-{}", Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let relative = Path::new(".workspace.edit.lock");
    let path = root.join(relative);
    let mut owner = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    owner.write_all(b"original").unwrap();
    owner.sync_all().unwrap();
    owner.try_lock_exclusive().unwrap();
    #[cfg(windows)]
    assert_eq!(fs::read(&path).unwrap_err().raw_os_error(), Some(33));
    let before = snapshot(&root);
    assert_eq!(before.len(), 1);
    assert_eq!(before[relative], b"original");
    owner.seek(SeekFrom::Start(0)).unwrap();
    owner.write_all(b"modified").unwrap();
    owner.sync_all().unwrap();
    let after = snapshot(&root);
    assert_eq!(after[relative], b"modified");
    assert_ne!(after, before);
    let contender = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)
        .unwrap();
    assert!(contender.try_lock_exclusive().is_err());
    drop(contender);
    drop(owner);
    assert_eq!(fs::read(&path).unwrap(), b"modified");
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn snapshot_does_not_hide_unexpected_locks_or_missing_files() {
    use fs2::FileExt;

    let root = std::env::temp_dir().join(format!("sbk-snapshot-errors-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("staff")).unwrap();
    for relative in ["staff/data.sqlite3", "staff/.workspace.edit.lock"] {
        let path = root.join(relative);
        let mut owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        owner.write_all(b"must not be skipped").unwrap();
        owner.sync_all().unwrap();
        owner.try_lock_exclusive().unwrap();
        assert_eq!(
            snapshot_file(&root, &path).unwrap_err().raw_os_error(),
            Some(33)
        );
    }
    assert_eq!(
        snapshot_file(&root, &root.join(".workspace.edit.guard"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::NotFound
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn health_only_reads_and_does_not_change_editor_lease_files_or_data() {
    let (root, workspace) = fixture("health");
    let backup = create_backup_impl(&workspace, Some("staff".into())).unwrap();
    let before = snapshot(&root);
    let health = workspace_health_impl(&workspace);
    assert!(health.available);
    assert!(health.editor.owned_by_this_instance);
    assert!(workspace.is_editor());
    assert_eq!(health.backup.latest.unwrap().file_name, backup.file_name);
    assert_eq!(health.backup.verification.status, "partial");
    assert_eq!(
        health.writable_basis,
        "last-known-os-access-not-a-write-probe"
    );
    assert_eq!(snapshot(&root), before);
    fs::write(root.join("backups/pinned.json"), b"invalid").unwrap();
    let health = workspace_health_impl(&workspace);
    assert!(
        health
            .issues
            .iter()
            .any(|issue| issue.code == "pins-invalid")
    );
    assert_eq!(health.backup.latest.unwrap().pinned, None);
    assert!(workspace.is_editor());
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn health_reports_unavailable_backup_directory_without_creating_it() {
    let (root, workspace) = fixture("health-unavailable");
    fs::remove_dir(root.join("backups")).unwrap();
    let before = snapshot(&root);
    let health = workspace_health_impl(&workspace);
    assert!(
        health
            .issues
            .iter()
            .any(|issue| issue.code == "backup-list-unavailable")
    );
    assert!(health.backup.latest.is_none());
    assert_eq!(snapshot(&root), before);
    assert!(!root.join("backups").exists());
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn selected_registry_files_filter_metadata_and_attachments_including_empty_selection() {
    let (root, workspace) = fixture("registry-selection");
    let first = "attachments/staff/qa/first.pdf";
    let second = "attachments/staff/qa/second.pdf";
    fs::create_dir_all(root.join("attachments/staff/qa")).unwrap();
    fs::write(root.join(first), b"first").unwrap();
    fs::write(root.join(second), b"second").unwrap();
    let payload = serde_json::json!({"fullName": "QA", "documents": [
        {"id": "first", "name": "Selected certificate", "relativePath": first},
        {"id": "second", "name": "Unselected certificate", "relativePath": second}
    ]});
    let connection = open_database(&root, "staff").unwrap();
    connection.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES ('qa','QA',?1,'now','now')", [payload.to_string()]).unwrap();
    drop(connection);
    for (label, paths, expected) in [
        ("selected", Some(HashSet::from([first.to_string()])), 1),
        ("none", Some(HashSet::new()), 0),
        ("legacy", None, 2),
    ] {
        let output = root.join(format!("{label}.zip"));
        create_registry_archive_impl(&workspace, "staff", &output, None, paths.as_ref()).unwrap();
        let mut archive = zip::ZipArchive::new(File::open(output).unwrap()).unwrap();
        let records: Value =
            serde_json::from_reader(archive.by_name("records.json").unwrap()).unwrap();
        assert_eq!(
            records[0]["payload"]["documents"].as_array().unwrap().len(),
            expected
        );
        assert_eq!(
            archive
                .file_names()
                .filter(|name| name.starts_with("attachments/"))
                .count(),
            expected
        );
        if label == "selected" {
            assert!(!records.to_string().contains("Unselected certificate"));
            assert!(archive.by_name(second).is_err());
        }
    }
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn registry_export_preserves_existing_destination_and_removes_only_its_partial() {
    let (root, workspace) = fixture("registry-no-clobber");
    let connection = open_database(&root, "staff").unwrap();
    connection.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES ('qa','QA','{}','now','now')", []).unwrap();
    drop(connection);
    let output = root.join("existing.zip");
    fs::write(&output, b"previous finished archive").unwrap();
    assert!(create_registry_archive_impl(&workspace, "staff", &output, None, None).is_err());
    assert_eq!(fs::read(&output).unwrap(), b"previous finished archive");
    assert!(!fs::read_dir(&root).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".part")
    }));
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_migration_is_atomic_when_a_late_ddl_step_fails() {
    let (root, workspace) = fixture("late-schema-failure");
    let path = root.join("procurement/data.sqlite3");
    let old = Connection::open(&path).unwrap();
    // An incompatible pre-existing table makes index creation in v3 fail.
    old.execute_batch(
        "CREATE TABLE document_versions(legacy TEXT);
                       INSERT INTO document_versions VALUES ('preserved');
                       PRAGMA user_version=1;",
    )
    .unwrap();
    drop(old);
    assert!(open_database(&root, "procurement").is_err());
    let current = open_database_read_only(&root, "procurement").unwrap();
    let version = current
        .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
        .unwrap();
    assert_eq!(
        version, 1,
        "an earlier migration was committed despite a later failure"
    );
    assert_eq!(
        current
            .query_row("SELECT legacy FROM document_versions", [], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "preserved"
    );
    assert_eq!(
        current
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='drafts'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    drop(current);
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_snapshot_includes_uncheckpointed_wal_without_changing_live_journal() {
    let (root, workspace) = fixture("active-wal");
    let live = open_database(&root, "staff").unwrap();
    live.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
        INSERT INTO records VALUES('id-wal','sample','{}',0,'t','t');",
    )
    .unwrap();
    let backup = create_backup_impl(&workspace, Some("staff".into())).unwrap();
    assert_eq!(
        live.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    let mut zip = zip::ZipArchive::new(File::open(&backup.path).unwrap()).unwrap();
    std::io::copy(
        &mut zip.by_name("staff/data.sqlite3").unwrap(),
        &mut File::create(root.join("test.sqlite3")).unwrap(),
    )
    .unwrap();
    let copy = Connection::open(root.join("test.sqlite3")).unwrap();
    assert_eq!(
        copy.query_row("SELECT id FROM records", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "id-wal"
    );
    drop(copy);
    drop(live);
    drop(zip);
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_retains_last_restorable_full_copy_when_newer_copy_is_broken() {
    let (root, workspace) = fixture("corrupt-newest");
    let backup = create_backup_impl(&workspace, None).unwrap();
    std::thread::sleep(Duration::from_millis(25));
    fs::write(root.join("backups/later.sbkbackup"), b"incomplete").unwrap();
    rotate_backups_impl(&root, 1, 1).unwrap();
    assert!(Path::new(&backup.path).exists());
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_full_backup_reports_verified_scope_and_rejects_replaced_archive() {
    let (root, workspace) = fixture("health-report");
    let backup = create_backup_impl(&workspace, None).unwrap();
    assert_eq!(
        workspace_health_impl(&workspace).backup.verification.status,
        "verified"
    );
    fs::write(backup.path, b"invalid").unwrap();
    assert_ne!(
        workspace_health_impl(&workspace).backup.verification.status,
        "verified"
    );
    drop(workspace);
    fs::remove_dir_all(root).unwrap();
}

pub(super) fn linked_example(root: &Path) -> (PathBuf, String) {
    let relative = "attachments/staff/qa/scan.txt";
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"012345").unwrap();
    let sha = sha256_file(&path).unwrap();
    for (i, module) in MODULES.iter().enumerate() {
        let db = open_database(root, module).unwrap();
        let data = serde_json::json!({"amountKopecks":10001+i,"staffId":"qa","certificates":[{
            "attachment":{"relativePath":relative,"sizeBytes":6,"sha256":sha}
        }]})
        .to_string();
        db.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES ('qa',?1,?2,'then','then')",params![module,data]).unwrap();
        db.execute("INSERT INTO history(record_id,action,snapshot,created_at) VALUES ('qa','created',?1,'then')",[&data]).unwrap();
    }
    (path, sha)
}

#[test]
fn checkpoint_upgrades_once_and_restores_into_an_empty_workspace() {
    let (root, source) = fixture("migration-linked");
    let (path, sha) = linked_example(&root);
    open_database(&root, "staff")
        .unwrap()
        .execute_batch("DROP TABLE drafts; PRAGMA user_version=1;")
        .unwrap();
    for _ in 0..2 {
        let db = open_database(&root, "staff").unwrap();
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            database::SCHEMA_VERSION
        );
    }
    let points: Vec<_> = fs::read_dir(root.join("backups"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|s| s == "sqlite3"))
        .collect();
    assert_eq!(points.len(), 1);
    assert!(
        points[0]
            .file_stem()
            .unwrap()
            .to_str()
            .unwrap()
            .ends_with(&sha256_file(&points[0]).unwrap())
    );
    let before =
        Connection::open_with_flags(&points[0], rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(
        before
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    drop(before);
    let backup = backup_checks::scheduled(&source, "plain").unwrap();
    let check = verify_archive(source.runtime_root(), Path::new(&backup.path)).unwrap();
    assert_eq!(
        (
            check.modules.len(),
            check.records.len(),
            check.attachments,
            check.missing_links
        ),
        (MODULES.len(), MODULES.len(), 1, 0)
    );
    let (target, destination) = fixture("restore-linked");
    restore_backup_impl(&destination, Path::new(&backup.path)).unwrap();
    let mut total = 0;
    for module in MODULES {
        let db = open_database_read_only(&target, module).unwrap();
        let (id,amount,staff,history):(String,i64,String,String)=db.query_row(
            "SELECT id,json_extract(payload,'$.amountKopecks'),json_extract(payload,'$.staffId'),
             (SELECT snapshot FROM history WHERE record_id=records.id) FROM records",[],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!(check.records[module], 1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM records", [], |r| r.get::<_, u64>(0))
                .unwrap(),
            1
        );
        assert_eq!(id, "qa");
        assert_eq!(staff, "qa");
        let value: Value = serde_json::from_str(&history).unwrap();
        assert_eq!(value["amountKopecks"], amount);
        assert_eq!(value["certificates"][0]["attachment"]["sha256"], sha);
        total += amount;
    }
    assert_eq!(total, 80036);
    assert_eq!(
        sha256_file(&target.join(path.strip_prefix(&root).unwrap())).unwrap(),
        sha
    );
    drop(source);
    drop(destination);
    fs::remove_dir_all(root).unwrap();
    fs::remove_dir_all(target).unwrap();
}

#[test]
fn checkpoint_two_clients_no_viewer_writes_and_single_operation() {
    let (root, editor) = fixture("two-clients");
    let viewer = Workspace::for_test(root.clone(), true);
    assert!(editor.is_editor());
    assert!(!viewer.is_editor());
    let info = backup_checks::scheduled(&editor, "plain").unwrap();
    let path = Path::new(&info.path);
    let guard = backup_checks::storage_guard(&root).unwrap();
    assert!(backup_checks::storage_guard(&root).is_err());
    assert!(backup_checks::scheduled(&editor, "plain").is_err());
    drop(guard);
    let before = snapshot(&root);
    assert!(backup_checks::scheduled(&viewer, "plain").is_err());
    let check = verify_archive(viewer.runtime_root(), path).unwrap();
    backup_checks::record(&viewer, path, &check).unwrap();
    assert_eq!(
        workspace_health_impl(&viewer).backup.verification.status,
        "verified"
    );
    assert_eq!(before, snapshot(&root));
    editor.release_editor_on_exit().unwrap();
    viewer.acquire_editor_with_password("").unwrap();
    assert!(!editor.is_editor());
    assert!(viewer.is_editor());
    backup_checks::scheduled(&viewer, "plain").unwrap();
    assert!(
        rotate_backups_checked(&root, 1, 1, editor.runtime_root(), || editor
            .require_editor())
        .is_err()
    );
    assert_eq!(
        rotate_backups_checked(&root, 1, 1, viewer.runtime_root(), || viewer
            .require_editor())
        .unwrap(),
        1
    );
    assert_eq!(
        rotate_backups_checked(&root, 1, 1, viewer.runtime_root(), || viewer
            .require_editor())
        .unwrap(),
        0
    );
    drop(viewer);
    drop(editor);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_protected_schedule_never_falls_back_to_plaintext() {
    let (root, ws) = fixture("protected");
    let policy = r#"{"version":2,"protection":"session-password","backupHours":24}"#;
    open_database(&root, "settings")
        .unwrap()
        .execute(
            "INSERT INTO drafts(key,payload,updated_at) VALUES('backup-policy-v1',?1,'t')",
            [policy],
        )
        .unwrap();
    assert!(backup_checks::scheduled(&ws, "session-password").is_err());
    assert!(backup_checks::checkpoint(&ws).is_err());
    assert!(fs::read_dir(root.join("backups")).unwrap().next().is_none());
    let mirror = root.with_extension("mirror");
    fs::create_dir(&mirror).unwrap();
    let key = "synthetic QA password";
    backup_checks::session(
        &ws,
        Zeroizing::new(key.into()),
        Some(mirror.to_string_lossy().to_string()),
    )
    .unwrap();
    assert!(backup_checks::scheduled(&ws, "plain").is_err());
    let info = backup_checks::scheduled(&ws, "session-password").unwrap();
    assert!(info.file_name.ends_with(".sbkbackup.enc"));
    assert_eq!(
        sha256_file(Path::new(&info.path)).unwrap(),
        sha256_file(&mirror.join(&info.file_name)).unwrap()
    );
    let restored = ws.runtime_root().join("proof.sbkbackup");
    decrypt_backup(Path::new(&info.path), &restored, key).unwrap();
    assert_eq!(
        verify_archive(ws.runtime_root(), &restored)
            .unwrap()
            .modules
            .len(),
        MODULES.len()
    );
    assert_eq!(
        open_database_read_only(&root, "settings")
            .unwrap()
            .query_row(
                "SELECT payload FROM drafts WHERE key='backup-policy-v1'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        policy
    );
    fs::remove_dir_all(mirror).unwrap();
    assert!(
        backup_checks::scheduled(&ws, "session-password")
            .err()
            .unwrap()
            .contains("дополнительную")
    );
    assert!(fs::read_dir(root.join("backups")).unwrap().all(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".sbkbackup.enc")
    }));
    ws.release_editor_on_exit().unwrap();
    assert!(ws.backup_secret.lock().unwrap().is_none());
    drop(ws);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn checkpoint_damaged_attachment_stops_import_and_restore() {
    let (root, ws) = fixture("corrupt-attachment");
    let (path, _) = linked_example(&root);
    fs::write(path, b"999999").unwrap();
    let info = create_backup_impl(&ws, None).unwrap();
    let status = workspace_health_impl(&ws).backup.verification;
    assert_eq!(status.status, "incomplete");
    assert_eq!(status.receipt.unwrap().check.missing_links, 1);
    assert!(status.last_full.is_none());
    assert!(backup_checks::checkpoint(&ws).is_err());
    assert!(backup_checks::scheduled(&ws, "plain").is_err());
    let (empty, destination) = fixture("corrupt-destination");
    let before = snapshot(&empty);
    assert!(restore_backup_impl(&destination, Path::new(&info.path)).is_err());
    assert_eq!(before, snapshot(&empty));
    drop(destination);
    drop(ws);
    fs::remove_dir_all(root).unwrap();
    fs::remove_dir_all(empty).unwrap();
}

#[test]
fn checkpoint_no_space_or_disconnected_storage_preserves_originals() {
    let (root, ws) = fixture("capacity");
    linked_example(&root);
    let info = create_backup_impl(&ws, None).unwrap();
    let before = snapshot(&root);
    let path = Path::new(&info.path);
    assert!(
        restore_with_capacity(&ws, path, |_| Ok(0))
            .unwrap_err()
            .contains("места")
    );
    assert_eq!(before, snapshot(&root));
    assert!(
        restore_with_capacity(&ws, path, |_| Err(std::io::ErrorKind::NotConnected.into())).is_err()
    );
    assert_eq!(before, snapshot(&root));
    drop(ws);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn test98_legacy_workspace_preserves_links_history_and_files_before_and_after_upgrade() {
    use serde_json::json;
    let (root, source) = fixture("test98-legacy");
    // Start from the old two-table layout. No current defaults, drafts or
    // procurement extension tables are present when the viewer opens it.
    for module in MODULES {
        let db = Connection::open(database::database_path(&root, module).unwrap()).unwrap();
        db.execute_batch(
            "CREATE TABLE records (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, payload TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE INDEX idx_records_updated ON records(archived, updated_at DESC);
             CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL,
                action TEXT NOT NULL, snapshot TEXT, created_at TEXT NOT NULL);
             CREATE INDEX idx_history_record ON history(record_id, created_at DESC);
             PRAGMA user_version=1;"
        ).unwrap();
    }
    let contract_id = Uuid::new_v4().to_string();
    let staff_id = Uuid::new_v4().to_string();
    let procurement_id = Uuid::new_v4().to_string();
    let archived_id = Uuid::new_v4().to_string();
    let add_file = |module: &str, id: &str, name: &str, content: &[u8]| {
        let relative = format!("attachments/{module}/{id}/{name}");
        let path = root.join(&relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        json!({"id":name,"name":name,"fileName":name,"relativePath":relative,
            "sizeBytes":content.len(),"sha256":sha256_file(&path).unwrap(),"mimeType":"text/plain"})
    };
    let mut act = add_file(
        "contract-experience",
        &contract_id,
        "act.txt",
        b"synthetic act",
    );
    act["type"] = json!("Акт");
    let mut certificate = add_file("staff", &staff_id, "cert.txt", b"synthetic certificate");
    certificate["category"] = json!("certificate");
    let mut previous = add_file("staff", &staff_id, "previous.txt", b"previous file version");
    previous["category"] = json!("certificate");
    let contract = json!({"number":"QA-98","amount":98765.43,"stage":"Выполнен","documents":[act]});
    let employee = json!({"fullName":"Сотрудник для теста","documents":[certificate]});
    let old_employee = json!({"fullName":"Сотрудник для теста","documents":[previous]});
    let purchase = json!({
        "name":"Проверка связей","revision":2,
        "experience":[{"id":"exp","sourceModule":"contract-experience","sourceId":contract_id,
            "capturedAt":"2026-01-02","title":"QA-98","snapshot":contract}],
        "team":[{"id":"member","sourceModule":"staff","sourceId":staff_id,
            "capturedAt":"2026-01-02","title":"Сотрудник","snapshot":employee}],
        "goNoGoDecision":{"confirmed":"Не участвовать","inputRevision":2,"decidedAt":"2026-01-02"},
        "requirements":[{"id":"req","history":[{"id":"decision","fromStatus":"Требует уточнения",
            "toStatus":"Не подтверждено","changedAt":"2026-01-02","comment":"Нет подписи"}]}]
    });
    let old_purchase =
        json!({"revision":1,"goNoGoDecision":{"confirmed":"Решение не принято","inputRevision":1}});
    let archived = json!({"number":"Архив теста","documents":[]});
    let records = [
        ("contract-experience", &contract_id, &contract, false),
        ("contract-experience", &archived_id, &archived, true),
        ("staff", &staff_id, &employee, false),
        ("procurement", &procurement_id, &purchase, false),
    ];
    let history = [
        ("staff", &staff_id, "updated", &old_employee),
        ("procurement", &procurement_id, "updated", &old_purchase),
        ("contract-experience", &archived_id, "archived", &archived),
    ];
    for (module, id, payload, is_archived) in records {
        let db = Connection::open(database::database_path(&root, module).unwrap()).unwrap();
        db.execute(
            "INSERT INTO records(id,title,payload,archived,created_at,updated_at)
                    VALUES (?1,?2,?3,?4,'2026-01-01','2026-01-02')",
            params![id, module, payload.to_string(), is_archived],
        )
        .unwrap();
    }
    for (module, id, action, payload) in history {
        let db = Connection::open(database::database_path(&root, module).unwrap()).unwrap();
        db.execute("INSERT INTO history(record_id,action,snapshot,created_at) VALUES (?1,?2,?3,'2026-01-02')",
            params![id,action,payload.to_string()]).unwrap();
    }

    let verify_contents = |folder: &Path, version: i64| {
        for (module, id, payload, is_archived) in records {
            let db = open_optional_database_read_only(folder, module)
                .unwrap()
                .unwrap();
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                version
            );
            let record = db.query_row("SELECT id,title,payload,archived,created_at,updated_at FROM records WHERE id=?1",
                [id],parse_record).unwrap();
            assert_eq!(&record.id, id);
            assert_eq!(record.archived, is_archived);
            assert_eq!(&record.payload, payload);
            if module == "procurement" {
                for key in ["experience", "team"] {
                    let link = &record.payload[key][0];
                    let linked=open_database_read_only(folder,link["sourceModule"].as_str().unwrap()).unwrap()
                        .query_row("SELECT id,title,payload,archived,created_at,updated_at FROM records WHERE id=?1 AND archived=0",
                            [link["sourceId"].as_str().unwrap()],parse_record).unwrap();
                    assert_eq!(linked.payload, link["snapshot"]);
                }
            }
        }
        for (module, id, action, payload) in history {
            let db = open_database_read_only(folder, module).unwrap();
            let saved:String=db.query_row("SELECT snapshot FROM history WHERE record_id=?1 AND action=?2 AND created_at='2026-01-02'",
                params![id,action],|row|row.get(0)).unwrap();
            assert_eq!(&serde_json::from_str::<Value>(&saved).unwrap(), payload);
        }
        for (attachment, expected) in [
            (&act, "synthetic act"),
            (&certificate, "synthetic certificate"),
            (&previous, "previous file version"),
        ] {
            let path = folder.join(attachment["relativePath"].as_str().unwrap());
            assert_eq!(fs::read(&path).unwrap(), expected.as_bytes());
            assert_eq!(attachment["sha256"], sha256_file(&path).unwrap());
        }
    };
    {
        let viewer = Workspace::for_test(root.clone(), false);
        assert!(viewer.require_editor().is_err());
        let before = snapshot(&root);
        verify_contents(&viewer.root, 1);
        assert!(create_backup_impl(&viewer, None).is_err());
        assert_eq!(snapshot(&root), before);
    }
    let pre_upgrade = create_backup_impl(&source, None).unwrap();
    drop(source);
    for _ in 0..2 {
        let editor = Workspace::for_test(root.clone(), true);
        editor.require_editor().unwrap();
        for module in MODULES {
            initialize_module(&root, module).unwrap();
        }
        verify_contents(&root, database::SCHEMA_VERSION);
        assert_eq!(
            fs::read_dir(root.join("backups"))
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .unwrap()
                    .path()
                    .extension()
                    .is_some_and(|ext| ext == "sqlite3"))
                .count(),
            MODULES.len()
        );
    }
    let editor = Workspace::for_test(root.clone(), true);
    let post_upgrade = create_backup_impl(&editor, None).unwrap();
    // Recover both the rollback point and current state into distinct, empty
    // workspaces. In particular, previous.txt exists only in version history.
    for (archive, version) in [(pre_upgrade, 1), (post_upgrade, database::SCHEMA_VERSION)] {
        let path = Path::new(&archive.path);
        let verified = verify_archive(editor.runtime_root(), path).unwrap();
        assert_eq!(verified.modules.len(), MODULES.len());
        assert_eq!((verified.attachments, verified.missing_links), (3, 0));
        assert_eq!(verified.records["contract-experience"], 2);
        assert_eq!(verified.records["staff"], 1);
        assert_eq!(verified.records["procurement"], 1);
        let (target, destination) = fixture("test98-restore");
        assert!(!target.join("staff/data.sqlite3").exists());
        restore_backup_impl(&destination, path).unwrap();
        drop(destination);
        let viewer = Workspace::for_test(target.clone(), false);
        verify_contents(&viewer.root, version);
        drop(viewer);
        fs::remove_dir_all(target).unwrap();
    }
    drop(editor);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn interrupted_restore_prevents_writes_and_initialization_after_restart_but_preserves_backup_access()
 {
    let (root, editor) = fixture("restore-pending");
    linked_example(&root);
    let backup = create_backup_impl(&editor, None).unwrap();
    let pending = root.join(".sbk-restore-pending");
    fs::create_dir(&pending).unwrap();
    fs::write(pending.join("operation.json"), b"{}").unwrap();
    let saved = root.with_extension("rollback");
    fs::rename(root.join("staff"), &saved).unwrap();
    assert!(
        editor
            .require_editor()
            .unwrap_err()
            .contains("Восстановление")
    );
    assert!(!editor.is_editor());
    assert!(editor.acquire_editor_with_password("").is_err());
    drop(editor);
    let before = snapshot(&root);
    {
        let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
        assert!(viewer.recovery_view && !viewer.writable && !viewer.is_editor());
        assert!(viewer.access_message().contains("backups"));
        assert!(viewer.acquire_editor_with_password("").is_err());
        assert!(prepare_workspace_location(&root).is_err());
        assert!(ensure_workspace(&root).is_err());
        assert!(initialize_module(&root, "staff").is_err());
        assert!(!root.join("staff").exists());
        let checked = verify_archive(viewer.runtime_root(), Path::new(&backup.path)).unwrap();
        backup_checks::record(&viewer, Path::new(&backup.path), &checked).unwrap();
        assert_eq!(checked.missing_links, 0);
        assert_eq!(snapshot(&root), before);
        let other = root.with_extension("alternative");
        let pointer = other.join("workspace.txt");
        configure_workspace_location(&other, &pointer).unwrap();
        assert!(pointer.is_file());
        fs::remove_dir_all(other).unwrap();
    }
    fs::rename(&saved, root.join("staff")).unwrap();
    // Even when every directory exists, a mix of old and restored modules
    // remains unsafe until an operator has verified the full set.
    assert!(
        workspace::open_workspace_at(root.clone(), false, true)
            .unwrap()
            .recovery_view
    );
    fs::remove_file(pending.join("operation.json")).unwrap();
    let reopened = workspace::open_workspace_at(root.clone(), false, true).unwrap();
    reopened.require_editor().unwrap();
    drop(reopened);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn unknown_restore_state_stops_writes_without_claiming_data_corruption() {
    let (root, editor) = fixture("restore-unreadable");
    linked_example(&root);
    let path = root.join(".sbk-restore-pending");
    fs::write(&path, b"unexpected file").unwrap();
    let reason = editor.require_editor().unwrap_err();
    assert!(reason.contains("Не удалось проверить"));
    assert!(!reason.contains("поврежд"));
    assert!(!editor.is_editor());
    assert_eq!(fs::read(&path).unwrap(), b"unexpected file");
    fs::remove_file(path).unwrap();
    editor.acquire_editor_with_password("").unwrap();
    editor.require_editor().unwrap();
    drop(editor);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn restored_viewer_rechecks_databases_and_current_password_before_explicit_login() {
    let (root, editor) = fixture("restore-reconnect");
    linked_example(&root);
    let key = "synthetic restore passphrase";
    editor.set_access_password("", key).unwrap();
    editor.release_editor_on_exit().unwrap();
    drop(editor);
    let pending = root.join(".sbk-restore-pending");
    fs::create_dir(&pending).unwrap();
    fs::write(pending.join("test.json"), b"{}").unwrap();
    let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
    assert!(!viewer.can_write());
    assert!(reconnect_workspace_read_only(&viewer).is_err());
    let saved = root.with_extension("rollback");
    let file = root.join("staff/data.sqlite3");
    fs::rename(&file, &saved).unwrap();
    fs::remove_file(pending.join("test.json")).unwrap();
    assert!(reconnect_workspace_read_only(&viewer).is_err());
    assert!(viewer.acquire_editor_with_password(key).is_err());
    assert!(!file.exists());
    fs::write(&file, b"invalid").unwrap();
    assert!(viewer.acquire_editor_with_password(key).is_err());
    assert!(!viewer.can_write());
    fs::remove_file(&file).unwrap();
    fs::rename(&saved, &file).unwrap();
    let snapshot_before = snapshot(&root);
    reconnect_workspace_read_only(&viewer).unwrap();
    assert_eq!(snapshot(&root), snapshot_before);
    assert!(viewer.can_write() && !viewer.is_editor());
    assert!(viewer.recovery_notice().is_none());
    assert!(viewer.acquire_editor_with_password("").is_err());
    viewer.acquire_editor_with_password(key).unwrap();
    viewer.require_editor().unwrap();
    drop(viewer);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn existing_viewer_remembers_restore_until_all_modules_are_readable() {
    for reconnect in [false, true] {
        let (root, editor) = fixture("restore-existing-viewer");
        linked_example(&root);
        let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
        assert!(viewer.can_write() && !viewer.is_editor());
        editor.release_editor_on_exit().unwrap();
        let marker = root.join(".sbk-restore-pending");
        fs::create_dir(&marker).unwrap();
        fs::write(marker.join("op.json"), b"{}").unwrap();
        if reconnect {
            assert!(reconnect_workspace_read_only(&viewer).is_err());
        } else {
            assert!(viewer.acquire_editor_with_password("").is_err());
        }
        assert!(!viewer.can_write());
        let database = root.join("staff/data.sqlite3");
        let saved = root.with_extension("original");
        fs::rename(&database, &saved).unwrap();
        fs::write(&database, b"invalid").unwrap();
        fs::remove_file(marker.join("op.json")).unwrap();
        assert!(reconnect_workspace_read_only(&viewer).is_err());
        assert!(viewer.acquire_editor_with_password("").is_err());
        assert!(!viewer.is_editor());
        fs::remove_file(&database).unwrap();
        fs::rename(saved, &database).unwrap();
        reconnect_workspace_read_only(&viewer).unwrap();
        assert!(viewer.can_write() && !viewer.is_editor());
        viewer.acquire_editor_with_password("").unwrap();
        drop(viewer);
        drop(editor);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn restore_rejects_valid_sqlite_with_missing_fields_and_supports_v1_without_drafts() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE records(id TEXT); CREATE TABLE history(id INTEGER);")
        .unwrap();
    assert!(validate_restore_schema(&db, "staff", 1).is_err());
    db.execute_batch(
        "DROP TABLE records; CREATE TABLE records(id,title,payload,archived,created_at,updated_at)",
    )
    .unwrap();
    assert!(validate_restore_schema(&db, "staff", 1).is_err());
    db.execute_batch(
        "DROP TABLE history; CREATE TABLE history(id,record_id,action,snapshot,created_at)",
    )
    .unwrap();
    validate_restore_schema(&db, "staff", 1).unwrap();
    assert!(validate_restore_schema(&db, "staff", 2).is_err());
    db.execute_batch("CREATE TABLE drafts(key,payload,updated_at)")
        .unwrap();
    validate_restore_schema(&db, "staff", 3).unwrap();
}

#[test]
fn recovery_never_confuses_a_lost_proposals_database_with_an_old_workspace() {
    for directory in [false, true] {
        let (root, editor) = fixture("restore-proposals");
        linked_example(&root);
        let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
        editor.release_editor_on_exit().unwrap();
        let marker = root.join(".sbk-restore-pending");
        fs::create_dir(&marker).unwrap();
        fs::write(marker.join("op.json"), b"{}").unwrap();
        assert!(viewer.refresh_after_restore().is_err());
        let target = if directory {
            root.join("commercial-proposals")
        } else {
            root.join("commercial-proposals/data.sqlite3")
        };
        let saved = root.with_extension("before");
        fs::rename(&target, &saved).unwrap();
        let during = workspace::open_workspace_at(root.clone(), false, true).unwrap();
        fs::remove_file(marker.join("op.json")).unwrap();
        let before = snapshot(&root);
        for client in [&viewer, &during] {
            assert!(reconnect_workspace_read_only(client).is_err());
            assert!(client.acquire_editor_with_password("").is_err());
            assert!(!client.can_write());
        }
        assert!(!target.exists());
        assert_eq!(snapshot(&root), before);
        fs::rename(&saved, &target).unwrap();
        reconnect_workspace_read_only(&viewer).unwrap();
        viewer.acquire_editor_with_password("").unwrap();
        viewer.release_editor_on_exit().unwrap();
        drop(during);
        drop(viewer);
        drop(editor);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn previously_confirmed_seven_module_viewer_can_return_to_the_same_legacy_layout() {
    let (root, editor) = fixture("restore-old-layout");
    linked_example(&root);
    fs::remove_dir_all(root.join("commercial-proposals")).unwrap();
    let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
    assert!(viewer.permits_legacy_layout());
    editor.release_editor_on_exit().unwrap();
    let marker = root.join(".sbk-restore-pending");
    fs::create_dir(&marker).unwrap();
    fs::write(marker.join("op.json"), b"{}").unwrap();
    assert!(viewer.refresh_after_restore().is_err());
    fs::remove_file(marker.join("op.json")).unwrap();
    let before = snapshot(&root);
    reconnect_workspace_read_only(&viewer).unwrap();
    assert!(viewer.can_write() && !viewer.is_editor());
    assert_eq!(snapshot(&root), before);
    viewer.acquire_editor_with_password("").unwrap();
    viewer.release_editor_on_exit().unwrap();
    drop(viewer);
    drop(editor);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn legacy_viewer_remembers_proposals_added_by_a_second_client() {
    for channel in ["read", "reconnect", "poll"] {
        let (root, editor) = fixture("late-proposals");
        linked_example(&root);
        let module = "commercial-proposals";
        let directory = root.join(module);
        let saved = root.with_extension("later");
        fs::rename(&directory, &saved).unwrap();
        let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
        assert!(viewer.permits_legacy_layout());
        fs::rename(&saved, &directory).unwrap();
        match channel {
            "read" => assert!(
                open_workspace_database_read_only(&viewer, module)
                    .unwrap()
                    .is_some()
            ),
            "reconnect" => reconnect_workspace_read_only(&viewer).unwrap(),
            _ => {
                viewer.refresh_after_restore().unwrap();
            }
        }
        editor.release_editor_on_exit().unwrap();
        let marker = root.join(".sbk-restore-pending");
        fs::create_dir(&marker).unwrap();
        fs::write(marker.join("op.json"), b"{}").unwrap();
        fs::rename(&directory, &saved).unwrap();
        assert!(viewer.refresh_after_restore().is_err());
        fs::remove_file(marker.join("op.json")).unwrap();
        assert!(!viewer.permits_legacy_layout());
        assert!(viewer.acquire_editor_with_password("").is_err());
        assert!(!directory.exists());
        fs::rename(saved, directory).unwrap();
        reconnect_workspace_read_only(&viewer).unwrap();
        assert!(viewer.can_write());
        drop(viewer);
        drop(editor);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn empty_legacy_claim_cannot_recreate_missing_staff_before_first_observation() {
    let (root, editor) = fixture("removed-before-launch");
    linked_example(&root);
    editor.release_editor_on_exit().unwrap();
    let pending = root.join(".sbk-restore-pending");
    fs::create_dir(&pending).unwrap();
    let claim = pending.join("test.json");
    fs::write(&claim, b"{}").unwrap();
    let database = root.join("staff/data.sqlite3");
    let saved = root.join("saved.sqlite3");
    fs::rename(&database, &saved).unwrap();
    fs::remove_file(claim).unwrap();
    let before = snapshot(&root);
    let viewer = workspace::open_workspace_at(root.clone(), false, true).unwrap();
    assert!(viewer.recovery_view && !viewer.is_editor());
    assert!(switch_workspace_mode_inner(&viewer, true, "").is_err());
    assert!(initialize_module(&root, "staff").is_err());
    assert!(ensure_workspace(&root).is_err());
    assert!(prepare_workspace_location(&root).is_err());
    assert_eq!(snapshot(&root), before);
    fs::rename(saved, &database).unwrap();
    reconnect_workspace_read_only(&viewer).unwrap();
    assert!(!viewer.is_editor());
    switch_workspace_mode_inner(&viewer, true, "").unwrap();
    viewer.release_editor_on_exit().unwrap();
    fs::remove_dir_all(root).unwrap();
}
