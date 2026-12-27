"""One private registry for the installed Windows UIA procurement test."""
from contextlib import closing
from datetime import datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from uuid import UUID
import xml.etree.ElementTree as ET
import zipfile


COUNT = 301
TARGET = 151
SAVED = "Уточнение 151-Б"
MARKER = "Свидетельство № 001. Учебный набор".encode("utf-8")
NEW = dict(name="Запрос цены QA302", customer="Учебный заказчик 302",
           subject="Обследование QA302", procedureId="КП-302", status="Черновик", nmc=0)
PROOF = "Представить отчёт QA302"
LOCATION = "ТЗ, пункт 7"
DOC = "qa302.docx"
LINKS = {"team": "staff", "experience": "contract-experience"}
CRITERIA = (
    ("licenses", "Лицензии и сертификаты", True), ("experience", "Релевантный опыт", False),
    ("team", "Доступность команды", False), ("cooperation", "Субподряд, ГПХ и консорциум", False),
    ("schedule", "Сроки выполнения", True), ("security", "Обеспечения и гарантии", False),
    ("cash-gap", "Кассовый разрыв", True), ("minimum-price", "Минимальная цена", True),
    ("contract", "Договорные риски", False), ("requirements", "Обязательные требования", True),
)


def bid(number):
    # The same search term occurs in three different business fields.
    key = f"00000000-0000-4000-8000-{number:012d}"
    stamp = (datetime(2024, 2, 1) - timedelta(seconds=number)).isoformat() + "Z"
    name = f"Учебная заявка {number:03d}"
    data = dict(
        schemaVersion=2, revision=1, name=name, status="Подготовка",
        customer="Организация Орион" if number == 1 else f"Заказчик {number:03d}",
        subject="Проект Орион" if number == TARGET else "Обследование объекта",
        platform="Площадка Орион" if number == COUNT else "Учебная площадка",
        procedureId=f"Процедура {number:03d}", nmc=0 if number == TARGET else 100000 + number,
        nmcNotRequired=number == TARGET, nmcCurrency="RUB", publishedDate="", questionDeadline="",
        submissionDeadline="2099-01-15", executionStartDate="", executionEndDate="", responsible="",
        requirements=[], calculations=[], experience=[], team=[], licenses=[], documents=[],
        documentVersions=[], partners=[], checklist=[], priceHistory=[], questions=[], contractRisks=[],
        resourcePlan=[], participationScenarios=[], cashFlow=[], result="", notes="",
        goNoGoCriteria=[dict(id=f"{number}-{code}", code=code, title=label, weight=10, blocking=block,
                             status="Не оценено", comment="", source="") for code, label, block in CRITERIA],
        goNoGoDecision=dict(calculated="Решение не принято", confirmed="Решение не принято", author="",
                            decidedAt="", comment="", inputRevision=0, requiresReview=False),
        resultDetails=dict(outcome="Не завершена", initialPrice=0, finalPrice=0, bestKnownPrice=0, reason="",
                           actualCosts=0, actualProfit=0, actualMargin=0, scopeChange="", delaysAndIssues="",
                           forecastDifference="", lessons="", confirmed=False),
    )
    return key, name, data, stamp


def read_only(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)


def seed(db):
    with db:
        for i in range(1, COUNT + 1):
            key, name, data, stamp = bid(i)
            db.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                       (key, name, json.dumps(data, ensure_ascii=False), stamp, stamp))


def resources(original, work, prepare=False):
    """One synthetic contract and one staff record. Neither registry is edited by this test."""
    sources = {}
    for key, module in LINKS.items():
        source, copy = (root / module / "data.sqlite3" for root in (original, work))
        assert source.resolve(strict=True) == source and copy.resolve() == copy
        with closing(read_only(source)) as src:
            query = "SELECT id,title,payload,archived,created_at,updated_at FROM records"
            [row] = src.execute(query).fetchall()
            record, title, raw, archived, _, _ = row
            data = json.loads(raw)
            assert not archived
            if key == "team":
                assert title == "Учебная карточка обновления" and data["disclosureAllowed"] is False
                [certificate] = data["documents"]
                assert certificate["sha256"] == hashlib.sha256(MARKER).hexdigest()
            else:
                assert data["number"] == "00042" and data["customer"] == "АО «Пример»"
            if prepare:
                copy.parent.mkdir()
                with closing(sqlite3.connect(copy)) as dst:
                    src.backup(dst)
                if key == "team":
                    (copy.parent / "attachments").mkdir()
                    (copy.parent / "attachments" / "qa-proof.txt").write_bytes(MARKER)
            with closing(read_only(copy)) as dst:
                assert dst.execute(query).fetchall() == [row]
                assert dst.execute("SELECT * FROM history ORDER BY id").fetchall() == src.execute(
                    "SELECT * FROM history ORDER BY id").fetchall()
                assert dst.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            sources[key] = record, title, data
    assert (work / "staff/attachments/qa-proof.txt").read_bytes() == MARKER
    return sources


