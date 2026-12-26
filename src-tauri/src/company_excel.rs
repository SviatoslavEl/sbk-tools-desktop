use super::{
    AppHandle, Mutex, OnceLock, OpenOptions, OpenerExt, Path, PathBuf, Uuid, Workbook, file_sync,
    fs,
};
use std::collections::VecDeque;

static RECENT: OnceLock<Mutex<VecDeque<PathBuf>>> = OnceLock::new();

pub(super) fn save(workbook: &mut Workbook, destination: &Path) -> Result<(), String> {
    let temporary = destination.with_extension(format!("{}.xlsx.part", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("Не удалось создать временную книгу Excel. {error}"))?;
    let result = (|| {
        workbook
            .save_to_writer(&mut file)
            .map_err(|error| error.to_string())?;
        file_sync::sync_file(&file).map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, destination).map_err(|error| error.to_string())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(temporary);
        return Err(format!(
            "Не удалось сохранить Excel. Закройте книгу и проверьте доступ к папке. {error}"
        ));
    }
    if let Ok(path) = destination.canonicalize()
        && let Ok(mut recent) = RECENT.get_or_init(Default::default).lock()
    {
        recent.push_front(path);
        recent.truncate(20);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn reveal_exported_xlsx(app: AppHandle, path: String) -> Result<(), String> {
    let path = Path::new(&path)
        .canonicalize()
        .map_err(|_| "Файл больше не найден.")?;
    if !RECENT
        .get_or_init(Default::default)
        .lock()
        .is_ok_and(|recent| recent.contains(&path))
    {
        return Err("Можно открыть папку только что выгруженной книги.".into());
    }
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|_| "Системе не удалось показать файл в папке.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SpreadsheetData, write_xlsx};
    use calamine::{Data, Reader, open_workbook_auto};
    use std::io::Read;

    #[test]
    fn company_branches_survive_reopen_conflict_and_selected_export() {
        use crate::{
            ImportRecord, import_contract_bundle_transaction, open_database,
            stored_company_directory, update_contract_bundle_transaction,
        };
        use serde_json::{Value, json};

        let root = std::env::temp_dir().join(format!("sbk-branches-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("contract-experience")).unwrap();
        let open = || open_database(&root, "contract-experience").unwrap();
        let companies: Vec<Value> = (0..=7)
            .map(|n| {
                json!({
                    "id": Uuid::new_v4().to_string(), "name": "ООО «Маяк»",
                    "scope": if n == 0 { "internal" } else { "external" },
                    "legalType": if n == 0 { "domestic" } else { "branch" },
                    "inn": "0000000012", "kpp": format!("{:09}", 10 + n)
                })
            })
            .collect();
        let directory = json!({"schemaVersion": 3, "companies": companies});
        let contract_id = Uuid::new_v4().to_string();
        let contract = |title: &str| ImportRecord {
            expected_updated_at: None,
            id: contract_id.clone(),
            title: title.into(),
            payload: json!({
                "number":"QA-C-4", "amount":100000,
                "customerCompanyId":companies[4]["id"],
                "performingLegalEntityId":companies[0]["id"]
            }),
        };
        let count = import_contract_bundle_transaction(
            &mut open(),
            vec![contract("Исходный")],
            &directory,
            crate::CompanyLinkChanges {
                records: vec![],
                history_limit: 100,
            },
        )
        .unwrap();
        assert_eq!(count, 1);
        assert_eq!(stored_company_directory(&open()).unwrap(), directory);
        let mut conflict = directory.clone();
        conflict["companies"][4]["kpp"] = companies[1]["kpp"].clone();
        let result = update_contract_bundle_transaction(
            &mut open(),
            vec![contract("Конфликт")],
            &conflict,
            100,
        );
        assert!(result.is_err());
        let stored = stored_company_directory(&open()).unwrap();
        assert_eq!(stored, directory);
        let (title, payload): (String, String) = open()
            .query_row(
                "SELECT title, payload FROM records WHERE id=?1",
                [&contract_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "Исходный");
        assert_eq!(
            serde_json::from_str::<Value>(&payload).unwrap(),
            contract("Исходный").payload
        );
        let mut rows = vec![json!(["ID карточки", "ИНН", "КПП", "Создана"])];
        for n in [7, 4, 1] {
            let company = &stored["companies"][n];
            rows.push(json!([
                company["id"],
                company["inn"],
                company["kpp"],
                "2028-02-29"
            ]));
        }
        let sheet = serde_json::from_value(json!({
            "sheetName":"Контрагенты", "rows":rows, "dateColumns":[3]
        }))
        .unwrap();
        let path = root.join(format!("Филиалы_{}.xlsx", "выборка_".repeat(12)));
        write_xlsx(path.to_string_lossy().to_string(), sheet).unwrap();
        let mut book = open_workbook_auto(&path).unwrap();
        let sheet = book.worksheet_range("Контрагенты").unwrap();
        assert_eq!((sheet.height(), sheet.width()), (4, 4));
        for (row, n) in [7, 4, 1].into_iter().enumerate() {
            assert_eq!(
                sheet[(row + 1, 0)],
                Data::String(companies[n]["id"].as_str().unwrap().into())
            );
            assert_eq!(sheet[(row + 1, 1)], Data::String("0000000012".into()));
            assert_eq!(sheet[(row + 1, 2)], Data::String(format!("{:09}", 10 + n)));
            let Data::DateTime(date) = &sheet[(row + 1, 3)] else {
                panic!("expected Excel date");
            };
            assert_eq!(date.as_datetime().unwrap().date().to_string(), "2028-02-29");
        }
        drop(book);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn directory_xlsx_three_sets_reopen_as_typed_data() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        for order in [vec![0, 1, 2, 3, 4], vec![0, 1, 2], vec![0, 2]] {
            let path = dir.join(format!("Компании_{}.xlsx", order.len()));
            let mut rows = vec![
                vec!["Наименование", "ИНН", "Контакты", "Дата", "Знак", "Пусто"]
                    .into_iter()
                    .map(str::to_string)
                    .collect::<Vec<_>>(),
            ];
            rows.extend(order.iter().map(|i| {
                vec![
                    "Двойник".into(),
                    format!("000000000{i}"),
                    "+001\n+002".into(),
                    "2026-03-22".into(),
                    "=1+1".into(),
                    String::new(),
                ]
            }));
            let data: SpreadsheetData = serde_json::from_value(
                serde_json::json!({"sheetName":"Контрагенты","rows":rows,"dateColumns":[3]}),
            )
            .unwrap();
            write_xlsx(path.to_string_lossy().to_string(), data).unwrap();
            let mut book = open_workbook_auto(&path).unwrap();
            let sheet = book.worksheet_range("Контрагенты").unwrap();
            assert_eq!(sheet.height(), order.len() + 1);
            for (row, i) in sheet.rows().skip(1).zip(order.iter()) {
                assert_eq!(row[1], Data::String(format!("000000000{i}")));
                assert_eq!(row[2], Data::String("+001\n+002".into()));
                assert!(matches!(row[3], Data::DateTime(_)));
                assert_eq!(row[4], Data::String("=1+1".into()));
                assert!(row.get(5).is_none_or(|x| *x == Data::Empty));
            }
            assert!(book.worksheet_formula("Контрагенты").unwrap().is_empty());
            let mut zip = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
            let mut xml = String::new();
            zip.by_name("xl/worksheets/sheet1.xml")
                .unwrap()
                .read_to_string(&mut xml)
                .unwrap();
            assert!(xml.contains("<autoFilter") && xml.contains("state=\"frozen\""));
            let mut styles = String::new();
            zip.by_name("xl/styles.xml")
                .unwrap()
                .read_to_string(&mut styles)
                .unwrap();
            assert!(styles.contains("dd.mm.yyyy"));
        }
        fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn directory_xlsx_failure_keeps_previous_file() {
        let path = std::env::temp_dir().join(format!("{}.xlsx", Uuid::new_v4()));
        fs::write(&path, b"previous").unwrap();
        let data:SpreadsheetData=serde_json::from_value(serde_json::json!({"sheetName":"Контрагенты","rows":[["Дата"],["2026-02-31"]],"dateColumns":[0]})).unwrap();
        assert!(write_xlsx(path.to_string_lossy().to_string(), data).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn test98_company_contact_rows_reopen_with_their_own_values_and_blanks() {
        // Shared with test98-company-file.test.ts. That test calls companySpreadsheet
        // and checks the exact payload handed to the native writer by exportCompanyFile.
        let exports: serde_json::Value = serde_json::from_str(include_str!(
            "../../src/modules/contracts/test98-company-rows.json"
        ))
        .unwrap();
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        for (mode, count) in [("contacts", 7), ("viewer", 4), ("companies", 2)] {
            let path = dir.join(format!("{mode}.xlsx"));
            let data: SpreadsheetData = serde_json::from_value(exports[mode].clone()).unwrap();
            let rows = data.rows.clone();
            write_xlsx(path.to_string_lossy().to_string(), data).unwrap();
            let mut book = open_workbook_auto(&path).unwrap();
            assert_eq!(book.sheet_names(), ["Контрагенты"]);
            let sheet = book.worksheet_range("Контрагенты").unwrap();
            assert_eq!(sheet.height(), count + 1);
            assert_eq!(sheet.width(), if mode == "contacts" { 5 } else { 2 });
            assert!(book.worksheet_formula("Контрагенты").unwrap().is_empty());
            for (r, row) in rows.iter().enumerate() {
                for (c, text) in row.iter().enumerate() {
                    let expected = if text.is_empty() {
                        Data::Empty
                    } else {
                        Data::String(text.clone())
                    };
                    assert_eq!(sheet[(r, c)], expected, "{mode}, row {r}, column {c}");
                }
            }
            // Check the physical coordinates too, independent of the TS fixture.
            if mode == "contacts" {
                assert_eq!(sheet[(1, 3)], Data::Empty);
                assert_eq!(sheet[(1, 4)], Data::String("a@example.test".into()));
                assert_eq!(sheet[(2, 3)], Data::String("+001".into()));
                assert_eq!(sheet[(2, 4)], Data::Empty);
                assert_eq!(sheet[(3, 3)], Data::String("000002".into()));
                assert_eq!(sheet[(4, 3)], Data::Empty);
                assert_eq!(sheet[(4, 4)], Data::Empty);
                assert_eq!(sheet[(5, 4)], Data::String("d@example.test".into()));
                for r in [6, 7] {
                    assert!((2..=4).all(|c| sheet[(r, c)] == Data::Empty));
                }
            }
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
