//! Destinations for explicit downloads and accepted document transfers.
//! Never open a downloaded file or accept a directory from the remote page.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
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
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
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
    choose_destination(&folder, stem, extension, 240, |_| Ok(()))
}

fn choose_destination(
    folder: &Path,
    stem: &str,
    extension: &str,
    max_bytes: usize,
    mut claim: impl FnMut(&Path) -> io::Result<()>,
) -> Result<PathBuf, String> {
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
        let end = stem.floor_char_boundary(max_bytes - extension.len() - suffix.len());
        let candidate = folder.join(format!("{}{suffix}{extension}", &stem[..end]));
        let key: [u8; 32] = Sha256::digest(candidate.to_string_lossy().to_lowercase()).into();
        if recent.contains(&key) {
            continue;
        }
        match fs::symlink_metadata(&candidate) {
            Ok(_) => continue, // Includes directories and dangling symlinks.
            Err(error) if error.kind() == ErrorKind::NotFound => {
                // Native receivers must also claim the name atomically. Another
                // process may have created the file after the metadata check.
                match claim(&candidate) {
                    Ok(()) => {}
                    Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                    Err(_) => return Err(SAVE_ERROR.into()),
                }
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

const DOCUMENT_LIMIT: usize = 8 * 1024 * 1024;
// Preserve the entire approved 240-byte name, even with a collision suffix.
const DESTINATION_LIMIT: usize = 255;
const DATA_ERROR: &str =
    "Не удалось проверить файл. Можно сохранить непустой файл размером до 8 МиБ.";
const SAVE_ERROR: &str =
    "Не удалось сохранить файл. Проверьте права на папку загрузок и свободное место.";

fn document_name(name: &str) -> Result<(&str, &str), String> {
    let (stem, ext) = name.rsplit_once('.').ok_or(NAME_ERROR)?;
    if name.len() > 240
        || name.starts_with('.')
        || stem.ends_with('.')
        || stem.trim() != stem
        || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        || !matches!(
            ext.to_ascii_lowercase().as_str(),
            "txt" | "pdf" | "png" | "jpg" | "jpeg" | "docx" | "xlsx" | "pptx" | "csv"
        )
    {
        return Err(NAME_ERROR.into());
    }
    let device = stem
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        device.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((device.starts_with("COM") || device.starts_with("LPT"))
        && device.chars().count() == 4
        && device.ends_with([
            '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³',
        ]))
    {
        return Err(NAME_ERROR.into());
    }
    Ok((stem, &name[stem.len()..]))
}

#[cfg(target_os = "macos")]
fn write_document(
    folder: &Path,
    stem: &str,
    extension: &str,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<PathBuf, String> {
    use rustix::fs::{
        AtFlags, Mode, OFlags, RenameFlags, fstat, open, openat, renameat_with, statat, unlinkat,
    };
    use std::os::unix::fs::MetadataExt;

    // Pin each directory without following a link. All subsequent mutations
    // are relative to that handle, even if an ancestor is moved mid-transfer.
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut dir = open("/", flags, Mode::empty()).map_err(|_| FOLDER_ERROR)?;
    for component in folder.components() {
        if let Component::Normal(name) = component {
            dir = openat(&dir, name, flags, Mode::empty()).map_err(|_| FOLDER_ERROR)?;
        }
    }
    let pinned = fstat(&dir).map_err(|_| FOLDER_ERROR)?;
    let still_here = || {
        folder.ancestors().all(real_directory)
            && fs::symlink_metadata(folder)
                .is_ok_and(|m| m.dev() == pinned.st_dev as u64 && m.ino() == pinned.st_ino)
    };
    let stage = format!(".sbk-{}.part", uuid::Uuid::new_v4());
    let mut file = File::from(
        openat(
            &dir,
            stage.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(|_| SAVE_ERROR)?,
    );
    let owns = |file: &File, name: &Path| {
        fstat(file).is_ok_and(|actual| {
            statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|entry| {
                actual.st_dev == entry.st_dev
                    && actual.st_ino == entry.st_ino
                    && entry.st_nlink == 1
            })
        })
    };
    let result = (|| {
        write(&mut file).map_err(|_| SAVE_ERROR)?;
        choose_destination(folder, stem, extension, DESTINATION_LIMIT, |path| {
            let leaf = Path::new(path.file_name().ok_or(ErrorKind::InvalidInput)?);
            if !still_here() || !owns(&file, Path::new(&stage)) {
                return Err(ErrorKind::InvalidData.into());
            }
            renameat_with(&dir, stage.as_str(), &dir, leaf, RenameFlags::NOREPLACE)?;
            if !still_here() || !owns(&file, leaf) {
                return Err(ErrorKind::InvalidData.into());
            }
            Ok(())
        })
    })();
    if result.is_err() && owns(&file, Path::new(&stage)) {
        let _ = unlinkat(&dir, stage.as_str(), AtFlags::empty());
    }
    result
}

#[cfg(windows)]
fn write_document(
    folder: &Path,
    stem: &str,
    extension: &str,
    mut write: impl FnMut(&mut File) -> io::Result<()>,
) -> Result<PathBuf, String> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FileDispositionInfo, SetFileInformationByHandle,
    };
    // Keep parent handles open without delete sharing. A junction or a
    // directory rename must not redirect either creation or failure cleanup.
    let mut parents = Vec::new();
    for path in folder.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let handle = File::options()
            .access_mode(FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|_| FOLDER_ERROR)?;
        let meta = handle.metadata().map_err(|_| FOLDER_ERROR)?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FOLDER_ERROR.into());
        }
        parents.push(handle);
    }
    choose_destination(folder, stem, extension, DESTINATION_LIMIT, |path| {
        // Exclusive access keeps an incomplete file unreadable until close.
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_WRITE | DELETE)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        if write(&mut file).is_err() {
            let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
            // SAFETY: this exclusive handle stays open throughout the call,
            // and the buffer is the exact structure required by the API.
            unsafe {
                SetFileInformationByHandle(
                    file.as_raw_handle(),
                    FileDispositionInfo,
                    std::ptr::from_ref(&info).cast(),
                    std::mem::size_of_val(&info) as u32,
                );
            }
            return Err(ErrorKind::Other.into());
        }
        Ok(())
    })
}

