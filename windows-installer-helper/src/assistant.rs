//! Optional, user-visible components. A directory name is not proof of ownership.
//! Both the installation marker and the exact, pinned distribution must match.
use crate::{INSTALL_MARKER, transaction::reject_link};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

#[path = "../../scripts/enotdesk_files.rs"]
mod enotdesk_files;

const BASE: &[u8] = b"SBK Tools Fast\n";
pub const MARKER: &[u8] = b"SBK Tools Fast\nMeshCentral Assistant\n";
const BOTH: &[u8] = b"SBK Tools Fast\nMeshCentral Assistant\nEnotDesk\n";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Bundle {
    Repair,
    Mesh,
    MeshAndEnotDesk,
}

impl Bundle {
    pub fn from_flags(mut flags: impl Iterator<Item = std::ffi::OsString>) -> Result<Self, String> {
        use std::ffi::OsStr;
        let assistant = flags.next();
        let enotdesk = flags.next();
        if assistant.is_none() {
            return Ok(Self::Repair);
        }
        if assistant.as_deref() == Some(OsStr::new("--with-assistant")) {
            if enotdesk.is_none() {
                return Ok(Self::Mesh);
            }
            if enotdesk.as_deref() == Some(OsStr::new("--with-enotdesk")) && flags.next().is_none()
            {
                return Ok(Self::MeshAndEnotDesk);
            }
        }
        Err("Переданы лишние параметры установки".to_string())
    }

    pub fn installation_marker(self, staging: &Path) -> Result<&'static [u8], String> {
        MESH.verify_staging(staging, self != Self::Repair)?;
        ENOTDESK.verify_staging(staging, self == Self::MeshAndEnotDesk)?;
        Ok(match self {
            Self::Repair => BASE,
            Self::Mesh => MARKER,
            Self::MeshAndEnotDesk => BOTH,
        })
    }
}

#[derive(Clone, Copy)]
pub struct Component {
    pub directory: &'static str,
    files: &'static [(&'static str, u64, &'static str)],
}

pub const MESH: Component = Component {
    directory: "MeshCentral Assistant",
    files: &[
        (
            "MeshCentralAssistant.exe",
            2_358_544,
            "b4a974f75435a50b2ebdcdc862eeb5ac310a4b68b44a8b3bce8e46b9e60dcb99",
        ),
        (
            "LICENSE",
            11_352,
            "b7158523c38e5d643531d44ddbedbc823f0797f58f88ad4acef8ab037a6fc94b",
        ),
    ],
};

pub const ENOTDESK: Component = Component {
    directory: "EnotDesk",
    files: enotdesk_files::FILES,
};

pub const COMPONENTS: [Component; 2] = [MESH, ENOTDESK];

impl Component {
    // Reject unexpected paths (including nested directories or alternate streams)
    // before extraction. Hashes of the final files alone cannot catch duplicates.
    pub fn allows_entry(&self, path: &Path, is_dir: bool, size: u64) -> bool {
        let directory = Path::new(self.directory);
        if is_dir {
            return path == directory && size == 0;
        }
        self.files
            .iter()
            .any(|(name, expected, _)| size == *expected && path == directory.join(name))
    }

    #[cfg(test)]
    pub fn license_size(&self) -> u64 {
        self.files
            .iter()
            .find(|(name, ..)| *name == "LICENSE")
            .unwrap()
            .1
    }

    fn verify_files(&self, directory: &Path) -> Result<(), String> {
        let conflict = format!(
            "В папке {} обнаружены посторонние, изменённые или недостающие файлы. Сохраните эту папку в другом месте и повторите попытку.",
            directory.display()
        );
        let entries = fs::read_dir(directory).map_err(|_| &conflict)?;
        let mut count = 0;
        for entry in entries {
            let entry = entry.map_err(|_| &conflict)?;
            let Some((_, size, expected)) = self
                .files
                .iter()
                .find(|(name, ..)| entry.file_name() == *name)
            else {
                return Err(conflict);
            };
            let path = entry.path();
            reject_link(&path)?;
            let metadata = entry.metadata().map_err(|_| &conflict)?;
            if !metadata.is_file() || metadata.len() != *size {
                return Err(conflict);
            }
            let mut file = fs::File::open(path).map_err(|_| &conflict)?;
            let mut hash = Sha256::new();
            std::io::copy(&mut file, &mut hash).map_err(|_| &conflict)?;
            if format!("{:x}", hash.finalize()) != *expected {
                return Err(conflict);
            }
            count += 1;
        }
        if count != self.files.len() {
            return Err(conflict);
        }
        Ok(())
    }

