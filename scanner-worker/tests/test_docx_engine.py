import errno
from pathlib import Path

from docx import Document
from docx.enum.text import WD_BREAK
from pypdf import PdfReader

from scandocument import docx_engine, office_engine
from scandocument.errors import DocxConversionError


def test_office_failure_uses_basic_docx_fallback(monkeypatch, tmp_path: Path) -> None:
    source = tmp_path / "input.docx"
    document = Document(Path(__file__).parent / "fixtures/simple.docx")
    for label in ("SECOND", "THIRD"):
        document.add_page_break()
        document.add_paragraph(label)
    document.save(source)
    destination = tmp_path / "rendered.pdf"

    monkeypatch.setattr(docx_engine, "find_soffice", lambda: tmp_path / "soffice.exe")

    def fail_office(*_args, **_kwargs):
        raise DocxConversionError("office failed")

    monkeypatch.setattr("scandocument.office_engine.convert_with_office", fail_office)
    warnings = docx_engine.convert_docx_to_pdf(source, destination)

    pages = [page.extract_text() for page in PdfReader(destination).pages]
    assert len(pages) == 3
    assert "SECOND" in pages[1] and "THIRD" in pages[2]
    assert any("автономный совместимый режим" in warning for warning in warnings)


def test_basic_layout_splits_runs_and_honours_explicit_paragraph_flags(tmp_path: Path) -> None:
    source = tmp_path / "inline.docx"
    document = Document()
    run = document.add_paragraph().add_run("FIRST")
    run.bold = True
    run.add_break(WD_BREAK.LINE)
    run.add_text("SAME")
    run.add_break(WD_BREAK.PAGE)
    run.add_text("NEXT")
    document.add_paragraph("STILL").paragraph_format.page_break_before = False
    document.add_paragraph("FINAL").paragraph_format.page_break_before = True
    document.save(source)
    original = source.read_bytes()
    destination = tmp_path / "inline.pdf"
    docx_engine._convert_docx_with_basic_layout(source, destination)
    pages = [page.extract_text() for page in PdfReader(destination).pages]
    assert len(pages) == 3
    assert "FIRST" in pages[0] and "SAME" in pages[0] and "NEXT" not in pages[0]
    assert "NEXT" in pages[1] and "STILL" in pages[1] and "FIRST" not in pages[1]
    assert "FINAL" in pages[2]
    assert source.read_bytes() == original


def test_basic_layout_preserves_consecutive_and_trailing_breaks(tmp_path: Path) -> None:
    source = tmp_path / "blank-pages.docx"
    document = Document()
    run = document.add_paragraph().add_run("FIRST")
    run.add_break(WD_BREAK.PAGE)
    run.add_break(WD_BREAK.PAGE)
    run.add_text("THIRD")
    run.add_break(WD_BREAK.PAGE)
    document.save(source)
    destination = tmp_path / "blank-pages.pdf"
    docx_engine._convert_docx_with_basic_layout(source, destination)
    pages = [page.extract_text().strip() for page in PdfReader(destination).pages]
    assert len(pages) == 4
    assert "FIRST" in pages[0] and "THIRD" in pages[2]
    assert pages[1] == "2" and pages[3] == "4"  # Page numbers only.


def test_office_environment_keeps_runtime_bytecode_immutable(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid")
    profile = tmp_path / "profile"
    workdir = tmp_path / "work"

    environment = office_engine._office_environment(profile, workdir)

    assert environment["HOME"] == str(profile)
    assert environment["TMPDIR"] == str(workdir)
    assert environment["PYTHONDONTWRITEBYTECODE"] == "1"
    assert "HTTPS_PROXY" not in environment


def test_converted_pdf_is_copied_when_windows_drives_differ(monkeypatch, tmp_path: Path) -> None:
    produced = tmp_path / "office" / "office-input.pdf"
    destination = tmp_path / "network-drive" / "converted.pdf"
    produced.parent.mkdir()
    produced.write_bytes(b"%PDF-1.7\nconverted")
    real_replace = office_engine.os.replace
    attempts = 0

    def cross_drive_once(source, target):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OSError(errno.EXDEV, "different disk drives")
        return real_replace(source, target)

    monkeypatch.setattr(office_engine.os, "replace", cross_drive_once)
    office_engine._install_converted_pdf(produced, destination)

    assert destination.read_bytes() == b"%PDF-1.7\nconverted"
    assert not produced.exists()
    assert attempts == 2