#[cfg(not(any(windows, target_os = "macos")))]
fn write_document(
    folder: &Path,
    stem: &str,
    extension: &str,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<PathBuf, String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let stage = folder.join(format!(".sbk-{}.part", uuid::Uuid::new_v4()));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&stage)
        .map_err(|_| SAVE_ERROR)?;
    let owns = |file: &File| {
        folder.ancestors().all(real_directory)
            && file.metadata().is_ok_and(|actual| {
                fs::symlink_metadata(&stage)
                    .is_ok_and(|entry| actual.dev() == entry.dev() && actual.ino() == entry.ino())
            })
    };
    let result = write(&mut file)
        .map_err(|_| SAVE_ERROR.to_string())
        .and_then(|_| {
            choose_destination(folder, stem, extension, DESTINATION_LIMIT, |path| {
                if !owns(&file) {
                    return Err(ErrorKind::InvalidData.into());
                }
                crate::publication::publish_no_replace(&stage, path)
            })
        });
    if owns(&file) {
        let _ = fs::remove_file(stage);
    }
    result
}

fn save_document_at(downloads: &Path, name: &str, encoded: &str) -> Result<String, String> {
    let (stem, extension) = document_name(name)?;
    if encoded.is_empty() || encoded.len() > DOCUMENT_LIMIT.div_ceil(3) * 4 {
        return Err(DATA_ERROR.into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| DATA_ERROR)?;
    if bytes.is_empty() || bytes.len() > DOCUMENT_LIMIT {
        return Err(DATA_ERROR.into());
    }
    let folder = inbox(downloads)?;
    let saved = write_document(&folder, stem, extension, |file| {
        file.write_all(&bytes)?;
        crate::file_sync::sync_file(file)
    })?;
    saved
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_owned)
        .ok_or_else(|| SAVE_ERROR.into())
}

