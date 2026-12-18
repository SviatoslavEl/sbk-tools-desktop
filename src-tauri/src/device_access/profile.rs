//! A single public rendezvous/relay host and its public key. The only durable
//! copy lives in the trusted main window's local preferences.
use super::{Provider, Target};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ServerProfile {
    host: String,
    key: String,
}

fn valid_host(host: &str) -> bool {
    if host.parse::<Ipv4Addr>().is_ok() {
        return true;
    }
    host.len() <= 253
        && host
            .rsplit_once('.')
            .is_some_and(|(_, tld)| tld.len() >= 2 && tld.bytes().all(|c| c.is_ascii_lowercase()))
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
}

impl ServerProfile {
    pub(super) fn validate(&self, provider: Provider, target: Target) -> Result<(), String> {
        if provider != Provider::RustDesk || !matches!(target, Target::Operator) {
            return Err("Настройки сервера доступны только во встроенном окне RustDesk.".into());
        }
        if !valid_host(&self.host)
            || self.key.len() != 44
            || !STANDARD.decode(&self.key).is_ok_and(|key| key.len() == 32)
        {
            return Err("Проверьте адрес и открытый ключ сервера RustDesk.".into());
        }
        Ok(())
    }

    #[cfg(any(target_os = "macos", test))]
    pub(super) fn script(&self) -> Result<String, String> {
        let config = serde_json::to_string(self)
            .map_err(|_| "Не удалось применить настройки сервера.".to_owned())?;
        Ok(include_str!("rustdesk-profile.js").replace("/*SERVER_PROFILE*/", &config))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_host_without_port_or_path() {
        for host in ["192.0.2.1", "rd.test", "r-d2.example.org"] {
            assert!(valid_host(host), "{host}");
        }
        for host in [
            "",
            "http://rd.test",
            "//a.b",
            "rd.test/",
            "rd.test:21118",
            "host@rd.test",
            "a..test",
            "-bad.test",
            "bad-.test",
            "rd.test.",
            "1.2.3.400",
            "127.1",
            "010.2.3.4",
            "1.2.3.4\n",
            "a.b1",
            "a.b",
            "localhost",
            &format!("{}.org", "a".repeat(64)),
            &format!("{}test", "abc.".repeat(63)),
        ] {
            assert!(!valid_host(host), "{host}");
        }
    }

    #[test]
    fn require_public_key_and_limit_provider_and_destination() {
        let mut profile = ServerProfile {
            host: "rd.test".into(),
            key: STANDARD.encode([1u8; 32]),
        };
        assert!(
            profile
                .validate(Provider::RustDesk, Target::Operator)
                .is_ok()
        );
        let script = profile.script().unwrap();
        assert!(script.contains(r#""host":"rd.test""#) && script.contains(&profile.key));
        assert!(!script.contains("/*SERVER_PROFILE*/"));
        assert!(
            profile
                .validate(Provider::Kontur, Target::Operator)
                .is_err()
        );
        for target in [Target::Browser, Target::Client] {
            assert!(profile.validate(Provider::RustDesk, target).is_err());
        }
        for key in [
            "".into(),
            "x".repeat(44),
            " ".repeat(44),
            STANDARD.encode([1u8; 31]),
            format!("{}B=", "A".repeat(42)),
            STANDARD.encode([1u8; 64]),
        ] {
            profile.key = key;
            assert!(
                profile
                    .validate(Provider::RustDesk, Target::Operator)
                    .is_err()
            );
        }
        assert!(
            serde_json::from_str::<ServerProfile>(r#"{"host":"rd.test","key":"","password":"x"}"#)
                .is_err()
        );
    }
}
