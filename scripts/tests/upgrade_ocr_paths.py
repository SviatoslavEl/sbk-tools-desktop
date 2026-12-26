"""Probe the OCR executable in the isolated Windows install with a known synthetic page."""
import io
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image
from pypdf import PdfReader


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
    pages = PdfReader(source).pages
    assert len(pages) == 3 and not any(p.extract_text() for p in pages)
    with tempfile.TemporaryDirectory(dir=root / "ScannerNative") as private:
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
                        assert result.returncode == 0 and (n == 2 or numbers)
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
                    assert result.returncode == 0 and (n == 2 or numbers)


if __name__ == "__main__":
    main()
