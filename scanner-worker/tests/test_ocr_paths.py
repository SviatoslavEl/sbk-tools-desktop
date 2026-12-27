import io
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
    for key in ("TMP", "TEMP", "TMPDIR"):
        monkeypatch.setenv(key, str(scratch))
    parent = os.environ.copy()
    image = Image.new("RGBA", (3, 2), (21, 33, 99, 155))
    image.putpixel((0, 0), (42, 19, 88, 255))
    image.info["dpi"] = (300, 300)
    original = image.tobytes()
    handles = []

    def run(command, *, cwd, stdin, env, **kwargs):
        assert Path(command[0]) == executable.resolve()
        assert command[2:7] == ["stdout", "-l", "rus+eng", "--psm", "3"]
        assert kwargs["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0)
        assert all(env[key] == parent[key] for key in ("TMP", "TEMP", "TMPDIR"))
        if windows and models:
            assert command[1] == "stdin" and env["TESSDATA_PREFIX"] == "." and cwd == language_data
            data = stdin.read()
            handles.append(stdin)
            assert data.startswith(b"BM") and data[28:30] == b"\x18\x00"
            assert data[38:46] == bytes(8)  # Keep the PPM's unspecified DPI.
        else:
            assert command[1] == "ocr-input.ppm" and stdin == subprocess.DEVNULL and cwd == scratch
            assert env.get("TESSDATA_PREFIX") == (str(language_data) if models else parent.get("TESSDATA_PREFIX"))
            data = (cwd / command[1]).read_bytes()
            assert data.startswith(b"P6\n") and data.endswith(image.convert("RGB").tobytes())
        with Image.open(io.BytesIO(data)) as decoded:
            assert decoded.mode == "RGB" and decoded.size == image.size
            assert decoded.tobytes() == image.convert("RGB").tobytes()
        return subprocess.CompletedProcess(
            command, 0, "text\tconf\tleft\ttop\twidth\theight\nСчёт\t84\t1\t2\t3\t4\n".encode(), b"",
        )

    monkeypatch.setattr(ocr.subprocess, "run", run)
    assert ocr.recognize_words(image, "rus+eng", scratch) == [
        ocr.OcrWord("Счёт", 1, 2, 3, 4, 84),
    ]
    assert all(f.closed for f in handles)
    assert not list(scratch.iterdir())
    assert image.mode == "RGBA" and image.tobytes() == original and image.info["dpi"] == (300, 300)
    assert os.environ == parent


@pytest.mark.parametrize("windows", [False, True])
@pytest.mark.parametrize("failure", ["write", "launch", "timeout"])
def test_ocr_cleans_partial_raster_after_failure(monkeypatch, tmp_path, windows, failure):
    monkeypatch.setattr(ocr, "_WINDOWS", windows)
    monkeypatch.setattr(ocr, "find_tesseract", lambda: tmp_path / "tesseract")
    monkeypatch.setattr(ocr, "find_tessdata", lambda: tmp_path)
    image = Image.new("RGB", (3, 2), (21, 33, 99))
    original = image.tobytes()
    handles = []

    def partial_write(self, target, *args, **kwargs):
        if isinstance(target, Path):
            target.write_bytes(b"partial")
        else:
            target.write(b"partial")
            handles.append(target)
        raise OSError("disk full")

    def launch(args, **kw):
        assert failure != "write"
        if windows:
            handles.append(kw["stdin"])
            assert not handles[-1].closed
        if failure == "timeout":
            raise subprocess.TimeoutExpired(args, 180)
        raise OSError("launch failed")

    if failure == "write":
        monkeypatch.setattr(Image.Image, "save", partial_write)
    monkeypatch.setattr(ocr.subprocess, "run", launch)
    expected = subprocess.TimeoutExpired if failure == "timeout" else OSError
    with pytest.raises(expected):
        ocr.recognize_words(image, "rus", tmp_path)
    assert not list(tmp_path.iterdir())
    assert all(handle.closed for handle in handles)
    assert image.tobytes() == original


@pytest.mark.parametrize("windows,extension", [(False, "ppm"), (True, "bmp")])
def test_ocr_does_not_replace_an_existing_raster(monkeypatch, tmp_path, windows, extension):
    monkeypatch.setattr(ocr, "_WINDOWS", windows)
    monkeypatch.setattr(ocr, "find_tesseract", lambda: tmp_path / "tesseract")
    monkeypatch.setattr(ocr, "find_tessdata", lambda: tmp_path)
    monkeypatch.setattr(ocr.subprocess, "run", lambda *a, **k: pytest.fail("unexpected launch"))
    occupied = tmp_path / f"ocr-input.{extension}"
    occupied.write_bytes(b"unrelated file")
    with pytest.raises(FileExistsError):
        ocr.recognize_words(Image.new("RGB", (2, 2)), "rus", tmp_path)
    assert occupied.read_bytes() == b"unrelated file"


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
