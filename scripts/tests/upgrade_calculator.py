"""Use a private backup of the empty, upgraded calculator DB. Inspect every UI write."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid


TITLE = "Учебный расчёт 047"
PHASES = {"prepare", "draft", "created", "updated", "restart", "viewer", "closed"}


def snapshot(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        return [
            db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records ORDER BY id").fetchall(),
            db.execute("SELECT key,payload,updated_at FROM drafts ORDER BY key").fetchall(),
            db.execute("SELECT id,record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall(),
        ]


def verify(data, phase, root):
    records, drafts, history = data
    if phase == "prepare":
        assert data == [[], [], []], "Expected an empty calculator database"
        return
    if phase == "draft":
        assert not records and not history, "Autosave wrote a permanent record"
        (key, raw, stamp), = drafts
        assert key == "new" and stamp
        initial = json.loads(raw)
        assert initial["name"] == TITLE and initial["cost"] == 25000.4
        assert (initial["mode"], initial["targetType"], initial["targetValue"]) == ("margin-to-price", "margin", 20)
        assert initial["priceVatRate"] == 22 and initial["priceAmountType"] == "with-vat"
        assert [(e["name"], e["enabled"], e["type"], e["value"]) for e in initial["expenses"]] == [
            ("Банковская гарантия", True, "fixed", 45000), ("Логистика", True, "fixed", 30000)]
        return
    assert not drafts, "A stale draft survived saving"
    (key, title, raw, archived, created, updated), = records
    assert uuid.UUID(key).version == 4 and title == TITLE and not archived
    assert created and history[0][1:] == (key, "created", None, created)
    if phase == "created":
        assert created == updated and len(history) == 1
        old = json.loads((root / "draft.json").read_text(encoding="utf-8"))
        assert json.loads(raw) == json.loads(old[1][0][1]), "Saved record differs from the draft"
        return
    before = json.loads((root / "created.json").read_text(encoding="utf-8"))
    assert len(history) == 2 and list(history[0]) == before[2][0]
    original = before[0][0]
    assert key == original[0] and created == original[4] and updated != created
    assert history[1][1:] == (key, "updated", original[2], updated), "Incorrect historical snapshot"
    expected = dict(json.loads(original[2]), mode="price-to-margin", proposedPrice=183000.61)
    assert json.loads(raw) == expected, "Other values changed during the price edit"
    if phase != "updated":
        assert json.dumps(data) == (root / "updated.json").read_text(encoding="utf-8"), "Unexpected write after save"


def main(phase):
    if (sys.platform != "win32" or not __debug__ or phase not in PHASES or os.getenv("GITHUB_ACTIONS") != "true"
            or os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"
            or not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Dedicated Windows candidate required")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    marker = base / "ProductData/staff/attachments/qa-proof.txt"
    source = base / "ProductData/calculator/data.sqlite3"
    root = base / "CalculatorCheck"
    profile, workspace = root / "BrowserProfile", root / "ProductData"
    target = workspace / "calculator/data.sqlite3"
    binary = base / "App/SBK-Tools-Fast.exe"
    if (not binary.is_file() or any(p.resolve() != p for p in (binary, source, marker, target, profile))
            or Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != workspace
            or Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile
            or marker.read_bytes() != "Свидетельство № 001. Учебный набор".encode()):
        raise RuntimeError("Expected the upgraded synthetic fixture and a separate calculator profile")
    verify(snapshot(source), "prepare", root)
    if phase == "prepare":
        root.mkdir(exist_ok=False)
        profile.mkdir()
        target.parent.mkdir(parents=True)
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src, closing(sqlite3.connect(target)) as dst:
            src.backup(dst)
    # Debounced draft writes and the separate clear_draft operation are asynchronous.
    deadline = time.monotonic() + 4
    while True:
        data = snapshot(target)
        try:
            verify(data, phase, root)
            break
        except (AssertionError, ValueError):
            if phase not in {"draft", "created", "updated"} or time.monotonic() >= deadline:
                raise
            time.sleep(0.1)
    if phase in {"draft", "created", "updated"}:
        with (root / f"{phase}.json").open("x", encoding="utf-8") as file:
            json.dump(data, file)
    print(f"PASS calculator SQLite {phase}: integrity, records={len(data[0])}, drafts={len(data[1])}, history={len(data[2])}")


if __name__ == "__main__":
    main(sys.argv[1])
