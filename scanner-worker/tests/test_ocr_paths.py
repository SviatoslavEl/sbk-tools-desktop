import os
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from scandocument import ocr
from scandocument.errors import OcrUnavailableError


@pytest.mark.parametrize("windows,models", [(False, True), (False, False), (True, False), (True, True)])
def test_ocr_uses_plain_name_or_open_handle(monkeypatch, tmp_path, windows, models):
    scratch = tmp_path / "Рабочие файлы"
    scratch.mkdir()
    language_data = tmp_path / "Компоненты" / "tessdata"
    language_data.mkdir(parents=True)
    executable = language_data.parent / "tesseract"
    monkeypatch.setattr(ocr, "_WINDOWS", windows)
    monkeypatch.setattr(ocr, "find_tesseract", lambda: executable)
    monkeypatch.setattr(ocr, "find_tessdata", lambda: language_data if models else None)
    model_env = os.getenv("TESSDATA_PREFIX")
    handles = []

    def run(command, *, cwd, stdin, env, **kwargs):
        assert Path(command[0]) == executable.resolve()
        assert command[2:7] == ["stdout", "-l", "rus+eng", "--psm", "3"]
        assert kwargs["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if windows and models:
            assert command[1] == "stdin" and env["TESSDATA_PREFIX"] == "." and cwd == language_data
            data = stdin.read()
            handles.append(stdin)
        else:
            assert command[1] == "ocr-input.ppm" and stdin == subprocess.DEVNULL and cwd == scratch
            assert env.get("TESSDATA_PREFIX") == (str(language_data) if models else model_env)
            data = (cwd / command[1]).read_bytes()
        assert data.startswith(b"P6\n") and data.endswith(bytes([21, 33, 99]) * 8)
        return subprocess.CompletedProcess(
            command, 0, "text\tconf\tleft\ttop\twidth\theight\nСчёт\t84\t1\t2\t3\t4\n".encode(), b"",
        )

    monkeypatch.setattr(ocr.subprocess, "run", run)
    assert ocr.recognize_words(Image.new("RGB", (4, 2), (21, 33, 99)), "rus+eng", scratch) == [
        ocr.OcrWord("Счёт", 1, 2, 3, 4, 84),
    ]
    assert all(f.closed for f in handles)
    assert not list(scratch.iterdir())
    assert os.getenv("TESSDATA_PREFIX") == model_env


@pytest.mark.parametrize("error,expected", [
    (b"Error opening data file", "языки OCR"), (b"cannot read", "изображение"), (b"other", "Код OCR 3"),
])
def test_ocr_failure_removes_raster_and_keeps_paths_private(monkeypatch, tmp_path, error, expected):
    monkeypatch.setattr(ocr, "_WINDOWS", True)
    monkeypatch.setattr(ocr, "find_tesseract", lambda: tmp_path / "tesseract")
    monkeypatch.setattr(ocr, "find_tessdata", lambda: tmp_path)

    def fail(args, **kw):
        assert not kw["stdin"].closed
        return subprocess.CompletedProcess(args, 3, b"", error + b" PRIVATE_DATA")

    monkeypatch.setattr(ocr.subprocess, "run", fail)
    with pytest.raises(OcrUnavailableError, match=expected) as exc:
        ocr.recognize_words(Image.new("RGB", (2, 2)), "rus", tmp_path)
    assert "PRIVATE_DATA" not in str(exc.value)
    assert not list(tmp_path.iterdir())