def verify_identity(data):
    assert all(data[k] == v for k, v in NEW.items()) and data["nmcNotRequired"] is True


def verify_package(work, record, data):
    sources = resources(work.parent.parent / "ProductData", work)
    for field, module in LINKS.items():
        [link] = data[field]
        assert link["sourceModule"] == module and link["capturedAt"]
        assert (link["sourceId"], link["title"], link["snapshot"]) == sources[field], module
    [plan] = data["participationScenarios"]
    assert plan["customerPriceGross"] == 1220000 and plan["vatRate"] == 22 and plan["directCosts"] == 900000
    [version] = data["documentVersions"]
    source = (work.parent / DOC).read_bytes()
    digest = hashlib.sha256(source).hexdigest()
    assert version["sha256"] == digest and version["sizeBytes"] == len(source) and version["fileName"] == DOC
    copied = work / version["relativePath"]
    assert copied.resolve(strict=True) == copied and copied.parent == work / "attachments" / "procurement" / record
    assert copied.read_bytes() == source
    assert not any(p.is_file() for p in (work / "attachment-staging/procurement").rglob("*"))
    [row] = data["requirements"]
    assert row["text"] == PROOF and row["source"] == LOCATION and row["status"] == "Не подтверждено"
    [link] = row["evidenceLinks"]
    assert link["sourceSha256"] == digest and link["stale"] is False and PROOF in link["excerpt"]
    assert link["versionId"] == version["versionId"] and link["documentId"] == version["documentId"]
    assert any(part["locator"] == link["locator"] and PROOF in part["text"] for part in version["fragments"])
    [task] = data["checklist"]
    assert task["text"] == PROOF and not task["done"] and task["responsible"] == "Инженер QA302"
    print("PASS procurement", record, "DOCX bytes, SHA256, extracted source and linked requirement,"
          " one open task after two actions, exact staff and contract snapshots, financial inputs")


