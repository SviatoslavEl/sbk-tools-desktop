//! Single and bulk actions use the same transaction. The caller holds AppState.maintenance.
use super::*;
use crate::diagnostics::ErrorCategory;

const CONFLICT: &str = "Состав или состояние записей изменилось. Обновите архив и проверьте выбор.";

const DATABASE_BUSY: &str = "База данных занята. Подождите несколько секунд и повторите действие.";

fn sqlite_error(error: rusqlite::Error) -> String {
    use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
    match error.sqlite_error_code() {
        Some(DatabaseBusy | DatabaseLocked) => DATABASE_BUSY.into(),
        _ => error.to_string(),
    }
}

// Shared database helpers already return strings. Leave editor lock and
// access failures untouched so the UI can still invalidate a lost session.
fn database_message(message: String) -> String {
    if ErrorCategory::from_message(&message) == ErrorCategory::Locked
        && (message.contains("database ") || message.contains("SQLITE_"))
    {
        DATABASE_BUSY.into()
    } else {
        message
    }
}

fn validate_ids(ids: &[String]) -> Result<(), String> {
    if ids.len() > 50_000 {
        return Err("Слишком много записей для одной операции".into());
    }
    if ids.iter().any(|id| id.trim().is_empty())
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
    {
        return Err(CONFLICT.into());
    }
    Ok(())
}

pub(super) fn set_archived(
    workspace: &Workspace,
    module: &str,
    ids: &[String],
    archived: bool,
) -> Result<usize, String> {
    workspace.require_editor()?;
    validate_ids(ids)?;
    if ids.is_empty() {
        return Ok(0);
    }
    let mut db = open_database(&workspace.root, module).map_err(database_message)?;
    let tx = db.transaction().map_err(sqlite_error)?;
    let now = Utc::now().to_rfc3339();
    let action = if archived { "archived" } else { "restored" };
    {
        let mut update = tx
            .prepare(
                "UPDATE records SET archived = ?1, updated_at = ?2 WHERE id = ?3 AND archived = ?4",
            )
            .map_err(sqlite_error)?;
        let mut history = tx.prepare(
            "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, ?2, NULL, ?3)"
        ).map_err(sqlite_error)?;
        for id in ids {
            let count = update
                .execute(params![archived, now, id, !archived])
                .map_err(sqlite_error)?;
            if count != 1 {
                return Err(CONFLICT.into());
            }
            history
                .execute(params![id, action, now])
                .map_err(sqlite_error)?;
        }
    }
    tx.commit().map_err(sqlite_error)?;
    Ok(ids.len())
}

fn check_payments(db: &Connection, ids: &[String]) -> Result<(), String> {
    let Some(ledger) = payment_store::read(db).map_err(database_message)? else {
        return Ok(());
    };
    let selected: HashSet<_> = ids.iter().map(String::as_str).collect();
    for op in ledger["operations"].as_array().into_iter().flatten() {
        for allocation in op["allocations"].as_array().into_iter().flatten() {
            if allocation["contractId"]
                .as_str()
                .is_some_and(|id| selected.contains(id))
            {
                return Err("Договор связан с журналом оплат. Его можно восстановить или оставить в архиве.".into());
            }
        }
    }
    Ok(())
}

// Keep only files explicitly owned by these rows. Never remove an entire
// directory: files may still be used by a different card, draft or history.
fn read_paths(
    db: &Connection,
    filter: Option<&str>,
    mut visit: impl FnMut(String),
) -> Result<(), String> {
    let (query, params) = match filter {
        Some(id) => (
            "SELECT payload FROM records WHERE id = ?1
            UNION ALL SELECT snapshot FROM history WHERE record_id = ?1 AND snapshot IS NOT NULL",
            vec![id],
        ),
        None => (
            "SELECT payload FROM records
            UNION ALL SELECT snapshot FROM history WHERE snapshot IS NOT NULL
            UNION ALL SELECT payload FROM drafts",
            vec![],
        ),
    };
    let mut statement = db.prepare(query).map_err(sqlite_error)?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(params), |row| {
            row.get::<_, String>(0)
        })
        .map_err(sqlite_error)?;
    for row in rows {
        let text = row.map_err(sqlite_error)?;
        let value: Value = serde_json::from_str(&text)
            .map_err(|_| "Не удалось проверить ссылки на вложения. Проверьте целостность базы.")?;
        for path in attachments::managed_paths(&value) {
            visit(path);
        }
    }
    Ok(())
}

