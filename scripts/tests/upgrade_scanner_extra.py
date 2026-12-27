"""Generate disposable inputs and independently inspect the files saved by the Windows UI."""
from __future__ import annotations

import hashlib
import io
import json
import math
import os
import re
import sqlite3
from contextlib import closing
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter


# The two originals have distinct page counts. Marker, page orientation and
# source number all identify leaves after the cards have been reordered.
COLORS = ((226, 30, 29), (25, 186, 29), (22, 49, 222), (244, 129, 10), (6, 177, 201))
LANDSCAPE = {3, 5}
INPUTS = ("Первый документ.pdf", "Второй документ.pdf", "Лист оранжевый.png", "Лист бирюзовый.jpg")
MERGES = {"two": ("Два документа.pdf", (3, 1, 2)), "three": ("Три документа.pdf", (2, 1, 4, 3))}
FORMATS = {"png": ("png", 150), "jpeg": ("jpg", 300)}
QUEUE = {"01 QA": (1,), "02 QA": (2, 1, 2, 1), "03 QA": (3,)}
MARK = "Метка QA.png"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def checksum(path):
    require(path.is_file() and path.resolve(strict=True) == path, "Missing or redirected file")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def merge_neighbor(folder, name, *, create=False):
    """Keep a disposable unrelated file at the old, predictable merge path."""
    require(folder.resolve(strict=True) == folder and folder.is_dir(), "Redirected merge folder")
    neighbor = folder / f".{name}.scandocument-part"
    if create:
        with neighbor.open("xb") as stream:
            stream.write(os.urandom(64))
    require(not neighbor.is_symlink(), "Redirected merge neighbor")
    try:
        info = neighbor.stat()
    except FileNotFoundError:
        require(not create, "Missing newly created merge neighbor")
        return {"present": False}
    require(info.st_size == 64 or not create, "Invalid merge neighbor fixture")
    return dict(present=True, size=info.st_size, sha256=checksum(neighbor),
                modified=str(info.st_mtime_ns), fileId=str(info.st_ino))


def create(root):
    root.mkdir(exist_ok=False)
    images = []
    for index, ink in enumerate(COLORS, 1):
        size = (660, 480) if index in LANDSCAPE else (480, 660)
        sheet = Image.new("RGB", size, "white")
        draw = ImageDraw.Draw(sheet)
        draw.rectangle((50, 50, 190, 190), fill=ink)
        draw.text((50, 240), f"SBK PAGE {index}", font=ImageFont.load_default(size=44), fill="black")
        images.append(sheet)
    first, second, png, photo = [root / name for name in INPUTS]
    images[0].save(first, save_all=True, append_images=[images[1]], resolution=120, quality=96)
    images[2].save(second, resolution=120, quality=96)
    images[3].save(png)
    images[4].save(photo, quality=95)
    return [inspect_pdf(first, [1, 2]), inspect_pdf(second, [3]), checksum(png), checksum(photo)]


def inspect_pdf(path, expected, original=None):
    before = checksum(path)
    reader = PdfReader(path)
    require(len(reader.pages) == len(expected), "Wrong output page count")
    markers = []
    for page, index in zip(reader.pages, expected, strict=True):
        landscape = index in LANDSCAPE
        require((page.mediabox.width > page.mediabox.height) == landscape and not page.rotation,
                f"Wrong sheet orientation for original leaf {index}")
        images = list(page["/Resources"]["/XObject"].values())
        require(len(images) == 1, "Expected one flattened raster per sheet")
        obj = images[0].get_object()
        size = (int(obj["/Width"]), int(obj["/Height"]))
        require(obj["/Subtype"] == "/Image" and (size[0] > size[1]) == landscape,
                f"Unexpected page image for leaf {index}")
        if original:
            require(obj["/Filter"] == "/FlateDecode", "Converted page should be lossless")
            bitmap = Image.frombytes("RGB", size, obj.get_data())
            with Image.open(original) as source:
                require(size == source.size and bitmap.tobytes() == source.convert("RGB").tobytes(),
                        "Converted page differs from the original RGB pixels")
        else:
            require(obj["/Filter"] == "/DCTDecode", "Expected a JPEG scan")
            with Image.open(io.BytesIO(obj.get_data())) as scan:
                bitmap = scan.convert("RGB")
        expected_rgb = COLORS[index - 1]
        sample = bitmap.getpixel((round(bitmap.width * .2), round(bitmap.height * .2)))
        require(max(abs(a - b) for a, b in zip(sample, expected_rgb, strict=True)) < 45,
                f"Marker on leaf {index} is wrong: {sample}")
        markers.append(sample)
    require(before == checksum(path), "Output changed while being checked")
    return dict(pages=expected, colors=markers, sha256=before)


