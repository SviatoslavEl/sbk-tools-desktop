//! Per-user launch preference only. No RustDesk profile or credentials.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const STORE_ERROR: &str = "Не удалось сохранить выбор RustDesk в локальных настройках Windows.";
const LOAD_ERROR: &str = "Не удалось прочитать выбор RustDesk. Выберите приложение заново.";
const INVALID: &str =
    "Выберите локальный файл RustDesk.exe или официальный клиент RustDesk с номером версии.";
pub(super) const CHANGED: &str =
    "Файл RustDesk изменился. Если вы обновили клиент, выберите его заново в настройках.";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Client {
    pub path: PathBuf,
    digest: [u8; 32],
    pub enabled: bool,
}

fn valid_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    if name == "rustdesk.exe" {
        return true;
    }
    let Some(version) = name
        .strip_prefix("rustdesk-")
        .and_then(|n| n.strip_suffix(".exe"))
    else {
        return false;
    };
    version.starts_with(|c: char| c.is_ascii_digit())
        && version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_ ()".contains(&c))
        && !version.contains(".exe")
}

fn fingerprint(path: &Path, file: &mut File) -> Result<[u8; 32], String> {
    if !path.is_absolute()
        || !valid_name(path)
        || !file.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err(INVALID.into());
    }
    let mut hash = Sha256::new();
    io::copy(file, &mut hash).map_err(|_| LOAD_ERROR)?;
    Ok(hash.finalize().into())
}

impl Client {
    pub fn selected(path: PathBuf, file: &mut File) -> Result<Self, String> {
        let digest = fingerprint(&path, file)?;
        Ok(Self {
            path,
            digest,
            enabled: false,
        })
    }
    pub fn verify(&self, file: &mut File) -> Result<(), String> {
        if fingerprint(&self.path, file)? != self.digest {
            return Err(CHANGED.into());
        }
        Ok(())
    }
    pub fn load(config: &Path) -> Result<Option<Self>, String> {
        match fs::symlink_metadata(config) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() <= 32768 => (),
            _ => return Err(LOAD_ERROR.into()),
        }
        let bytes = fs::read(config).map_err(|_| LOAD_ERROR)?;
        let value: Self = serde_json::from_slice(&bytes).map_err(|_| LOAD_ERROR)?;
        if !value.path.is_absolute() || !valid_name(&value.path) {
            return Err(LOAD_ERROR.into());
        }
        Ok(Some(value))
    }
    pub fn save(&self, config: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec(self).map_err(|_| STORE_ERROR)?;
        let dir = config.parent().ok_or(STORE_ERROR)?;
        fs::create_dir_all(dir).map_err(|_| STORE_ERROR)?;
        let temp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut f = File::create_new(&temp).map_err(|_| STORE_ERROR)?;
        let result = f.write_all(&bytes).and_then(|_| f.sync_all());
        drop(f);
        result.and_then(|_| fs::rename(&temp, config)).map_err(|_| {
            let _ = fs::remove_file(temp);
            STORE_ERROR.to_string()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_selection_to_client_names() {
        for name in [
            "RustDesk.exe",
            "rustdesk-1.4.4-x86_64.exe",
            "rustdesk-1.4.4-x86_64 (1).exe",
        ] {
            assert!(valid_name(Path::new(name)));
        }
        for name in [
            "other.exe",
            "rustdesk.exe.cmd",
            "rustdesk-helper.exe",
            "rustdesk-1.exe.exe",
            "RustDesk.lnk",
            "rustdesk-2@host.exe",
        ] {
            assert!(!valid_name(Path::new(name)));
        }
    }

    #[test]
    fn choosing_does_not_opt_in_and_replacement_requires_reselection() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let config = dir.join("launch.json");
        assert!(Client::load(&config).unwrap().is_none());
        let path = dir.join("RustDesk.exe");
        fs::write(&path, b"fixture only").unwrap();
        let mut selected = Client::selected(path.clone(), &mut File::open(&path).unwrap()).unwrap();
        assert!(!selected.enabled);
        selected.save(&config).unwrap();
        selected.enabled = true;
        selected.save(&config).unwrap();
        let mut restored = Client::load(&config).unwrap().unwrap();
        assert!(restored.enabled);
        restored.verify(&mut File::open(&path).unwrap()).unwrap();
        fs::write(&path, b"changed").unwrap();
        assert_eq!(
            restored
                .verify(&mut File::open(&path).unwrap())
                .unwrap_err(),
            CHANGED
        );
        restored.enabled = false;
        restored.save(&config).unwrap();
        assert!(!Client::load(&config).unwrap().unwrap().enabled);
        fs::write(&config, b"{").unwrap();
        assert!(Client::load(&config).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
