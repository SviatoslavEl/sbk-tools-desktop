from pathlib import Path
from zipfile import ZipFile

import pytest
from docx import Document

from scandocument.extraction import extract_document
from scandocument.rebid_workbook import inspect_workbook, generate_workbooks
from scandocument.resources import find_soffice
from scandocument.submission_check import capture_submission, check_submission


NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
CTYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml"
RELS = "application/vnd.openxmlformats-package.relationships+xml"


def workbook(path: Path, *, total: str = "ROUND(B1*(1+B2),2)", stale: str = "1") -> None:
    with ZipFile(path, "w") as zip:
        zip.writestr("[Content_Types].xml", f"""<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="{RELS}"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="{CTYPE}.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{CTYPE}.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="{CTYPE}.worksheet+xml"/></Types>""")
        zip.writestr("_rels/.rels", f"""<Relationships xmlns="{PKG}"><Relationship Id="rId1" Type="{REL}/officeDocument"
Target="xl/workbook.xml"/></Relationships>""")
        zip.writestr("xl/_rels/workbook.xml.rels", f"""<Relationships xmlns="{PKG}">
<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="{REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>""")
        zip.writestr("xl/workbook.xml", f"""<workbook xmlns="{NS}" xmlns:r="{REL}"><sheets>
<sheet name="Форма" sheetId="1" r:id="rId1"/><sheet name="Расчёт" sheetId="2" state="veryHidden" r:id="rId2"/></sheets>
<calcPr calcMode="manual"/></workbook>""")
        zip.writestr("xl/worksheets/sheet1.xml", f"""<worksheet xmlns="{NS}">
<cols><col min="1" max="1" width="31" customWidth="1"/></cols><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Цена без НДС</t></is></c><c r="B1"><v>1000000</v></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>Ставка НДС</t></is></c><c r="B2"><v>0</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>Итого с НДС</t></is></c><c r="B3"><f>{total}</f><v>{stale}</v></c></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>Сумма НДС</t></is></c><c r="B4"><f>B3-B1</f><v>0</v></c></row>
<row r="5"><c r="A5" t="inlineStr"><is><t>Заказчик</t></is></c><c r="B5" t="inlineStr"><is><t>ООО Старый</t></is></c></row>
</sheetData><pageMargins left="0.4" right="0.4" top="0.7" bottom="0.7" header="0.3" footer="0.3"/></worksheet>""")
        zip.writestr("xl/worksheets/sheet2.xml", f"""<worksheet xmlns="{NS}"><sheetData><row r="1">
<c r="C1" t="inlineStr"><is><t>Себестоимость</t></is></c><c r="D1"><v>900000</v></c></row></sheetData></worksheet>""")


def progress(*_args):
    pass


def test_real_spreadsheet_recalculation_preserves_formulas_and_checks_all_steps(tmp_path):
    if find_soffice() is None:
        pytest.skip("Офисный движок не установлен для теста")
    form = tmp_path / "Форма.xlsx"
    folder = tmp_path / "Файлы к отправке"
    folder.mkdir()
    workbook(form)
    original = form.read_bytes()
    inspection = inspect_workbook(form)
    assert [sheet["name"] for sheet in inspection["sheets"]] == ["Форма"]
    assert {"address": "B3", "text": "1", "formula": True} in inspection["sheets"][0]["cells"]
    mapping = {key: {"sheet": "Форма", "address": address}
               for key, address in (("price", "B1"), ("rate", "B2"), ("total", "B3"), ("vat", "B4"))}
    config = {"sha256": inspection["sha256"], "outputDirectory": str(folder), "vatRate": 22,
              "steps": [{"number": 1, "priceMinor": 122000000}, {"number": 2, "priceMinor": 109800000}],
              "mapping": {**mapping, "netPrice": True}}
    result = generate_workbooks(form, config, progress)
    assert "publicationError" not in result, result
    assert len(result["outputPaths"]) == 2
    for path, amount in zip(result["outputPaths"], ("1220000", "1098000"), strict=True):
        with ZipFile(form) as source, ZipFile(path) as output:
            assert source.read("xl/worksheets/sheet2.xml") == output.read("xl/worksheets/sheet2.xml")
            main = output.read("xl/worksheets/sheet1.xml").decode()
            assert "ROUND(B1*(1+B2),2)" in main and 'width="31"' in main and "pageMargins" in main
        cells = {c["reference"]: c for row in extract_document(Path(path))["fragments"] for c in row["cells"]}
        assert cells["B3"]["hasFormula"] and cells["B3"]["rawValue"] == amount
    assert form.read_bytes() == original
    with pytest.raises(ValueError, match="Итог с НДС"):
        generate_workbooks(form, {**config, "mapping": {**mapping, "netPrice": False}}, progress)
    assert len(list(folder.iterdir())) == 2
    workbook(form, total="0")
    with pytest.raises(ValueError, match="Исходная книга изменилась"):
        generate_workbooks(form, config, progress)


