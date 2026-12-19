//! Two opaque, temporary envelopes per collaboration session. Only the main
//! window knows the key, obtains consent and authenticates a peer's message.
//! All commands use the normal workspace network gate and dispatch queue.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::State;
use uuid::Uuid;

const MAX_BYTES: usize = 96 * 1024;
const CONFIG: &str = "Для совместной работы выберите общую рабочую папку.";
const INVALID: &str = "Не удалось проверить данные сеанса совместной работы.";
const ACCESS: &str = "Проверьте доступ к общей папке и права на временные файлы.";
const TAKEN: &str = "Место в сеансе уже занято. Создайте новое приглашение.";
const LOST: &str = "Сеанс завершён или изменился. Создайте новое приглашение.";

// Ownership lasts only for this process. A restarted client may read a
// previously saved envelope but cannot adopt, overwrite or erase it.
type Owned = BTreeMap<PathBuf, [u8; 32]>;
static OWNED: Mutex<Owned> = Mutex::new(BTreeMap::new());

fn linked(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn slot_path(root: &Path, configured: bool, room: &str, slot: &str) -> Result<PathBuf, String> {
    if !configured || !root.is_absolute() || root.components().any(|c| c == Component::ParentDir) {
        return Err(CONFIG.into());
    }
    if room.len() != 32
        || !room.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || !matches!(slot, "host" | "guest")
    {
        return Err(INVALID.into());
    }
    let dir = fs::symlink_metadata(root).map_err(|_| ACCESS)?;
    if !dir.is_dir() || linked(&dir) {
        return Err(ACCESS.into());
    }
    // A single, fixed-name child of the selected root, outside every module,
    // database, attachment tree and backup source.
    Ok(root.join(format!(".sbk-collab-v1-{room}-{slot}.tmp")))
}

fn resolve(state: &crate::AppState, room: &str, slot: &str) -> Result<PathBuf, String> {
    let workspace = state.active_workspace().map_err(|_| CONFIG)?;
    slot_path(&workspace.root, workspace.configured, room, slot)
}

fn validate(data: &str) -> Result<(), String> {
    // At least the 12-byte IV, 16-byte tag and one byte of ciphertext.
    if data.len() > MAX_BYTES || !STANDARD.decode(data).is_ok_and(|bytes| bytes.len() >= 29) {
        return Err(INVALID.into());
    }
    Ok(())
}

// A reader can hold the previous complete snapshot while its owner
// atomically publishes the next one. That old handle may have zero links.
#[cfg(windows)]
fn not_aliased(file: &File, _: &Metadata) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: the borrowed file is live and a successful call initializes info.
    unsafe {
        GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) != 0
            && info.assume_init().nNumberOfLinks <= 1
    }
}

#[cfg(unix)]
fn not_aliased(_: &File, meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.nlink() <= 1
}

fn read_slot(path: &Path) -> Result<Option<String>, String> {
    let mut options = File::options();
    options.read(true);
    #[cfg(target_os = "macos")]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(0x20000 | 0x800); // O_NOFOLLOW | O_NONBLOCK
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // An unavailable SMB share must not masquerade as an empty slot.
            #[cfg(windows)]
            if e.raw_os_error() != Some(2) {
                return Err(ACCESS.into());
            }
            return Ok(None);
        }
        Err(_) => return Err(ACCESS.into()),
    };
    let meta = file.metadata().map_err(|_| ACCESS)?;
    if linked(&meta)
        || !meta.is_file()
        || meta.len() > MAX_BYTES as u64
        || !not_aliased(&file, &meta)
    {
        return Err(INVALID.into());
    }
    let mut data = String::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_string(&mut data)
        .map_err(|_| ACCESS)?;
    validate(&data)?;
    Ok(Some(data))
}

fn is_owned(path: &Path, owned: &Owned) -> Result<bool, String> {
    let Some(data) = read_slot(path)? else {
        return Ok(false);
    };
    if owned.get(path) != Some(&Sha256::digest(data).into()) {
        return Err(LOST.into());
    }
    Ok(true)
}

