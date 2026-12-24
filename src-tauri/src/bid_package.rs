//! Explicit, offline application export. Only files reviewed in a saved revision
//! can leave the workspace. Neither raw records nor user-provided filenames are published.
use super::{
    AppState, Connection, File, Path, PathBuf, Reader, SimpleFileOptions, State, Uuid, Value,
    authorized_document_path, fs, open_database_read_only, publication, sha256_file,
};

use base64::Engine as _;
use std::collections::HashSet;
use std::io::Read;
const CLOSED: &str =
    "Нет разрешения, проверка истекла или изменилось вложение. Проверьте комплект заново.";
const MAX: u64 = 100 * 1024 * 1024;
type Res<T> = Result<T, String>;
fn text<'a>(v: &'a Value, k: &str) -> Res<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CLOSED.to_owned())
}
fn fresh(db: &Connection, id: &str) -> Res<(Value, String)> {
    let (raw, updated): (String, String) = db
        .query_row(
            "SELECT payload,updated_at FROM records WHERE id=?1 AND archived=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| CLOSED)?;
    Ok((serde_json::from_str(&raw).map_err(|_| CLOSED)?, updated))
}
// Match the UI snapshot check. Only non-business timestamps may drift.
fn same_snapshot(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(a), Value::Object(b)) => a.keys().chain(b.keys()).all(|key| {
            matches!(
                key.as_str(),
                "updatedAt" | "lastModifiedAt" | "lastViewedAt" | "indexedAt" | "syncedAt"
            ) || a
                .get(key)
                .zip(b.get(key))
                .is_some_and(|(x, y)| same_snapshot(x, y))
        }),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_snapshot(x, y))
        }
        _ => left == right,
    }
}
#[test]
fn test98_06_audit_is_not_evidence() {
    use serde_json::json;
    let old = json!({"documents":[{"checkedAt":"2026-09-10","updatedAt":"2026-09-17"}],"disclosureAllowed":true});
    let mut next = old.clone();
    next["documents"][0]["updatedAt"] = json!("2026-12-22");
    next["syncedAt"] = json!("2026-12-24");
    assert!(same_snapshot(&old, &next));
    next["documents"][0]["checkedAt"] = json!("2026-12-22");
    assert!(!same_snapshot(&old, &next));
    next = old.clone();
    next["disclosureAllowed"] = json!(false);
    assert!(!same_snapshot(&old, &next));
}
fn links(root: &Path, p: &Value) -> Res<()> {
    for (key, module) in [("team", "staff"), ("experience", "contract-experience")] {
        if let Some(rows) = p[key].as_array().filter(|a| !a.is_empty()) {
            let db = open_database_read_only(root, module)?;
            for link in rows {
                let (record, _) = fresh(&db, text(link, "sourceId")?)?;
                if !same_snapshot(&record, &link["snapshot"]) || record["disclosureAllowed"] != true
                {
                    return Err(CLOSED.into());
                }
                if key == "experience"
                    && [
                        "discloseFiles",
                        "discloseAmount",
                        "discloseNumber",
                        "discloseCustomer",
                        "discloseSubject",
                    ]
                    .iter()
                    .any(|k| record[k] != true)
                {
                    return Err(CLOSED.into());
                }
            }
        }
    }
    Ok(())
}
#[derive(PartialEq)]
struct Output {
    name: String,
    path: PathBuf,
    digest: String,
}
// A file can be copied into a bid and renamed without retaining its link.
// Match current registry hashes (including archived records) for every export.
fn check_registry(root: &Path, hashes: &HashSet<&str>, bid: &Value) -> Res<()> {
    let applicant = bid["applicantId"].as_str().filter(|s| !s.is_empty());
    let mut matched = applicant.is_none();
    let licenses: Vec<_> = bid["requirements"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["rule"]["license"].as_object())
        .collect();
    if applicant.is_none() && !licenses.is_empty() {
        return Err(CLOSED.into());
    }
    for module in ["staff", "contract-experience"] {
        let db = open_database_read_only(root, module)?;
        let mut stmt = db
            .prepare("SELECT archived, payload FROM records")
            .map_err(|_| CLOSED)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, bool>(0)?, r.get::<_, String>(1)?)))
            .map_err(|_| CLOSED)?;
        for row in rows {
            let (archived, raw) = row.map_err(|_| CLOSED)?;
            let record: Value = serde_json::from_str(&raw).map_err(|_| CLOSED)?;
            for doc in record["documents"].as_array().into_iter().flatten() {
                let Some(hash) = doc["sha256"].as_str() else {
                    continue;
                };
                if !hashes.contains(hash.to_ascii_lowercase().as_str()) {
                    continue;
                }
                if archived
                    || record["disclosureAllowed"] != true
                    || doc["disclosureBlocked"] == true
                    || (module == "contract-experience"
                        && ([
                            "discloseCustomer",
                            "discloseAmount",
                            "discloseNumber",
                            "discloseSubject",
                            "discloseFiles",
                        ]
                        .iter()
                        .any(|k| record[k] != true)
                            || doc["releaseApproved"] != true
                            || doc["checkedHash"] != hash
                            || record["documents"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|d| {
                                    d["replacesId"]
                                        .as_str()
                                        .is_some_and(|r| !r.is_empty() && doc["id"] == r)
                                })
                            || chrono::NaiveDate::parse_from_str(
                                doc["verifiedAt"].as_str().unwrap_or(""),
                                "%Y-%m-%d",
                            )
                            .is_err()))
                {
                    return Err(CLOSED.into());
                }
            }
        }
        if module == "contract-experience" {
            let mut stmt = db
                .prepare("SELECT payload FROM drafts WHERE key = 'company-directory-v1'")
                .map_err(|_| CLOSED)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|_| CLOSED)?;
            for raw in rows {
                let directory: Value =
                    serde_json::from_str(&raw.map_err(|_| CLOSED)?).map_err(|_| CLOSED)?;
                for c in directory["companies"].as_array().ok_or(CLOSED)? {
                    let restricted = c["accessDenied"] == true
                        || c["archived"] == true
                        || c["exportForbidden"] == true
                        || c["restrictedFields"]
                            .as_array()
                            .is_some_and(|fields| !fields.is_empty());
                    if applicant.is_some() && c["id"].as_str() == applicant {
                        if matched || restricted || c["scope"] != "internal" {
                            return Err(CLOSED.into());
                        }
                        matched = true;
                        for license in &licenses {
                            let l = Value::Object((*license).clone());
                            if text(&l, "owner")? != text(c, "id")? {
                                return Err(CLOSED.into());
                            }
                            let file = c["documents"]
                                .as_array()
                                .and_then(|docs| docs.iter().find(|d| d["id"] == l["id"]))
                                .ok_or(CLOSED)?;
                            if file["ownerId"] != c["id"]
                                || file["type"] != "Лицензия"
                                || file["checkedHash"] != l["sha256"]
                                || file["sha256"] != l["sha256"]
                                || text(file, "issuedAt")? > text(&l, "date")?
                                || (file["indefinite"] != true
                                    && text(file, "expiresAt")? < text(&l, "date")?)
                                || text(file, "licenseScope")?.trim().to_lowercase()
                                    != text(&l, "scope")?.trim().to_lowercase()
                            {
                                return Err(CLOSED.into());
                            }
                            for clause in l["points"]
                                .as_str()
                                .unwrap_or("")
                                .split(';')
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                if !file["clauses"]
                                    .as_array()
                                    .is_some_and(|a| a.iter().any(|v| v == clause))
                                {
                                    return Err(CLOSED.into());
                                }
                            }
                            let doc_path = authorized_document_path(
                                root,
                                &root.join(text(file, "relativePath")?),
                            )?;
                            if sha256_file(&doc_path)? != text(&l, "sha256")? {
                                return Err(CLOSED.into());
                            }
                        }
                    }
                    for doc in c["documents"].as_array().into_iter().flatten().chain(
                        c["authorizedSigners"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|s| &s["document"]),
                    ) {
                        if doc["sha256"]
                            .as_str()
                            .is_some_and(|hash| hashes.contains(hash.to_ascii_lowercase().as_str()))
                            && (restricted || doc["disclosureBlocked"] == true)
                        {
                            return Err(CLOSED.into());
                        }
                    }
                }
            }
        }
    }
    if !matched {
        return Err(CLOSED.into());
    }
    Ok(())
}

