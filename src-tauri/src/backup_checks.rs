//! Receipts describe a prior deep verification. The status timer checks size
//! and timestamp only. Rotation additionally authenticates the archive digest.
use super::*;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    pub file_name: String,
    pub size_bytes: u64,
    pub modified_at: String,
    pub checked_at: String,
    pub check: BackupVerification,
}

impl Receipt {
    pub fn complete(&self) -> bool {
        self.check.missing_links == 0
            && self.check.modules.len() == MODULES.len()
            && MODULES
                .iter()
                .all(|m| self.check.modules.iter().any(|r| r == m))
    }
}

fn receipt_path(root: &Path, name: &str) -> PathBuf {
    let digest = Sha256::digest(name.as_bytes());
    root.join("logs")
        .join(format!("backup-check-{digest:x}.json"))
}

pub(super) fn record(
    workspace: &Workspace,
    path: &Path,
    check: &BackupVerification,
) -> Result<(), String> {
    // Verification in viewer mode and for files outside this workspace is read-only.
    if path.parent() != Some(workspace.root.join("backups").as_path()) || !workspace.is_editor() {
        return Ok(());
    }
    let file_name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("Некорректное имя копии")?;
    safe_backup_name(file_name)?;
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Для проверки выберите обычный файл".into());
    }
    let report = Receipt {
        file_name: file_name.into(),
        size_bytes: meta.len(),
        modified_at: chrono::DateTime::<Utc>::from(meta.modified().map_err(|e| e.to_string())?)
            .to_rfc3339(),
        checked_at: Utc::now().to_rfc3339(),
        check: check.clone(),
    };
    workspace.require_editor()?;
    atomic_write(
        &receipt_path(&workspace.root, file_name),
        &serde_json::to_vec(&report).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("Копия проверена, но отчёт сохранить не удалось. {e}"))
}

pub(super) fn read(root: &Path, name: &str, size: u64, modified: &str) -> Option<Receipt> {
    let path = receipt_path(root, name);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 64 * 1024 {
        return None;
    }
    let r: Receipt = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (r.file_name == name
        && r.size_bytes == size
        && r.modified_at == modified
        && r.check.sha256.len() == 64)
        .then_some(r)
}

pub(super) fn health(root: &Path, rows: &[HealthBackup]) -> HealthVerification {
    let latest = rows
        .first()
        .and_then(|b| read(root, &b.file_name, b.size_bytes, &b.modified_at));
    let full = latest.clone().filter(Receipt::complete).or_else(|| {
        rows.iter()
            .skip(1)
            .filter_map(|b| read(root, &b.file_name, b.size_bytes, &b.modified_at))
            .find(Receipt::complete)
    });
    let (status, message) = match &latest {
        None => (
            "not-recorded",
            "У последнего файла нет актуального отчёта. Проверьте копию в настройках.",
        ),
        Some(r) if r.check.missing_links > 0 => (
            "incomplete",
            "Есть ссылки на отсутствующие или изменённые вложения. Проверьте исходные документы.",
        ),
        Some(r) if !r.complete() => (
            "partial",
            "Проверена только часть разделов. Создайте полную копию.",
        ),
        Some(_) => (
            "verified",
            "На дату проверки состав, SHA-256 и базы совпали. При обновлении статуса сверены размер и время изменения, содержимое повторно не читалось.",
        ),
    };
    HealthVerification {
        status,
        message: message.into(),
        receipt: latest,
        last_full: full,
    }
}

pub(super) fn forget(root: &Path, path: &Path) {
    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
        let _ = fs::remove_file(receipt_path(root, name));
    }
}

// Older/unencrypted backups may not have a receipt. Revalidate one if necessary.
// If no recovery point can be established, leave all candidates for manual review.
pub(super) fn retained(
    root: &Path,
    files: &[(PathBuf, std::time::SystemTime)],
    runtime: &Path,
) -> Result<Option<PathBuf>, String> {
    for (path, time) in files {
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Некорректное имя копии")?;
        let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
        let modified = chrono::DateTime::<Utc>::from(*time).to_rfc3339();
        if let Some(report) = read(root, name, size, &modified) {
            if report.complete() && sha256_file(path)? == report.check.sha256 {
                return Ok(Some(path.clone()));
            }
        } else if name.ends_with(".sbkbackup")
            && let Ok(check) = verify_archive(runtime, path)
            && check.modules.len() == MODULES.len()
            && check.missing_links == 0
        {
            return Ok(Some(path.clone()));
        }
    }
    Ok(None)
}

#[derive(Clone)]
pub(crate) struct SessionProtection {
    pub password: Zeroizing<String>,
    pub mirror: Option<PathBuf>,
}

