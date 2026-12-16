//! Preserve the strongest available file flush before publishing shared data.
use std::{fs::File, io};

pub(crate) fn sync_file(file: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        finish_sync(file.sync_all(), || {
            rustix::io::retry_on_intr(|| rustix::fs::fsync(file)).map_err(io::Error::from)
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        file.sync_all()
    }
}

// macOS uses F_FULLFSYNC for both File::sync_all and File::sync_data.
// SMB can reject that operation with ENOTSUP while supporting POSIX fsync.
// Only retry an unsupported operation. Real errors must stop publication.
#[cfg(target_os = "macos")]
fn finish_sync(full: io::Result<()>, standard: impl FnOnce() -> io::Result<()>) -> io::Result<()> {
    use rustix::io::Errno;
    if let Err(ref error) = full {
        let code = error.raw_os_error();
        if code == Some(Errno::NOTSUP.raw_os_error())
            || code == Some(Errno::OPNOTSUPP.raw_os_error())
        {
            return standard();
        }
    }
    full
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use rustix::io::Errno;

    #[test]
    fn smb_accepts_only_a_confirmed_fallback_flush() {
        for unsupported in [Errno::NOTSUP, Errno::OPNOTSUPP] {
            finish_sync(Err(unsupported.into()), || Ok(())).unwrap();
            let error = finish_sync(Err(unsupported.into()), || Err(Errno::IO.into())).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(Errno::IO.raw_os_error()));
        }
    }

    #[test]
    fn never_retries_success_or_suppresses_write_errors() {
        finish_sync(Ok(()), || panic!("duplicate flush")).unwrap();
        for failure in [Errno::IO, Errno::ACCESS, Errno::NOSPC, Errno::INVAL] {
            let error =
                finish_sync(Err(failure.into()), || panic!("unexpected retry")).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(failure.raw_os_error()));
        }
    }
}