fn plan(root: &Path, id: &str, stamp: &str) -> Res<Vec<Output>> {
    let db = open_database_read_only(root, "procurement")?;
    let (p, current) = fresh(&db, id)?;
    if current != stamp {
        return Err("Карточка изменилась. Сохраните изменения и заново откройте комплект.".into());
    }
    links(root, &p)?;
    let docs = p["documentVersions"].as_array().ok_or(CLOSED)?;
    let mut list = vec![];
    let mut used = HashSet::new();
    for row in p["checklist"].as_array().ok_or(CLOSED)? {
        if row["includeInPackage"] != true {
            continue;
        }
        if row["done"] != true || !p["revision"].is_u64() {
            return Err(CLOSED.into());
        }
        if let Some(id) = row["linkedSnapshotId"].as_str().filter(|v| !v.is_empty())
            && !["team", "experience", "calculations"].iter().any(|key| {
                p[*key]
                    .as_array()
                    .is_some_and(|links| links.iter().any(|l| l["id"] == id))
            })
        {
            return Err(CLOSED.into());
        }
        let version = text(row, "fileVersionId")?;
        let v = docs
            .iter()
            .find(|d| d["versionId"] == version)
            .ok_or(CLOSED)?;
        let hash = text(v, "sha256")?;
        if hash.len() != 64
            || row["approvedHash"] != hash
            || row["reviewedRevision"] != p["revision"]
            || row["validation"]
                .as_str()
                .is_none_or(|s| !s.trim().is_empty())
            || docs
                .iter()
                .rev()
                .find(|d| d["documentId"] == v["documentId"])
                != Some(v)
            || !used.insert(hash)
        {
            return Err(CLOSED.into());
        }
        text(row, "approvedBy")?;
        if let Some(req) = row["requirementId"].as_str().filter(|s| !s.is_empty()) {
            let r = p["requirements"]
                .as_array()
                .and_then(|a| a.iter().find(|r| r["id"] == req))
                .ok_or(CLOSED)?;
            if r["evidenceLinks"]
                .as_array()
                .is_some_and(|a| a.iter().any(|e| e["stale"] == true))
            {
                return Err(CLOSED.into());
            }
            if let Some(ver) = r["rule"]["sourceVersion"]
                .as_str()
                .filter(|v| !v.is_empty())
            {
                let origin = docs.iter().find(|d| d["versionId"] == ver).ok_or(CLOSED)?;
                if docs
                    .iter()
                    .rev()
                    .find(|d| d["documentId"] == origin["documentId"])
                    != Some(origin)
                {
                    return Err(CLOSED.into());
                }
            }
        }
        // A copied registry file keeps the original record's current restrictions.
        for key in ["team", "experience"] {
            for link in p[key].as_array().into_iter().flatten() {
                for doc in link["snapshot"]["documents"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|d| d["sha256"] == hash)
                {
                    if doc["disclosureBlocked"] == true
                        || (key == "experience"
                            && (doc["releaseApproved"] != true
                                || doc["checkedHash"] != hash
                                || text(doc, "verifiedAt").is_err()))
                    {
                        return Err(CLOSED.into());
                    }
                }
            }
        }
        let relative = text(v, "relativePath")?;
        let base = root.join("attachments").join("procurement").join(id);
        let path = authorized_document_path(root, &root.join(relative))?;
        if !path.starts_with(base.canonicalize().map_err(|_| CLOSED)?)
            || fs::metadata(&path).map_err(|_| CLOSED)?.len() > MAX
        {
            return Err(CLOSED.into());
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "docx" | "xlsx" | "pdf" | "png" | "jpg" | "jpeg"
        ) {
            return Err(CLOSED.into());
        }
        let name = format!("Документы/{:03}.{}", list.len() + 1, ext);
        list.push(Output {
            name,
            path,
            digest: hash.into(),
        });
    }
    if list.is_empty() {
        return Err("Нет выбранных проверенных файлов.".into());
    }
    check_registry(root, &used, &p)?;
    Ok(list)
}
fn build(root: &Path, id: &str, stamp: &str, path: &Path, zip: bool) -> Res<usize> {
    let parent = path
        .parent()
        .ok_or(CLOSED)?
        .canonicalize()
        .map_err(|_| CLOSED)?;
    if !path.is_absolute()
        || !parent.is_dir()
        || parent.starts_with(root.canonicalize().map_err(|_| CLOSED)?)
        || path.exists()
        || (zip && path.extension().and_then(|e| e.to_str()) != Some("zip"))
    {
        return Err("Выберите новое имя за пределами рабочей папки.".into());
    }
    let list = plan(root, id, stamp)?;
    let tmp = parent.join(format!(".sbk-{}", Uuid::new_v4()));
    fs::create_dir(&tmp).map_err(|e| e.to_string())?;
    let result = (|| -> Res<usize> {
        fs::create_dir(tmp.join("Документы")).map_err(|e| e.to_string())?;
        let mut index = "Опись документов · рабочий комплект\r\n".to_owned();
        for entry in &list {
            let target = tmp.join(&entry.name);
            fs::copy(&entry.path, &target).map_err(|_| CLOSED)?;
            if sha256_file(&target)? != entry.digest {
                return Err(CLOSED.into());
            }
            index.push_str(&format!("{}  {}\r\n", entry.name, entry.digest));
        }
        let manifest = "Опись.txt";
        fs::write(tmp.join(manifest), index).map_err(|e| e.to_string())?;
        let ready = if zip {
            let z = tmp.join("package.zip");
            let mut out = zip::ZipWriter::new(File::create(&z).map_err(|e| e.to_string())?);
            for name in std::iter::once(manifest).chain(list.iter().map(|e| e.name.as_str())) {
                out.start_file(name, SimpleFileOptions::default())
                    .map_err(|e| e.to_string())?;
                std::io::copy(
                    &mut File::open(tmp.join(name)).map_err(|e| e.to_string())?,
                    &mut out,
                )
                .map_err(|e| e.to_string())?;
            }
            out.finish()
                .map_err(|e| e.to_string())?
                .sync_all()
                .map_err(|e| e.to_string())?;
            z
        } else {
            tmp.clone()
        };
        if plan(root, id, stamp)? != list {
            return Err(CLOSED.into());
        }
        publication::publish_no_replace(&ready, path)
            .map_err(|_| "Не удалось сохранить комплект. Выберите новое имя в доступной папке.")?;
        Ok(list.len())
    })();
    if tmp.exists() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result
}
#[tauri::command]
pub(crate) fn export_bid_bundle(
    state: State<'_, AppState>,
    id: String,
    stamp: String,
    path: String,
    zip: bool,
) -> Res<usize> {
    let _guard = state.maintenance.lock().map_err(|_| CLOSED)?;
    state.workspace.require_editor()?;
    build(&state.workspace.root, &id, &stamp, Path::new(&path), zip)
}