def inspect_images(folder, action, repeat=False):
    extension, dpi = FORMATS[action]
    stem = Path(INPUTS[0]).stem
    names = [f"{stem} \u2014 конвертация \u2014 стр. {page}.{extension}" for page in (1, 2)]
    expected = names.copy()
    if repeat:
        names = [f"{Path(name).stem} (2).{extension}" for name in names]
        expected.extend(names)
    require(folder.resolve(strict=True) == folder and sorted(p.name for p in folder.iterdir()) == sorted(expected),
            "Missing page, unexpected filename, extra file or redirected output folder")
    # Each source page is 288 x 396 PDF points. PDFium rounds the scaled
    # viewport up, including a fractional last pixel at 150 and 300 dpi.
    size = tuple(math.ceil(points * (dpi / 72.0)) for points in (288, 396))
    proofs = []
    for page, name in enumerate(names, 1):
        path = folder / name
        before = checksum(path)
        with Image.open(path) as bitmap:
            require(bitmap.format == action.upper() and bitmap.size == size,
                    f"Expected {action} {size} pixels, got {bitmap.format} {bitmap.size}")
            metadata = bitmap.info.get("dpi", ())
            require(len(metadata) == 2 and all(abs(v - dpi) < 1 for v in metadata), "Incorrect or absent page DPI")
            sample = bitmap.convert("RGB").getpixel((round(size[0] * .2), round(size[1] * .2)))
            require(max(abs(a - b) for a, b in zip(sample, COLORS[page - 1], strict=True)) < 25,
                    f"Wrong image content or order at page {page}")
        require(checksum(path) == before, "Image changed while being checked")
        proofs.append(dict(name=name, page=page, size=size, dpi=metadata, color=sample, sha256=before))
    return proofs


def create_actions(root):
    queue = root / "Очередь QA"
    queue.mkdir()
    pages = []
    for name in INPUTS[:2]:
        pdf = root / name
        checksum(pdf)
        pages.extend(PdfReader(pdf).pages)
    receipts = []
    for stem, order in QUEUE.items():
        target = queue / f"{stem}.pdf"
        writer = PdfWriter()
        for index in order:
            writer.add_page(pages[index - 1])
        with target.open("xb") as stream:
            writer.write(stream)
        receipts.append(inspect_pdf(target, order))
    with (root / MARK).open("xb") as stream:
        Image.new("RGB", (250, 100), (175, 14, 195)).save(stream, "PNG")
    return {"queue": receipts, "colorSample": checksum(root / MARK)}


def inspect_batch(folder, complete):
    expected = list(QUEUE.items())[:3 if complete else 1]
    outputs = [folder / f"{stem} \u2014 обработано.pdf" for stem, _ in expected]
    require(folder.resolve(strict=True) == folder, "Redirected batch folder")
    files = set(folder.iterdir())
    require(files == set(outputs), f"Unexpected or unfinished batch files: {len(files)} entries, "
            f"{sum(p.suffix == '.pdf' for p in files)} PDF, {sum(p.suffix == '.part' for p in files)} part")
    return [dict(name=path.name, **inspect_pdf(path, order))
            for path, (_, order) in zip(outputs, expected, strict=True)]


