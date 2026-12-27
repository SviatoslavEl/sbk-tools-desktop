//! A killed worker cannot run Python cleanup. Reconstruct only its own part
//! names from a private receipt. No caller-supplied filename or directory
//! listing is used to identify files to delete.
use serde_json::Value;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::process::Command;

const RECEIPT: &str = "SCANDOCUMENT_PART_RECEIPT";

pub(super) struct Parts {
    receipt: PathBuf,
    destination: PathBuf,
}

impl Parts {
    pub(super) fn configure(
        command: &mut Command,
        runtime: &Path,
        operation: &str,
        config: &Value,
    ) -> Option<Self> {
        command.env_remove(RECEIPT);
        let destination = match operation {
            "process" | "merge" | "anonymizePdf" => PathBuf::from(config["outputPath"].as_str()?),
            "convert" => Path::new(config["outputDirectory"].as_str()?).join("convert"),
            _ => return None,
        };
        if !destination.is_absolute() || destination.file_name().is_none() {
            return None;
        }
        let receipt = runtime.join(format!("parts-{}.list", uuid::Uuid::new_v4()));
        command.env(RECEIPT, &receipt);
        Some(Self {
            receipt,
            destination,
        })
    }

    pub(super) fn cleanup(&self) -> io::Result<()> {
        self.cleanup_in(&std::env::temp_dir().join("ScanDocument-private"))
    }

    fn cleanup_in(&self, journals: &Path) -> io::Result<()> {
        let metadata = match fs::symlink_metadata(&self.receipt) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            result => result?,
        };
        if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
            return Err(ErrorKind::InvalidData.into());
        }
        let bytes = fs::read(&self.receipt)?;
        let mut result = Ok(());
        // A truncated final receipt cannot own any output. The worker must
        // close the receipt before it opens a part file for writing.
        for line in bytes.split_inclusive(|c| *c == b'\n') {
            let Some(line) = line.strip_suffix(b"\n") else {
                continue;
            };
            let Ok(key) = std::str::from_utf8(line) else {
                continue;
            };
            let Some((pid, token)) = key.split_once('-') else {
                continue;
            };
            if pid.is_empty()
                || !pid.bytes().all(|c| c.is_ascii_digit())
                || pid.parse::<u32>().unwrap_or_default() == 0
                || token.len() != 32
                || !token.bytes().all(|c| c.is_ascii_hexdigit())
            {
                continue;
            }
            let name = self.destination.file_name().unwrap().to_string_lossy();
            let part = self
                .destination
                .with_file_name(format!(".{name}.scandocument-{key}.part"));
            let journal = journals.join(format!("PendingOutput-{key}.journal"));
            let deleted = match fs::symlink_metadata(&part) {
                Ok(m) if m.is_file() => fs::remove_file(&part),
                Ok(_) => Err(ErrorKind::InvalidInput.into()),
                Err(e) => Err(e),
            };
            if let Err(e) = deleted
                && e.kind() != ErrorKind::NotFound
            {
                // Preserve Python's fallback journal for a later retry.
                result = Err(e);
                continue;
            }
            if fs::symlink_metadata(&journal).is_ok_and(|m| m.is_file() && m.len() <= 131_072)
                && fs::read_to_string(&journal).is_ok_and(|path| Path::new(&path) == part)
            {
                let _ = fs::remove_file(journal);
            }
        }
        result
    }
}

impl Drop for Parts {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.receipt);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_removes_reported_parts_for_the_selected_output() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let mut cmd = Command::new("unused");
        let output = root.join("Копия.pdf");
        let config = json!({"outputPath": output, "outputDirectory":root});
        assert!(Parts::configure(&mut cmd, &root, "preview", &config).is_none());
        for operation in ["process", "merge", "convert", "anonymizePdf"] {
            let parts = Parts::configure(&mut cmd, &root, operation, &config).unwrap();
            let name = if operation == "convert" {
                "convert"
            } else {
                "Копия.pdf"
            };
            let first = "141-0123456789abcdef0123456789abcdef";
            let second = "141-0123456789abcdef0123456789abcde2";
            let other = "142-0123456789abcdef0123456789abcde3";
            let owned = root.join(format!(".{name}.scandocument-{first}.part"));
            let owned2 = root.join(format!(".{name}.scandocument-{second}.part"));
            let untouched = root.join(format!(".{name}.scandocument-{other}.part"));
            let foreign = root.join(format!(".чужой.pdf.scandocument-{first}.part"));
            let journal = root.join(format!("PendingOutput-{first}.journal"));
            for path in [&owned, &owned2, &untouched, &foreign, &output] {
                fs::write(path, b"sentinel").unwrap();
            }
            fs::write(&journal, owned.to_string_lossy().as_bytes()).unwrap();
            fs::write(&parts.receipt, format!("../x\n{first}\n{second}\n{other}")).unwrap();
            parts.cleanup_in(&root).unwrap();
            parts.cleanup_in(&root).unwrap();
            assert!(!owned.exists() && !owned2.exists() && !journal.exists());
            for path in [&untouched, &foreign, &output] {
                assert_eq!(fs::read(path).unwrap(), b"sentinel");
            }
            let receipt = parts.receipt.clone();
            drop(parts);
            assert!(!receipt.exists());
        }
        fs::remove_dir_all(root).unwrap();
    }
}
