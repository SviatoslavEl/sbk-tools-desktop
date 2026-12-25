//! The native chooser owns the destination. JS supplies the suggested filename only.
use crate::{AppState, file_sync, network_diagnostics, open_database_read_only, payment_excel};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{fs, io::Write, path::Path};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

#[derive(serde::Deserialize)]
pub(crate) struct PaymentRevision {
    versions: Vec<payment_excel::Version>,
    revision: u64,
}

fn write_pdf(
    path: &Path,
    pdf: &[u8],
    check: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
    {
        return Err("Для выгрузки укажите файл с расширением .pdf.".into());
    }
    if !pdf.starts_with(b"%PDF-") || !pdf.ends_with(b"%%EOF") {
        return Err("Не удалось сформировать PDF.".into());
    }
    let tmp = path.with_extension(format!("{}.part", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
        .map_err(|e| format!("Не удалось создать файл отчёта. {e}"))?;
    let result = (|| {
        file.write_all(pdf).map_err(|e| e.to_string())?;
        file_sync::sync_file(&file).map_err(|e| e.to_string())?;
        drop(file);
        check()?;
        fs::rename(&tmp, path).map_err(|e| {
            format!(
                "Не удалось сохранить PDF. Проверьте права на папку и закройте открытую копию. {e}"
            )
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[tauri::command]
pub(crate) async fn write_chart_pdf(
    app: AppHandle,
    name: String,
    encoded: String,
    check: Option<PaymentRevision>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
            || !name.to_ascii_lowercase().ends_with(".pdf")
        {
            return Err("Некорректное имя PDF.".into());
        }
        let _permit = network_diagnostics::enter_operation()?;
        let state = app.state::<AppState>();
        let workspace = state.active_workspace()?;
        let Some(chosen) = app
            .dialog()
            .file()
            .set_title("Сохранить отчёт в PDF")
            .add_filter("PDF", &["pdf"])
            .set_file_name(name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|_| "Выберите файл на диске.")?;
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| "Не удалось прочитать данные PDF.")?;
        write_pdf(&path, &bytes, || {
            if workspace.root != state.active_workspace()?.root {
                return Err("Рабочая папка изменилась. Повторите выгрузку.".into());
            }
            if let Some(ref check) = check {
                let conn = open_database_read_only(&workspace.root, "contract-experience")?;
                payment_excel::verify(&conn, &check.versions, check.revision)?;
            }
            Ok(())
        })?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| "Не удалось завершить подготовку PDF.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_publishes_checked_pdf() {
        let dir = std::env::temp_dir().join(format!("sbk-pdf-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("Проверка.PDF");
        let body = b"%PDF-1.7\n%%EOF";
        fs::write(&path, b"prior").unwrap();
        assert!(write_pdf(&path, body, || Err("stale".into())).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"prior");
        assert!(write_pdf(&path, b"invalid", || Ok(())).is_err());
        assert!(write_pdf(&path.with_extension("txt"), body, || Ok(())).is_err());
        write_pdf(&path, body, || Ok(())).unwrap();
        assert_eq!(fs::read(&path).unwrap(), body);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