pub(super) fn storage_guard(root: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .truncate(false)
        .create(true)
        .open(root.join("logs/.backup-operation.lock"))
        .map_err(|e| format!("Блокировка резервирования недоступна. {e}"))?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|_|"Другой редактор уже создаёт или проверяет резервные копии. Дождитесь окончания операции.")?;
    Ok(file)
}

pub(super) fn session_secret(workspace: &Workspace) -> Result<Option<SessionProtection>, String> {
    let file = database::database_path(&workspace.root, "settings")?;
    if !file.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let db = open_database_read_only(&workspace.root, "settings")?;
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if version < 2 {
        return Ok(None);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT payload FROM drafts WHERE key='backup-policy-v1'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(raw) = raw else { return Ok(None) };
    let data: Value =
        serde_json::from_str(&raw).map_err(|_| "Политика резервирования повреждена")?;
    match (data["version"].as_u64(), data.get("protection")) {
        (Some(1), None) => Ok(None),
        (Some(2), Some(value)) if value == "session-password" => {
            let secret = workspace
                .backup_secret
                .lock()
                .map_err(|_| "Пароль недоступен")?
                .clone();
            secret.map(Some).ok_or_else(||
                "Задайте пароль защищённых копий для этого сеанса в настройках. Открытая копия не создавалась.".into())
        }
        _ => Err("Настройки защиты резервных копий неизвестны. Создание остановлено.".into()),
    }
}

pub(super) fn checkpoint(workspace: &Workspace) -> Result<(), String> {
    workspace.require_editor()?;
    let info = create_backup_impl(workspace, None)
        .map_err(|e| format!("Не удалось создать точку восстановления до импорта. {e}"))?;
    workspace.require_editor()?;
    require_complete(workspace, &info).map_err(|e| format!("Импорт отменён. {e}"))?;
    workspace.require_editor()
}

fn require_complete(workspace: &Workspace, info: &BackupInfo) -> Result<(), String> {
    let meta = fs::metadata(&info.path).map_err(|e| e.to_string())?;
    let modified =
        chrono::DateTime::<Utc>::from(meta.modified().map_err(|e| e.to_string())?).to_rfc3339();
    let receipt = read(&workspace.root, &info.file_name, meta.len(), &modified)
        .ok_or("Не удалось подтвердить точку восстановления.")?;
    if !receipt.complete() || sha256_file(Path::new(&info.path))? != receipt.check.sha256 {
        return Err(
            "Полнота копии не подтверждена. Сверьте исходные вложения и файл архива.".into(),
        );
    }
    Ok(())
}

pub(super) fn session(
    workspace: &Workspace,
    password: Zeroizing<String>,
    mirror: Option<String>,
) -> Result<(), String> {
    workspace.require_editor()?;
    if !password.is_empty() && password.chars().count() < 10 {
        return Err("Пароль резервных копий должен содержать не менее 10 символов".into());
    }
    let mirror = mirror
        .map(|value| external_directory(workspace, Path::new(&value)))
        .transpose()?;
    *workspace
        .backup_secret
        .lock()
        .map_err(|_| "Пароль недоступен")? =
        (!password.is_empty()).then_some(SessionProtection { password, mirror });
    workspace.require_editor()
}

fn external_directory(workspace: &Workspace, path: &Path) -> Result<PathBuf, String> {
    let target = path
        .canonicalize()
        .map_err(|_| "Дополнительная папка недоступна")?;
    let root = workspace
        .root
        .canonicalize()
        .map_err(|_| "Рабочая папка недоступна")?;
    if !path.is_absolute() || !target.is_dir() || target.starts_with(root) {
        return Err("Выберите отдельную доступную папку вне рабочей папки.".into());
    }
    Ok(target)
}

fn copy_encrypted(workspace: &Workspace, info: &BackupInfo, dir: &Path) -> Result<(), String> {
    workspace.require_editor()?;
    if !info.file_name.ends_with(".sbkbackup.enc") || external_directory(workspace, dir)? != dir {
        return Err(
            "Для дополнительного хранения нужна зашифрованная копия и ранее выбранная папка."
                .into(),
        );
    }
    let path = dir.join(format!(".sbk-{}.part", Uuid::new_v4()));
    let mut dst = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let mut guard = PartialBackup {
        path: path.clone(),
        committed: false,
    };
    let mut source = File::open(&info.path).map_err(|e| e.to_string())?;
    let size = std::io::copy(&mut source, &mut dst).map_err(|e| e.to_string())?;
    file_sync::sync_file(&dst).map_err(|e| e.to_string())?;
    drop(dst);
    if size != info.size_bytes || sha256_file(&path)? != sha256_file(Path::new(&info.path))? {
        return Err("Дополнительная копия не прошла проверку размера и SHA-256.".into());
    }
    workspace.require_editor()?;
    publication::publish_no_replace(&path, &dir.join(&info.file_name))
        .map_err(|e| e.to_string())?;
    guard.committed = true;
    Ok(())
}

pub(super) fn scheduled(workspace: &Workspace, expected: &str) -> Result<BackupInfo, String> {
    workspace.require_editor()?;
    let secret = session_secret(workspace)?;
    if !matches!(
        (secret.is_some(), expected),
        (true, "session-password") | (false, "plain")
    ) {
        return Err("Изменилась политика защиты. Автоматическое резервирование отложено.".into());
    }
    let info = write_archive(
        workspace,
        None,
        BACKUP_LIMITS,
        secret.as_ref().map(|s| s.password.as_str()),
    )?;
    require_complete(workspace, &info)?;
    if let Some(dir) = secret.and_then(|s| s.mirror) {
        copy_encrypted(workspace, &info, &dir).map_err(|e| {
            format!("Основная копия создана. Не удалось сохранить дополнительную копию. {e}")
        })?;
    }
    Ok(info)
}

// Read references from the copy, never resolve an untrusted JSON path on disk.
fn review(value: &Value, files: &BTreeMap<String, BackupFileMeta>, issues: &mut HashSet<String>) {
    match value {
        Value::Array(values) => {
            for v in values {
                review(v, files, issues);
            }
        }
        Value::Object(object) => {
            if let Some(path) = value["relativePath"]
                .as_str()
                .map(|p| p.replace('\\', "/"))
                .filter(|p| p.starts_with("attachments/"))
            {
                let found = files.get(&path).is_some_and(|meta| {
                    value["sha256"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .is_none_or(|digest| digest.eq_ignore_ascii_case(&meta.sha256))
                        && value["sizeBytes"]
                            .as_u64()
                            .is_none_or(|bytes| bytes == meta.size_bytes)
                });
                if !found {
                    issues.insert(path);
                }
            }
            for v in object.values() {
                review(v, files, issues);
            }
        }
        _ => {}
    }
}

pub(super) struct Inventory {
    pub records: BTreeMap<String, u64>,
    pub missing: BTreeMap<String, usize>,
}
pub(super) fn inventory(stage: &Path, manifest: &BackupManifest) -> Result<Inventory, String> {
    let mut counts = BTreeMap::new();
    let mut issues = HashSet::new();
    for module in &manifest.modules {
        let db = open_database_read_only(stage, module)?;
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let count: u64 = db
            .query_row("SELECT COUNT(*) FROM records", [], |r| r.get(0))
            .map_err(|_| format!("В разделе {module} нет реестра записей"))?;
        counts.insert(module.clone(), count);
        for query in [
            "SELECT payload FROM records",
            "SELECT snapshot FROM history WHERE snapshot IS NOT NULL",
            "SELECT payload FROM drafts",
        ] {
            if version < 2 && query.ends_with("drafts") {
                continue;
            }
            let mut statement = db.prepare(query).map_err(|e| e.to_string())?;
            let rows = statement
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for row in rows {
                let text = row.map_err(|e| e.to_string())?;
                match serde_json::from_str::<Value>(&text) {
                    Ok(value) => review(&value, &manifest.files, &mut issues),
                    Err(_) if query.ends_with("records") => {
                        return Err(format!("В разделе {module} повреждены данные записи."));
                    }
                    Err(_) => (), // Legacy drafts or snapshots may contain plain text.
                }
            }
        }
        if module == "procurement" && version >= 3 {
            let mut versions = db.prepare(
                "SELECT relative_path,source_sha256,size_bytes FROM document_versions WHERE relative_path IS NOT NULL"
            ).map_err(|e| e.to_string())?;
            let rows = versions
                .query_map([], |r| {
                    Ok(serde_json::json!({
                        "relativePath": r.get::<_,String>(0)?,
                        "sha256": r.get::<_,String>(1)?,
                        "sizeBytes": r.get::<_,i64>(2)?
                    }))
                })
                .map_err(|e| e.to_string())?;
            for value in rows {
                review(
                    &value.map_err(|e| e.to_string())?,
                    &manifest.files,
                    &mut issues,
                );
            }
        }
    }
    let mut missing = BTreeMap::new();
    for path in issues {
        // Other modules are intentionally outside a partial archive.
        let module = path.split('/').nth(1).unwrap_or_default();
        if manifest.modules.iter().any(|m| m == module) {
            *missing.entry(module.to_owned()).or_default() += 1;
        } else if manifest.modules.len() == MODULES.len() {
            *missing.entry("other".to_owned()).or_default() += 1;
        }
    }
    Ok(Inventory {
        records: counts,
        missing,
    })
}
