"""Probe the OCR executable in the isolated Windows install with a known synthetic page."""
import io
import os
import re
import subprocess
import tempfile
from pathlib import Path

from PIL import Image
from pypdf import PdfReader


def probe_temp(exe: Path, models: Path, image: Path, ascii_temp: Path, localized_temp: Path) -> None:
    """Keep the PPM constant and vary only the child's scratch directory.

    The six full engine cases enforce success. These raw Tesseract calls isolate
    the dependency that fails without the application's Windows workaround.
    """
    variables = ("TEMP", "TMP", "TMPDIR")
    for selected in ((), ("TEMP",), ("TMP",), ("TMPDIR",), variables):
        env = {**os.environ, **{key: str(localized_temp if key in selected else ascii_temp) for key in variables}}
        for transport in (("stdin", "relative") if selected in ((), variables) else ("stdin",)):
            via_stdin = transport == "stdin"
            cwd = models if via_stdin else image.parent
            env["TESSDATA_PREFIX"] = os.path.relpath(models, cwd)
            with image.open("rb") as stream:
                result = subprocess.run(
                    [str(exe), "stdin" if via_stdin else image.name, "stdout", "-l", "rus+eng", "--psm", "3",
                     "-c", "tessedit_create_tsv=1"], cwd=cwd, env=env,
                    stdin=stream if via_stdin else subprocess.DEVNULL,
                    capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW,
                )
            numbers = all(word in result.stdout for word in (b"4826", b"7350"))
            flags = [msg for msg in ("cannot read", "Failed loading", "Error opening", "Empty page",
                                     "Error during processing", "cannot open", "read failed", "temp", "stream")
                     if msg.lower().encode() in result.stderr.lower()]
            print("OCR scratch", ",".join(selected) or "ascii", transport,
                  "exit", result.returncode, "numbers", numbers, "flags", flags, flush=True)
            if not selected:
                assert result.returncode == 0 and numbers, "ASCII scratch control failed"