#[cfg(windows)]
fn publish(stage: &Path, path: &Path, create: bool) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_WRITE_THROUGH, MoveFileExW, ReplaceFileW,
    };
    // Generate verbatim UNC/long paths from the selected directory. Never
    // canonicalize a leaf on a writable share: a link could redirect a move.
    let parent = path
        .parent()
        .ok_or(io::ErrorKind::InvalidInput)?
        .canonicalize()?;
    let wide = |p: &Path| -> io::Result<Vec<u16>> {
        let name = p.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        Ok(parent
            .join(name)
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect())
    };
    let (to, from) = (wide(path)?, wide(stage)?);
    // SAFETY: both UTF-16 paths are NUL-terminated, live, and from fixed names.
    let ok = unsafe {
        if create {
            // Same-directory move without REPLACE_EXISTING or COPY_ALLOWED.
            MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH)
        } else {
            ReplaceFileW(
                to.as_ptr(),
                from.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        }
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn publish(stage: &Path, path: &Path, create: bool) -> io::Result<()> {
    if create {
        return crate::publication::publish_no_replace(stage, path);
    }
    #[cfg(target_os = "macos")]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        use rustix::io::Errno;
        match renameat_with(CWD, stage, CWD, path, RenameFlags::EXCHANGE) {
            Ok(()) => return Ok(()),
            // SMB volumes may support atomic rename but not RENAME_SWAP.
            Err(e) if e == Errno::NOTSUP || e == Errno::OPNOTSUPP => {}
            Err(e) => return Err(e.into()),
        }
    }
    // The slot's only writer is serialized with removal by OWNED.
    fs::rename(stage, path)
}

fn put(path: &Path, data: &str, create: bool, owned: &mut Owned) -> Result<(), String> {
    validate(data)?;
    let stage = path.with_extension(format!("{}.part", Uuid::new_v4().simple()));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .open(&stage)
        .map_err(|_| ACCESS)?;
    let result = (|| {
        file.write_all(data.as_bytes()).map_err(|_| ACCESS)?;
        crate::file_sync::sync_file(&file).map_err(|_| ACCESS)?;
        drop(file);
        if !create && !is_owned(path, owned)? {
            return Err(LOST.to_owned());
        }
        publish(&stage, path, create).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                TAKEN
            } else {
                ACCESS
            }
        })?;
        owned.insert(path.to_owned(), Sha256::digest(data).into());
        Ok(())
    })();
    // Only the unique file created above, or our previous envelope after a swap.
    let _ = fs::remove_file(stage);
    result
}

fn remove(path: &Path, owned: &mut Owned) -> Result<(), String> {
    if is_owned(path, owned)? {
        fs::remove_file(path).map_err(|_| ACCESS)?;
    }
    owned.remove(path);
    Ok(())
}

#[tauri::command]
pub(crate) fn collaboration_put(
    state: State<'_, crate::AppState>,
    room: String,
    slot: String,
    data: String,
    create: bool,
) -> Result<(), String> {
    let path = resolve(&state, &room, &slot)?;
    let mut owned = OWNED.lock().map_err(|_| ACCESS)?;
    put(&path, &data, create, &mut owned)
}

#[tauri::command]
pub(crate) fn collaboration_get(
    state: State<'_, crate::AppState>,
    room: String,
    slot: String,
) -> Result<Option<String>, String> {
    read_slot(&resolve(&state, &room, &slot)?)
}

