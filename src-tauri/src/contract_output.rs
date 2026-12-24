//! Recheck selected versions and the live editor lease at publication, after the save dialog.
//! The displayed list is a cache, so it must never be the export authority.
use super::{
    AppState, ContractReportData, Path, SpreadsheetData, State, Uuid, Value, fs,
    open_database_read_only, write_contract_report_docx, write_contract_report_pdf,
    write_text_file, write_xlsx,
};
use serde::Deserialize;

const DENIED: &str =
    "Изменены данные договора, разрешения или версия документа. Обновите список и повторите выбор.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Version {
    id: String,
    updated_at: String,
    payload: Value,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Output {
    Csv,
    Listing,
    Workbook { data: SpreadsheetData },
    Docx { data: ContractReportData },
    Pdf { data: ContractReportData },
}

pub(super) fn verify_selection(
    record: &super::StoredRecord,
    versions: &[Version],
) -> Result<(), String> {
    if !versions.iter().any(|v| {
        v.id == record.id && v.updated_at == record.updated_at && same(&v.payload, &record.payload)
    }) {
        return Err(DENIED.into());
    }
    Ok(())
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            x == y || (x.is_f64() || y.is_f64()) && x.as_f64() == y.as_f64()
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|other| same(v, other)))
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(v, other)| same(v, other))
        }
        _ => a == b,
    }
}

