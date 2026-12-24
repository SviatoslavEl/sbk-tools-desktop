//! A manual metadata-only pass over saved attachments. No document text, OCR
//! or directory listing is returned to the user interface.
use super::*;

fn sizes(root: &Path, paths: &[String]) -> Result<Vec<Option<u64>>, String> {
    if paths.len() > 64 {
        return Err("За один раз можно проверить до 64 вложений.".into());
    }
    let root = root.canonicalize().map_err(|_| "Папка базы недоступна")?;
    let attachments = root.join("attachments");
    if attachments.canonicalize().ok().as_ref() != Some(&attachments) {
        return Err("Папка вложений недоступна. Проверьте подключение.".into());
    }
    let mut result = Vec::with_capacity(paths.len());
    for path in paths {
        let parts: Vec<_> = path.split('/').collect();
        if path.len() > 4096
            || parts.len() < 4
            || parts[0] != "attachments"
            || validated_module(parts[1]).is_err()
            || path.contains([':', '\\', '\0'])
            || parts.iter().any(|part| matches!(*part, "" | "." | ".."))
        {
            result.push(None);
            continue;
        }
        let document = root.join(path);
        let size = document
            .canonicalize()
            .ok()
            .filter(|resolved| *resolved == document)
            .and_then(|resolved| fs::symlink_metadata(resolved).ok())
            .filter(|metadata| metadata.is_file())
            .map(|metadata| metadata.len());
        result.push(size);
    }
    if !attachments.is_dir() {
        return Err("Во время проверки прервалась связь с папкой вложений.".into());
    }
    Ok(result)
}

#[tauri::command]
pub(super) fn quality_attachment_sizes(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<Option<u64>>, String> {
    sizes(&state.workspace.root, &paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quality_attachment_sizes_are_confined_and_read_only() {
        let root = std::env::temp_dir().join(format!("sbk-qa-sizes-{}", Uuid::new_v4()));
        let dir = root.join("attachments/staff/qa");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("test.bin"), b"sample").unwrap();
        fs::write(root.join("other.txt"), b"outside").unwrap();
        let paths = [
            "attachments/staff/qa/test.bin",
            "attachments/staff/qa/not-there.pdf",
            "attachments/staff/qa/../../../other.txt",
            "attachments/other/qa/test.bin",
        ]
        .map(String::from);
        assert_eq!(sizes(&root, &paths).unwrap(), [Some(6), None, None, None]);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(fs::read(dir.join("test.bin")).unwrap(), b"sample");
        assert!(sizes(&root, &vec![paths[0].clone(); 65]).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("other.txt"), dir.join("alias")).unwrap();
            assert_eq!(
                sizes(&root, &["attachments/staff/qa/alias".into()]).unwrap(),
                [None]
            );
        }
        fs::remove_dir_all(&root).unwrap();
        assert!(sizes(&root, &paths).is_err());
    }
}