def probe_bmp(exe: Path, models: Path, image: Image.Image, work: Path, expected: bytes, page: int) -> bool:
    """Compare every text, box and confidence value against the control PPM."""
    bitmap = work / "ocr-input.bmp"
    image.save(bitmap, "BMP", dpi=(0, 0))
    with Image.open(bitmap) as saved:
        assert saved.tobytes() == image.tobytes()
    passed = True
    for transport in ("relative", "stdin"):
        via_stdin = transport == "stdin"
        cwd = models if via_stdin else work
        env = {**os.environ, "TEMP": str(work), "TMP": str(work), "TMPDIR": str(work),
               "TESSDATA_PREFIX": os.path.relpath(models, cwd)}
        with bitmap.open("rb") as stream:
            result = subprocess.run(
                [str(exe), "stdin" if via_stdin else bitmap.name, "stdout", "-l", "rus+eng", "--psm", "3",
                 "-c", "tessedit_create_tsv=1"], cwd=cwd, env=env,
                stdin=stream if via_stdin else subprocess.DEVNULL,
                capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        numbers = all(word in result.stdout for word in (b"4826", b"7350"))
        print("OCR BMP unicode TMP", transport, "page", page, "exit", result.returncode,
              "numbers", numbers, "sameTSV", result.stdout == expected, flush=True)
        passed &= result.returncode == 0 and numbers and result.stdout == expected
    return passed


def main():
    if (os.name != "nt" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only run in a disposable Windows job")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    ocr = root / "App/scanner-runtime/resources/ocr/windows"
    exe = ocr / "bin/tesseract.exe"
    source = root / "ScannerNative/Три страницы.pdf"
    for path in (source, exe, ocr / "tessdata/eng.traineddata", ocr / "tessdata/rus.traineddata"):
        assert path.resolve(strict=True) == path and path.is_file()
    version = subprocess.run([str(exe), "--version"], capture_output=True, timeout=15,
                             creationflags=subprocess.CREATE_NO_WINDOW, check=True)
    print("OCR binary", re.findall(r"(?:tesseract |leptonica-)[0-9.]+",
                                   (version.stdout + version.stderr).decode("ascii", "ignore")), flush=True)
    pages = PdfReader(source).pages
    assert len(pages) == 3 and not any(p.extract_text() for p in pages)
    with tempfile.TemporaryDirectory(dir=root / "ScannerNative") as private:
        ascii_temp = Path(private) / "temp"
        localized_temp = Path(private) / "Временно"
        assert str(ascii_temp).isascii() and not str(localized_temp).isascii()
        ascii_temp.mkdir()
        localized_temp.mkdir()
        comparisons = []
        for location in ("scratch", "Обработка 123"):
            work = Path(private) / location
            work.mkdir()
            env = {**os.environ, "TESSDATA_PREFIX": str(ocr / "tessdata")}
            for n, page in enumerate(pages, 1):
                obj, = page["/Resources"]["/XObject"].values()
                image = Image.open(io.BytesIO(obj.get_object().get_data())).convert("RGB")
                image = image.resize((1333, 1733))
                if n == 2:
                    image = image.rotate(-90, expand=True)
                name = work / "ocr-input.ppm"
                image.save(name, "PPM")
                if n == 1 and location.isascii():
                    probe_temp(exe, ocr / "tessdata", name, ascii_temp, localized_temp)
                for relative in (False, True):
                    result = subprocess.run(
                        [str(exe), name.name if relative else str(name), "stdout", "-l", "rus+eng", "--psm", "3",
                         "-c", "tessedit_create_tsv=1"], cwd=work, env=env, stdin=subprocess.DEVNULL,
                        capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW,
                    )
                    numbers = all(word in result.stdout for word in (b"4826", b"7350"))
                    print("OCR probe", "ascii" if location.isascii() else "unicode", "relative" if relative else "absolute",
                          "page", n, "exit", result.returncode, "numbers", numbers,
                          "flags", [item for item in ("cannot read", "Failed loading", "Error opening", "Empty page",
                                                      "Error during processing", "cannot open", "read failed")
                                    if item.lower().encode() in result.stderr.lower()])
                    if relative:
                        assert result.returncode == 0 and numbers
                for extended in (False, True):
                    prefix = "\\\\?\\" if extended else ""
                    app_path = prefix + str(exe)
                    models = prefix + str(ocr / "tessdata")
                    if n == 1 and location.isascii():
                        result = subprocess.run(
                            [app_path, str(name), "stdout", "-l", "rus+eng", "--psm", "3",
                             "-c", "tessedit_create_tsv=1"], cwd=work, env={**env, "TESSDATA_PREFIX": models},
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW,
                        )
                        print("OCR original invocation", "extended" if extended else "regular", result.returncode,
                              [w for w in ("Error opening data", "Failed loading language", "cannot read")
                               if w.encode().lower() in result.stderr.lower()])
                    # Same invocation as the application on Windows. The packed executable
                    # is used unmodified and only sees a synthetic page via stdin.
                    with name.open("rb") as source_stream:
                        result = subprocess.run(
                            [str(app_path), "stdin", "stdout", "-l", "rus+eng", "--psm", "3", "-c", "tessedit_create_tsv=1"],
                            cwd=models, env={**env, "TESSDATA_PREFIX": "."},
                            stdin=source_stream, capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW,
                        )
                    numbers = all(word in result.stdout for word in (b"4826", b"7350"))
                    print("OCR stream", "extended" if extended else "regular", "ascii" if location.isascii() else "unicode", "page", n,
                          "exit", result.returncode, "numbers", numbers)
                    assert result.returncode == 0 and numbers
                if location.isascii():
                    comparisons.append(probe_bmp(exe, ocr / "tessdata", image, localized_temp, result.stdout, n))
        assert len(comparisons) == 3 and all(comparisons), "Windows BMP OCR differs from PPM control"


if __name__ == "__main__":
    main()
