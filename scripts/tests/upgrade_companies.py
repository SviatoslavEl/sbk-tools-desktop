"""Verify the installed company editor against a private SQLite backup."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import sys


DIRECTORY = "company-directory-v1"
ADDRESS = "Учебная улица, дом 17"
CUSTOMER = "33333333-3333-4333-8333-333333333333"
PERFORMER = "22222222-2222-4222-8222-222222222222"


def read_only(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)


def snapshot(db):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    records = db.execute("SELECT * FROM records ORDER BY id").fetchall()
    drafts = db.execute("SELECT key,payload,updated_at FROM drafts WHERE key<>? ORDER BY key", (DIRECTORY,)).fetchall()
    directory = db.execute("SELECT payload,updated_at FROM drafts WHERE key=?", (DIRECTORY,)).fetchone()
    history = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    return records, drafts, directory, history


def verify(before, after, saved):
    records, drafts, (payload, stamp), history = before
    expected = json.loads(payload)
    customer, performer = expected["companies"]
    assert (customer["id"], customer["scope"], customer["name"]) == (CUSTOMER, "external", "АО «Пример»")
    assert (performer["id"], performer["scope"], performer["name"]) == (PERFORMER, "internal", "ООО «Демонстрация»")
    assert not customer["address"] and not performer["address"] and not customer["inn"]
    assert len(records) == 1 and any(row[0] == "payments-ledger-v1" for row in drafts)
    assert (records, drafts) == after[:2], "Contract, ledger or another draft changed"
    if not saved:
        assert after == before, "Unexpected write before explicit save"
        return
    (raw, updated), changes = after[2:]
    assert updated != stamp and len(changes) == len(history) + 1 and changes[:-1] == history
    key, action, previous, when = changes[-1]
    assert (key, action, when) == (f"company:{CUSTOMER}", "updated", updated)
    assert json.loads(previous) == customer, "Wrong prior version"
    actual = json.loads(raw)
    changed = next(c for c in actual["companies"] if c["id"] == CUSTOMER)
    assert changed["updatedAt"] and changed["updatedAt"] != customer["updatedAt"]
    expected["companies"][0] = dict(customer, address=ADDRESS, updatedAt=changed["updatedAt"])
    assert actual == expected, "Expected only the linked customer's address and timestamp to change"


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Dedicated Windows candidate required")
    if phase not in {"prepare", "cancelled", "saved", "viewer", "restart"}:
        raise ValueError(phase)
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    marker = original / "staff/attachments/qa-proof.txt"
    root = base / "CompaniesCheck"
    workspace, profile = root / "ProductData", root / "BrowserProfile"
    db = Path("contract-experience/data.sqlite3")
    source, target = original / db, workspace / db
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != workspace or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile or
            any(p.resolve() != p for p in (source, marker, target, profile)) or
            marker.read_bytes() != "Свидетельство № 001. Учебный набор".encode()):
        raise RuntimeError("Expected the upgrade fixture and a separate companies workspace")
    with closing(read_only(source)) as src:
        before = snapshot(src)
        contract = json.loads(src.execute("SELECT payload FROM records").fetchone()[0])
        assert (contract["customerCompanyId"], contract["performingLegalEntityId"]) == (CUSTOMER, PERFORMER)
        if phase == "prepare":
            root.mkdir(exist_ok=False)
            target.parent.mkdir(parents=True)
            profile.mkdir()
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
    with closing(read_only(target)) as dst:
        after = snapshot(dst)
    verify(before, after, phase in {"saved", "viewer", "restart"})
    checkpoint = root / "saved.json"
    if phase == "saved":
        with checkpoint.open("x", encoding="utf-8") as file:
            json.dump(after[2:], file)
    elif phase in {"viewer", "restart"}:
        assert json.dumps(after[2:]) == checkpoint.read_text(encoding="utf-8"), "Unexpected write after restart"
    print(f"PASS companies SQLite {phase}: both linked IDs, full directory, history, contract, ledger and integrity")


if __name__ == "__main__":
    main(sys.argv[1])