pub(super) fn verify(
    connection: &rusqlite::Connection,
    versions: &[Version],
    partial: bool,
) -> Result<(), String> {
    if versions.is_empty() {
        return Err(DENIED.into());
    }
    let mut statement = connection
        .prepare("SELECT updated_at,payload FROM records WHERE id=?1 AND archived=0")
        .map_err(|_| DENIED)?;
    for v in versions {
        let (updated, raw): (String, String) = statement
            .query_row([&v.id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| DENIED)?;
        let p: Value = serde_json::from_str(&raw).map_err(|_| DENIED)?;
        let allowed = [
            "discloseCustomer",
            "discloseNumber",
            "discloseAmount",
            "discloseSubject",
        ]
        .map(|k| p[k] == true);
        if updated != v.updated_at
            || !same(&p, &v.payload)
            || p["disclosureAllowed"] != true
            || !allowed.contains(&true)
            || (!partial && allowed.contains(&false))
        {
            return Err(DENIED.into());
        }
    }
    Ok(())
}

fn listing(versions: &[Version]) -> SpreadsheetData {
    let mut rows = vec![
        [
            "Юрлицо-исполнитель",
            "Номер",
            "Дата",
            "Заказчик",
            "Предмет",
            "Сумма",
            "Валюта",
            "Начало",
            "Окончание",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
    ];
    for v in versions {
        let p = &v.payload;
        let field = |k: &str| p[k].as_str().unwrap_or("").to_string();
        let show = |k: &str, flag: &str| {
            if p[flag] == true {
                field(k)
            } else {
                String::new()
            }
        };
        let price = if p["adjustedAmount"].is_null() {
            &p["amount"]
        } else {
            &p["adjustedAmount"]
        };
        let amount = if p["discloseAmount"] == true {
            price
                .as_f64()
                .filter(|x| *x >= 0.0)
                .map(|x| x.to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };
        rows.push(vec![
            field("performingLegalEntity"),
            show("number", "discloseNumber"),
            field("date"),
            show("customer", "discloseCustomer"),
            show("subject", "discloseSubject"),
            amount,
            show("currency", "discloseAmount"),
            field("startDate"),
            field("endDate"),
        ]);
    }
    SpreadsheetData {
        sheet_name: Some("Договоры".into()),
        date_columns: None,
        rows,
    }
}

fn as_csv(sheet: &SpreadsheetData) -> String {
    let escape = |s: &String| {
        let text = if s.trim_start().starts_with(['=', '+', '-', '@']) {
            format!("'{s}")
        } else {
            s.clone()
        };
        if text.contains(['"', ',', ';', '\n', '\r']) {
            format!("\"{}\"", text.replace('"', "\"\""))
        } else {
            text
        }
    };
    format!(
        "\u{FEFF}{}",
        sheet
            .rows
            .iter()
            .map(|row| row.iter().map(escape).collect::<Vec<_>>().join(";"))
            .collect::<Vec<_>>()
            .join("\r\n")
    )
}

fn save(path: String, output: Output, versions: &[Version]) -> Result<(), String> {
    match output {
        Output::Csv => write_text_file(path, as_csv(&listing(versions))),
        Output::Listing => write_xlsx(path, listing(versions)),
        Output::Workbook { data } => write_xlsx(path, data),
        Output::Docx { data } => write_contract_report_docx(path, data),
        Output::Pdf { data } => write_contract_report_pdf(path, data),
    }
}

#[tauri::command]
pub(crate) fn write_contract_output(
    state: State<'_, AppState>,
    path: String,
    output: Output,
    versions: Vec<Version>,
) -> Result<(), String> {
    let _guard = state.maintenance.lock().map_err(|_| DENIED)?;
    let workspace = state.active_workspace()?;
    workspace.require_editor()?;
    let partial = matches!(output, Output::Csv | Output::Listing);
    let extension = match output {
        Output::Csv => "csv",
        Output::Docx { .. } => "docx",
        Output::Pdf { .. } => "pdf",
        _ => "xlsx",
    };
    let destination = Path::new(&path);
    if !destination
        .extension()
        .is_some_and(|v| v.eq_ignore_ascii_case(extension))
    {
        return Err("Проверьте расширение файла.".into());
    }
    let connection = open_database_read_only(&workspace.root, "contract-experience")?;
    verify(&connection, &versions, partial)?;
    let temporary = destination.with_extension(format!("{}.part", Uuid::new_v4()));
    let result = (|| {
        save(temporary.to_string_lossy().to_string(), output, &versions)?;
        workspace.require_editor()?;
        verify(&connection, &versions, partial)?;
        fs::rename(&temporary, destination).map_err(|_| {
            "Не удалось сохранить файл. Проверьте права и закройте открытую копию.".to_string()
        })
    })();
    let _ = fs::remove_file(temporary);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::read_xlsx;
    use serde_json::json;
    use std::path::PathBuf;

    #[test]
    fn test98_01_13_14_archive_checks_permissions_versions_and_real_target_file() {
        use crate::{
            Workspace, open_database, publish_registry_archive, sha256_file,
            workspace::ensure_workspace,
        };
        use std::{collections::HashSet, io::Read};
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        ensure_workspace(&root).unwrap();
        let workspace = Workspace::for_test(root.clone(), true);
        let path = "attachments/contract-experience/A/sample.txt.pdf";
        let document = root.join(path);
        fs::create_dir_all(document.parent().unwrap()).unwrap();
        fs::write(&document, b"synthetic attachment").unwrap();
        let digest = sha256_file(&document).unwrap();
        let payload = json!({"number":"A","customer":"Test","amount":420000,"adjustedAmount":427000,"currency":"RUB",
        "notes":"internal-only","disclosureAllowed":true,"discloseAmount":true,"discloseSubject":true,
        "discloseNumber":true,"discloseCustomer":true,"discloseFiles":true,"documents":[{
            "id":"a","relativePath":path,"releaseApproved":true,"sha256":digest,"checkedHash":digest,
            "verifiedAt":"2024-12-24","type":"Акт"
        }]});
        let c = open_database(&root, "contract-experience").unwrap();
        c.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES ('A','A',?,0,'created','same')", [payload.to_string()]).unwrap();
        let archive = root.join("output.zip");
        let attempt = |ws: &Workspace, p: &Value| {
            publish_registry_archive(
                ws,
                "contract-experience",
                &archive,
                Some(&HashSet::from(["A".to_string()])),
                Some(&HashSet::from([path.to_string()])),
                &[Version {
                    id: "A".into(),
                    updated_at: "same".into(),
                    payload: p.clone(),
                }],
            )
        };
        attempt(&workspace, &payload).unwrap();
        {
            let mut reader = zip::ZipArchive::new(fs::File::open(&archive).unwrap()).unwrap();
            let mut json = String::new();
            reader
                .by_name("records.json")
                .unwrap()
                .read_to_string(&mut json)
                .unwrap();
            assert!(!json.contains("internal-only"));
            let parsed: Value = serde_json::from_str(&json).unwrap();
            assert_eq!(parsed[0]["payload"]["amount"], 427000);
            assert_eq!(parsed[0]["payload"]["originalAmount"], 420000);
            assert_eq!(parsed[0]["payload"]["currency"], "RUB");
            let mut attachment = String::new();
            reader
                .by_name("attachments/contract-experience/001/document-001.pdf")
                .unwrap()
                .read_to_string(&mut attachment)
                .unwrap();
            assert_eq!(attachment, "synthetic attachment");
        }
        fs::remove_file(&archive).unwrap();
        assert!(attempt(&Workspace::for_test(root.clone(), false), &payload).is_err());
        assert!(!archive.exists());
        let set = |p: &Value| {
            c.execute("UPDATE records SET payload=?", [p.to_string()])
                .unwrap();
        };
        for i in 0..3 {
            let mut updated = payload.clone();
            match i {
                0 => updated["documents"][0]["releaseApproved"] = json!(false),
                1 => updated["disclosureAllowed"] = json!(false),
                _ => updated["documents"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"id":"b","replacesId":"a","type":"Акт"})),
            }
            set(&updated);
            assert!(attempt(&workspace, &payload).is_err());
            assert!(attempt(&workspace, &updated).is_err());
            assert!(!archive.exists());
        }
        set(&payload);
        fs::write(&document, b"changed").unwrap();
        assert!(attempt(&workspace, &payload).is_err());
        assert!(!archive.exists());
        drop(c);
        drop(workspace);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn test98_14_same_timestamp_revocations_and_archive_are_rejected() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE records(id TEXT,updated_at TEXT,payload TEXT,archived INTEGER)",
        )
        .unwrap();
        let data = json!({"disclosureAllowed":true,"discloseNumber":true,"discloseSubject":true,"discloseCustomer":true,"discloseAmount":true,"documents":[{"releaseApproved":true,"sha256":"old"}]});
        c.execute(
            "INSERT INTO records VALUES('ABC','day',?,0)",
            [data.to_string()],
        )
        .unwrap();
        let chosen = vec![Version {
            id: "ABC".into(),
            updated_at: "day".into(),
            payload: data.clone(),
        }];
        assert!(verify(&c, &chosen, false).is_ok());
        let mut edited = data.clone();
        edited["documents"][0]["releaseApproved"] = json!(false);
        c.execute("UPDATE records SET payload=?", [edited.to_string()])
            .unwrap();
        assert!(verify(&c, &chosen, false).is_err());
        for key in ["disclosureAllowed", "discloseAmount", "discloseSubject"] {
            let mut denied = data.clone();
            denied[key] = json!(false);
            c.execute("UPDATE records SET payload=?", [denied.to_string()])
                .unwrap();
            assert!(verify(&c, &chosen, false).is_err());
        }
        c.execute(
            "UPDATE records SET payload=?,archived=1",
            [data.to_string()],
        )
        .unwrap();
        assert!(verify(&c, &chosen, true).is_err());
    }

    #[test]
    fn test98_03_14_22_registry_csv_and_xlsx_reopen_with_currency_and_partial_access() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let chosen = vec![
            Version {
                id: "A".into(),
                updated_at: "day".into(),
                payload: json!({"number":"=A1","customer":"closed","discloseCustomer":false,"discloseNumber":true,"discloseAmount":true,"amount":420000,"adjustedAmount":427000,"currency":"RUB"}),
            },
            Version {
                id: "B".into(),
                updated_at: "day".into(),
                payload: json!({"number":"00100","discloseNumber":true,"discloseAmount":true,"amount":40000,"currency":"BYN"}),
            },
            Version {
                id: "C".into(),
                updated_at: "day".into(),
                payload: json!({"number":"010","discloseNumber":true,"amount":10000,"currency":"USD","discloseAmount":false}),
            },
        ];
        let path = |ext: &str| {
            dir.join(format!("registry.{ext}"))
                .to_string_lossy()
                .to_string()
        };
        save(path("csv"), Output::Csv, &chosen).unwrap();
        let text = fs::read_to_string(path("csv")).unwrap();
        assert!(text.contains("'=A1") && text.contains("427000;RUB") && text.contains("40000;BYN"));
        assert!(!text.contains("closed") && !text.contains("USD"));
        save(path("xlsx"), Output::Listing, &chosen).unwrap();
        let rows = read_xlsx(path("xlsx")).unwrap().rows;
        assert_eq!(rows[1][3], "");
        assert_eq!(rows[1][5], "427000");
        assert_eq!(rows[2][1], "00100");
        assert_eq!(rows[2][5], "40000");
        assert_eq!(rows[2][6], "BYN");
        assert_eq!(rows[3][5], "");
        assert_eq!(rows[3][6], "");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn test98_14_cross_runtime_reports() {
        let supplied = std::env::var_os("SBK_TEST98_CONTRACT_FIXTURES").map(PathBuf::from);
        let dir = supplied
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join(Uuid::new_v4().to_string()));
        fs::create_dir_all(&dir).unwrap();
        let cases: Vec<Value> = if supplied.is_some() {
            serde_json::from_slice(&fs::read(dir.join("reports.json")).unwrap()).unwrap()
        } else {
            vec![
                json!({"data":{"title":"Проверка","criteria":"Своя доля · к зачёту 800 000,00 RUB","rows":[
                {"legalEntity":"Тест","customer":"Компания","number":"1","date":"24.12.2024","subject":"Аудит","amount":"800 000,00 RUB","period":"2024","disclosureStatus":"Разрешено раскрывать"}
            ]},"sheet":{"sheetName":"Подбор","rows":[["Номер","Сумма"],["1","800000"],["Итого","800000"]]}}),
            ]
        };
        for (i, case) in cases.iter().enumerate() {
            let file = |ext: &str| {
                dir.join(format!("case-{i}.{ext}"))
                    .to_string_lossy()
                    .to_string()
            };
            for (ext, kind, field) in [
                ("pdf", "pdf", "data"),
                ("docx", "docx", "data"),
                ("xlsx", "workbook", "sheet"),
            ] {
                let output: Output =
                    serde_json::from_value(json!({"kind":kind,"data":case[field]})).unwrap();
                save(file(ext), output, &[]).unwrap();
            }
            let mut docx = zip::ZipArchive::new(fs::File::open(file("docx")).unwrap()).unwrap();
            let mut xml = String::new();
            use std::io::Read;
            docx.by_name("word/document.xml")
                .unwrap()
                .read_to_string(&mut xml)
                .unwrap();
            assert!(xml.contains(&crate::xml_text(case["data"]["criteria"].as_str().unwrap())));
            for row in case["data"]["rows"].as_array().unwrap() {
                assert!(xml.contains(&crate::xml_text(row["amount"].as_str().unwrap())));
            }
            let rows = read_xlsx(file("xlsx")).unwrap().rows;
            assert_eq!(serde_json::to_value(&rows).unwrap(), case["sheet"]["rows"]);
            assert!(fs::read(file("pdf")).unwrap().starts_with(b"%PDF"));
        }
        if supplied.is_none() {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}
