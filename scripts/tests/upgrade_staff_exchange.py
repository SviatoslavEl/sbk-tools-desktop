"""Round-trip installed staff XLSX output inside a disposable Windows job."""
from contextlib import closing
import json
import os
from pathlib import Path
import runpy
import sys
import xml.etree.ElementTree as ET
import zipfile


fixture = runpy.run_path(str(Path(__file__).with_name("upgrade_staff_copy.py")))
SELECTED = "Учебный аналитик А"
NEW = "Импорт учебный QA"
OUT = "Выбор QA.xlsx"
ADD = "Добавить QA.xlsx"
UPDATE = "Обновить QA.xlsx"
HEADINGS = ["ФИО", "Юрлицо", "Отдел", "Должность", "Основание", "Статус",
            "Основная специализация", "Компетенции", "Отрасли", "Телефон", "Email", "Стаж"]
EXPORTED = [SELECTED, "Учебная организация", "Проекты", "Аналитик", "Трудовой договор",
            "Работает", "", "", "", "", "", "2"]
SHEET = "xl/worksheets/sheet1.xml"
MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
TAG = "{" + MAIN + "}"
ET.register_namespace("", MAIN)


def table(file):
    with zipfile.ZipFile(file) as archive:
        assert archive.testzip() is None
        sheets = ET.fromstring(archive.read("xl/workbook.xml")).findall(f"{TAG}sheets/{TAG}sheet")
        assert [sheet.attrib["name"] for sheet in sheets] == ["Кадры"]
        assert [name for name in archive.namelist() if name.startswith("xl/worksheets/sheet")] == [SHEET]
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = ["".join(s.itertext()) for s in ET.fromstring(archive.read("xl/sharedStrings.xml"))]
        xml = ET.fromstring(archive.read(SHEET))
        assert not xml.findall(f".//{TAG}f")
        result = []
        for index, row in enumerate(xml.find(TAG + "sheetData"), 1):
            values = {}
            for cell in row.findall(TAG + "c"):
                ref = cell.attrib["r"]
                assert ref.endswith(str(index)) and len(ref) == 2 and "A" <= ref[0] <= "L"
                assert ref[0] not in values
                value = cell.findtext(TAG + "v", "")
                if cell.get("t") == "s":
                    value = shared[int(value)]
                elif cell.get("t") == "inlineStr":
                    value = "".join(cell.find(TAG + "is").itertext())
                values[ref[0]] = value
            result.append([values.get(k, "") for k in "ABCDEFGHIJKL"])
        return result


def exchange_files(folder):
    # Reuse the app's own output, including its experience cell and column captions.
    # Change just the employee identity and e-mail on each independent input copy.
    assert table(folder / OUT) == [HEADINGS, EXPORTED]
    print("PASS staff exchange: Excel sheet, 12 headers, exact employee data incl. experience")
    with zipfile.ZipFile(folder / OUT) as archive:
        for i, filename in enumerate((ADD, UPDATE), 1):
            expected = EXPORTED.copy()
            expected[0], expected[10] = NEW, f"qa{i}@example.test"
            xml = ET.fromstring(archive.read(SHEET))
            row = xml.find(TAG + "sheetData")[1]
            for col in ("A", "K"):
                cell = row.find(f"{TAG}c[@r='{col}2']")
                if cell is None:
                    cell = ET.SubElement(row, TAG + "c")
                cell.clear()
                cell.attrib.update(r=col + "2", t="inlineStr")
                inline = ET.SubElement(cell, TAG + "is")
                ET.SubElement(inline, TAG + "t").text = expected[ord(col)-ord("A")]
            row[:] = sorted(row, key=lambda cell: cell.attrib["r"])
            with zipfile.ZipFile(folder / filename, "x", zipfile.ZIP_DEFLATED) as output:
                for name in archive.namelist():
                    output.writestr(name, ET.tostring(xml, encoding="utf-8", xml_declaration=True)
                                    if name == SHEET else archive.read(name))
            assert table(folder / filename) == [HEADINGS, expected]


def verify(source, target):
    with closing(fixture["read_db"](source)) as src, closing(fixture["read_db"](target)) as dst:
        person, changes = fixture["check_source"](source, src)
        assert dst.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert (target / fixture["ATTACHMENT"]).read_bytes() == fixture["PROOF"]
        records = fixture["records"](dst)
        assert records.pop(fixture["CARD"]) == (fixture["TITLE"], person, 0)
        assert fixture["history"](dst, fixture["CARD"]) == changes
        for key, value in fixture["extra_rows"](person).items():
            assert records.pop(key) == (value["fullName"], value, 0)
            assert not fixture["history"](dst, key)
        assert len(records) == 1, "The import added duplicates or skipped the selected person"
        key, (title, updated, archived) = records.popitem()
        assert title == updated["fullName"] == NEW and not archived
        history = fixture["history"](dst, key)
        assert [event[1] for event in history] == ["created", "updated"]
        original = json.loads(history[1][2])
        assert original["email"] == "qa1@example.test" and updated["email"] == "qa2@example.test"
        assert dict(original, email=updated["email"]) == updated, "Additional fields changed during update"
        assignment = updated["organizationalAssignments"][0]
        assert [assignment[k] for k in ("legalEntity", "department", "position", "engagementType", "status")] == EXPORTED[1:6]
        print("PASS staff exchange: a single insertion and update, distinct e-mails, four untouched peers, attachment and history")
        assert original["experienceYears"] == updated["experienceYears"] == 2, "XLSX round trip lost staff experience"
        print("PASS staff exchange: 2 years retained after import and update")


def main(action):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only a disposable Windows job may run this test")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    source = base / "ProductData" / "staff"
    folder = base / "StaffExchange"
    target = folder / "ProductData" / "staff"
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != target.parent or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != folder / "BrowserProfile" or
            any(p.resolve() != p for f in (source, target) for p in (f / fixture["DB"], f / fixture["ATTACHMENT"])) or
            any((folder / f).resolve() != folder / f for f in (OUT, ADD, UPDATE))):
        raise RuntimeError("Unexpected personnel test path")
    if action == "prepare":
        if folder.exists():
            raise FileExistsError("A fresh personnel exchange directory is required")
        fixture["prepare"](source, target)
    elif action == "workbooks":
        exchange_files(folder)
    elif action == "verify":
        verify(source, target)
    else:
        raise ValueError("Unexpected test phase")


if __name__ == "__main__":
    main(sys.argv[1])
