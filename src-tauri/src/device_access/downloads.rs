//! Destinations for explicit downloads in the isolated operator window.
//! Never open a downloaded file or accept a directory from the remote page.
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri_plugin_opener::OpenerExt;

const FOLDER: &str = "СБК Инструменты";
const FOLDER_ERROR: &str = "Не удалось открыть папку «СБК Инструменты» в загрузках. Проверьте права доступа и убедитесь, что папка не является ссылкой.";
const NAME_ERROR: &str =
    "Недопустимое имя файла. Переименуйте файл на рабочем компьютере и повторите передачу.";

fn downloads_folder() -> Result<PathBuf, String> {
    dirs::download_dir().ok_or_else(|| FOLDER_ERROR.to_string())
}

fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return false; // Also exclude junctions.
            }
        }
        metadata.is_dir() && !metadata.file_type().is_symlink()
    })
}

fn inbox(downloads: &Path) -> Result<PathBuf, String> {
    if !downloads.is_absolute()
        || downloads
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || !downloads.ancestors().skip(1).all(real_directory)
    {
        return Err(FOLDER_ERROR.into());
    }
    let inbox = downloads.join(FOLDER);
    for path in [downloads, inbox.as_path()] {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(error) = builder.create(path)
            && error.kind() != ErrorKind::AlreadyExists
        {
            return Err(FOLDER_ERROR.into());
        }
        if !real_directory(path) {
            return Err(FOLDER_ERROR.into());
        }
    }
    Ok(inbox)
}

fn prepare_at(downloads: &Path, suggested: &Path) -> Result<PathBuf, String> {
    // Wry supplies Downloads/<suggested filename> on macOS. Match the raw
    // spelling so normalized trailing separators and "/." cannot slip in.
    let name = suggested
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(NAME_ERROR)?;
    if (suggested.as_os_str() != name && suggested.as_os_str() != downloads.join(name).as_os_str())
        || name.starts_with('.')
        || name.ends_with('.')
        || name.trim() != name
        || name.contains(['/', '\\', ':'])
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(NAME_ERROR.into());
    }
    let (stem, extension) = name.split_at(name.rfind('.').unwrap_or(name.len()));
    if extension.len() > 64 {
        return Err(NAME_ERROR.into());
    }
    let folder = inbox(downloads)?;

    // WKDownload requires a non-existent path. Two requests can arrive before
    // the first file appears and macOS does not return a path on completion.
    // Keep only a bounded set of recent digests, never names or file contents.
    static RECENT: Mutex<VecDeque<[u8; 32]>> = Mutex::new(VecDeque::new());
    let mut recent = RECENT.lock().map_err(|_| FOLDER_ERROR)?;
    for index in 1..=1000 {
        let suffix = if index == 1 {
            String::new()
        } else {
            format!(" ({index})")
        };
        let end = stem.floor_char_boundary(240 - extension.len() - suffix.len());
        let candidate = folder.join(format!("{}{suffix}{extension}", &stem[..end]));
        let key: [u8; 32] = Sha256::digest(candidate.to_string_lossy().to_lowercase()).into();
        if recent.contains(&key) {
            continue;
        }
        match fs::symlink_metadata(&candidate) {
            Ok(_) => continue, // Includes directories and dangling symlinks.
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if recent.len() >= 256 {
                    recent.pop_front();
                }
                recent.push_back(key);
                return Ok(candidate);
            }
            Err(_) => return Err(FOLDER_ERROR.into()),
        }
    }
    Err("Слишком много одноимённых файлов в загрузках. Измените имя файла.".into())
}

pub(super) fn prepare(destination: &mut PathBuf) -> Result<(), String> {
    *destination = prepare_at(&downloads_folder()?, destination)?;
    Ok(())
}

pub(super) fn reveal(app: &tauri::AppHandle) -> Result<(), String> {
    let folder = inbox(&downloads_folder()?)?;
    app.opener()
        .open_path(folder.to_str().ok_or(FOLDER_ERROR)?, None::<&str>)
        .map_err(|_| FOLDER_ERROR.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_downloads(test: impl FnOnce(&Path)) {
        let tmp = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("sbk-download-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&tmp).unwrap();
        test(&tmp.join("Downloads"));
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn keeps_cyrillic_names_and_avoids_existing_and_in_flight_files() {
        with_downloads(|downloads| {
            let folder = inbox(downloads).unwrap();
            let original = folder.join("Отчёт 2026.pdf");
            fs::write(&original, b"old").unwrap();
            let suggested = downloads.join("Отчёт 2026.pdf");
            let second = prepare_at(downloads, &suggested).unwrap();
            assert_eq!(second, folder.join("Отчёт 2026 (2).pdf"));
            assert!(!second.exists());
            assert_eq!(
                prepare_at(downloads, &suggested).unwrap(),
                folder.join("Отчёт 2026 (3).pdf")
            );
            assert_eq!(fs::read(original).unwrap(), b"old");
        });
    }

    #[test]
    fn rejects_unexpected_paths_before_creating_a_folder() {
        with_downloads(|downloads| {
            for name in [
                "",
                ".",
                "..",
                ".env",
                "../data",
                "dir/file",
                "file/.",
                "file/",
                "/tmp/a",
                r"C:\test",
                "foo:bar",
                "a\nb",
                "ab\u{202e}exe.pdf",
            ] {
                assert!(prepare_at(downloads, Path::new(name)).is_err(), "{name:?}");
            }
            assert!(prepare_at(downloads, &downloads.join("../other/a.pdf")).is_err());
            assert!(!downloads.exists());
        });
    }

    #[test]
    fn long_names_retain_extension_and_fit_on_character_boundaries() {
        with_downloads(|downloads| {
            let name = format!("{}.docx", "я🗂".repeat(90));
            let first = prepare_at(downloads, Path::new(&name)).unwrap();
            fs::write(&first, b"file").unwrap();
            let next = prepare_at(downloads, Path::new(&name)).unwrap();
            assert!(next.file_name().unwrap().len() <= 240);
            assert!(next.to_str().unwrap().ends_with(" (2).docx"));
        });
    }

    #[cfg(unix)]
    #[test]
    fn rejects_linked_folders_and_never_targets_a_dangling_link() {
        use std::os::unix::fs::symlink;
        with_downloads(|downloads| {
            let other = downloads.with_file_name("other");
            fs::create_dir(&other).unwrap();
            symlink(&other, downloads).unwrap();
            assert!(inbox(downloads).is_err());
            assert!(!other.join(FOLDER).exists());
            fs::remove_file(downloads).unwrap();
            fs::create_dir(downloads).unwrap();
            let folder = downloads.join(FOLDER);
            symlink(&other, &folder).unwrap();
            assert!(inbox(downloads).is_err());
            fs::remove_file(&folder).unwrap();
            fs::create_dir(&folder).unwrap();
            let outside = other.join("outside");
            symlink(&outside, folder.join("example.pdf")).unwrap();
            let actual = prepare_at(downloads, Path::new("example.pdf")).unwrap();
            assert_eq!(actual, folder.join("example (2).pdf"));
            assert!(!outside.exists());
        });
    }
}
