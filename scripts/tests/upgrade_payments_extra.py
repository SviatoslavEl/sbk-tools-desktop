"""Legacy contracts without a currency. Private, disposable Windows runner only."""
from contextlib import closing
from copy import deepcopy
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import sys

KEY = "11111111-1111-4111-8111-111111111111"
MODULE = Path("contract-experience/data.sqlite3")
LEDGER = "payments-ledger-v1"
PARTIES = "company-directory-v1"
LONG = "СБК/ДОГ/" + "00123456789" * 7
# Different amounts and update order prevent a spurious pass without sorting.
SAMPLE = (
    ("01001", 100_000, 15_000),
    ("01002", 400_000, 20_000),
    (LONG, 1_000_000, 127_450.75),
    ("01004", 200_000, 41_000),
    ("01005", 300_000, 428.16),
    ("01006", 120_000, 94.53),
    ("01007", 900_000, 1),
)


def readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=4)


def inspect(path):
    with closing(readonly(path)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        rows = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records ORDER BY id").fetchall()
        drafts = dict(db.execute("SELECT key,payload FROM drafts WHERE key IN (?,?)", (LEDGER, PARTIES)))
        assert len(drafts) == 2 and not db.execute("SELECT 1 FROM history LIMIT 1").fetchone()
        return rows, drafts


def dataset(original):
    rows, drafts = original
    (first,) = rows
    initial = json.loads(first[2])
    assert first[0] == KEY and not first[3] and initial["number"] == "00042"
    assert (initial["currency"], initial["amount"], initial["paidAmount"]) == ("RUB", 100_000, 15_000)
    assert initial["customer"] == "АО «Пример»" and initial["performingLegalEntity"] == "ООО «Демонстрация»"
    (op,) = json.loads(drafts[LEDGER])["operations"]
    assert op["amount"] == 1_500_000 and op["allocations"][0]["contractId"] == KEY
    result = []
    for i, (number, amount, paid) in enumerate(SAMPLE):
        p = deepcopy(initial)
        p.pop("payments")
        p.update(number=number, currency="", amount=amount, paidAmount=paid,
                 paymentPlannedDate="", paymentActualDate="", paymentStatus="Частично оплачено",
                 responsible="Аналитик" if i < 5 else "Бухгалтер")
        key = KEY if i == 0 else f"22222222-eeee-4444-8888-22222222220{i}"
        stamp = f"2026-12-0{i+1}T00:00:00Z"
        result.append((key, f"{number} · АО «Пример»", json.dumps(p), 0, stamp, stamp))
    empty = dict(revision=0, operations=[], audit=[], timeZone="Europe/Moscow")
    return result, {**drafts, LEDGER: json.dumps(empty)}


def prepare(src, dst, sample):
    rows, drafts = sample
    dst.parent.mkdir(parents=True, exist_ok=False)
    with closing(readonly(src)) as source, closing(sqlite3.connect(dst)) as db:
        source.backup(db)
        with db:
            assert db.execute("UPDATE records SET title=?,payload=?,archived=?,created_at=?,updated_at=? WHERE id=?",
                              (*rows[0][1:], KEY)).rowcount == 1
            db.executemany("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?,?,?,?,?,?)",
                           rows[1:])
            assert db.execute("UPDATE drafts SET payload=? WHERE key=?", (drafts[LEDGER], LEDGER)).rowcount == 1


def main(stage):
    if (not __debug__ or sys.platform != "win32" or os.environ.get("GITHUB_ACTIONS") != "true" or
            os.environ.get("RUNNER_OS") != "Windows" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only a disposable Windows Actions runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    proof = original / "staff/attachments/qa-proof.txt"
    root = base / "PaymentExtra"
    work = root / "ProductData"
    profile = root / "BrowserProfile"
    src, dst = original / MODULE, work / MODULE
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == work
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == profile
    assert all(p.resolve() == p for p in (src, proof, dst, profile))
    assert proof.read_text(encoding="utf-8") == "Свидетельство № 001. Учебный набор"
    original_state = inspect(src)
    digest = sha256(src.read_bytes()).digest()
    marker = root / "original.sha256"
    sample = dataset(original_state)
    if stage == "prepare":
        root.mkdir(exist_ok=False)
        profile.mkdir()
        marker.write_bytes(digest)
        prepare(src, dst, sample)
    else:
        assert stage == "verify" and digest == marker.read_bytes()
    assert inspect(dst) == sample, "Payment records, journal, directory or history changed"
    assert inspect(src) == original_state and sha256(src.read_bytes()).digest() == digest
    print(f"PASS payment extra SQLite {stage}: 7 unchanged legacy contracts, no currency, no journal or history writes")


if __name__ == "__main__":
    main(sys.argv[1])