// The main-webview check and ordinary file-operation gate run before dispatch.
// No workspace, editor lease, user-provided directory or opener is involved.
#[tauri::command]
pub(crate) fn remote_save_document(name: &str, data_base64: &str) -> Result<String, String> {
    save_document_at(&downloads_folder()?, name, data_base64)
}

pub(super) fn prepare(destination: &mut PathBuf) -> Result<(), String> {
    *destination = prepare_at(&downloads_folder()?, destination)?;
    Ok(())
}

// WKDownload does not supply a destination on completion. Keep the approved
// paths only while in flight and never retain the source URL or its query.
// The operator owns this table, so closing the window drops abandoned requests.
#[derive(Default)]
pub(super) struct Pending(Mutex<HashMap<[u8; 32], PathBuf>>);

const MAX_PENDING: usize = 128;
const BUSY: &str = "Дождитесь завершения текущих загрузок и повторите передачу.";

impl Pending {
    pub(super) fn start(&self, url: &tauri::Url, destination: &mut PathBuf) -> Result<(), String> {
        self.start_with(url, destination, prepare)
    }

    fn start_with(
        &self,
        url: &tauri::Url,
        destination: &mut PathBuf,
        reserve: impl FnOnce(&mut PathBuf) -> Result<(), String>,
    ) -> Result<(), String> {
        let key: [u8; 32] = Sha256::digest(url.as_str()).into();
        let mut pending = self.0.lock().map_err(|_| BUSY)?;
        // A pathless completion could not distinguish two requests for the
        // same URL. Never evict an active request to admit a different one.
        if pending.len() >= MAX_PENDING || pending.contains_key(&key) {
            return Err(BUSY.into());
        }
        reserve(destination)?;
        if pending.values().any(|other| other == destination) {
            return Err(BUSY.into());
        }
        pending.insert(key, destination.clone());
        Ok(())
    }