#[tauri::command]
pub(crate) fn monitor_sheet(path: String) -> Res<Vec<Vec<String>>> {
    if fs::metadata(&path).map_err(|_| CLOSED)?.len() > 20 * 1024 * 1024 {
        return Err("Размер таблицы больше 20 МБ.".into());
    }
    let mut workbook =
        calamine::open_workbook_auto(&path).map_err(|_| "Не удалось прочитать Excel.")?;
    let name = workbook
        .sheet_names()
        .iter()
        .find(|n| n.trim().to_lowercase() == "тендера в работе")
        .cloned()
        .ok_or("Нет листа «Тендера в работе».")?;
    let range = workbook
        .worksheet_range(&name)
        .map_err(|_| "Ошибка чтения листа.")?;
    let formulas = workbook
        .worksheet_formula(&name)
        .map_err(|_| "Не удалось проверить формулы.")?;
    if range.width() > 300 || range.height() > 50000 {
        return Err("Превышен размер листа.".into());
    }
    let (row, col) = range.start().unwrap_or_default();
    Ok(range
        .rows()
        .enumerate()
        .map(|(i, r)| {
            r.iter()
                .enumerate()
                .map(|(j, cell)| {
                    match formulas
                        .get_value((row + i as u32, col + j as u32))
                        .filter(|s| !s.is_empty())
                    {
                        Some(f) => format!("={f}"),
                        None => cell.to_string(),
                    }
                })
                .collect()
        })
        .collect())
}

