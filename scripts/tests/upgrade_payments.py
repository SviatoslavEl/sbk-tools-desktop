"""Independent SQLite and XLSX checks for the installed payment form. CI fixtures only."""
from contextlib import closing
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from xml.etree import ElementTree as ET
from zipfile import ZipFile

PHASES = ("plan", "partial", "full", "corrected", "reversed")
PAID = (0, 15_000, 100_000, 95_000, 15_000)
PENDING = ((40_000, 60_000), (25_000, 60_000), (0, 0), (0, 5_000), (25_000, 60_000))
COUNTS = (0, 1, 2, 4, 5)
ACTIONS = ("Внести оплату", "Внести оплату", "Скорректировать поступление", "Оформить возврат")
NUMBERS = ("001", "002", "002C", "002C", "003")
SIGNED = (15_000, 85_000, -85_000, 80_000, -80_000)
ALLOC = ((15_000,), (25_000, 60_000), (25_000, 60_000), (25_000, 55_000), (25_000, 55_000))
LEDGER = "payments-ledger-v1"
PARTIES = "company-directory-v1"
RECORD = "11111111-1111-4111-8111-111111111111"
MODULE_DB = Path("contract-experience/data.sqlite3")
XML = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def read(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        (key, payload, updated, archived), = db.execute("SELECT id,payload,updated_at,archived FROM records")
        assert key == RECORD and not archived
        drafts = dict(db.execute("SELECT key,payload FROM drafts"))
        history = [[act, json.loads(old), date] for act, old, date in db.execute(
            "SELECT action,snapshot,created_at FROM history WHERE record_id=? ORDER BY id", (key,))]
    return dict(p=json.loads(payload), updated=updated, ledger=json.loads(drafts[LEDGER]),
                companies=json.loads(drafts[PARTIES]), history=history)


def prepare(root, src, dst):
    data = read(src)
    p = data["p"]
    op, = data["ledger"]["operations"]
    assert p["number"] == "00042" and p["amount"] == 100_000 and p["paidAmount"] == 15_000
    assert op["amount"] == 1_500_000 and not data["history"] and p["currency"] == "RUB"
    firms = {row["id"]: row["name"] for row in data["companies"]["companies"]}
    assert p["customer"] == firms[p["customerCompanyId"]] == "АО «Пример»"
    assert p["performingLegalEntity"] == firms[p["performingLegalEntityId"]] == "ООО «Демонстрация»"
    version, = p["payments"]["versions"]
    assert [s["amount"] for s in version["stages"]] == [4_000_000, 6_000_000]
    # The upgrade fixture already contains a receipt. Start this separate copy at zero.
    p.update(paidAmount=0, paymentStatus="Ожидается", paymentActualDate="")
    version["stages"][1]["progress"] = [dict(id="p2", date="2026-12-20", percent=50)]
    for n, due in enumerate(("2026-12-15", "2027-01-16")):
        line = version["lines"][n]
        assert line["id"] == f"final-{n+1}" and line["parts"][0]["stageId"] == f"stage-{n+1}"
        line.pop("rule", None)
        line.update(original=due, due=due)
    ledger = dict(revision=0, operations=[], audit=[], timeZone="Europe/Moscow")
    root.mkdir(exist_ok=False)
    (root / "BrowserProfile").mkdir()
    dst.parent.mkdir(parents=True)
    with closing(sqlite3.connect(src.as_uri() + "?mode=ro", uri=True)) as origin, closing(sqlite3.connect(dst)) as db:
        origin.backup(db)
        with db:
            assert db.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(p), RECORD)).rowcount == 1
            assert db.execute("UPDATE drafts SET payload=? WHERE key=?", (json.dumps(ledger), LEDGER)).rowcount == 1
    assert read(src)["p"]["paidAmount"] == 15_000


def verify(root, state, index):
    p, ledger = state["p"], state["ledger"]
    assert p["number"] == "00042" and p["amount"] == 100_000 and p["paidAmount"] == PAID[index], "Card total"
    assert ledger["revision"] == len(ledger["audit"]) == len(state["history"]) == index, "Unexpected revision count"
    ops = ledger["operations"]
    assert len(ops) == len({x["id"] for x in ops}) == COUNTS[index], "Missing or duplicate entry"
    balances = [40_000, 60_000]
    for n, op in enumerate(ops):
        assert op["number"] == NUMBERS[n] and op["currency"] == "RUB"
        assert op["amount"] == abs(SIGNED[n]) * 100 and op["confirmation"] == "QA " + NUMBERS[n]
        assert op["payer"] == p["customerCompanyId"] and op["recipient"] == p["performingLegalEntityId"]
        if SIGNED[n] < 0:
            assert op["refundOf"] == ops[n-1]["id"]
        else:
            assert not op.get("refundOf")
        if n >= 2:
            assert op["reason"] == ("QA возврат" if n == 4 else "QA исправление")
        assert len(op["allocations"]) == len(ALLOC[n])
        for k, part in enumerate(op["allocations"]):
            assert (part["contractId"], part["stageId"], part["lineId"]) == (RECORD, f"stage-{k+1}", f"final-{k+1}")
            assert part["amount"] == ALLOC[n][k] * 100 and part["date"] == op["date"]
            balances[k] -= ALLOC[n][k] * (1 if SIGNED[n] > 0 else -1)
    assert tuple(balances) == PENDING[index] and sum(balances) == 100_000 - PAID[index]
    for n, ((action, payload, stamp), audit) in enumerate(zip(state["history"], ledger["audit"], strict=True)):
        old = json.loads((root / (PHASES[n] + ".json")).read_text(encoding="utf-8"))
        assert payload == old["p"] and old["companies"] == state["companies"]
        assert ops[:COUNTS[n]] == old["ledger"]["operations"] and ledger["audit"][:n] == old["ledger"]["audit"]
        assert old["history"] == state["history"][:n] and p["payments"] == payload["payments"]
        assert action == "Оплаты · " + audit["action"] and audit["action"].startswith(ACTIONS[n])
        assert stamp == audit["at"] and audit["source"] == "manual" and audit["author"]
        assert audit["contracts"] == [RECORD]
        assert set(audit["ids"]) == {o["id"] for o in ops[COUNTS[n]:COUNTS[n + 1]]}
    if index:
        assert state["updated"] == ledger["audit"][-1]["at"]


