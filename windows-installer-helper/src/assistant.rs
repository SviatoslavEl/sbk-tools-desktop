//! A new payload owns this directory only when it contains the exact signed
//! distribution (verified on the build host) and the bundled Apache license.
use crate::{INSTALL_MARKER, transaction::reject_link};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

pub const DIRECTORY: &str = "MeshCentral Assistant";
pub const MARKER: &[u8] = b"SBK Tools Fast\nMeshCentral Assistant\n";
const FILES: &[(&str, u64, &str)] = &[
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
];

fn verify_files(directory: &Path) -> Result<(), String> {
    let conflict = format!(
        "В папке {} обнаружены посторонние, изменённые или недостающие файлы. Сохраните эту папку в другом месте и повторите попытку.",
        directory.display()
    );
    let entries = fs::read_dir(directory).map_err(|_| &conflict)?;
    let mut count = 0;
    for entry in entries {
        let entry = entry.map_err(|_| &conflict)?;
        let Some((_, size, expected)) = FILES.iter().find(|(name, ..)| entry.file_name() == *name)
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
    if count != FILES.len() {
        return Err(conflict);
    }
    Ok(())
}

pub fn present(root: &Path) -> Result<bool, String> {
    let path = root.join(DIRECTORY);
    reject_link(&path)?;
    path.try_exists().map_err(|e| e.to_string())
}

pub fn installation_marker(staging: &Path, with_assistant: bool) -> Result<&'static [u8], String> {
    // Both the installer notice and this requirement use the same NSIS flag.
    // The immutable repair package is never allowed to add an undeclared app.
    if present(staging)? != with_assistant {
        return Err(
            "Состав пакета MeshCentral Assistant не совпадает с заявленным в установщике.".into(),
        );
    }
    if !with_assistant {
        return Ok(b"SBK Tools Fast\n");
    }
    verify_files(&staging.join(DIRECTORY))?;
    Ok(MARKER)
}

pub fn owned(root: &Path) -> Result<bool, String> {
    if !present(root)? {
        return Ok(false);
    }
    let marker = root.join(INSTALL_MARKER);
    reject_link(&marker)?;
    if !fs::metadata(&marker).is_ok_and(|m| m.is_file() && m.len() == MARKER.len() as u64)
        || fs::read(marker).map_err(|e| e.to_string())? != MARKER
    {
        return Ok(false);
    }
    verify_files(&root.join(DIRECTORY))?;
    Ok(true)
}

pub fn check_uninstall(root: &Path) -> Result<(), String> {
    reject_link(root)?;
    if present(root)? && !owned(root)? {
        return Err("Папка MeshCentral Assistant не принадлежит этой установке СБК. Сохраните её в другом месте.".into());
    }
    Ok(())
}
