import ctypes
import errno
import os
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from scandocument import resources, tempfiles
from scandocument.tempfiles import SecureWorkspace, process_is_alive


@pytest.mark.parametrize("corruption", [b"incomplete-\xd0", b"/path/\x00", b"relative/"])
def test_corrupt_output_journal_does_not_block_the_next_job(tmp_path, monkeypatch, corruption):
    monkeypatch.setattr(tempfiles.tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(SecureWorkspace, "_process_alive", staticmethod(lambda pid: False))
    root = SecureWorkspace.base_dir()
    root.mkdir()
    key = "321-" + "f" * 32
    journal = root / f"PendingOutput-{key}.journal"
    unrelated = tmp_path / "relative" / f".merged.pdf.scandocument-{key}.part"
    unrelated.parent.mkdir()
    unrelated.write_bytes(b"untouched")
    journal.write_bytes(corruption + unrelated.name.encode("ascii"))
    part, good = SecureWorkspace.register_output_part(tmp_path / "копия.pdf")
    part.write_bytes(b"pending")
    for _ in range(2):
        SecureWorkspace.cleanup_stale()
        assert not journal.exists() and not part.exists() and not good.exists()
        assert unrelated.read_bytes() == b"untouched"


@pytest.mark.parametrize("error", [errno.EPERM, errno.EACCES, errno.EINTR])
def test_cleanup_waits_until_owner_is_confirmed_gone(tmp_path, monkeypatch, error):
    monkeypatch.setattr(tempfiles.tempfile, "gettempdir", lambda: str(tmp_path))
    owner = os.getpid()
    runtime = tmp_path / f"ScanDocument-worker-{owner}-1"
    runtime.mkdir()
    with SecureWorkspace() as scratch:
        part, journal = SecureWorkspace.register_output_part(tmp_path / "output.pdf")
        part.write_bytes(b"unfinished")
        probe = Mock(side_effect=OSError(error, "cannot inspect owner"))
        other_process = SimpleNamespace(name="posix", getpid=lambda: owner + 1, kill=probe)
        monkeypatch.setattr(tempfiles, "os", other_process)
        SecureWorkspace.cleanup_stale()
        resources.cleanup_stale_onefile_dirs()
        probe.assert_called_with(owner, 0)
        assert scratch.exists() and runtime.exists() and journal.exists()
        assert part.read_bytes() == b"unfinished"

        probe.side_effect = ProcessLookupError(errno.ESRCH, "owner exited")
        SecureWorkspace.cleanup_stale()
        resources.cleanup_stale_onefile_dirs()
        assert not any(path.exists() for path in (scratch, runtime, part, journal))


@pytest.mark.parametrize(("open_error", "wait_result", "keep"), [
    (5, None, True),            # ERROR_ACCESS_DENIED
    (87, None, False),          # ERROR_INVALID_PARAMETER (no such PID)
    (None, 0x102, True),        # WAIT_TIMEOUT
    (None, 0xFFFFFFFF, True),   # WAIT_FAILED
    (None, 0, False),           # WAIT_OBJECT_0
])
def test_windows_owner_check_keeps_files_when_status_is_unknown(monkeypatch, open_error, wait_result, keep):
    kernel = Mock()
    kernel.OpenProcess.return_value = None if open_error else 46
    kernel.WaitForSingleObject.return_value = wait_result
    monkeypatch.setattr(tempfiles, "os", SimpleNamespace(name="nt", getpid=lambda: 1))
    monkeypatch.setattr(ctypes, "WinDLL", Mock(return_value=kernel), raising=False)
    monkeypatch.setattr(ctypes, "get_last_error", lambda: open_error, raising=False)
    assert process_is_alive(2) is keep
    if open_error:
        kernel.CloseHandle.assert_not_called()
    else:
        kernel.CloseHandle.assert_called_once_with(46)