def check_xlsx(path, index):
    with ZipFile(path) as book:
        assert book.testzip() is None
        strings = ["".join(el.itertext()) for el in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        rels = {entry.get("Id"): entry.get("Target") for entry in ET.fromstring(book.read("xl/_rels/workbook.xml.rels"))}
        pages = {}
        for sheet in ET.fromstring(book.read("xl/workbook.xml")).iter(XML + "sheet"):
            rid = sheet.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]
            target = rels[rid]
            xml = ET.fromstring(book.read(target.lstrip("/") if target.startswith("/") else "xl/" + target))
            cells = {}
            for cell in xml.iter(XML + "c"):
                value = cell.findtext(XML + "v")
                if not value:
                    continue
                kind = cell.get("t", "n")
                assert kind != "e", "Excel error"
                cells[cell.get("r")] = strings[int(value)] if kind == "s" else float(value) if kind == "n" else value
            pages[sheet.get("name")] = cells
    paid, (first, second) = PAID[index], PENDING[index]
    left = first + second
    summary, contract, stages = (pages[x] for x in ("Сводка", "Договоры", "Этапы"))
    assert [summary[k] for k in ("A5", "D5", "A7", "D7", "G7")] == [paid, left, .7, .4, paid/100_000]
    assert [contract[k] for k in ("B4", "G4", "M4", "N4", "M5", "N5")] == ["00042", 100_000, paid, left, paid, left]
    assert [stages[k] for k in ("P4", "P5", "P6", "J4", "J5", "L4")] == [first, second, left, 1, .5, 1-first/40_000]
    assert math.isclose(stages["L5"], (60_000-second)/60_000)
    assert [pages["График"][k] for k in ("N4", "N5", "N6")] == [first, second, left]
    if index:
        entries = pages["Платежи"]
        total = 4 + COUNTS[index]
        assert sorted(entries[f"E{n}"] for n in range(4, total)) == sorted(SIGNED[:COUNTS[index]])
        assert entries[f"E{total}"] == paid and "001" in [entries[f"C{n}"] for n in range(4, total)]
    return len(pages)


def main(action, phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only a disposable Windows candidate runner is allowed")
    index = PHASES.index(phase)
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    marker = base / "ProductData/staff/attachments/qa-proof.txt"
    source = base / "ProductData" / MODULE_DB
    root = base / "PaymentCheck"
    profile, workspace = root / "BrowserProfile", root / "ProductData"
    target, book = workspace / MODULE_DB, root / (phase + ".xlsx")
    paths = (marker, source, target, profile, book, base / "App/SBK-Tools-Fast.exe")
    if (any(p.resolve() != p for p in paths) or not paths[-1].is_file() or
            Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != workspace or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile or
            marker.read_bytes() != "Свидетельство № 001. Учебный набор".encode()):
        raise RuntimeError("Expected the upgraded sample and private payment profile")
    if action == "prepare" and index == 0:
        prepare(root, source, target)
    elif action not in ("write", "same", "xlsx"):
        raise ValueError(action)
    deadline = time.monotonic() + 5
    while True:
        state = read(target)
        if state["ledger"]["revision"] >= index or action != "write" or time.monotonic() >= deadline:
            break
        time.sleep(.12)
    verify(root, state, index)
    snapshot = root / (phase + ".json")
    if action in ("write", "prepare"):
        with snapshot.open("x", encoding="utf-8") as file:
            json.dump(state, file, ensure_ascii=False)
    else:
        assert state == json.loads(snapshot.read_text(encoding="utf-8")), "Unexpected change after cancellation or restart"
    if action == "xlsx":
        sheets = check_xlsx(book, index)
        print(f"PASS payments XLSX {phase} sheets={sheets} work=70% accepted=40% paid={PAID[index]/1000}%")
    print(f"PASS payments SQLite {action} {phase} paid={PAID[index]} stages={PENDING[index]} left={sum(PENDING[index])} "
          f"operations={COUNTS[index]} audit={index} history={index}")


if __name__ == "__main__":
    main(*sys.argv[1:])
