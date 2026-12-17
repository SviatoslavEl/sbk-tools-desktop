"""The standby consumes a single private job and never opens data during idle time."""
import io
import json
import sys
from pathlib import Path

import pytest

from scandocument import worker_cli


def standby(monkeypatch, payload: bytes, *options: str):
    monkeypatch.setattr(sys, "argv", ["worker", "preview", "--standby", *options])
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(payload)))
    return worker_cli.main()


def test_standby_accepts_one_utf8_local_path_and_uses_the_same_renderer(tmp_path, monkeypatch, capsys):
    config_path = tmp_path / "Настройки проба.json"
    config = {
        "protocolVersion": 2, "inputPath": str(Path(__file__).parent / "fixtures" / "simple.pdf"),
        "outputPath": str(tmp_path / "office.png"), "preset": "Офисный скан", "pageIndex": 0, "seed": 42,
    }
    config_path.write_text(json.dumps(config), encoding="utf-8")
    assert standby(monkeypatch, str(config_path).encode("utf-8")) == 0
    ready, accepted, preview = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert ready == {"type": "previewReady", "protocolVersion": 2}
    assert accepted == {"type": "previewAccepted", "protocolVersion": 2}
    assert preview["type"] == "preview"
    normal = worker_cli.preview_result({**config, "outputPath": str(tmp_path / "normal.png")})
    assert preview["sourceFingerprint"] == normal["sourceFingerprint"]
    for field in ("outputPath", "originalPath"):
        assert Path(preview[field]).read_bytes() == Path(normal[field]).read_bytes()


def test_eof_does_not_read_journals_or_documents(monkeypatch, capsys):
    def unexpected():
        pytest.fail("idle scanner accessed workspace")
    monkeypatch.setattr(worker_cli.SecureWorkspace, "cleanup_stale", unexpected)
    monkeypatch.setattr("scandocument.resources.cleanup_stale_onefile_dirs", unexpected)
    assert standby(monkeypatch, b"") == 0
    assert json.loads(capsys.readouterr().out)["type"] == "previewReady"


@pytest.mark.parametrize("data", [b"./job.json", b"x" * 4097, b"\xff"])
def test_standby_rejects_invalid_paths_before_scanning(data, monkeypatch, capsys):
    monkeypatch.setattr(worker_cli.SecureWorkspace, "cleanup_stale", lambda: pytest.fail("must reject before cleanup"))
    assert standby(monkeypatch, data) == 1
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["type"] == "error"


def test_standby_cannot_take_a_second_path_or_export(monkeypatch, capsys):
    assert standby(monkeypatch, b"", "--config", "another.json") == 1
    assert json.loads(capsys.readouterr().out)["type"] == "error"
    monkeypatch.setattr(sys, "argv", ["worker", "process", "--standby"])
    assert worker_cli.main() == 1
    assert json.loads(capsys.readouterr().out)["type"] == "error"


def test_gui_process_with_no_stdin_never_accepts_a_job(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["worker", "preview", "--standby"])
    monkeypatch.setattr(sys, "stdin", None)
    monkeypatch.setattr(worker_cli.SecureWorkspace, "cleanup_stale", lambda: pytest.fail("no worker assignment"))
    assert worker_cli.main() == 1
    assert json.loads(capsys.readouterr().out)["type"] == "previewReady"


def test_invalid_document_fails_after_acknowledgement(tmp_path, monkeypatch, capsys):
    path = tmp_path / "input.json"
    path.write_text(json.dumps({"inputPath": str(tmp_path / "missing.pdf"), "protocolVersion": 2,
                                "outputPath": str(tmp_path / "unused.png")}))
    assert standby(monkeypatch, str(path).encode("utf-8")) == 1
    assert [json.loads(line)["type"] for line in capsys.readouterr().out.splitlines()] == [
        "previewReady", "previewAccepted", "error",
    ]
