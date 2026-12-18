//! One explicit bookmark and one private WebKit profile on this Mac.
//! RustDesk alone owns login, its remember checkbox and the saved credential.
//! Never inspect, export or reconstruct any part of that credential.
#[cfg(any(target_os = "macos", test))]
use super::SavedMode;
use super::{Provider, ServerProfile, Target};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const STORAGE: &str = "Не удалось прочитать или сохранить компьютер на этом Mac. Проверьте права на папку приложения.";
const BUSY: &str = "Закройте окно подключения и повторите действие.";
const UNSUPPORTED: &str = "Для сохранённого подключения нужна macOS 14 или новее.";
#[cfg(any(target_os = "macos", test))]
const MISMATCH: &str = "Сервер или его ключ изменился. Верните прежний профиль или забудьте компьютер и добавьте его заново.";
const INVALID: &str = "Запись о компьютере повреждена. Забудьте компьютер и добавьте его заново.";
#[cfg(target_os = "macos")]
const REMOVE: &str =
    "Не удалось удалить локальные данные RustDesk. Закройте окно соединения и повторите удаление.";
#[cfg(any(target_os = "macos", test))]
const RESERVED: &[u8; 6] = b"SBKrd1";

#[derive(Serialize)]
pub(crate) struct Summary {
    supported: bool,
    computer: Option<Computer>,
}

#[derive(Serialize)]
struct Computer {
    revision: Uuid,
    name: String,
    suffix: String,
    matches: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    name: String,
    peer_id: String,
    server_hash: [u8; 32],
    nonce: Uuid,
}

fn server_hash(profile: &ServerProfile) -> Result<[u8; 32], String> {
    profile.validate(Provider::RustDesk, Target::Operator)?;
    Ok(Sha256::digest(serde_json::to_vec(profile).map_err(|_| STORAGE)?).into())
}

fn name_ok(name: &str) -> bool {
    (1..=48).contains(&name.chars().count())
        && name.trim() == name
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn id_ok(id: &str) -> bool {
    (6..=16).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|c| c.is_ascii_digit())
}

impl Record {
    fn new(profile: &ServerProfile, name: String, peer_id: String) -> Result<Self, String> {
        let name = name.trim().to_owned();
        if !name_ok(&name) {
            return Err("Введите название компьютера от 1 до 48 символов.".into());
        }
        let peer_id = peer_id.replace([' ', '\u{a0}', '\u{2009}', '\u{202f}'], "");
        if !id_ok(&peer_id) {
            return Err("Укажите ID RustDesk из 6–16 цифр без начального нуля.".into());
        }
        Ok(Self {
            name,
            peer_id,
            server_hash: server_hash(profile)?,
            nonce: Uuid::new_v4(),
        })
    }

    fn valid(&self) -> bool {
        name_ok(&self.name) && id_ok(&self.peer_id) && self.nonce.get_version_num() == 4
    }

    fn matches(&self, profile: Option<&ServerProfile>) -> bool {
        profile.and_then(|p| server_hash(p).ok()) == Some(self.server_hash)
    }

    // Binding the website store to both endpoints also prevents stale local
    // metadata or a changed peer ID from redirecting a remembered login.
    #[cfg(any(target_os = "macos", test))]
    fn store(&self) -> [u8; 16] {
        let digest = Sha256::new()
            .chain_update(self.nonce.as_bytes())
            .chain_update(self.server_hash)
            .chain_update(self.peer_id.as_bytes())
            .finalize();
        let mut id = [0; 16];
        id.copy_from_slice(&digest[..16]);
        id[..6].copy_from_slice(RESERVED);
        id[6] = (id[6] & 15) | 0x40;
        id[8] = (id[8] & 63) | 0x80;
        id
    }