    pub(super) fn finish(&self, url: &tauri::Url, success: bool, path: Option<&Path>) -> bool {
        let key: [u8; 32] = Sha256::digest(url.as_str()).into();
        // Every completion consumes its reservation, including failures.
        let Some(expected) = self
            .0
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(&key))
        else {
            return false;
        };
        success
            && path.is_none_or(|actual| actual.as_os_str() == expected.as_os_str())
            && expected.ancestors().skip(1).all(real_directory)
            && fs::symlink_metadata(expected).is_ok_and(|metadata| metadata.is_file())
    }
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

    fn source(index: usize) -> tauri::Url {
        tauri::Url::parse(&format!("blob:https://rustdesk.com/test-{index}")).unwrap()
    }

    #[test]
    fn document_rejects_unsafe_names_and_invalid_payloads_before_creating_a_folder() {
        with_downloads(|downloads| {
            for name in [
                "",
                "txt",
                "foo.",
                ".env.txt",
                " dir.jpg",
                "dir .jpg",
                "dir..jpg",
                "../doc.pdf",
                "dir/a.png",
                r"C:\doc.pdf",
                r"dir\a.jpg",
                "abc.txt:stream.pdf",
                "CON.pdf",
                "nUl .1.pdf",
                "COM0.txt",
                "LPT².csv",
                "conin$.pptx",
                "a\nb.txt",
                "a\u{202e}d.txt",
                "a\u{2067}d.pdf",
                "a?.csv",
                "a<.xlsx",
                "a.txt.exe",
                "script.js",
                "test.xlsm",
                "img.svg",
                "doc.zip",
                &format!("{}.txt", "я".repeat(119)),
            ] {
                assert_eq!(
                    save_document_at(downloads, name, "YQ==").unwrap_err(),
                    NAME_ERROR,
                    "{name:?}"
                );
            }
            let absolute = downloads.join("doc.pdf");
            assert!(save_document_at(downloads, absolute.to_str().unwrap(), "YQ==").is_err());
            for data in ["", "!!!", "YQ==\n", "YQ==YQ=="] {
                assert_eq!(
                    save_document_at(downloads, "a.txt", data).unwrap_err(),
                    DATA_ERROR
                );
            }
            // 8 MiB + one byte has the same encoded length as exactly 8 MiB.
            let too_big = STANDARD.encode(vec![0; DOCUMENT_LIMIT + 1]);
            assert_eq!(
                save_document_at(downloads, "a.txt", &too_big).unwrap_err(),
                DATA_ERROR
            );
            assert!(!downloads.exists());
        });
    }

    #[test]
    fn document_accepts_exact_size_and_name_limits_and_preserves_extension_case() {
        with_downloads(|downloads| {
            let folder = downloads.join(FOLDER);
            for ext in [
                "txt", "PDF", "png", "jpg", "jpeg", "docx", "xlsx", "pptx", "csv",
            ] {
                let name = format!("Заявка 10.01.{ext}");
                assert_eq!(save_document_at(downloads, &name, "YQ==").unwrap(), name);
                assert_eq!(fs::read(folder.join(name)).unwrap(), b"a");
            }
            let stem = "я".repeat(118);
            let name = format!("{stem}.PDF");
            let bytes = vec![0x9a; DOCUMENT_LIMIT];
            assert_eq!(
                save_document_at(downloads, &name, &STANDARD.encode(&bytes)).unwrap(),
                name
            );
            assert_eq!(
                save_document_at(downloads, &name, "Yg==").unwrap(),
                format!("{stem} (2).PDF")
            );
            assert!(fs::read(folder.join(name)).unwrap() == bytes);
        });
    }

    #[test]
    fn simultaneous_documents_avoid_existing_and_pending_browser_downloads() {
        with_downloads(|downloads| {
            let folder = inbox(downloads).unwrap();
            let name = "Приказ.xlsx";
            let original = folder.join(name);
            fs::write(&original, b"existing").unwrap();
            let pending = prepare_at(downloads, Path::new(name)).unwrap();
            std::thread::scope(|scope| {
                let workers: Vec<_> = (0..8u8)
                    .map(|id| {
                        scope.spawn(move || {
                            let data = vec![id; 1024];
                            let saved =
                                save_document_at(downloads, name, &STANDARD.encode(&data)).unwrap();
                            (saved, data)
                        })
                    })
                    .collect();
                for worker in workers {
                    let (saved, data) = worker.join().unwrap();
                    assert!(fs::read(folder.join(saved)).unwrap() == data);
                }
            });
            assert_eq!(fs::read(original).unwrap(), b"existing");
            assert!(!pending.exists());
            assert_eq!(fs::read_dir(folder).unwrap().count(), 9);
        });
    }

    #[test]
    fn interrupted_document_does_not_leave_partial_data_or_expose_error_details() {
        with_downloads(|downloads| {
            let folder = inbox(downloads).unwrap();
            let error = write_document(&folder, "Пример", ".txt", |file| {
                file.write_all(b"partial")?;
                Err(io::Error::new(ErrorKind::StorageFull, "private data"))
            })
            .unwrap_err();
            assert_eq!(error, SAVE_ERROR);
            assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
            assert_eq!(
                save_document_at(downloads, "Пример.txt", "YQ==").unwrap(),
                "Пример.txt"
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn document_skips_dangling_links_and_refuses_a_substituted_stage() {
        use std::os::unix::fs::symlink;
        with_downloads(|downloads| {
            let folder = inbox(downloads).unwrap();
            let outside = downloads.join("outside");
            symlink(&outside, folder.join("name.txt")).unwrap();
            assert_eq!(
                save_document_at(downloads, "name.txt", "YQ==").unwrap(),
                "name (2).txt"
            );
            let result = write_document(&folder, "Other", ".txt", |file| {
                let stage = fs::read_dir(&folder)?
                    .flatten()
                    .map(|e| e.path())
                    .find(|path| path.extension().is_some_and(|ext| ext == "part"))
                    .unwrap();
                fs::remove_file(&stage)?;
                symlink(&outside, &stage)?;
                file.write_all(b"private")
            });
            assert!(result.is_err());
            assert!(!folder.join("Other.txt").is_symlink());
            assert!(!outside.exists());
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn document_cleans_up_in_original_directory_when_an_ancestor_is_swapped() {
        use std::os::unix::fs::symlink;
        with_downloads(|downloads| {
            let folder = inbox(downloads).unwrap();
            let moved = downloads.with_file_name("moved");
            let outside = downloads.with_file_name("outside");
            fs::create_dir_all(outside.join(FOLDER)).unwrap();
            let result = write_document(&folder, "Other", ".txt", |file| {
                fs::rename(downloads, &moved)?;
                symlink(&outside, downloads)?;
                file.write_all(b"private")
            });
            assert!(result.is_err());
            assert_eq!(fs::read_dir(moved.join(FOLDER)).unwrap().count(), 0);
            assert_eq!(fs::read_dir(outside.join(FOLDER)).unwrap().count(), 0);
        });
    }

    fn reserve(pending: &Pending, downloads: &Path, index: usize) -> Result<PathBuf, String> {
        let mut path = PathBuf::from(format!("test-{index}.txt"));
        pending.start_with(&source(index), &mut path, |p| {
            *p = prepare_at(downloads, p)?;
            Ok(())
        })?;
        Ok(path)
    }

    #[test]
    fn verifies_pathless_out_of_order_completions_once_in_the_originating_window() {
        with_downloads(|downloads| {
            let pending = Pending::default();
            let first = reserve(&pending, downloads, 1).unwrap();
            let second = reserve(&pending, downloads, 2).unwrap();
            assert!(reserve(&pending, downloads, 1).is_err());
            fs::write(&second, []).unwrap(); // Empty files are valid too.
            assert!(!Pending::default().finish(&source(2), true, None));
            assert!(pending.finish(&source(2), true, None));
            assert!(!pending.finish(&source(2), true, None));
            fs::write(&first, b"test").unwrap();
            assert!(pending.finish(&source(1), true, Some(&first)));
        });
    }

    #[test]
    fn rejects_missing_mismatched_and_failed_downloads_and_frees_slots() {
        with_downloads(|downloads| {
            let pending = Pending::default();
            for index in 0..MAX_PENDING {
                reserve(&pending, downloads, index).unwrap();
            }
            assert!(reserve(&pending, downloads, MAX_PENDING).is_err());
            assert!(!pending.finish(&source(0), true, None));
            let file = reserve(&pending, downloads, 0).unwrap();
            fs::write(&file, b"test").unwrap();
            assert!(!pending.finish(&source(0), true, Some(&downloads.join("wrong"))));
            assert!(!pending.finish(&source(0), true, Some(&file)));
            let retry = reserve(&pending, downloads, 0).unwrap();
            fs::write(&retry, b"test").unwrap();
            assert!(!pending.finish(&source(0), false, None));
            assert!(!pending.finish(&source(0), true, None));
            let directory = reserve(&pending, downloads, 0).unwrap();
            fs::create_dir(directory).unwrap();
            assert!(!pending.finish(&source(0), true, None));
        });
    }

    #[cfg(unix)]
    #[test]
    fn rejects_replaced_file_and_parent_symlinks_at_completion() {
        use std::os::unix::fs::symlink;
        with_downloads(|downloads| {
            let pending = Pending::default();
            let first = reserve(&pending, downloads, 1).unwrap();
            let second = reserve(&pending, downloads, 2).unwrap();
            fs::write(&second, b"test").unwrap();
            symlink(&second, first).unwrap();
            assert!(!pending.finish(&source(1), true, None));
            let folder = downloads.join(FOLDER);
            let other = downloads.join("moved");
            fs::rename(&folder, &other).unwrap();
            symlink(other, folder).unwrap();
            assert!(!pending.finish(&source(2), true, None));
        });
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
