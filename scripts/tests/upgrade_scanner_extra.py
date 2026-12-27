"""Generate disposable inputs and independently inspect the files saved by the Windows UI."""
from __future__ import annotations

import hashlib
import io
import json
import math
import os
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader


# The two originals have distinct page counts. Marker, page orientation and
# source number all identify leaves after the cards have been reordered.
COLORS = ((226, 30, 29), (25, 186, 29), (22, 49, 222), (244, 129, 10), (6, 177, 201))
LANDSCAPE = {3, 5}
INPUTS = ("Первый документ.pdf", "Второй документ.pdf", "Лист оранжевый.png", "Лист бирюзовый.jpg")
MERGES = {"two": ("Два документа.pdf", (3, 1, 2)), "three": ("Три документа.pdf", (2, 1, 4, 3))}
FORMATS = {"png": ("png", 150), "jpeg": ("jpg", 300)}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def checksum(path):
    require(path.is_file() and path.resolve(strict=True) == path, "Missing or redirected file")
    return hashlib.sha256(path.read_bytes()).hexdigest()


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


def inspect_images(folder, action):
    extension, dpi = FORMATS[action]
    stem = Path(INPUTS[0]).stem
    names = [f"{stem} \u2014 конвертация \u2014 стр. {page}.{extension}" for page in (1, 2)]
    require(folder.resolve(strict=True) == folder and sorted(p.name for p in folder.iterdir()) == names,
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


def check(root, action, mode):
    if action == "create":
        return create(root)
    require(mode in ("viewer", "editor"), "Unexpected test role")
    if action in MERGES:
        name, order = MERGES[action]
        return inspect_pdf(root / f"{mode}-merge" / name, order)
    if action in FORMATS:
        return inspect_images(root / f"{mode}-formats" / action, action)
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
