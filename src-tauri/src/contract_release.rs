//! Prepare a minimal external record from the current database, independently of the picker.
use super::{BTreeMap, Digest, HashSet, Path, Read, Sha256, StoredRecord, Write};
use serde_json::json;

pub(super) type Sources = BTreeMap<String, (String, String)>;
const DENIED: &str =
    "Нет действующего разрешения на передачу договора или выбранной версии файла. Обновите подбор.";

pub(super) fn prepare(
    record: &mut StoredRecord,
    index: usize,
    selected: Option<&HashSet<String>>,
    sources: &mut Sources,
) -> Result<(), String> {
    let payload = &record.payload;
    if [
        "disclosureAllowed",
        "discloseCustomer",
        "discloseSubject",
        "discloseAmount",
        "discloseNumber",
        "discloseFiles",
    ]
    .iter()
    .any(|key| payload[key].as_bool() != Some(true))
    {
        return Err(DENIED.into());
    }
    let mut docs = Vec::new();
    if let Some(documents) = payload["documents"].as_array() {
        for doc in documents {
            let Some(path) = doc["relativePath"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            else {
                continue;
            };
            if selected.is_some_and(|paths| !paths.contains(path)) {
                continue;
            }
            let hash = doc["sha256"].as_str().ok_or(DENIED)?;
            if doc["id"].as_str().is_some_and(|id| {
                documents
                    .iter()
                    .any(|next| next["replacesId"].as_str() == Some(id))
            }) || hash.len() != 64
                || !hash.bytes().all(|b| b.is_ascii_hexdigit())
                || doc["checkedHash"].as_str() != Some(hash)
                || doc["releaseApproved"].as_bool() != Some(true)
                || chrono::NaiveDate::parse_from_str(
                    doc["verifiedAt"].as_str().unwrap_or(""),
                    "%Y-%m-%d",
                )
                .is_err()
            {
                return Err(DENIED.into());
            }
            let ext = Path::new(path)
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if !matches!(
                ext.as_str(),
                "pdf" | "doc" | "docx" | "xls" | "xlsx" | "png" | "jpg" | "jpeg" | "tif" | "tiff"
            ) {
                return Err("Для выгрузки выберите проверенный документ или изображение.".into());
            }
            let name = format!("document-{:03}.{ext}", docs.len() + 1);
            let alias = format!("attachments/contract-experience/{index:03}/{name}");
            sources.insert(alias.clone(), (path.into(), hash.into()));
            docs.push(
                json!({"relativePath":alias,"fileName":name,"sha256":hash,"type":doc["type"]}),
            );
        }
    }
    let mut public = json!({"documents":docs});
    for field in [
        "performingLegalEntity",
        "number",
        "date",
        "customer",
        "subject",
        "amount",
        "adjustedAmount",
        "currency",
        "startDate",
        "endDate",
    ] {
        let v = &payload[field];
        if v.is_string() || v.is_number() {
            public[field] = v.clone();
        }
    }
    if public["adjustedAmount"].is_number() {
        public["originalAmount"] = payload["amount"].clone();
        public["amount"] = public["adjustedAmount"].clone();
    }
    record.payload = public;
    record.title = format!("Договор {index}");
    record.id = index.to_string();
    record.created_at.clear();
    record.updated_at.clear();
    Ok(())
}

pub(super) fn prepare_staff(
    record: &mut StoredRecord,
    index: usize,
    sources: &mut Sources,
) -> Result<(), String> {
    let original = &record.payload;
    let mut docs = Vec::new();
    if original["disclosureAllowed"] != true {
        return Err("Нет разрешения на передачу данных сотрудника.".into());
    }
    for doc in original["documents"].as_array().into_iter().flatten() {
        if doc["disclosureBlocked"] == true {
            return Err("Документ запрещён для передачи.".into());
        }
        let Some(path) = doc["relativePath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
        else {
            continue;
        };
        let hash = doc["sha256"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("Перед передачей проверьте контрольные суммы документов сотрудника.")?;
        let ext = Path::new(path)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "pdf" | "doc" | "docx" | "xls" | "xlsx" | "jpg" | "jpeg" | "png" | "tif" | "tiff"
        ) {
            return Err("Для выгрузки выберите документ или изображение.".into());
        }
        let name = format!("document-{:03}.{ext}", docs.len() + 1);
        let alias = format!("attachments/staff/{index:03}/{name}");
        sources.insert(alias.clone(), (path.into(), hash.into()));
        docs.push(json!({"relativePath":alias,"fileName":name,"category":doc["category"],"type":doc["type"],"issuedDate":doc["issuedDate"],"expiresDate":doc["expiresDate"]}));
    }
    record.payload =
        json!({"fullName":original["fullName"],"role":original["role"],"documents":docs});
    record.id = index.to_string();
    record.title = format!("Сотрудник {index}");
    record.created_at.clear();
    record.updated_at.clear();
    Ok(())
}

pub(super) fn copy_verified(
    reader: &mut impl Read,
    writer: &mut impl Write,
    expected: &str,
) -> Result<(), String> {
    let mut h = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buffer[..n]);
        writer.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
    }
    if format!("{:x}", h.finalize()) != expected {
        return Err("Содержимое вложения изменилось после проверки. Архив не создан.".into());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn contract_archive_redacts_names_and_rechecks_policy_and_content() {
        let hash = format!("{:x}", Sha256::digest(b"allowed"));
        let doc = json!({"sha256":hash,"checkedHash":hash,"releaseApproved":true,"verifiedAt":"2026-03-15","relativePath":"attachments/contract-experience/A/private.pdf","name":"private","type":"Акт"});
        let data = json!({"disclosureAllowed":true,"discloseNumber":true,"discloseCustomer":true,"discloseSubject":true,"discloseAmount":true,"discloseFiles":true,"number":"QA","notes":"private","documents":[doc]});
        let record = || StoredRecord {
            id: "private".into(),
            title: "private".into(),
            payload: data.clone(),
            archived: false,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let mut r = record();
        let mut files = Sources::new();
        prepare(&mut r, 1, None, &mut files).unwrap();
        assert_eq!(files.len(), 1);
        assert!(!serde_json::to_string(&r).unwrap().contains("private"));
        for field in ["disclosureAllowed", "discloseAmount", "discloseFiles"] {
            let mut r = record();
            r.payload[field] = json!(false);
            assert!(prepare(&mut r, 1, None, &mut files).is_err());
        }
        let mut r = record();
        r.payload["documents"][0]["releaseApproved"] = json!(false);
        assert!(prepare(&mut r, 1, None, &mut files).is_err());
        assert!(copy_verified(&mut b"bad".as_slice(), &mut Vec::new(), &hash).is_err());
        copy_verified(&mut b"allowed".as_slice(), &mut Vec::new(), &hash).unwrap();
    }
}
