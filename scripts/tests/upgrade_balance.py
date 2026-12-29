"""One transferred draft, one real receipt. Only the hosted upgrade fixture may be copied."""
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

KEY = "11111111-1111-4111-8111-111111111111"
MODULE = Path("contract-experience/data.sqlite3")
LEDGER = "payments-ledger-v1"
PARTIES = "company-directory-v1"
CUTOFF = "2026-11-30"
RECEIPT = "2026-12-05"


def readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=4)


def inspect(path):
    with closing(readonly(path)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        row, = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records")
        drafts = dict(db.execute("SELECT key,payload FROM drafts WHERE key IN (?,?)", (LEDGER, PARTIES)))
        assert len(drafts) == 2 and not db.execute("SELECT 1 FROM history LIMIT 1").fetchone()
        return row, drafts


def dataset(original):
    row, drafts = original
    card = json.loads(row[2])
    op, = json.loads(drafts[LEDGER])["operations"]
    assert row[0] == KEY and not row[3] and card["number"] == "00042"
    assert (card["currency"], card["amount"], card["paidAmount"]) == ("RUB", 100_000, 15_000)
    assert card["customer"] == "АО «Пример»" and card["performingLegalEntity"] == "ООО «Демонстрация»"
    assert op["amount"] == 1_500_000 and op["date"] == "2026-12-10" and op["allocations"][0]["contractId"] == KEY
    assert (op["currency"], op["payer"], op["recipient"]) == ("RUB", card["customerCompanyId"], card["performingLegalEntityId"])
    # Match the single-stage draft suggested on transfer. The legacy subtotal
    # is in kopecks, the compatibility field on the card is in whole rubles.
    assert card["date"] == "2026-11-20"
    stage = dict(id="whole-" + KEY, name="Весь договор", amount=10_000_000, progress=[],
                 manager=card["responsible"], start=card["startDate"], end=card["endDate"])
    line = dict(id="balance-" + KEY, kind="Расчёт", amount=stage["amount"],
                parts=[dict(stageId=stage["id"], amount=stage["amount"])], changes=[])
    terms = dict(id="original-" + KEY, basis="Карточка договора № 00042", date=card["date"],
                 currency="RUB", amount=stage["amount"], approved=False, stages=[stage], lines=[line])
    old = dict(source="Реестр опыта", asOf=CUTOFF, paidAmount=5_000_000, paymentStatus="Частично оплачено",
               actsStatus="Не подготовлены", paymentActualDate="", paymentPlannedDate="")
    plan = dict(legacy=old, versions=[terms], documents=[], reconciled=True, reconciledAt=CUTOFF)
    card.update(payments=plan, paidAmount=60_000, paymentActualDate=RECEIPT, paymentPlannedDate="",
                paymentStatus=old["paymentStatus"], actsStatus=old["actsStatus"])
    movement = dict(id="qa-balance-payment", number="00512", date=RECEIPT, amount=1_000_000, currency="RUB",
                    payer=op["payer"], recipient=op["recipient"], confirmation="QA 00512", source="Учебная выписка",
                    allocations=[dict(id="qa-share", contractId=KEY, amount=1_000_000)])
    ledger = dict(revision=1, operations=[movement], audit=[], timeZone="Europe/Moscow")
    return (*row[:2], json.dumps(card), *row[3:]), {**drafts, LEDGER: json.dumps(ledger)}


def prepare(src, dst, sample):
    row, drafts = sample
    dst.parent.mkdir(parents=True, exist_ok=False)
    with closing(readonly(src)) as origin, closing(sqlite3.connect(dst)) as db:
        origin.backup(db)
        with db:
            assert db.execute("UPDATE records SET payload=? WHERE id=?", (row[2], KEY)).rowcount == 1
            assert db.execute("UPDATE drafts SET payload=? WHERE key=?", (drafts[LEDGER], LEDGER)).rowcount == 1


def main(stage):
    if (not __debug__ or sys.platform != "win32" or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only a disposable Windows candidate runner is allowed")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    proof = base / "ProductData/staff/attachments/qa-proof.txt"
    src = base / "ProductData" / MODULE
    root = base / "BalanceCheck"
    work, profile = root / "ProductData", root / "BrowserProfile"
    dst = work / MODULE
    marker = root / "original.sha256"
    binary = base / "App/SBK-Tools-Fast.exe"
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == work
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == profile
    assert all(p.resolve() == p for p in (src, proof, dst, profile, marker, binary)) and binary.is_file()
    assert proof.read_text(encoding="utf-8") == "Свидетельство № 001. Учебный набор"
    original = inspect(src)
    digest = sha256(src.read_bytes()).digest()
    sample = dataset(original)
    if stage == "prepare":
        root.mkdir(exist_ok=False)
        profile.mkdir()
        marker.write_bytes(digest)
        prepare(src, dst, sample)
    else:
        assert stage == "verify" and digest == marker.read_bytes()
    assert inspect(dst) == sample, "Balance card, journal, directory or history changed"
    assert inspect(src) == original and sha256(src.read_bytes()).digest() == digest
    print(f"PASS balance SQLite {stage}: draft 100000 RUB, opening 50000, one receipt 10000, source intact")


if __name__ == "__main__":
    main(sys.argv[1])
