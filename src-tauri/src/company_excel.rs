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
}