    #[cfg(any(target_os = "macos", test))]
    fn url(&self, profile: Option<&ServerProfile>, mode: SavedMode) -> Result<tauri::Url, String> {
        if !self.valid() {
            return Err(INVALID.into());
        }
        if !self.matches(profile) {
            return Err(MISMATCH.into());
        }
        let mut url = tauri::Url::parse(Provider::RustDesk.operator()).map_err(|_| STORAGE)?;
        // Only the initial RustDesk Web V2 route changes. Both modes use
        // the same per-peer store. Never supply credentials via a URL.
        let prefix = match mode {
            SavedMode::Desktop => "/",
            SavedMode::FileTransfer => "/file-transfer/",
        };
        url.set_fragment(Some(&format!("{prefix}{}", self.peer_id)));
        Ok(url)
    }
}

fn read(path: &Path) -> Result<Option<Record>, String> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if !meta.is_file() || meta.len() > 4096 => return Err(INVALID.into()),
        Err(_) => return Err(STORAGE.into()),
        _ => {}
    }
    let bytes = fs::read(path).map_err(|_| STORAGE)?;
    let value: Record = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if !value.valid() {
        return Err(INVALID.into());
    }
    Ok(Some(value))
}

fn summary(path: &Path, profile: Option<&ServerProfile>) -> Result<Summary, String> {
    let computer = match read(path) {
        Ok(Some(record)) => Some(Computer {
            revision: record.nonce,
            matches: record.matches(profile),
            name: record.name,
            suffix: record.peer_id[record.peer_id.len() - 3..].to_string(),
        }),
        Ok(None) => None,
        Err(e) if e == INVALID => Some(Computer {
            name: "Повреждённая запись".into(),
            suffix: String::new(),
            revision: Uuid::nil(),
            matches: false,
        }),
        Err(e) => return Err(e),
    };
    Ok(Summary {
        supported: true,
        computer,
    })
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|p| p.join("rustdesk").join("computer-v1.json"))
        .map_err(|_| STORAGE.into())
}

fn supported() -> bool {
    // Older WKWebView silently falls back to the shared default store.
    #[cfg(target_os = "macos")]
    {
        objc2_foundation::NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion
            >= 14
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn exclusive(path: &Path) -> Result<File, String> {
    if !supported() {
        return Err(UNSUPPORTED.into());
    }
    let dir = path.parent().ok_or(STORAGE)?;
    fs::create_dir_all(dir).map_err(|_| STORAGE)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("computer.lock"))
        .map_err(|_| STORAGE)?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|_| BUSY)?;
    Ok(file)
}

fn create(path: &Path, record: &Record) -> Result<(), String> {
    if read(path)?.is_some() {
        return Err("Компьютер уже сохранён. Чтобы заменить его, сначала нажмите «Забыть».".into());
    }
    let bytes = serde_json::to_vec(record).map_err(|_| STORAGE)?;
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| STORAGE)?;
    if file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        let _ = fs::remove_file(path);
        return Err(STORAGE.into());
    }
    Ok(())
}

pub(super) fn status(app: &AppHandle, profile: Option<&ServerProfile>) -> Result<Summary, String> {
    if !supported() {
        return Ok(Summary {
            supported: false,
            computer: None,
        });
    }
    summary(&path(app)?, profile)
}

pub(super) fn save(
    app: &AppHandle,
    profile: &ServerProfile,
    name: String,
    peer_id: String,
) -> Result<Summary, String> {
    let path = path(app)?;
    let _guard = exclusive(&path)?;
    let record = Record::new(profile, name, peer_id)?;
    create(&path, &record)?;
    summary(&path, Some(profile))
}

#[cfg(target_os = "macos")]
pub(super) struct Launch {
    pub url: tauri::Url,
    pub store: [u8; 16],
    _guard: File,
}
#[cfg(target_os = "macos")]
pub(super) fn launch(
    app: &AppHandle,
    profile: Option<&ServerProfile>,
    revision: Uuid,
    mode: SavedMode,
) -> Result<Launch, String> {
    let path = path(app)?;
    let guard = exclusive(&path)?;
    let record = read(&path)?.ok_or("Сначала сохраните компьютер.")?;
    if record.nonce != revision {
        return Err(STALE.into());
    }
    Ok(Launch {
        url: record.url(profile, mode)?,
        store: record.store(),
        _guard: guard,
    })
}