#[tauri::command]
pub(crate) fn collaboration_remove(
    state: State<'_, crate::AppState>,
    room: String,
    slot: String,
) -> Result<(), String> {
    let path = resolve(&state, &room, &slot)?;
    let mut owned = OWNED.lock().map_err(|_| ACCESS)?;
    remove(&path, &mut owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TemporaryDirectory;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    fn folder() -> TemporaryDirectory {
        let path = std::env::temp_dir().join(format!("sbk-cowork-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        TemporaryDirectory(path.canonicalize().unwrap())
    }

    fn envelope(n: u8) -> String {
        STANDARD.encode([n; 32])
    }

    #[test]
    fn only_a_configured_workspace_and_two_fixed_slot_names() {
        let root = folder();
        assert!(slot_path(&root.0, false, ROOM, "host").is_err());
        assert!(slot_path(Path::new("."), true, ROOM, "host").is_err());
        // Windows canonical paths have a verbatim prefix. PathBuf::join on
        // those paths resolves ".." before the input reaches slot_path.
        // Construct the literal input and check rejection before filesystem I/O.
        let mut raw = root.0.as_os_str().to_os_string();
        raw.push(std::path::MAIN_SEPARATOR_STR);
        raw.push("..");
        let traversal = Path::new(&raw);
        assert_eq!(
            traversal.components().next_back(),
            Some(Component::ParentDir)
        );
        assert_eq!(slot_path(traversal, true, ROOM, "host"), Err(CONFIG.into()));
        for slot in ["", "Guest", "../host", "host/..", "host:other", "guest.tmp"] {
            assert!(slot_path(&root.0, true, ROOM, slot).is_err());
        }
        for room in [
            "",
            &ROOM[..31],
            &ROOM.to_uppercase(),
            &format!("{ROOM}a"),
            &format!("/{}", &ROOM[1..]),
        ] {
            assert!(slot_path(&root.0, true, room, "guest").is_err());
        }
        for command in [
            "collaboration_get",
            "collaboration_put",
            "collaboration_remove",
        ] {
            assert!(!crate::network_diagnostics::local_command(command));
        }
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn participants_read_both_slots_but_change_and_remove_only_their_own() {
        let root = folder();
        let host = slot_path(&root.0, true, ROOM, "host").unwrap();
        let guest = slot_path(&root.0, true, ROOM, "guest").unwrap();
        let mut a = Owned::new();
        let mut b = Owned::new();
        assert_eq!(read_slot(&guest).unwrap(), None);
        put(&host, &envelope(1), true, &mut a).unwrap();
        put(&guest, &envelope(2), true, &mut b).unwrap();
        assert!(put(&host, &envelope(3), true, &mut a).is_err());
        assert!(put(&guest, &envelope(4), false, &mut a).is_err());
        assert!(remove(&host, &mut b).is_err());
        assert_eq!(read_slot(&host).unwrap().unwrap(), envelope(1));
        assert_eq!(read_slot(&guest).unwrap().unwrap(), envelope(2));
        put(&host, &envelope(5), false, &mut a).unwrap();
        assert_eq!(read_slot(&host).unwrap().unwrap(), envelope(5));
        remove(&host, &mut a).unwrap();
        remove(&host, &mut a).unwrap();
        assert_eq!(read_slot(&host).unwrap(), None);
        assert_eq!(read_slot(&guest).unwrap().unwrap(), envelope(2));
        remove(&guest, &mut b).unwrap();
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn update_publishes_a_complete_new_snapshot_without_truncating_readers() {
        let root = folder();
        let path = slot_path(&root.0, true, ROOM, "host").unwrap();
        let mut owner = Owned::new();
        let first = STANDARD.encode(vec![10; 4096]);
        let second = envelope(20);
        put(&path, &first, true, &mut owner).unwrap();
        let mut reader = File::open(&path).unwrap();
        put(&path, &second, false, &mut owner).unwrap();
        assert!(not_aliased(&reader, &reader.metadata().unwrap()));
        let mut snapshot = String::new();
        reader.read_to_string(&mut snapshot).unwrap();
        assert_eq!(snapshot, first);
        assert_eq!(read_slot(&path).unwrap(), Some(second));
    }

    #[test]
    fn changed_missing_or_restarted_session_cannot_be_adopted() {
        let root = folder();
        let path = slot_path(&root.0, true, ROOM, "host").unwrap();
        let mut owner = Owned::new();
        put(&path, &envelope(1), true, &mut owner).unwrap();
        let mut restarted = Owned::new();
        assert!(put(&path, &envelope(2), true, &mut restarted).is_err());
        assert!(put(&path, &envelope(2), false, &mut restarted).is_err());
        assert!(remove(&path, &mut restarted).is_err());
        fs::write(&path, envelope(3)).unwrap();
        assert!(put(&path, &envelope(4), false, &mut owner).is_err());
        assert!(remove(&path, &mut owner).is_err());
        assert_eq!(read_slot(&path).unwrap().unwrap(), envelope(3));
        fs::remove_file(&path).unwrap();
        assert!(put(&path, &envelope(4), false, &mut owner).is_err());
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn validate_before_publication_and_bound_untrusted_reads() {
        let root = folder();
        let path = slot_path(&root.0, true, ROOM, "guest").unwrap();
        let mut owner = Owned::new();
        let max = STANDARD.encode(vec![42; MAX_BYTES / 4 * 3]);
        put(&path, &max, true, &mut owner).unwrap();
        assert_eq!(read_slot(&path).unwrap().as_ref(), Some(&max));
        for data in [
            String::new(),
            "Не зашифровано".into(),
            " ".repeat(80),
            STANDARD.encode([0; 28]),
            format!("{}\n", envelope(1)),
            format!("{max}YWJj"),
        ] {
            assert!(put(&path, &data, false, &mut owner).is_err());
            assert_eq!(read_slot(&path).unwrap().as_ref(), Some(&max));
        }
        fs::write(&path, "x".repeat(MAX_BYTES + 4)).unwrap();
        assert!(read_slot(&path).is_err());
        fs::write(&path, "raw text").unwrap();
        assert!(read_slot(&path).is_err());
        assert!(remove(&path, &mut owner).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "raw text");
    }

    #[test]
    fn create_race_has_only_one_owner_and_no_partial_files() {
        let root = folder();
        let path = slot_path(&root.0, true, ROOM, "guest").unwrap();
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|s| {
            let claim = |n| {
                let mut owner = Owned::new();
                barrier.wait();
                let ok = put(&path, &envelope(n), true, &mut owner).is_ok();
                assert_eq!(ok, owner.contains_key(&path));
                ok
            };
            let first = s.spawn(move || claim(1));
            let second = s.spawn(move || claim(2));
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(results.0, results.1);
        assert_eq!(
            read_slot(&path).unwrap().unwrap(),
            envelope(if results.0 { 1 } else { 2 })
        );
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
    }

    #[test]
    fn never_use_linked_files_or_directories_as_slots() {
        let root = folder();
        let path = slot_path(&root.0, true, ROOM, "host").unwrap();
        let other = root.0.join("unrelated");
        let mut owner = Owned::new();
        put(&path, &envelope(1), true, &mut owner).unwrap();
        fs::rename(&path, &other).unwrap();
        let reject = |owner: &mut Owned| {
            assert!(read_slot(&path).is_err());
            assert!(put(&path, &envelope(2), false, owner).is_err());
            assert!(put(&path, &envelope(3), true, owner).is_err());
            assert!(remove(&path, owner).is_err());
            assert_eq!(fs::read_to_string(&other).unwrap(), envelope(1));
        };
        fs::hard_link(&other, &path).unwrap();
        reject(&mut owner);
        fs::remove_file(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&other, &path).unwrap();
            reject(&mut owner);
            fs::remove_file(&path).unwrap();
            let alias = root.0.join("alias");
            symlink(&root.0, &alias).unwrap();
            assert!(slot_path(&alias, true, ROOM, "host").is_err());
        }
        fs::create_dir(&path).unwrap();
        reject(&mut owner);
        assert!(path.is_dir());
    }
}
