use std::fs;
use std::process::{Command, Stdio};
use uuid::Uuid;

#[test]
fn nsis_receives_exit_status_and_utf16_error_without_console_output() {
    let root = std::env::temp_dir().join(format!("sbk-check-{}", Uuid::new_v4()));
    let destination = root.join("Папка приложения");
    let data = destination.join("ProductData").join("keep.txt");
    fs::create_dir_all(data.parent().unwrap()).unwrap();
    fs::write(&data, b"preserve").unwrap();
    let log = root.join("setup.log");
    let message = root.join("setup.log.message.txt");
    let run = |operation: &str| {
        Command::new(env!("CARGO_BIN_EXE_sbk-tools-installed-extractor"))
            .current_dir(&root)
            .arg(operation)
            .arg(&destination)
            .arg(&log)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .code()
    };

    assert_eq!(run("--check"), Some(0));
    assert!(!message.exists());
    assert_eq!(run("missing.tar.zst"), Some(1));
    let bytes = fs::read(message).unwrap();
    assert!(bytes.starts_with(&[0xff, 0xfe]));
    let (pairs, remainder) = bytes[2..].as_chunks::<2>();
    assert!(remainder.is_empty(), "Truncated UTF-16 diagnostic");
    let units: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
    let error = String::from_utf16(&units).unwrap();
    assert!(error.contains("Не удалось открыть пакет установки"));
    assert!(fs::read_to_string(log).unwrap().contains(error.trim()));
    assert_eq!(fs::read(data).unwrap(), b"preserve");
    fs::remove_dir_all(root).unwrap();
}