def verify_exports(folder, role):
    html = (folder / f"{role}.html").read_text(encoding="utf-8-sig")
    for value in (NEW["name"], NEW["subject"], NEW["customer"], "Сводка закупки", "НМЦ:</b> Заказчик не установил",
                  "Матрица соответствия", "Инженер QA302", LOCATION, "Не подтверждено", "☐ " + PROOF):
        assert value in html, value
    assert html.count("<td>" + PROOF + "</td>") == 1
    assert all(term not in html for term in ("Учебная карточка обновления", "qa-proof.txt", "00042", "900000", "900 000"))
    with zipfile.ZipFile(folder / f"{role}.xlsx") as book:
        assert book.testzip() is None
        sheets = ET.fromstring(book.read("xl/workbook.xml")).findall(".//{*}sheet")
        assert [sheet.get("name") for sheet in sheets] == ["Чек-лист"]
        texts = []
        if "xl/sharedStrings.xml" in book.namelist():
            texts = ["".join(si.itertext()) for si in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        xml = ET.fromstring(book.read("xl/worksheets/sheet1.xml"))
        assert not xml.findall(".//{*}f")
        table = {}
        for cell in xml.findall(".//{*}sheetData/{*}row/{*}c"):
            value = cell.findtext("{*}v", "")
            if cell.get("t") == "s":
                value = texts[int(value)]
            elif cell.get("t") == "inlineStr":
                value = "".join(cell.find("{*}is").itertext())
            if value:
                table[cell.get("r")] = value
        assert table == dict(A1="Готово", B1="Пункт", C1="Ответственный", D1="Срок",
                             A2="Нет", B2=PROOF, C2="Инженер QA302"), "Unexpected checklist cells"
    print("PASS procurement", role, "HTML identity, no ceiling, open requirement and source, XLSX exact cells and CRC")


def verify(db, changed, work=None, new=False, package=False):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    rows = {r[0]: r[1:] for r in db.execute(
        "SELECT id,title,payload,archived,created_at,updated_at FROM records ORDER BY updated_at DESC")}
    history = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    if new:
        record = next(iter(rows))
        assert str(UUID(record)) == record
        title, payload, archived, start, end = rows.pop(record)
        data = json.loads(payload)
        assert not archived and title == NEW["name"]
        verify_identity(data)
        assert history[1] == (record, "created", None, start)
        if package:
            assert len(history) == 3 and history[2][:2] == (record, "updated") and history[2][3] == end
            original = json.loads(history[2][2])
            verify_identity(original)
            assert original["revision"] < data["revision"] and start < end
            verify_package(work, record, data)
        else:
            assert len(history) == 2 and start == end
            original = data
        for field in ("documentVersions", "requirements", "checklist", "participationScenarios", *LINKS):
            assert not original[field]
        history = history[:1]
    expected_order = list(range(1, COUNT + 1))
    if changed:
        expected_order.remove(TARGET)
        expected_order.insert(0, TARGET)
    assert list(rows) == [bid(i)[0] for i in expected_order], "Unexpected record count, IDs or order"
    for i in range(1, COUNT + 1):
        key, title, expected, stamp = bid(i)
        actual_title, raw, archived, created, updated = rows[key]
        actual = json.loads(raw)
        assert not archived and actual_title == title and created == stamp, i
        if changed and i == TARGET:
            assert updated != stamp and actual["revision"] > expected["revision"]
            expected.update(procedureId=SAVED, revision=actual["revision"])
            assert actual["nmcNotRequired"] is True and actual["nmc"] == 0
        else:
            assert updated == stamp, i
        assert actual == expected, (i, [k for k in actual.keys() | expected.keys() if actual.get(k) != expected.get(k)])
    if changed:
        key, _, previous, _ = bid(TARGET)
        assert len(history) == 1 and history[0][:2] == (key, "updated"), "Expected exactly one edit"
        assert json.loads(history[0][2]) == previous and history[0][3] == rows[key][-1]
    else:
        assert not history, "A rejected save or cancellation wrote to history"


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only a dedicated Windows candidate runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    source = original / "procurement" / "data.sqlite3"
    marker = original / "staff" / "attachments" / "qa-proof.txt"
    isolated = base / "ProcurementCheck"
    work = isolated / "ProductData"
    profile = isolated / "BrowserProfile"
    target = work / "procurement" / "data.sqlite3"
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != work or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile or
            any(path.resolve() != path for path in (source, marker, target, profile)) or
            marker.read_bytes() != MARKER):
        raise RuntimeError("Expected an isolated procurement workspace and synthetic source")
    with closing(read_only(source)) as src:
        assert src.execute("PRAGMA user_version").fetchone() == (3,)
        for table in ("records", "history"):
            assert src.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,), "Expected empty synthetic registry"
        new = phase in ("created", "package", "exported", "review")
        if phase == "prepare":
            from docx import Document
            isolated.mkdir(exist_ok=False)
            target.parent.mkdir(parents=True, exist_ok=False)
            profile.mkdir(exist_ok=False)
            resources(original, work, True)
            document = Document()
            document.add_paragraph(PROOF)
            document.save(isolated / DOC)
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
                seed(dst)
                verify(dst, False)
        elif phase in ("cancelled", "saved", "restart") or new:
            with closing(read_only(target)) as dst:
                verify(dst, phase != "cancelled", work, new, phase in ("package", "exported", "review"))
            if phase in ("exported", "review"):
                verify_exports(isolated, "editor" if phase == "exported" else "viewer")
        else:
            raise ValueError("Invalid phase")
    print(f"PASS procurement SQLite {phase}: {COUNT + int(new)} IDs, payloads, timestamps, order, history, integrity")


if __name__ == "__main__":
    main(sys.argv[1])