// A second application instance may have replaced the bookmark since
// this window rendered the card. Never connect to or forget its replacement.
#[cfg(any(target_os = "macos", test))]
const STALE: &str = "Карточка ПК изменилась в другом окне. Откройте раздел заново.";
#[cfg(any(target_os = "macos", test))]
fn verify_revision(path: &Path, revision: Uuid) -> Result<(), String> {
    if summary(path, None)?
        .computer
        .is_some_and(|c| c.revision == revision)
    {
        Ok(())
    } else {
        Err(STALE.into())
    }
}

#[cfg(target_os = "macos")]
pub(super) async fn forget(app: &AppHandle, revision: Uuid) -> Result<Summary, String> {
    let path = path(app)?;
    let _guard = exclusive(&path)?;
    verify_revision(&path, revision)?;
    // There is only one saved PC. Clear only its reserved namespace, even
    // if the record is damaged. Keep the bookmark if WebKit can't remove it.
    let stores = app
        .fetch_data_store_identifiers()
        .await
        .map_err(|_| REMOVE)?;
    for store in stores.into_iter().filter(|id| id.starts_with(RESERVED)) {
        app.remove_data_store(store).await.map_err(|_| REMOVE)?;
    }
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(REMOVE.into()),
        _ => {}
    }
    Ok(Summary {
        supported: true,
        computer: None,
    })
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn forget(_: &AppHandle, _: Uuid) -> Result<Summary, String> {
    Err(UNSUPPORTED.into())
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn allows_page(url: &tauri::Url, launch: &tauri::Url) -> bool {
    url.origin().ascii_serialization() == "https://rustdesk.com"
        && matches!(url.path(), "/web/" | "/web/index.html")
        && url.query().is_none()
        && url
            .fragment()
            .is_none_or(|f| f.is_empty() || f == "/" || Some(f) == launch.fragment())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn server() -> ServerProfile {
        serde_json::from_value(
            json!({"host":"rd.example.org","key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}),
        )
        .unwrap()
    }

    #[test]
    fn only_a_numeric_peer_may_enter_the_rustdesk_route() {
        let p = server();
        for bad in [
            "",
            "000000",
            "12345",
            "12345678901234567",
            "12\n3456",
            "١٢٣٤٥٦",
            "//123456",
            "123456?password=x",
            "123456@host",
            "123456#",
            "111/222",
        ] {
            assert!(Record::new(&p, "ПК".into(), bad.into()).is_err());
        }
        for bad in ["  ", "ПК\nтест", "ПК\u{202e}doc", &"ю".repeat(49)] {
            assert!(Record::new(&p, bad.into(), "123456".into()).is_err());
        }
        let c = Record::new(&p, "  Компьютер ".into(), "123 456\u{202f}789".into()).unwrap();
        let url = c.url(Some(&p), SavedMode::Desktop).unwrap();
        assert_eq!(url.as_str(), "https://rustdesk.com/web/#/123456789");
        assert_eq!(c.name, "Компьютер");
        assert!(allows_page(&url, &url));
        for candidate in [
            "https://rustdesk.com/",
            "https://rustdesk.com/web/?id=123456",
            "https://rustdesk.com/web/#/987654321",
            "https://rustdesk.com/web/#/123456@host",
            "https://rustdesk.com/web/#/123456?password=test",
            "https://www.rustdesk.com/web/",
            "http://rustdesk.com/web/",
            "https://other.invalid/web/",
        ] {
            assert!(!allows_page(&tauri::Url::parse(candidate).unwrap(), &url));
        }
    }

    #[test]
    fn file_manager_is_bound_to_the_same_peer_without_query_or_mode_switch() {
        let p = server();
        let mut r = Record::new(&p, "ПК".into(), "123456789".into()).unwrap();
        let files = r.url(Some(&p), SavedMode::FileTransfer).unwrap();
        assert_eq!(
            files.as_str(),
            "https://rustdesk.com/web/#/file-transfer/123456789"
        );
        let desktop = r.url(Some(&p), SavedMode::Desktop).unwrap();
        assert!(allows_page(&files, &files));
        assert!(!allows_page(&desktop, &files));
        assert!(!allows_page(&files, &desktop));
        for suffix in ["987654321", "123456789@other", "123456789?password=x"] {
            let mut other = files.clone();
            other.set_fragment(Some(&format!("/file-transfer/{suffix}")));
            assert!(!allows_page(&other, &files));
        }
        r.peer_id.push_str("?password=x");
        assert_eq!(
            r.url(Some(&p), SavedMode::FileTransfer).unwrap_err(),
            INVALID
        );
    }

    #[test]
    fn isolated_per_pc_and_server_with_no_public_fallback() {
        let p = server();
        let mut r = Record::new(&p, "ПК".into(), "123456789".into()).unwrap();
        assert_eq!(r.url(None, SavedMode::Desktop).unwrap_err(), MISMATCH);
        assert_eq!(r.url(None, SavedMode::FileTransfer).unwrap_err(), MISMATCH);
        let id = r.store();
        assert!(id.starts_with(RESERVED));
        for (k, v) in [
            ("host", "new.example.org"),
            ("key", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE="),
        ] {
            let mut other = serde_json::to_value(&p).unwrap();
            other[k] = json!(v);
            let other: ServerProfile = serde_json::from_value(other).unwrap();
            assert_eq!(
                r.url(Some(&other), SavedMode::Desktop).unwrap_err(),
                MISMATCH
            );
            assert_eq!(
                r.url(Some(&other), SavedMode::FileTransfer).unwrap_err(),
                MISMATCH
            );
        }
        assert_ne!(
            id,
            Record::new(&p, "ПК".into(), "123456789".into())
                .unwrap()
                .store()
        );
        r.peer_id = "123456780".into();
        assert_ne!(id, r.store());
        r.peer_id = "123456789".into();
        r.server_hash = [0; 32];
        assert_ne!(id, r.store());
    }

    #[test]
    fn disk_roundtrip_redacts_peer_and_fails_closed_on_corruption() {
        let p = server();
        let dir = std::env::temp_dir().join(format!("sbk-device-test-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("computer.json");
        let record = Record::new(&p, "Рабочий ПК".into(), "123456789".into()).unwrap();
        assert!(summary(&path, None).unwrap().computer.is_none());
        create(&path, &record).unwrap();
        assert!(create(&path, &record).is_err());
        let again = read(&path).unwrap().unwrap();
        assert_eq!(again.store(), record.store());
        assert!(verify_revision(&path, record.nonce).is_ok());
        assert_eq!(verify_revision(&path, Uuid::new_v4()).unwrap_err(), STALE);
        assert!(verify_revision(&path, Uuid::nil()).is_err());
        assert_eq!(
            serde_json::to_value(summary(&path, Some(&p)).unwrap()).unwrap(),
            json!({"supported":true,"computer":{"name":"Рабочий ПК","suffix":"789","matches":true,"revision":record.nonce}})
        );
        assert!(!summary(&path, None).unwrap().computer.unwrap().matches);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        let mut data = serde_json::to_value(&record).unwrap();
        assert_eq!(data.as_object().unwrap().len(), 4);
        for key in ["password", "token", "key", "host"] {
            assert!(data.get(key).is_none());
        }
        for field in ["password", "peer_id", "nonce"] {
            data[field] = json!("garbage");
            fs::write(&path, data.to_string()).unwrap();
            assert!(read(&path).is_err());
            assert!(!summary(&path, Some(&p)).unwrap().computer.unwrap().matches);
            data = serde_json::to_value(&record).unwrap();
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