def inspect_cancelled(folder, scratch):
    """Diagnose a forced stop independently of the strict no-leftovers assertion."""
    require(folder.resolve(strict=True) == folder and scratch.resolve(strict=True) == scratch,
            "Redirected batch folder or worker temporary root")
    first = folder / "01 QA \u2014 обработано.pdf"
    parts = set(folder.iterdir()) - {first}
    journals = scratch / "ScanDocument-private"
    require(journals.resolve() == journals, "Redirected journal directory")
    pending = set(journals.glob("PendingOutput-*.journal"))
    state = dict(first=inspect_pdf(first, [1]), partCount=len(parts), pendingJournals=len(pending),
                 registered=False, partBytes=0)
    if not parts:
        return state
    require(len(parts) == 1, f"Unexpected extra entries after cancel: {len(parts)}")
    part, = parts
    match = re.fullmatch(r"\.02 QA \u2014 обработано\.pdf\.scandocument-([1-9]\d*)-([a-f0-9]{32})\.part", part.name)
    require(match and part.resolve(strict=True) == part and part.is_file(),
            f"Unexpected output after cancel, extension {part.suffix!r}")
    journal = journals / f"PendingOutput-{match[1]}-{match[2]}.journal"
    state["partBytes"] = part.stat().st_size
    if pending == {journal} and journal.resolve(strict=True) == journal and journal.is_file():
        require(journal.stat().st_size <= 32768, "Invalid batch journal size")
        # Never follow a path supplied by a journal. Only compare with this test's known part.
        recorded = journal.read_text(encoding="utf-8").removeprefix("\\\\?\\")
        state["registered"] = Path(recorded) == part
    return state


def inspect_mark(target):
    receipt = inspect_pdf(target, [1, 2])
    counts = []
    for page in PdfReader(target).pages:
        obj, = page["/Resources"]["/XObject"].values()
        with Image.open(io.BytesIO(obj.get_object().get_data())) as bitmap:
            image = bitmap.convert("RGB")
            pixels = image.resize((180, 180)).getdata()
            counts.append(sum(r > 115 and b > 125 and g < 75 and abs(r - b) < 75 for r, g, b in pixels))
    require(counts[0] == 0 and counts[1] > 40, "Expected the synthetic mark on the second page only")
    # Measure the position on the final (second) page independently of WebView2.
    sample = image.resize((720, 720))
    mask = Image.frombytes("L", sample.size, bytes(
        int(r > 115 and b > 125 and g < 75 and abs(r - b) < 75) for r, g, b in sample.getdata()))
    left, top, right, bottom = mask.getbbox()
    require(mask.histogram()[1] > (right-left)*(bottom-top)*.93, "Fragmented mark or unexpected ink")
    box = dict(x=left/720, y=top/720, width=(right-left)/720, height=(bottom-top)/720)
    return dict(**receipt, markPixels=counts, box=box)


def measure_mark_motion(folder, name):
    baseline = inspect_mark(folder / "Образец.pdf")
    result = inspect_mark(folder / name)
    original, moved = baseline["box"], result["box"]
    # One Shift+Left is 1% of page width. Allow rounding on the sampled grid.
    delta = original["x"] - moved["x"]
    valid = abs(delta - .01) <= 2/720 and all(
        abs(original[field] - moved[field]) <= 2/720 for field in ("y", "width", "height"))
    return dict(**result, referenceBox=original, deltaX=delta, singleMove=valid)


def inspect_moved_mark(folder, recovered):
    proof = measure_mark_motion(folder, "Черновик.pdf" if recovered else "Метка.pdf")
    require(proof["singleMove"], "Expected a single leftward stamp move in the saved PDF: "
            f"{proof['referenceBox']} -> {proof['box']}")
    return proof


