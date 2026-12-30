use super::*;
use serde_json::json;

thread_local! {
    pub(super) static RELEASE_BEFORE_COMMIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn fixture() -> (PathBuf, Workspace) {
    let root = std::env::temp_dir().join(format!("sbk-archive-{}", Uuid::new_v4()));
    workspace::ensure_workspace(&root).unwrap();
    for module in MODULES {
        drop(open_database(&root, module).unwrap());
    }
    let editor = Workspace::for_test(root.clone(), true);
    (root, editor)
}

fn seed(db: &Connection, id: &str, archived: bool, payload: &Value) {
    db.execute(
        "INSERT INTO records VALUES(?1,'Тест',?2,?3,'created','v1')",
        params![id, payload.to_string(), archived],
    )
    .unwrap();
    db.execute(
        "INSERT INTO history(record_id,action,created_at) VALUES(?1,'created','created')",
        [id],
    )
    .unwrap();
}

fn history(db: &Connection) -> Vec<String> {
    db.prepare("SELECT action FROM history ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn get(db: &Connection, id: &str) -> StoredRecord {
    db.query_row(
        "SELECT id,title,payload,archived,created_at,updated_at FROM records WHERE id=?1",
        [id],
        parse_record,
    )
    .unwrap()
}

#[test]
fn six_sections_round_trip_after_reopening_preserves_cross_links_bytes_and_history() {
    let (root, editor) = fixture();
    let path = "attachments/staff/one/акт.pdf";
    fs::create_dir_all(root.join("attachments/staff/one")).unwrap();
    fs::write(root.join(path), b"binary\0data").unwrap();
    let payload = json!({"procurementId":"one","staffIds":["one"],"source":{"recordId":"one"},
        "documents":[{"relativePath":path,"sha256":sha256_file(&root.join(path)).unwrap()}]});
    let modules = [
        "calculator",
        "staff",
        "contract-experience",
        "procurement",
        "commercial-proposals",
        "tender-calendar",
    ];
    for module in modules {
        let db = open_database(&root, module).unwrap();
        seed(&db, "one", false, &payload);
        seed(&db, "two", false, &json!({}));
        drop(db);
        assert_eq!(
            set_archived(&editor, module, &["one".into(), "two".into()], true).unwrap(),
            2
        );
        let db = open_database_read_only(&root, module).unwrap();
        assert!(get(&db, "one").archived && get(&db, "two").archived);
        assert_eq!(get(&db, "one").payload, payload);
    }
    drop(editor);
    let next = Workspace::for_test(root.clone(), true);
    for module in modules {
        assert_eq!(
            set_archived(&next, module, &["one".into()], false).unwrap(),
            1
        );
        let db = open_database_read_only(&root, module).unwrap();
        let row = get(&db, "one");
        assert!(!row.archived && get(&db, "two").archived);
        assert_eq!(row.payload, payload);
        assert_eq!(row.created_at, "created");
        assert_eq!(
            history(&db),
            ["created", "created", "archived", "archived", "restored"]
        );
        assert_eq!(
            db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }
    assert_eq!(fs::read(root.join(path)).unwrap(), b"binary\0data");
    drop(next);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn viewer_lost_access_duplicates_mixed_states_and_deleted_rows_cannot_partially_commit() {
    let (root, editor) = fixture();
    let viewer = Workspace::for_test(root.clone(), true);
    let db = open_database(&root, "staff").unwrap();
    seed(&db, "a", true, &json!({}));
    seed(&db, "b", false, &json!({}));
    let ids = ["a".to_string()];
    assert_eq!(set_archived(&editor, "staff", &[], true).unwrap(), 0);
    assert_eq!(delete(&editor, "staff", &[], None).unwrap(), 0);
    assert!(set_archived(&viewer, "staff", &ids, false).is_err());
    assert!(delete(&viewer, "staff", &ids, None).is_err());
    for last in ["missing", "a", "b", ""] {
        let selection = ["a".into(), last.into()];
        assert!(set_archived(&editor, "staff", &selection, false).is_err());
        assert!(delete(&editor, "staff", &selection, None).is_err());
    }
    assert!(delete(&editor, "staff", &ids, Some(&["v0".into()])).is_err());
    assert!(delete(&editor, "staff", &ids, Some(&[])).is_err());
    editor.release_editor_on_exit().unwrap();
    assert!(set_archived(&editor, "staff", &ids, false).is_err());
    assert!(delete(&editor, "staff", &ids, None).is_err());
    assert!(get(&db, "a").archived && !get(&db, "b").archived);
    assert_eq!(get(&db, "a").updated_at, "v1");
    assert_eq!(history(&db), ["created", "created"]);
    drop((db, viewer, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn history_failure_rolls_back_status_timestamp_and_earlier_rows() {
    let (root, editor) = fixture();
    let db = open_database(&root, "staff").unwrap();
    for id in ["a", "b"] {
        seed(&db, id, false, &json!({}));
    }
    db.execute_batch(
        "CREATE TRIGGER stop_history BEFORE INSERT ON history
        WHEN NEW.record_id='b' BEGIN SELECT RAISE(ABORT,'history failed'); END;",
    )
    .unwrap();
    for ids in [vec!["b".into()], vec!["a".into(), "b".into()]] {
        assert!(
            set_archived(&editor, "staff", &ids, true)
                .unwrap_err()
                .contains("history failed")
        );
        for id in ["a", "b"] {
            let row = get(&db, id);
            assert!(!row.archived);
            assert_eq!(row.updated_at, "v1");
        }
        assert_eq!(history(&db), ["created", "created"]);
    }
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn permanent_delete_keeps_drafts_history_other_modules_and_unrelated_files() {
    let (root, editor) = fixture();
    let db = open_database(&root, "staff").unwrap();
    let other = open_database(&root, "procurement").unwrap();
    let dir = root.join("attachments/staff/a");
    fs::create_dir_all(&dir).unwrap();
    let document = |name: &str| {
        fs::write(dir.join(name), name).unwrap();
        json!({"relativePath":format!("attachments/staff/a/{name}")})
    };
    let files = ["shared", "draft", "history", "active", "private"].map(document);
    let _extra = document("unrelated");
    seed(&db, "a", true, &json!({"documents":files}));
    seed(&db, "b", true, &json!({}));
    seed(&db, "c", false, &files[3]);
    seed(
        &other,
        "p",
        false,
        &json!({"proof":{"documents":[files[0]]}}),
    );
    db.execute(
        "INSERT INTO drafts VALUES ('draft',?1,'now')",
        [files[1].to_string()],
    )
    .unwrap();
    db.execute(
        "UPDATE history SET snapshot=?1 WHERE record_id='c'",
        [files[2].to_string()],
    )
    .unwrap();
    db.execute(
        "UPDATE history SET snapshot=?1 WHERE record_id='a'",
        [document("old").to_string()],
    )
    .unwrap();
    let ids = ["a".into(), "b".into()];
    assert!(delete(&editor, "staff", &ids, Some(&["v1".into(), "stale".into()])).is_err());
    assert_eq!(history(&db).len(), 3);
    assert_eq!(fs::read(dir.join("private")).unwrap(), b"private");
    assert_eq!(
        delete(&editor, "staff", &ids, Some(&["v1".into(), "v1".into()])).unwrap(),
        2
    );
    assert_eq!(history(&db), ["created"]);
    assert_eq!(
        db.query_row("SELECT count(*) FROM records", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    for name in ["shared", "draft", "history", "active", "unrelated"] {
        assert_eq!(fs::read(dir.join(name)).unwrap(), name.as_bytes());
    }
    for name in ["private", "old"] {
        assert!(!dir.join(name).exists());
    }
    drop((db, other, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn contracts_referenced_by_ledger_can_be_restored_but_not_purged() {
    let (root, editor) = fixture();
    let module = "contract-experience";
    let db = open_database(&root, module).unwrap();
    seed(&db, "c", true, &json!({"payments":{"versions":[]}}));
    let ledger = json!({"revision":4,"audit":[],"operations":[{"allocations":[{"contractId":"c","amount":4500}]}]});
    db.execute(
        "INSERT INTO drafts VALUES (?1,?2,'now')",
        params![payment_store::KEY, ledger.to_string()],
    )
    .unwrap();
    assert!(
        delete(&editor, module, &["c".into()], None)
            .unwrap_err()
            .contains("журналом оплат")
    );
    assert_eq!(
        set_archived(&editor, module, &["c".into()], false).unwrap(),
        1
    );
    assert_eq!(payment_store::read(&db).unwrap(), Some(ledger));
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn transferred_payment_preserves_earlier_contracts_and_receipt_documents_on_bulk_delete() {
    let (root, editor) = fixture();
    let module = "contract-experience";
    let db = open_database(&root, module).unwrap();
    let path = "attachments/contract-experience/proof/receipt.pdf";
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"payment").unwrap();
    for id in ["free", "source", "target", "prior", "proof"] {
        seed(&db, id, true, &json!({}));
    }
    db.execute(
        "UPDATE history SET snapshot=?1 WHERE record_id='proof'",
        [json!({"documents":[{"id":"receipt", "relativePath":path}]}).to_string()],
    )
    .unwrap();
    let ledger = json!({
        "revision":4,
        "operations":[{"id":"op","attachmentId":"receipt","allocations":[{"contractId":"target"}],
                       "history":[{"allocations":[{"contractId":"source"}]},{"allocations":[]}]}],
        "audit":[{"prior":[{"allocations":[{"contractId":"prior"}]}]}]
    });
    db.execute(
        "INSERT INTO drafts VALUES (?1,?2,'now')",
        params![payment_store::KEY, ledger.to_string()],
    )
    .unwrap();
    for id in ["source", "target", "prior", "proof"] {
        for ids in [vec![id.into()], vec!["free".into(), id.into()]] {
            assert_eq!(
                delete(&editor, module, &ids, None).unwrap_err(),
                PAYMENT_LINK
            );
            assert!(get(&db, "free").archived && get(&db, id).archived);
            assert_eq!(history(&db).len(), 5);
            assert_eq!(fs::read(&file).unwrap(), b"payment");
        }
    }
    assert_eq!(delete(&editor, module, &["free".into()], None).unwrap(), 1);
    assert_eq!(
        set_archived(&editor, module, &["source".into(), "target".into()], false).unwrap(),
        2
    );
    assert_eq!(payment_store::read(&db).unwrap(), Some(ledger));
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn unreadable_allocations_cannot_authorize_purge() {
    let (root, editor) = fixture();
    let module = "contract-experience";
    let db = open_database(&root, module).unwrap();
    seed(&db, "a", true, &json!({}));
    for history in [json!({}), json!([{}]), json!([{"allocations":[{}]}])] {
        let ledger =
            json!({"revision":3,"audit":[],"operations":[{"allocations":[],"history":history}]});
        db.execute(
            "INSERT OR REPLACE INTO drafts VALUES (?1,?2,'now')",
            params![payment_store::KEY, ledger.to_string()],
        )
        .unwrap();
        assert_eq!(
            delete(&editor, module, &["a".into()], None).unwrap_err(),
            DAMAGED_LEDGER
        );
        assert!(get(&db, "a").archived);
    }
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn losing_the_editor_right_before_commit_rolls_back_archive_purge_and_snapshot_restore() {
    for action in ["archive", "restore", "delete", "version"] {
        let (root, editor) = fixture();
        let db = open_database(&root, "staff").unwrap();
        let archived = matches!(action, "restore" | "delete");
        let path = "attachments/staff/a/keep.pdf";
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"proof").unwrap();
        let payload = json!({"fullName":"Current","documents":[{"relativePath":path}]});
        seed(&db, "a", archived, &payload);
        seed(&db, "b", archived, &json!({}));
        db.execute(
            "UPDATE history SET snapshot=?1 WHERE record_id='a'",
            [json!({"fullName":"Older"}).to_string()],
        )
        .unwrap();
        let version: i64 = db
            .query_row("SELECT id FROM history WHERE record_id='a'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let ids = ["a".into(), "b".into()];
        RELEASE_BEFORE_COMMIT.set(true);
        let result = match action {
            "version" => restore_snapshot(&editor, "staff", "a", version),
            "delete" => delete(&editor, "staff", &ids, None).map(|_| ()),
            _ => set_archived(&editor, "staff", &ids, !archived).map(|_| ()),
        };
        assert!(result.unwrap_err().contains("только для просмотра"));
        assert!(!editor.is_editor());
        assert_eq!(history(&db), ["created", "created"]);
        assert_eq!(get(&db, "a").payload, payload);
        for id in ids {
            let row = get(&db, &id);
            assert_eq!(row.archived, archived);
            assert_eq!(row.updated_at, "v1");
        }
        assert_eq!(fs::read(&file).unwrap(), b"proof");
        drop((db, editor));
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn unreadable_reference_or_external_link_cancels_cleanup_and_deletion() {
    let (root, editor) = fixture();
    let db = open_database(&root, "staff").unwrap();
    let doc = json!({"relativePath":"attachments/staff/a/test.pdf"});
    seed(&db, "a", true, &doc);
    let dir = root.join("attachments/staff/a");
    fs::create_dir_all(&dir).unwrap();
    let outside = root.join("outside.pdf");
    fs::write(&outside, b"keep").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, dir.join("test.pdf")).unwrap();
    db.execute("INSERT INTO drafts VALUES ('damaged','invalid','now')", [])
        .unwrap();
    assert!(
        delete(&editor, "staff", &["a".into()], None)
            .unwrap_err()
            .contains("ссылки")
    );
    db.execute("DELETE FROM drafts", []).unwrap();
    #[cfg(unix)]
    assert!(
        delete(&editor, "staff", &["a".into()], None)
            .unwrap_err()
            .contains("путь")
    );
    assert!(get(&db, "a").archived);
    assert_eq!(history(&db), ["created"]);
    assert_eq!(fs::read(&outside).unwrap(), b"keep");
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn busy_database_explains_retry_without_changing_records_history_or_files() {
    let (root, editor) = fixture();
    let db = open_database(&root, "staff").unwrap();
    let path = "attachments/staff/archived/private.txt";
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"preserve").unwrap();
    seed(&db, "active", false, &json!({}));
    seed(
        &db,
        "archived",
        true,
        &json!({"documents":[{"relativePath":path}]}),
    );
    let active = ["active".into()];
    let archived = ["archived".into()];
    let versions = ["v1".into()];

    // Hold a real writer reservation on a second SQLite connection.
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    for result in [
        set_archived(&editor, "staff", &active, true),
        set_archived(&editor, "staff", &archived, false),
        delete(&editor, "staff", &archived, Some(&versions)),
    ] {
        assert_eq!(
            result.unwrap_err(),
            "База данных занята. Подождите несколько секунд и повторите действие."
        );
    }
    db.execute_batch("ROLLBACK").unwrap();
    assert_eq!(history(&db), ["created", "created"]);
    for (id, flag) in [("active", false), ("archived", true)] {
        let row = get(&db, id);
        assert_eq!(row.archived, flag);
        assert_eq!(row.updated_at, "v1");
    }
    assert_eq!(fs::read(&file).unwrap(), b"preserve");

    assert_eq!(
        delete(&editor, "staff", &archived, Some(&versions)).unwrap(),
        1
    );
    assert!(!file.exists());
    assert_eq!(set_archived(&editor, "staff", &active, true).unwrap(), 1);
    assert_eq!(set_archived(&editor, "staff", &active, false).unwrap(), 1);
    assert!(!get(&db, "active").archived);
    assert_eq!(history(&db), ["created", "archived", "restored"]);
    drop((db, editor));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn wrapped_database_errors_preserve_access_and_unrelated_failures() {
    for message in [
        "Не удалось включить безопасный журнал: database is locked",
        "database table is locked: records",
        "SQLITE_BUSY",
    ] {
        assert_eq!(database_message(message.into()), DATABASE_BUSY);
    }
    for message in [
        "Блокировка общей папки потеряна",
        "Не удалось настроить ожидание блокировки: invalid value",
        "database disk image is malformed",
        "Записи удалены. Часть файлов осталась в хранилище.",
    ] {
        assert_eq!(database_message(message.into()), message);
    }
}