// A bounded set of temporary documents. No archive member name is used as a path.
#[derive(Default)]
pub(crate) struct Intake(std::sync::Mutex<std::collections::HashMap<String, Staged>>);
struct Staged(PathBuf);
impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[tauri::command]
pub(crate) fn close_bid_zip(batch: State<'_, Intake>, token: String) -> Res<()> {
    batch.0.lock().map_err(|_| CLOSED)?.remove(&token);
    Ok(())
}
fn extract(path: &Path, dir: &Path) -> Res<Vec<Value>> {
    let mut archive = zip::ZipArchive::new(File::open(path).map_err(|_| CLOSED)?)
        .map_err(|_| "Повреждённый или защищённый ZIP.")?;
    if archive.len() > 200 {
        return Err("В ZIP больше 200 позиций.".into());
    }
    let mut total = 0u64;
    let mut result = vec![];
    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            result.push(serde_json::json!({"name":format!("№ {}",i+1),"error":"Защищённый или повреждённый файл"}));
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let name = super::safe_file_name(entry.name().rsplit(['/', '\\']).next().unwrap_or("file"));
        let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        if entry.enclosed_name().is_none()
            || !matches!(
                ext.as_str(),
                "pdf" | "docx" | "xlsx" | "jpg" | "jpeg" | "png"
            )
            || entry.size() > MAX
            || entry.is_symlink()
        {
            result
                .push(serde_json::json!({"name":name,"error":"Недопустимый путь, тип или размер"}));
            continue;
        }
        total += entry.size();
        if total > 250 * 1024 * 1024 {
            return Err("Содержимое ZIP больше 250 МБ.".into());
        }
        let local = dir.join(format!("{i}.{ext}"));
        let mut out = File::create(&local).map_err(|e| e.to_string())?;
        let size = entry.size();
        let n = std::io::copy(&mut Read::by_ref(&mut entry).take(size + 1), &mut out)
            .map_err(|_| "Ошибка контрольной суммы ZIP.")?;
        if n != size {
            return Err("Неполное содержимое ZIP.".into());
        }
        result.push(serde_json::json!({"name":name,"path":local}));
    }
    Ok(result)
}
#[tauri::command]
pub(crate) fn open_bid_zip(
    state: State<'_, AppState>,
    batch: State<'_, Intake>,
    path: String,
) -> Res<Value> {
    state.workspace.require_editor()?;
    stage_batch(batch, |dir| extract(Path::new(&path), dir))
}

