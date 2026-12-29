"""Read back synthetic output of the installed engine after upgrade_probe or upgrade_clean.

Run on the disposable Windows CI runner with Python 3.12, Pillow 11.2.1,
python-docx 1.2.0 and pypdf 5.6.0. No application profile or UI is involved.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from docx import Document
from docx.enum.text import WD_BREAK
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader


ROOT = Path(__file__).resolve().parents[2]
FONT = ROOT / "scanner-worker/resources/fonts/NotoSans-Regular.ttf"
COLORS = [(225, 22, 24), (20, 183, 28), (21, 44, 219), (244, 129, 10), (6, 177, 201)]
WHITE = (255, 255, 255)


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def color(image, expected, x=.2, y=.2):
    pixel = image.convert("RGB").getpixel((round(image.width * x), round(image.height * y)))
    require(max(abs(a - b) for a, b in zip(pixel, expected, strict=True)) <= 25,
            f"Wrong marker at ({x}, {y}): {pixel} instead of {expected}")


def raster(page):
    # Read the original JPEG bytes. The high-level pypdf image API recompresses them.
    objects = page["/Resources"]["/XObject"]
    require(len(objects) == 1, "Expected a single flattened scan")
    name, = objects
    content = page.get_contents()
    require(not page.rotation and content is not None, "Missing content or unexpected page rotation")
    draws = [args[0] for args, op in content.operations if op == b"Do"]
    require(draws == [name], "Page does not draw the expected scan exactly once")
    stream = objects[name].get_object()
    require(stream["/Filter"] == "/DCTDecode", "Missing JPEG scan")
    with Image.open(io.BytesIO(stream.get_data())) as image:
        return image.convert("RGB")


def fixtures(folder):
    sheets = []
    for number, ink in enumerate(COLORS, start=1):
        sheet = Image.new("RGB", (420, 540), WHITE)
        draw = ImageDraw.Draw(sheet)
        draw.rectangle((42, 54, 126, 162), fill=ink)
        draw.text((50, 235), f"PAGE {number}", font=ImageFont.truetype(str(FONT), 38), fill="black")
        sheets.append(sheet)
    pages, extra = folder / "Три страницы.pdf", folder / "Четвёртая.png"
    sheets[0].save(pages, save_all=True, append_images=sheets[1:3], resolution=120, quality=96)
    photo = folder / "Пятая.jpg"
    sheets[3].save(extra)
    sheets[4].save(photo, quality=95)
    stamp = folder / "test-mark.png"
    Image.new("RGB", (160, 80), (174, 14, 194)).save(stamp)
    scan = folder / "Скан договора.png"
    image = Image.new("RGB", (1400, 900), WHITE)
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(FONT), 74)
    for index, line in enumerate(("Договор 4826", "Проверка документа", "Сумма 7350")):
        draw.text((110, 125 + 155 * index), line, font=font, fill="black")
    image.save(scan)
    word = folder / "Отчёт с разрывами.docx"
    doc = Document()
    run = doc.add_paragraph().add_run()
    for i in range(3):
        if i:
            run.add_break(WD_BREAK.PAGE)
        run.add_text(f"Документ QA{700 + i}")
    doc.save(word)
    return pages, extra, photo, stamp, scan, word


def exercise(command, env, folder, scratch, report):
    source, extra, photo, stamp, scan, word = fixtures(folder)
    originals = {path: digest(path) for path in (source, extra, photo, stamp, scan, word)}
    base = {"protocolVersion": 2, "preset": "Оригинал", "seed": 42,
            "settings": {"dpi": 96, "horizontal_shift": 0, "vertical_shift": 0},
            "previewCacheDir": str(scratch / "cache")}
    output = folder / "Конвертация"
    output.mkdir()

    def call(label, operation, *, reject=None, **request):
        config = scratch / "job.json"
        config.write_text(json.dumps({**base, **request}, default=str, ensure_ascii=False), encoding="utf-8")
        started = time.perf_counter()
        proc = subprocess.run([*command, operation, "--config", str(config)], cwd=scratch,
                              env=env, capture_output=True, timeout=180)
        ms = round((time.perf_counter() - started) * 1000, 1)
        events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        require(events, f"{label}: no worker events, code={proc.returncode}")
        result = events[-1]
        report["operations"][label] = {"elapsedMs": ms, "event": result["type"], "exitCode": proc.returncode}
        print(f"SCANNER {label}: {ms} ms, event={result['type']}", flush=True)
        if reject:
            require(proc.returncode != 0 and result["type"] == "error" and result.get("message")
                    and result.get("class") == reject, f"{label}: expected {reject}, received {result.get('class')}")
        else:
            expected = {"preview": "preview", "extract": "extraction"}.get(operation, "complete")
            require(proc.returncode == 0 and result["type"] == expected and result["protocolVersion"] == 2,
                    f"{label}: {result.get('message', 'unexpected response')}")
            if operation == "process":
                progress = [event["percent"] for event in events if event["type"] == "progress"]
                require(progress and progress == sorted(progress) and progress[-1] == 100, f"{label}: progress")
            if operation in {"process", "merge"}:
                path = request["outputPath"]
                require(Path(result["outputPath"]) == path and path.stat().st_size == result["outputBytes"],
                        f"{label}: wrong destination or byte count")
        return result

    def passed(name):
        report["verified"].append(name)
        print(f"PASS {name}", flush=True)

    def convert(label, path, fmt, dpi=150):
        result = call(label, "convert", inputPath=path, outputDirectory=output, outputFormat=fmt, dpi=dpi)
        paths = [Path(p).resolve(strict=True) for p in result["outputPaths"]]
        require(paths and len(set(paths)) == len(paths) and all(p.parent == output for p in paths),
                f"{label}: outputs missing, repeated or outside the synthetic folder")
        return paths

    first = fingerprint = None
    for label, page in (("open-first", 0), ("next", 1), ("last", 2), ("return-first", 0)):
        preview = folder / f"{label}.png"
        result = call(label, "preview", inputPath=source, outputPath=preview, pageIndex=page)
        require((result["pageIndex"], result["pageCount"]) == (page, 3), "Unexpected preview index or count")
        with Image.open(preview) as image:
            color(image, COLORS[page])
        if first is None:
            first, fingerprint = digest(preview), result["sourceFingerprint"]
        require(fingerprint == result["sourceFingerprint"], "Preview source changed")
    require(digest(preview) == first, "Returning to the first page changed pixels")
    passed("First, middle, last and repeated PDF page markers")

    # Keep two pages, change their order and rotate only the original middle one.
    edits = dict(inputPath=source, expectedSourceFingerprint=fingerprint, pageOrder=[1, 0],
                 pageRotations={"1": 90}, compressionTargetRatio=.75,
                 facsimiles=[dict(imagePath=stamp, application="current", pages=[1], x=.1, y=.65, width=.2)],
                 annotations=[dict(kind="marker", color="#ffd800", intensity=1, pages=[1],
                                   x=.4, y=.65, width=.2, height=.1)],
                 redactions=[dict(pages=[1], x=.7, y=.65, width=.2, height=.1, color="black")])
    final, edited = folder / "final.png", folder / "edited.pdf"
    call("final-preview", "preview", outputPath=final, pageIndex=1, finalPreview=True, **edits)
    call("save-edits", "process", outputPath=edited, outputPolicy="no-clobber", **edits)
    rotated, unchanged = PdfReader(edited).pages
    require(rotated.mediabox.width > rotated.mediabox.height and unchanged.mediabox.width < unchanged.mediabox.height,
            "Rotation changed the wrong page")
    actual, other = raster(rotated), raster(unchanged)
    color(actual, COLORS[1], .8, .2)
    color(other, COLORS[0])
    for x, ink in ((.2, (174, 14, 194)), (.5, (255, 216, 0)), (.8, (0, 0, 0))):
        color(actual, ink, x, .7)
        color(other, WHITE, x, .7)
    with Image.open(final) as preview:
        require(preview.size == actual.size and preview.convert("RGB").tobytes() == actual.tobytes(),
                "Saved JPEG pixels differ from final preview")
    passed("Reorder, rotation, synthetic stamp, marker and redaction match final preview and spare the other page")
    saved = digest(edited)
    call("existing-output", "process", outputPath=edited, outputPolicy="no-clobber", reject="SaveError", **edits)
    require(digest(edited) == saved, "A no-clobber retry replaced the existing PDF")
    passed("Existing PDF preserved on repeated save")

    merged = folder / "merged.pdf"
    order = [(0, 2), (2, 0), (1, 0), (0, 0), (0, 1)]
    response = call("merge", "merge", inputPaths=[source, extra, photo], outputPath=merged,
                    mergePageOrder=[dict(sourceIndex=i, pageIndex=j) for i, j in order])
    require(response["pageCount"] == 5, "Wrong merged count")
    for page, marker in zip(PdfReader(merged).pages, [2, 4, 3, 0, 1], strict=True):
        color(raster(page), COLORS[marker])
    passed("Five interleaved PDF, PNG and JPEG pages verified by their distinct markers")

    for label, destination, fmt, dpi, error in (
        ("missing-folder", output / "absent", "png", 150, "SaveError"),
        ("wrong-dpi", output, "jpeg", 72, "ValueError"),
        ("same-format", output, "pdf", 150, "UnsupportedFormatError"),
    ):
        call(label, "convert", inputPath=source, outputDirectory=destination, outputFormat=fmt, dpi=dpi, reject=error)
        require(not list(output.iterdir()), f"{label}: failed conversion left files")
    png = {}
    for fmt, dpi, label in (("png", 150, "png"), ("jpeg", 300, "jpeg"), ("png", 150, "png-repeat")):
        paths = convert(label, source, fmt, dpi)
        for index, (path, ink) in enumerate(zip(paths, COLORS[:3], strict=True)):
            require(path.name.startswith(source.stem) and path.suffix == (".jpg" if fmt == "jpeg" else ".png"),
                    "Conversion lost the original Cyrillic name or extension")
            with Image.open(path) as image:
                require(image.format == fmt.upper() and image.size == (420 * dpi // 120, 540 * dpi // 120),
                        f"{label}: output format or pixel dimensions")
                require(all(abs(value - dpi) < 1 for value in image.info["dpi"]), f"{label}: DPI metadata")
                color(image, ink)
            if label == "png":
                png[path] = digest(path)
            if label == "png-repeat":
                require(path not in png and digest(path) == list(png.values())[index], "Repeat conversion mismatch")
    require(all(digest(p) == checksum for p, checksum in png.items()), "Repeat conversion overwrote PNGs")
    passed("Converter rejection, recovery, PNG 150 dpi and JPEG 300 dpi, safe repeated conversion")

    image_pdf, = convert("image-pdf", scan, "pdf")
    require(not PdfReader(image_pdf).pages[0].extract_text().strip(), "OCR source must be image only")
    searchable = folder / "searchable.pdf"
    ocr = call("ocr", "process", inputPath=image_pdf, outputPath=searchable,
               ocrEnabled=True, ocrLanguages="rus+eng", settings={"dpi": 150, "horizontal_shift": 0, "vertical_shift": 0})
    readback = call("extract-ocr", "extract", inputPath=searchable, searchOcr=False)
    page, = PdfReader(searchable).pages
    for text in (ocr["ocrText"], page.extract_text(), readback["extractedText"]):
        normalized = "".join(text.casefold().split())
        require(all(token in normalized for token in ("договор", "4826", "7350")), "Missing OCR words or numbers")
    require(readback["sha256"] == digest(searchable) and ocr["ocrConfidence"] is not None, "OCR provenance")
    passed("Raster to PDF, local OCR and independent text search in the saved PDF without repeat OCR")

    tokens = [f"QA{700+i}" for i in range(3)]
    result = call("extract-docx", "extract", inputPath=word)
    require(result["sha256"] == originals[word] and all(token in result["extractedText"] for token in tokens),
            "DOCX extraction mismatch")
    hit = call("extract-unchanged", "extract", inputPath=word, knownSha256=result["sha256"])
    require(hit.get("unchanged") and hit["sha256"] == originals[word] and not hit["fragments"], "Cache miss")
    word_pdf, = convert("docx-pdf", word, "pdf")
    reader = PdfReader(word_pdf)
    for page, expected in zip(reader.pages, tokens, strict=True):
        text = "".join(page.extract_text().split())
        require([token for token in tokens if token in text] == [expected] and "Документ" in text,
                "Page break or Cyrillic text lost during Word conversion")
    passed("DOCX extraction, unchanged-file response and three exact page boundaries")
    require(all(digest(path) == checksum for path, checksum in originals.items()), "Source changed")
    passed("All synthetic originals unchanged")
    require("libreoffice" in str(reader.metadata.producer).lower(), "Bundled LibreOffice did not produce the PDF")
    passed("Bundled LibreOffice converter used")


def main():
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_OS") != "Windows" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or not os.environ.get("RUNNER_TEMP")):
        raise RuntimeError("Only run in a disposable GitHub-hosted Windows job")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    app = root / "qa-upgrade/App"
    runtime = app / "scanner-runtime"
    worker = app / "sbk-scanner-worker.exe"
    resources = runtime / "resources"
    engine = resources / "engine/sbk-document-engine.exe"
    for path in (app / ".sbk-tools-fast-installation", worker, engine, resources / "ocr/windows/bin/tesseract.exe",
                 resources / "office/windows/program/soffice.exe", resources / "resource-manifest.json"):
        require(path.resolve(strict=True) == path and path.is_file(), "Expected an isolated installed application")
    phase = os.environ.get("SBK_SCANNER_COMPARE")
    require(phase in (None, "original", "update"), "Unknown timing phase")
    revision = "def16fda08e106cb408a303143c24073f9540c98" if phase == "original" else os.environ.get("CANDIDATE_COMMIT")
    destination = root / "sbk-scanner-results"
    destination.mkdir(exist_ok=bool(phase))
    require(destination.resolve(strict=True) == destination, "Redirected test output")
    folder = destination / phase if phase else destination
    if phase:
        folder.mkdir()
    report = {"revision": revision, "engineSha256": digest(engine),
              "operations": {}, "verified": [], "complete": False, "measurements": []}
    verify = [sys.executable, "-I", str(ROOT / "scripts/verify_runtime_manifest.py"),
              "--root", str(runtime), "--worker", str(worker)]
    try:
        subprocess.run(verify, check=True, timeout=180)
        env = {key: value for key, value in os.environ.items()
               if key not in {"PYTHONPATH", "PYTHONHOME", "TESSDATA_PREFIX", "SBK_TOOLS_WORKSPACE"}
               and not key.startswith("SCANDOCUMENT_")}
        env.update(SCANDOCUMENT_RESOURCE_ROOT=str(runtime), PYTHONDONTWRITEBYTECODE="1",
                   HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
        for index in range(3 if phase else 1):
            # Empty preview cache, job folder and output directory for each run.
            # This does not reset Windows' file cache. Include process startup.
            data = folder / str(index) if phase else folder
            if phase:
                data.mkdir()
            with tempfile.TemporaryDirectory(dir=root, prefix="qa-scan-") as work:
                env.update(TEMP=work, TMP=work, TMPDIR=work)
                sample = {"operations": {}, "verified": []}
                exercise([str(engine)], env, data, Path(work), sample)
                report["measurements"].append(sample)
        report.update(report["measurements"][0])
        if phase:
            medians = {label: statistics.median(sample["operations"][label]["elapsedMs"]
                                                for sample in report["measurements"])
                       for label in report["operations"]}
            report["medians"] = medians
            print("QA_SCANNER_MEDIANS", phase, revision, json.dumps(medians), flush=True)
        subprocess.run(verify, check=True, timeout=180)
        report["complete"] = True
    finally:
        (folder / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
