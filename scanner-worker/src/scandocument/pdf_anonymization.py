"""Produce a new raster-only PDF, then independently verify the saved bytes."""

from __future__ import annotations

import math
import os
import re
import shutil
import unicodedata
import zlib
from collections.abc import Callable
from pathlib import Path

from PIL import Image, ImageDraw
from pypdf import PdfReader

from scandocument.models import Redaction
from scandocument.ocr import recognize_words
from scandocument.pdf_engine import StreamingPdfWriter, open_render_document, render_page
from scandocument.preview_cache import source_fingerprint
from scandocument.tempfiles import SecureWorkspace
from scandocument.validation import detect_kind, validate_preview_limits


DPI = 240
MAX_PAGES = 120
MAX_PIXELS = 450_000_000
TITLE = "Обезличенная копия"
CONTENT = re.compile(rb"q [0-9.]+ 0 0 [0-9.]+ 0 0 cm /Im[1-9][0-9]* Do Q\n")
Progress = Callable[[str, int, int, int], None]


def _normalize(value: str) -> str:
    value = unicodedata.normalize("NFKC", value).casefold().replace("ё", "е")
    return " ".join(re.findall(r"[^\W_]+", value))


def _find_terms(text: str, terms: list[str]) -> list[int]:
    words = _normalize(text)
    compact = words.replace(" ", "")
    return [index for index, term in enumerate(terms, 1)
            if term in words or term.replace(" ", "") in compact]


def _read_terms(values: object) -> list[str]:
    if (not isinstance(values, list) or not 1 <= len(values) <= 40
            or any(not isinstance(value, str) or len(value) > 200 for value in values)):
        raise ValueError("Укажите до 40 проверяемых реквизитов, один с каждой строки.")
    terms = [_normalize(value) for value in values]
    if any(len(term.replace(" ", "")) < 3 for term in terms):
        raise ValueError("В каждом реквизите должно быть не менее трёх букв или цифр.")
    return terms


def _check_structure(path: Path, pages: int, terms: list[str]) -> None:
    # Only the new catalog, page tree and opaque raster streams may survive.
    with path.open("rb") as stream:
        reader = PdfReader(stream, strict=True)
        root = reader.trailer["/Root"]
        if reader.is_encrypted or set(root) != {"/Type", "/Pages"} or any(key in reader.trailer for key in ("/Prev", "/Encrypt")):
            raise ValueError("Проверка PDF выявила дополнительные данные. Копия не сохранена.")
        metadata = reader.metadata or {}
        if (dict(metadata) != {"/Producer": "ScanDocument", "/Title": TITLE, "/ScanDocumentSeed": "0"}
                or _find_terms(" ".join(map(str, metadata.values())), terms)):
            raise ValueError("Проверка метаданных не пройдена. Копия не сохранена.")
        if len(reader.pages) != pages:
            raise ValueError("Количество страниц в проверяемой копии изменилось.")
        for index, page in enumerate(reader.pages, 1):
            if set(page) != {"/Type", "/Parent", "/MediaBox", "/Resources", "/Contents"}:
                raise ValueError(f"На странице {index} обнаружены дополнительные данные. Копия не сохранена.")
            resources = page["/Resources"]
            if set(resources) != {"/XObject"} or set(resources["/XObject"]) != {f"/Im{index}"}:
                raise ValueError(f"На странице {index} обнаружен незапланированный слой PDF.")
            raster = resources["/XObject"][f"/Im{index}"]
            if (raster.get("/Subtype") != "/Image" or raster.get("/Filter") != "/FlateDecode"
                    or any(key in raster for key in ("/Mask", "/SMask", "/Metadata"))
                    or page.extract_text().strip() or not CONTENT.fullmatch(page["/Contents"].get_data())):
                raise ValueError(f"Страница {index} содержит данные помимо проверяемого изображения.")


def _publish(verified: Path, output: Path) -> None:
    part, journal = SecureWorkspace.register_output_part(output)
    try:
        with part.open("xb") as target, verified.open("rb") as source:
            shutil.copyfileobj(source, target)
            target.flush()
            os.fsync(target.fileno())
        if os.name == "nt":
            os.rename(part, output)
        else:
            os.link(part, output)
    except FileExistsError as exc:
        raise ValueError("Файл с таким именем уже существует. Выберите новый путь.") from exc
    finally:
        part.unlink(missing_ok=True)
        journal.unlink(missing_ok=True)


