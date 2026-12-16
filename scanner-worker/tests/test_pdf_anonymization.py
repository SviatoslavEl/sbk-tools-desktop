from pathlib import Path
from types import SimpleNamespace

import pytest
from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen.canvas import Canvas

from scandocument.models import Redaction
from scandocument.pdf_anonymization import anonymize_pdf
from scandocument.preview_cache import source_fingerprint
from scandocument.resources import find_tesseract


SECRET = "REDACTTOKEN"


def source_pdf(path: Path) -> None:
    visible = path.with_name("visible.pdf")
    canvas = Canvas(str(visible), pagesize=(400, 500))
    for page in range(2):
        canvas.setFont("Helvetica", 24)
        canvas.drawString(40, 380, SECRET)
        canvas.setFont("Helvetica", 16)
        canvas.drawString(40, 300, f"Public test line {page + 1}")
        hidden = canvas.beginText(40, 120)
        hidden.setTextRenderMode(3)
        hidden.textLine(SECRET)
        canvas.drawText(hidden)
        canvas.showPage()
    canvas.save()
    writer = PdfWriter(clone_from=visible)
    writer.add_metadata({"/Title": SECRET, "/Author": SECRET})
    writer.add_attachment(f"{SECRET}.txt", SECRET.encode())
    with path.open("wb") as stream:
        writer.write(stream)


def test_reopens_real_pdf_verifies_ocr_and_strips_source_layers(tmp_path):
    if find_tesseract() is None:
        pytest.skip("Требуется локальный OCR")
    original = tmp_path / "Original.pdf"
    source_pdf(original)
    before = original.read_bytes()
    output = tmp_path / "Verified.pdf"
    fingerprint = source_fingerprint(original)
    area = Redaction([0], .08, .16, .64, .14)
    with pytest.raises(ValueError, match="реквизит 1 на стр. 2"):
        anonymize_pdf(original, output, fingerprint, [area], {}, [SECRET], lambda *_: None)
    assert not output.exists()
    progress = []
    result = anonymize_pdf(original, output, fingerprint, [area, Redaction([1], .08, .16, .64, .14)],
                           {}, [SECRET], lambda *event: progress.append(event))
    assert result["pageCount"] == 2 and result["termCount"] == 1
    assert progress[-1][-1] == 100
    assert original.read_bytes() == before
    reader = PdfReader(output)
    assert not reader.attachments and not reader.xmp_metadata and not reader.get_fields()
    assert SECRET not in str(reader.metadata)
    assert all(not page.extract_text().strip() for page in reader.pages)
    assert SECRET.encode() not in output.read_bytes()
    assert not any(tmp_path.glob("*.part"))


def test_refuses_existing_output_and_changed_source_without_modifying_either(tmp_path):
    original = tmp_path / "Original.pdf"
    output = tmp_path / "Existing.pdf"
    source_pdf(original)
    output.write_bytes(b"existing file")
    region = Redaction([0], 0, 0, .5, .5)
    with pytest.raises(ValueError, match="новое имя"):
        anonymize_pdf(original, output, source_fingerprint(original), [region], {}, [SECRET], lambda *_: None)
    assert output.read_bytes() == b"existing file"
    with pytest.raises(ValueError, match="актуальную версию"):
        anonymize_pdf(original, tmp_path / "Copy.pdf", "0" * 64, [region], {}, [SECRET], lambda *_: None)
    assert not (tmp_path / "Copy.pdf").exists()


@pytest.mark.parametrize("retry_text, expected", [("—", "Не удалось распознать текст на стр. 2"),
                                                   (SECRET, "реквизит 1 на стр. 2")])
def test_unreadable_page_or_match_on_retry_blocks_publication(tmp_path, monkeypatch, retry_text, expected):
    original = tmp_path / "Input.pdf"
    output = tmp_path / "Output.pdf"
    source_pdf(original)
    before = original.read_bytes()
    attempts = []

    def recognize(*args, sparse_text=False, **kwargs):
        attempts.append(sparse_text)
        if len(attempts) == 1:
            return [SimpleNamespace(text="Читаемый текст")]
        return [SimpleNamespace(text=retry_text)] if sparse_text else []

    monkeypatch.setattr("scandocument.pdf_anonymization.recognize_words", recognize)
    with pytest.raises(ValueError, match=expected):
        anonymize_pdf(original, output, source_fingerprint(original), [Redaction([0], .08, .16, .64, .14)],
                      {}, [SECRET], lambda *_: None)
    assert attempts == [False, False, True]
    assert original.read_bytes() == before and not output.exists()


def test_uniform_blank_pages_are_verified_without_ocr(tmp_path, monkeypatch):
    original = tmp_path / "Input.pdf"
    output = tmp_path / "Output.pdf"
    source_pdf(original)
    monkeypatch.setattr("scandocument.pdf_anonymization.recognize_words", lambda *args, **kwargs: pytest.fail("blank raster"))
    result = anonymize_pdf(original, output, source_fingerprint(original), [Redaction([0, 1], 0, 0, 1, 1)],
                           {}, [SECRET], lambda *_: None)
    assert result["blankPages"] == [1, 2]
    assert result["pagesWithoutRecognizedText"] == []