    pub fn present(&self, root: &Path) -> Result<bool, String> {
        let path = root.join(self.directory);
        reject_link(&path)?;
        path.try_exists().map_err(|e| e.to_string())
    }

    fn verify_staging(&self, staging: &Path, declared: bool) -> Result<(), String> {
        if self.present(staging)? != declared {
            return Err(format!(
                "Состав пакета {} не совпадает с заявленным в установщике.",
                self.directory
            ));
        }
        if declared {
            self.verify_files(&staging.join(self.directory))?;
        }
        Ok(())
    }

    pub fn owned(&self, root: &Path) -> Result<bool, String> {
        if !self.present(root)? {
            return Ok(false);
        }
        let marker = root.join(INSTALL_MARKER);
        reject_link(&marker)?;
        if !fs::metadata(&marker).is_ok_and(|m| m.is_file() && m.len() <= BOTH.len() as u64) {
            return Ok(false);
        }
        let contents = fs::read(marker).map_err(|e| e.to_string())?;
        if contents != BOTH && !(self.directory == MESH.directory && contents == MARKER) {
            return Ok(false);
        }
        self.verify_files(&root.join(self.directory))?;
        Ok(true)
    }

    pub fn check_uninstall(&self, root: &Path) -> Result<(), String> {
        reject_link(root)?;
        if self.present(root)? && !self.owned(root)? {
            return Err(format!(
                "Папка {} не принадлежит этой установке СБК. Сохраните её в другом месте.",
                self.directory
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn only_announced_package_combinations_are_accepted() {
        let parse = |args: &[&str]| Bundle::from_flags(args.iter().map(std::ffi::OsString::from));
        assert_eq!(parse(&[]), Ok(Bundle::Repair));
        assert_eq!(parse(&["--with-assistant"]), Ok(Bundle::Mesh));
        assert_eq!(
            parse(&["--with-assistant", "--with-enotdesk"]),
            Ok(Bundle::MeshAndEnotDesk)
        );
        for invalid in [
            &["--with-enotdesk"][..],
            &["--with-assistant", "--extra"],
            &["--with-assistant", "--with-assistant"],
            &["--with-assistant", "--with-enotdesk", "--extra"],
        ] {
            assert!(parse(invalid).is_err());
        }
    }

    #[test]
    fn enotdesk_needs_a_full_marker_and_exactly_four_intact_files() {
        const DIGEST: &str = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"; // "x"
        let sample = Component {
            directory: ENOTDESK.directory,
            files: &[
                ("EnotDesk-win-x64.exe", 1, DIGEST),
                ("LICENSE", 1, DIGEST),
                ("NOTICE.txt", 1, DIGEST),
                ("SOURCE.tar.gz", 1, DIGEST),
            ],
        };
        assert_eq!(ENOTDESK.files.len(), sample.files.len());
        let root = std::env::temp_dir().join(format!("sbk-component-test-{}", Uuid::new_v4()));
        let folder = root.join(sample.directory);
        fs::create_dir_all(&folder).unwrap();
        for (name, ..) in sample.files {
            assert!(ENOTDESK.files.iter().any(|(file, ..)| file == name));
            fs::write(folder.join(name), b"x").unwrap();
        }
        // Unowned even if the user copied a byte-for-byte identical folder.
        for marker in [BASE, MARKER, b"SBK Tools Fast\nEnotDesk\n"] {
            fs::write(root.join(INSTALL_MARKER), marker).unwrap();
            assert!(!sample.owned(&root).unwrap());
            assert!(sample.check_uninstall(&root).is_err());
        }
        fs::write(root.join(INSTALL_MARKER), BOTH).unwrap();
        assert!(sample.owned(&root).unwrap());
        assert!(sample.check_uninstall(&root).is_ok());
        assert!(sample.verify_staging(&root, true).is_ok());
        assert!(sample.verify_staging(&root, false).is_err());
        // The real manifest must reject these inert fixtures.
        assert!(ENOTDESK.owned(&root).is_err());
        for (name, ..) in sample.files {
            let path = folder.join(name);
            fs::write(&path, b"y").unwrap();
            assert!(sample.owned(&root).is_err());
            fs::remove_file(&path).unwrap();
            assert!(sample.check_uninstall(&root).is_err());
            fs::write(path, b"x").unwrap();
        }
        fs::write(folder.join("extra.txt"), b"user").unwrap();
        assert!(sample.owned(&root).is_err());
        assert!(sample.check_uninstall(&root).is_err());
        assert_eq!(fs::read(folder.join("extra.txt")).unwrap(), b"user");
        fs::remove_dir_all(&root).unwrap();
    }
}