def inspect_templates(root, folder):
    workspace = folder / "ProductData"
    db = workspace / "scanner/data.sqlite3"
    require(db.is_file() and db.resolve(strict=True) == db, "Missing private scanner database")
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        require(conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "Scanner database integrity")
        rows = list(conn.execute("SELECT id,title,payload FROM records WHERE archived=0 ORDER BY id"))
        changes, = conn.execute("SELECT COUNT(*) FROM history").fetchone()
    saved = [json.loads(body) for _, title, body in rows if title == "Метка QA"]
    require(len(saved) == 1 and saved[0]["kind"] == "facsimile-template", "Expected one test template")
    attachment = workspace / saved[0]["relativePath"]
    require(attachment.is_relative_to(workspace) and checksum(attachment) == checksum(root / MARK),
            "Missing or unexpected synthetic attachment")
    preset = saved[0]["facsimilePreset"]
    require(preset["applyTo"] == "current" and preset["rotation"] == 0, "Unexpected template page or rotation")
    pose = {key: preset[key] for key in ("x", "y", "width")}
    require(.01 <= pose["x"] and pose["x"] + pose["width"] <= 1, "Template clipped before Shift+Left")
    return dict(records=len(rows), history=changes, attachment=checksum(attachment), preset=pose,
                digest=hashlib.sha256(json.dumps(rows).encode()).hexdigest())


def check(root, action, mode):
    if action == "create":
        return create(root)
    if action == "actions":
        return create_actions(root)
    require(mode in ("viewer", "editor"), "Unexpected test role")
    if action in ("cancelled", "partial", "complete"):
        folder = root / f"{mode}-batch" / "Пакет"
        scratch = root / f"BatchTemp-{mode}"
        if action == "cancelled":
            return inspect_cancelled(folder, scratch)
        proof = inspect_batch(folder, action == "complete")
        journals = scratch / "ScanDocument-private"
        require(journals.resolve() == journals and not any(journals.glob("PendingOutput-*.journal")),
                "Journal remains after batch processing")
        return proof
    if action == "print":
        return inspect_pdf(root / f"{mode}-print" / "Проверка отмены.pdf", [1, 2])
    probes = {"probe-direct": "Метка.pdf", "probe-tab": "Фокус-Tab.pdf", "probe-click": "Фокус-Мышь.pdf"}
    if action in probes:
        return measure_mark_motion(root / f"{mode}-marks", probes[action])
    if action in ("marked", "recovered", "templates"):
        folder = root / f"{mode}-marks"
        if action == "templates":
            return inspect_templates(root, folder)
        return inspect_moved_mark(folder, action == "recovered")
    if action == "neighbors":
        return {key: merge_neighbor(root / f"{mode}-merge", name, create=True)
                for key, (name, _) in MERGES.items()}
    if action in MERGES:
        name, order = MERGES[action]
        folder = root / f"{mode}-merge"
        proof = inspect_pdf(folder / name, order)
        require(not any(folder.glob(f".{name}.scandocument-*.part")), "Unfinished merge output")
        return dict(**proof, neighbor=merge_neighbor(folder, name))
    if action in FORMATS:
        return inspect_images(root / f"{mode}-formats" / action, action)
    if action == "repeat":
        return inspect_images(root / f"{mode}-formats" / "jpeg", "jpeg", repeat=True)
    require(action == "convert", "Unknown operation")
    folder = root / f"{mode}-convert" / "Результаты"
    output = [folder / f"{Path(name).stem} \u2014 конвертация.pdf" for name in INPUTS[2:]]
    require(folder.resolve(strict=True) == folder and set(folder.iterdir()) == set(output),
            "Wrong conversion filenames, count or unexpected partial output")
    return [inspect_pdf(path, [number], root / original)
            for number, path, original in zip((4, 5), output, INPUTS[2:], strict=True)]


if __name__ == "__main__":
    require(sys.platform == "win32" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_OS") == "Windows" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("RUNNER_TEMP"), "Only run on a disposable GitHub Windows runner")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade/ScannerNative/Extra"
    require(root.parent.resolve(strict=True) == root.parent and root.resolve() == root, "Redirected test root")
    action, mode = sys.argv[1:]
    print(json.dumps({"result": check(root, action, mode)}))