fn cleanup_plan(
    root: &Path,
    module: &str,
    tx: &Connection,
    mut files: HashMap<String, String>,
) -> Result<Vec<PathBuf>, String> {
    // tx already excludes the deleted records and their history. Check all
    // other references while exclusive editor access is still held.
    for other in MODULES {
        if files.is_empty() {
            return Ok(Vec::new());
        }
        let mut keep = |path: String| {
            files.remove(&path.to_lowercase());
        };
        if module == other {
            read_paths(tx, None, &mut keep)?;
        } else if let Some(db) =
            open_optional_database_read_only(root, other).map_err(database_message)?
        {
            read_paths(&db, None, &mut keep)?;
        }
    }
    let root = root
        .canonicalize()
        .map_err(|_| "Рабочая папка недоступна")?;
    let mut plan = Vec::new();
    for relative in files.into_values() {
        let file = root.join(relative);
        match file.canonicalize() {
            Ok(path) if path == file && file.is_file() => plan.push(file),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err("Не удалось подтвердить путь вложения. Удаление отменено.".into()),
        }
    }
    Ok(plan)
}

pub(super) fn delete(
    workspace: &Workspace,
    module: &str,
    ids: &[String],
    expected_updated_at: Option<&[String]>,
) -> Result<usize, String> {
    workspace.require_editor()?;
    validate_ids(ids)?;
    if expected_updated_at.is_some_and(|times| times.len() != ids.len()) {
        return Err(CONFLICT.into());
    }
    if ids.is_empty() {
        return Ok(0);
    }
    let mut db = open_database(&workspace.root, module).map_err(database_message)?;
    let tx = db.transaction().map_err(sqlite_error)?;
    if module == "contract-experience" {
        check_payments(&tx, ids)?;
    }
    let mut files = HashMap::new();
    for (index, id) in ids.iter().enumerate() {
        let expected = expected_updated_at.map(|times| &times[index]);
        let valid: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM records WHERE id=?1 AND archived=1 AND (?2 IS NULL OR updated_at=?2))",
            params![id, expected], |row| row.get(0),
        ).map_err(sqlite_error)?;
        if !valid {
            return Err(CONFLICT.into());
        }
        let prefix = format!("attachments/{module}/{}/", safe_file_name(id));
        read_paths(&tx, Some(id), |path| {
            if let Some(name) = path.strip_prefix(&prefix)
                && !name.is_empty()
                && !name.contains(['/', ':', '\\', '\0'])
                && !matches!(name, "." | "..")
            {
                files.insert(path.to_lowercase(), path);
            }
        })?;
        tx.execute("DELETE FROM history WHERE record_id=?1", [id])
            .map_err(sqlite_error)?;
        tx.execute("DELETE FROM records WHERE id=?1", [id])
            .map_err(sqlite_error)?;
    }
    let plan = cleanup_plan(&workspace.root, module, &tx, files)?;
    workspace.require_editor()?;
    tx.commit().map_err(sqlite_error)?;
    // SQL rollback must never strand a live record without its files.
    let mut failed = false;
    for file in plan {
        if fs::remove_file(&file).is_err() {
            failed = true;
        } else if let Some(dir) = file.parent() {
            let _ = fs::remove_dir(dir); // Only empty directories.
        }
    }
    if failed {
        return Err(
            "Записи удалены. Часть файлов осталась в хранилище. Проверьте вложения в настройках."
                .into(),
        );
    }
    Ok(ids.len())
}

#[cfg(test)]
mod tests;