def test_submission_reports_one_kopeck_missing_act_old_customer_and_hidden_cost(tmp_path):
    folder = tmp_path / "Пакет"
    folder.mkdir()
    form = folder / "КП.xlsx"
    workbook(form, stale="1220000.01")
    config = {"priceMinor": 122000000, "vatRate": 22, "customer": "ООО Новый", "number": "",
              "required": [{"title": "Акт", "file": "Акт.pdf"}]}
    report = check_submission(folder, config, progress)
    assert report["checks"]["price"] == 2
    assert report["parsedCount"] == 1
    for expected, location in (("1220000.01", "B3"), ("Ставка НДС 0%", "B2"), ("Старый", "A5"), ("пометка о внутренних", "C1")):
        assert any(expected in finding["message"] and location in finding["location"] and finding["file"] == "КП.xlsx"
                   for finding in report["findings"])
    assert any("Нет обязательного приложения" in finding["message"] for finding in report["findings"])
    zipped = tmp_path / "Заявка.zip"
    with ZipFile(zipped, "w") as archive:
        archive.write(form, arcname="КП.xlsx")
    assert check_submission(zipped, config, progress) == report


def test_package_zip_rejects_unsafe_entry_path(tmp_path):
    zipped = tmp_path / "Заявка.zip"
    with ZipFile(zipped, "w") as archive:
        archive.writestr("../Приложение.pdf", "test")
    with pytest.raises(ValueError, match="недопустимый путь"):
        check_submission(zipped, {"priceMinor": 1, "vatRate": 0, "customer": "Заказчик", "required": []}, progress)


def test_missing_or_unreadable_total_in_one_document_is_not_masked_by_another(tmp_path):
    correct = Document()
    correct.add_paragraph("Заказчик: ООО Новый")
    correct.add_paragraph("НДС 22%: 220 000,00 ₽")
    correct.add_paragraph("Итого к оплате: 1 220 000,00 ₽")
    correct.save(tmp_path / "КП.docx")
    unpriced = Document()
    unpriced.add_paragraph("Заказчик: ООО Новый")
    unpriced.save(tmp_path / "Форма заказчика.docx")
    workbook(tmp_path / "Заявка.xlsx", stale="")
    options = {"priceMinor": 122000000, "vatRate": 22, "customer": "ООО Новый", "required": []}
    result = check_submission(tmp_path, options, progress)
    assert not any(item["file"] == "КП.docx" for item in result["findings"])
    coverage = {item["name"]: item for item in result["documentChecks"]}
    assert coverage["КП.docx"]["gross"] == 1 and coverage["КП.docx"]["vat"] == 1
    assert coverage["Форма заказчика.docx"]["gross"] == 0
    assert coverage["Заявка.xlsx"]["gross"] == 0
    assert any("итоговую цену" in item["message"] and item["file"] == "Форма заказчика.docx"
               for item in result["findings"])
    assert any(item["file"] == "Заявка.xlsx" and "B3" in item["location"] and "не проверена" in item["message"]
               for item in result["findings"])


def test_verifies_explicit_rates_and_rejects_fractions_of_a_kopeck(tmp_path):
    proposal = Document()
    proposal.add_paragraph("Заказчик: ООО Новый")
    proposal.add_paragraph("Итого с НДС (20%): 1 220 000,01 ₽")
    proposal.add_paragraph("Итого к оплате: 1 220 000,001 ₽")
    proposal.add_paragraph("НДС 22%: 220 000 ₽")
    proposal.save(tmp_path / "КП.docx")
    result = check_submission(tmp_path, {"priceMinor": 122000000, "vatRate": 22, "customer": "ООО Новый",
                                         "required": []}, progress)
    assert result["checks"]["price"] == 1
    assert any("20%" in item["message"] and item["level"] == "error" for item in result["findings"])
    assert any("1220000.01" in item["message"] and item["level"] == "error" for item in result["findings"])
    assert any("не проверена" in item["message"] and item["location"] == "Абзац 3" for item in result["findings"])


def test_submission_with_no_vat_needs_no_separate_gross_figure(tmp_path):
    proposal = Document()
    proposal.add_paragraph("Заказчик: ООО Новый")
    proposal.add_paragraph("Цена без НДС: 1 220 000 ₽")
    proposal.save(tmp_path / "КП.docx")
    result = check_submission(tmp_path, {"priceMinor": 122000000, "vatRate": 0, "customer": "ООО Новый",
                                         "required": []}, progress)
    assert result["findings"] == []


def test_capture_uses_exact_checked_file_bytes_from_folder_and_zip(tmp_path):
    folder = tmp_path / "Пакет"
    folder.mkdir()
    book = folder / "Форма.xlsx"
    workbook(book, stale="1220000.01")
    options = {"priceMinor": 122000000, "vatRate": 22, "customer": "ООО Новый", "required": []}
    checked = check_submission(folder, options, progress)["documents"]
    assert len(checked) == 1 and checked[0]["name"] == "Форма.xlsx"

    zipped = tmp_path / "Готовая заявка.zip"
    with ZipFile(zipped, "w") as archive:
        archive.write(book, arcname="Предложения/Форма.xlsx")
    selection = check_submission(zipped, options, progress)["documents"]
    assert selection[0]["sha256"] == checked[0]["sha256"]
    target = tmp_path / "capture"
    target.mkdir()
    receipt = capture_submission(zipped, target, selection, progress)["documents"][0]
    assert receipt["fileName"] == "Форма.xlsx" and receipt["packagePath"] == "Предложения/Форма.xlsx"
    assert receipt["sha256"] == checked[0]["sha256"] and receipt["fragments"]
    assert (target / "document-0.xlsx").read_bytes() == book.read_bytes()

    workbook(book, stale="1220000.02")
    another = tmp_path / "changed"
    another.mkdir()
    with pytest.raises(ValueError, match="изменился после проверки"):
        capture_submission(folder, another, checked, progress)
