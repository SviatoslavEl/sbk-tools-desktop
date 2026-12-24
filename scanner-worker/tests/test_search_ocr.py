from PIL import Image
from reportlab.pdfgen.canvas import Canvas
import pytest
from scandocument import ocr
from scandocument.extraction import extract_document


def test_ocr_only_missing_pages(monkeypatch, tmp_path):
    pdf = tmp_path / "synthetic.pdf"
    canvas = Canvas(str(pdf))
    canvas.drawString(40, 100, "Native")
    canvas.showPage()
    canvas.showPage()
    canvas.save()
    calls = []

    def recognize(image, languages, workdir):
        calls.append((image.size, languages))
        return [ocr.OcrWord("Recognized", 0, 0, 10, 10, 98)]

    monkeypatch.setattr(ocr, "recognize_words", recognize)
    assert extract_document(pdf)["coverage"]["pagesWithoutText"] == [2]
    result = extract_document(pdf, search_ocr=True)
    assert calls and len(calls) == 1 and calls[0][1] == "rus+eng"
    assert result["coverage"]["pagesRecognized"] == [2]
    assert not result["coverage"]["complete"]
    assert result["fragments"][1]["text"] == "Recognized"
    assert "OCR" in result["fragments"][1]["locator"]
    assert extract_document(pdf, search_ocr=True, known_sha256=result["sha256"])["unchanged"]
    assert len(calls) == 1
    monkeypatch.setattr(ocr, "recognize_words", lambda *args: 1 / 0)
    failed = extract_document(pdf, search_ocr=True)
    assert "Native" in failed["extractedText"] and failed["coverage"]["pagesWithoutText"] == [2]


@pytest.mark.parametrize("kind", ["png", "jpeg"])
def test_raster_opt_in(monkeypatch, tmp_path, kind):
    path = tmp_path / ("image." + kind)
    Image.new("RGB", (200, 300), "white").save(path)
    with pytest.raises(ValueError):
        extract_document(path)
    monkeypatch.setattr(ocr, "recognize_words", lambda *args: [ocr.OcrWord("Scan", 0, 0, 22, 10, 97)])
    result = extract_document(path, search_ocr=True)
    assert result["mimeType"] == "image/" + kind and "Scan" in result["extractedText"]
    assert not result["coverage"]["complete"]