#[derive(serde::Deserialize)]
pub(crate) struct MailPart {
    name: String,
    encoded: Option<String>,
}
fn unpack_message(files: Vec<MailPart>, dir: &Path) -> Res<Vec<Value>> {
    if files.len() > 150
        || files
            .iter()
            .filter_map(|m| m.encoded.as_ref())
            .map(|b| b.len())
            .sum::<usize>()
            > 20 * 1024 * 1024
    {
        return Err("Письмо превышает предел обработки.".into());
    }
    let mut items = vec![];
    for (i, part) in files.into_iter().enumerate() {
        let name = super::safe_file_name(&part.name);
        let ext = name
            .rsplit_once('.')
            .map(|x| x.1.to_ascii_lowercase())
            .unwrap_or_default();
        let data = part
            .encoded
            .filter(|_| {
                matches!(
                    ext.as_str(),
                    "docx" | "pdf" | "xlsx" | "jpg" | "jpeg" | "png"
                )
            })
            .and_then(|b| super::BASE64.decode(b).ok())
            .filter(|data| !data.is_empty());
        if let Some(data) = data {
            let path = dir.join(format!("{i}.{ext}"));
            fs::write(&path, data).map_err(|e| e.to_string())?;
            items.push(serde_json::json!({"name":name,"path":path}));
        } else {
            items.push(serde_json::json!({"name":name,"error":"Неподдерживаемый тип или кодировка вложения"}));
        }
    }
    Ok(items)
}
#[tauri::command]
pub(crate) fn stage_message_files(
    state: State<'_, AppState>,
    batch: State<'_, Intake>,
    files: Vec<MailPart>,
) -> Res<Value> {
    state.workspace.require_editor()?;
    stage_batch(batch, |dir| unpack_message(files, dir))
}
fn stage_batch(
    batch: State<'_, Intake>,
    fill: impl FnOnce(&Path) -> Res<Vec<Value>>,
) -> Res<Value> {
    let token = Uuid::new_v4().to_string();
    let dir = Staged(std::env::temp_dir().join(format!("sbk-intake-{token}")));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir.0).map_err(|e| e.to_string())?;
    let items = fill(&dir.0)?;
    batch
        .0
        .lock()
        .map_err(|_| CLOSED)?
        .insert(token.clone(), dir);
    Ok(serde_json::json!({"items":items,"token":token}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{database::open_database, workspace::ensure_workspace};
    use serde_json::json;
    use std::io::Write;
    fn tmp() -> Staged {
        let d = std::env::temp_dir().join(format!("sbk-bid-test-{}", Uuid::new_v4()));
        fs::create_dir(&d).unwrap();
        Staged(d)
    }
    fn store(root: &Path, module: &str, id: &str, value: &Value) {
        open_database(root,module).unwrap().execute("INSERT OR REPLACE INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?1,'QA',?2,0,'now','v1')",[id,&value.to_string()]).unwrap();
    }
    #[test]
    fn package_reopens_and_rechecks_after_revocation() {
        let dir = tmp();
        let root = dir.0.join("workspace");
        ensure_workspace(&root).unwrap();
        drop(open_database(&root, "contract-experience").unwrap());
        let id = Uuid::new_v4().to_string();
        let original = format!("attachments/procurement/{id}/internal-name.pdf");
        let other = format!("attachments/procurement/{id}/cost-only.pdf");
        let first = root.join(&original);
        let second = root.join(&other);
        fs::create_dir_all(first.parent().unwrap()).unwrap();
        let mut docs = vec![];
        let mut rows = vec![];
        for (n, relative) in [original, other].iter().enumerate() {
            let path = root.join(relative);
            fs::write(&path, format!("%PDF-1.6\nQA {n}\n%%EOF")).unwrap();
            let hash = sha256_file(&path).unwrap();
            let v = format!("doc{n}");
            docs.push(json!({"relativePath":relative,"sha256":hash,"versionId":v,"documentId":v}));
            rows.push(json!({"fileVersionId":v,"done":true,"approvedHash":hash,"reviewedRevision":3,"approvedBy":"private-reviewer","validation":"","includeInPackage":true}));
        }
        let person = json!({"disclosureAllowed":true,"notes":"private-notes"});
        store(&root, "staff", "person", &person);
        let mut payload = json!({"documentVersions":docs,"checklist":rows,"team":[{"sourceId":"person","snapshot":person}],"revision":3,"notes":"internal-price"});
        store(&root, "procurement", &id, &payload);
        let folder = dir.0.join("result");
        let zip = dir.0.join("result.zip");
        assert_eq!(build(&root, &id, "v1", &folder, false), Ok(2));
        assert_eq!(build(&root, &id, "v1", &zip, true), Ok(2));
        assert!(build(&root, &id, "v1", &folder, false).is_err());
        let mut z = zip::ZipArchive::new(File::open(&zip).unwrap()).unwrap();
        assert_eq!(z.len(), 3);
        let index = fs::read_to_string(folder.join("Опись.txt")).unwrap();
        for name in ["Опись.txt", "Документы/001.pdf", "Документы/002.pdf"] {
            let mut value = vec![];
            z.by_name(name).unwrap().read_to_end(&mut value).unwrap();
            assert_eq!(fs::read(folder.join(name)).unwrap(), value);
            for hidden in ["private-", "internal-", "cost-only"] {
                assert!(!String::from_utf8_lossy(&value).contains(hidden));
            }
            if name.ends_with("pdf") {
                assert!(index.contains(&format!(
                    "{}  {}",
                    name,
                    sha256_file(&folder.join(name)).unwrap()
                )));
            }
        }
        assert_eq!(
            fs::read(&second).unwrap(),
            fs::read(folder.join("Документы/002.pdf")).unwrap()
        );
        let next = dir.0.join("again.zip");
        assert!(build(&root, &id, "obsolete", &next, true).is_err());
        store(
            &root,
            "staff",
            "person",
            &json!({"disclosureAllowed":false}),
        );
        assert!(build(&root, &id, "v1", &next, true).is_err());
        store(&root, "staff", "person", &person);
        payload["documentVersions"]
            .as_array_mut()
            .unwrap()
            .push(json!({"documentId":"doc0","versionId":"v2"}));
        store(&root, "procurement", &id, &payload);
        assert!(build(&root, &id, "v1", &next, true).is_err());
        payload["documentVersions"].as_array_mut().unwrap().pop();
        store(&root, "procurement", &id, &payload);
        payload["team"] = json!([]);
        store(&root, "procurement", &id, &payload);
        let hash = sha256_file(&first).unwrap();
        store(
            &root,
            "staff",
            "person",
            &json!({"disclosureAllowed":false,"documents":[{"sha256":hash}]}),
        );
        assert!(build(&root, &id, "v1", &next, true).is_err());
        store(&root, "staff", "person", &person);
        store(
            &root,
            "contract-experience",
            "contract",
            &json!({"disclosureAllowed":true,"discloseFiles":false,"documents":[{"sha256":hash}]}),
        );
        assert!(build(&root, &id, "v1", &next, true).is_err());
        store(&root, "contract-experience", "contract", &json!({}));
        assert_eq!(plan(&root, &id, "v1").unwrap().len(), 2);
        fs::write(first, "tampered").unwrap();
        assert!(build(&root, &id, "v1", &next, true).is_err());
        assert!(!next.exists());
    }
    #[test]
    fn message_stages_only_supported_attachments() {
        let dir = tmp();
        let file = |s: &str| MailPart {
            name: s.into(),
            encoded: Some(super::super::BASE64.encode("sample")),
        };
        let items = unpack_message(
            vec![file("../form.pdf"), file("action.cmd"), file("form.xlsm")],
            &dir.0,
        )
        .unwrap();
        assert_eq!(fs::read(dir.0.join("0.pdf")).unwrap(), b"sample");
        assert_eq!(items.iter().filter(|v| v.get("error").is_some()).count(), 2);
    }
    #[test]
    fn zip_only_stages_supported_bounded_members() {
        let dir = tmp();
        let zip = dir.0.join("input.zip");
        let mut z = zip::ZipWriter::new(File::create(&zip).unwrap());
        for name in [
            "../outside.pdf",
            "code.exe",
            "macro.xlsm",
            "nested/scan.png",
            "nested/list.xlsx",
        ] {
            z.start_file(name, SimpleFileOptions::default()).unwrap();
            z.write_all(b"test").unwrap();
        }
        z.finish().unwrap();
        let entries = extract(&zip, &dir.0).unwrap();
        assert_eq!(
            entries.iter().filter(|e| e.get("error").is_some()).count(),
            3
        );
        assert_eq!(
            entries.iter().filter(|e| e.get("path").is_some()).count(),
            2
        );
        assert!(dir.0.join("3.png").exists());
    }
    #[test]
    fn reads_only_source_sheet_preserving_formula() {
        let dir = tmp();
        let name = dir.0.join("book.xlsx");
        let mut w = rust_xlsxwriter::Workbook::new();
        w.add_worksheet()
            .set_name("Активные тендеры")
            .unwrap()
            .write_string(0, 0, "derived")
            .unwrap();
        let s = w.add_worksheet().set_name("Тендера в работе").unwrap();
        s.write_string(1, 1, "Клиент")
            .unwrap()
            .write_formula(1, 2, "=2+2")
            .unwrap();
        w.save(&name).unwrap();
        let before = sha256_file(&name).unwrap();
        assert_eq!(
            monitor_sheet(name.to_string_lossy().to_string()).unwrap(),
            vec![vec!["Клиент", "=2+2"]]
        );
        assert_eq!(sha256_file(&name).unwrap(), before);
    }
}
