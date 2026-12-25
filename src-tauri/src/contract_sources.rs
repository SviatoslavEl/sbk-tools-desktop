use super::{AppHandle, Path, fs, network_diagnostics};
use tauri_plugin_dialog::DialogExt;

fn files_in_folder(folder: &Path) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    let mut visited = 0;
    let mut pending = vec![(folder.to_path_buf(), 0)];
    while let Some((folder, depth)) = pending.pop() {
        for entry in fs::read_dir(&folder).map_err(|e| e.to_string())? {
            visited += 1;
            if visited > 10000 || depth > 8 {
                return Err("Слишком большая папка. Выберите папку отдельной закупки.".into());
            }
            let entry = entry.map_err(|e| e.to_string())?;
            let ty = entry.file_type().map_err(|e| e.to_string())?;
            let path = entry.path();
            if ty.is_symlink() || entry.file_name().to_string_lossy().starts_with(['.', '~']) {
                continue;
            }
            if ty.is_dir() {
                pending.push((path, depth + 1));
            } else if ty.is_file()
                && matches!(
                    path.extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or_default()
                        .to_ascii_lowercase()
                        .as_str(),
                    "pdf" | "docx" | "xlsx" | "jpg" | "jpeg" | "png" | "tif" | "tiff"
                )
            {
                files.push(
                    path.into_os_string()
                        .into_string()
                        .map_err(|_| "Имя файла не распознано")?,
                );
            }
        }
    }
    files.sort();
    Ok(files)
}

#[tauri::command]
pub(super) async fn choose_contract_source_folder(
    app: AppHandle,
) -> Result<Option<Vec<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = network_diagnostics::enter_operation()?;
        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Документы из выгрузки 1С")
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|_| "Выберите доступную папку")?;
        files_in_folder(&path).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn contract_folder_only_lists_supported_files() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(folder.join("Акты")).unwrap();
        let name = folder.join("Акты").join("Тест.PDF");
        fs::write(&name, "test").unwrap();
        for f in ["~copy.docx", ".DS_Store", "cmd.exe", "copy.xlsm"] {
            fs::write(folder.join(f), "skip").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&name, folder.join("link.pdf")).unwrap();
        assert_eq!(files_in_folder(&folder).unwrap(), [name.to_str().unwrap()]);
        assert_eq!(fs::read(&name).unwrap(), b"test");
        fs::remove_dir_all(folder).unwrap();
    }
}
