"""Prepare and verify a two-currency copy of the isolated Windows upgrade fixture."""
from contextlib import closing
from copy import deepcopy
from datetime import date
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import sys

RUB = "11111111-1111-4111-8111-111111111111"
USD = "22222222-eeee-4444-8888-222222222201"
DB = Path("contract-experience/data.sqlite3")
LEDGER = "payments-ledger-v1"
PARTIES = "company-directory-v1"


def readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=4)


def inspect(path):
    with closing(readonly(path)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        records = db.execute("SELECT id,title,payload,archived,created_at,updated_at "
                             "FROM records ORDER BY updated_at DESC").fetchall()
        drafts = db.execute("SELECT key,payload,updated_at FROM drafts WHERE key IN (?,?) "
                            "ORDER BY key", (LEDGER, PARTIES)).fetchall()
        assert len(drafts) == 2 and not db.execute("SELECT 1 FROM history LIMIT 1").fetchone()
        return records, drafts


def set_second_due(rub, second_due):
    """Only on the deserialized training copy, never on the source record."""
    assert 44 <= (date.fromisoformat(second_due) - date.today()).days <= 46
    version, = rub["payments"]["versions"]
    initial, pending = version["lines"]
    assert initial["due"] == "2026-12-15" and initial["amount"] == 4_000_000
    assert pending["id"] == "final-2" and pending["amount"] == 6_000_000
    assert not pending.get("due") and not pending.get("original") and not pending["changes"]
    assert pending["rule"]["events"] == ["acceptance"]
    del pending["rule"]
    pending.update(due=second_due, original=second_due)


def run(stage, second_due=None):
    if (not __debug__ or sys.platform != "win32" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only a disposable Windows Actions runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    proof = original / "staff/attachments/qa-proof.txt"
    root = base / ("DashboardInputDated" if second_due else "DashboardInput")
    work = root / "ProductData"
    src, dst = original / DB, work / DB
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == work
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == root / "BrowserProfile"
    assert all(p.resolve() == p for p in (src, proof, dst, root / "BrowserProfile"))
    assert proof.read_text(encoding="utf-8") == "Свидетельство № 001. Учебный набор"
    records, drafts = inspect(src)
    (first,) = records
    rub = json.loads(first[2])
    assert first[0] == RUB and not first[3] and rub["number"] == "00042" and rub["currency"] == "RUB"
    assert rub["amount"] == 100_000 and rub["paidAmount"] == 15_000
    payment, = next(json.loads(p)["operations"] for k, p, _ in drafts if k == LEDGER)
    assert payment["date"] == "2026-12-10" and payment["amount"] == 1_500_000
    assert payment["currency"] == "RUB" and payment["allocations"][0]["contractId"] == RUB
    if second_due:
        # A separate, dated copy exercises the enabled 30-day forecast. Keep
        # both amounts and the overdue first instalment exactly as transferred.
        set_second_due(rub, second_due)
        first = (*first[:2], json.dumps(rub), *first[3:])
    usd = deepcopy(rub)
    usd.update(number="00043", currency="USD", paidAmount=0, paymentActualDate="", paymentStatus="Ожидается")
    terms, = usd["payments"]["versions"]
    assert usd["payments"]["reconciled"] and terms["lines"][0]["due"] == "2026-12-15"
    assert [s["amount"] for s in terms["stages"]] == [4_000_000, 6_000_000]
    terms.update(currency="USD", basis="Договор № 00043")
    # Keep a deterministic order in the currency selector (records use updated_at DESC).
    stamp = "2025-12-01T00:00:00Z"
    assert stamp < first[5]
    second = (USD, "00043 · АО «Пример»", json.dumps(usd), 0, stamp, stamp)
    marker = root / "original.sha256"
    digest = sha256(src.read_bytes()).hexdigest()
    if stage == "prepare":
        root.mkdir(exist_ok=False)
        (root / "BrowserProfile").mkdir()
        dst.parent.mkdir(parents=True)
        marker.write_text(digest, encoding="ascii")
        with closing(readonly(src)) as source, closing(sqlite3.connect(dst)) as copy:
            source.backup(copy)
            with copy:
                if second_due:
                    changed = copy.execute("UPDATE records SET payload=? WHERE id=? AND archived=0 AND payload=?",
                                           (first[2], RUB, records[0][2]))
                    assert changed.rowcount == 1
                copy.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) "
                             "VALUES(?,?,?,?,?,?)", second)
    else:
        assert stage == "verify" and digest == marker.read_text(encoding="ascii")
    assert inspect(dst) == ([first, second], drafts), "Unexpected contract, history or payment changes"
    assert inspect(src) == (records, drafts) and sha256(src.read_bytes()).hexdigest() == digest
    print(f"PASS dashboard input {stage} second_due={second_due or 'unknown'} "
          "original DB SHA256, two exact contracts, ledger and parties intact")


if __name__ == "__main__":
    run(*sys.argv[1:])