def _render_masked(source: Path, staged: Path, redactions: list[Redaction], rotations: dict[int, int], progress: Progress) -> int:
    with open_render_document(source) as original:
        count = len(original)
        if not 1 <= count <= MAX_PAGES:
            raise ValueError(f"За один раз можно обезличить от 1 до {MAX_PAGES} страниц PDF.")
        by_page: dict[int, list[Redaction]] = {}
        for redaction in redactions:
            redaction.validate_for_document(count)
            for page_index in redaction.pages:
                by_page.setdefault(page_index, []).append(redaction)
        if any(page < 0 or page >= count or angle not in {0, 90, 180, 270} for page, angle in rotations.items()):
            raise ValueError("Проверьте поворот страниц.")
        source_bytes = source.stat().st_size
        pixels = 0
        for index in range(count):
            page = original[index]
            try:
                width, height = page.get_size()
            finally:
                page.close()
            validate_preview_limits(source_bytes, count, (width, height), DPI)
            pixels += math.ceil(width / 72 * DPI) * math.ceil(height / 72 * DPI)
            if pixels > MAX_PIXELS:
                raise ValueError("Документ слишком велик для проверки. Разделите его на несколько PDF.")
        writer = StreamingPdfWriter(staged, TITLE, 0, overwrite=False)
        try:
            for index in range(count):
                progress("Удаляем отмеченные области", index + 1, count, round(45 * index / count))
                image, size = render_page(original, index, DPI)
                angle = rotations.get(index, 0)
                if angle:
                    rotated = image.transpose({90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180,
                                                270: Image.Transpose.ROTATE_90}[angle])
                    image.close()
                    image = rotated
                    if angle in {90, 270}:
                        size = size[::-1]
                with image:
                    draw = ImageDraw.Draw(image)
                    for region in by_page.get(index, []):
                        draw.rectangle((math.floor(region.x * image.width), math.floor(region.y * image.height),
                                        math.ceil((region.x + region.width) * image.width),
                                        math.ceil((region.y + region.height) * image.height)), fill=region.color)
                    writer.add_page(zlib.compress(image.tobytes(), level=4), size, image.size, lossless=True)
            writer.finish()
        except BaseException:
            writer.abort()
            raise
    return count


def anonymize_pdf(
    source: Path, output: Path, fingerprint: str, redactions: list[Redaction], rotations: dict[int, int],
    sensitive_terms: object, progress: Progress,
) -> dict:
    terms = _read_terms(sensitive_terms)
    if not redactions:
        raise ValueError("Сначала отметьте хотя бы одну область скрытия на страницах.")
    if not source.is_absolute() or source.suffix.lower() != ".pdf" or detect_kind(source) != "pdf":
        raise ValueError("Для обезличивания откройте PDF.")
    if not output.is_absolute() or output.suffix.lower() != ".pdf" or not output.parent.is_dir():
        raise ValueError("Выберите путь для нового PDF.")
    if output.exists() or output.is_symlink() or output.resolve() == source.resolve():
        raise ValueError("Выберите новое имя для копии.")
    if _find_terms(output.stem, terms):
        raise ValueError("Имя итогового файла содержит один из проверяемых реквизитов. Задайте нейтральное имя.")
    if not isinstance(fingerprint, str) or source_fingerprint(source) != fingerprint:
        raise ValueError("Откройте актуальную версию исходного PDF и разметьте области повторно.")

    with SecureWorkspace() as workspace:
        staged = workspace / "verified.pdf"
        pages = _render_masked(source, staged, redactions, rotations, progress)
        _check_structure(staged, pages, terms)
        findings = []
        unreadable = []
        blank = []
        with open_render_document(staged) as raster_pdf:
            for index in range(pages):
                progress("Повторное OCR сохранённой копии", index + 1, pages, 45 + round(54 * index / pages))
                image, _ = render_page(raster_pdf, index, DPI)
                with image:
                    # Constant raster pages contain no marks to recognize or disclose.
                    if all(low == high for low, high in image.getextrema()):
                        blank.append(index + 1)
                        continue
                    words = recognize_words(image, "rus+eng", workspace, minimum_confidence=0)
                    text = " ".join(word.text for word in words)
                    if not _normalize(text):
                        words = recognize_words(image, "rus+eng", workspace, minimum_confidence=0, sparse_text=True)
                        text = " ".join(word.text for word in words)
                if not _normalize(text):
                    unreadable.append(index + 1)
                for number in _find_terms(text, terms):
                    findings.append((number, index + 1))
        if findings:
            locations = ", ".join(f"реквизит {number} на стр. {page}" for number, page in findings[:20])
            more = f" и ещё {len(findings) - 20}" if len(findings) > 20 else ""
            raise ValueError(f"Копия не сохранена. Повторное OCR нашло совпадения: {locations}{more}. Увеличьте области скрытия.")
        if unreadable:
            pages_text = ", ".join(map(str, unreadable))
            raise ValueError(f"Копия не сохранена. Не удалось распознать текст на стр. {pages_text}. "
                             "Проверьте поворот, качество страниц и разметку. Затем повторите проверку.")
        if source_fingerprint(source) != fingerprint:
            raise ValueError("Исходный PDF изменился во время обработки. Откройте его повторно.")
        _publish(staged, output)
    progress("Проверка завершена", pages, pages, 100)
    return {"outputPath": str(output), "pageCount": pages, "termCount": len(terms),
            "pagesWithoutRecognizedText": [], "blankPages": blank}
