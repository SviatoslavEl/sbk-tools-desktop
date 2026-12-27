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
PHASES = {"prepare", "draft", "created", "updated", "restart", "viewer", "closed", "diagnose"}
EXCHANGE_PHASES = {"copy", "cancel", "export", "invalid", "imported", "roundtrip", "exit"}
IMPORTED = "Учебный расчёт 048"
SUBFOLDER = Path("Пример обмена расчётами", "Проверка длинного пути с пробелами", "Стоимость и налоги")
FIRST, INVALID, CHANGED, FINAL = ("Исходный.sbkcalc.json", "Неверная ставка.sbkcalc.json",
                                  "Другая цена.sbkcalc.json", "Повторный экспорт.sbkcalc.json")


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


def diagnose_save(data, root):
    """Separate an uncommitted Enter from a missing UI status. Never print field values."""
    records, drafts, history = data
    phase = "unknown"
    if not records and not history:
        phase = "no_record"
    elif len(records) == 1 and len(history) in (1, 2):
        candidate = "created" if len(history) == 1 else "updated"
        try:
            # Compare committed rows independently of a possibly uncleared draft.
            verify([records, [], history], candidate, root)
            phase = candidate
        except (AssertionError, KeyError, ValueError, OSError):
            phase = "mismatch"
    print(f"OBS calculator SQLite save: committed={phase}, records={len(records)}, "
          f"drafts={len(drafts)}, history={len(history)}")


def check_result(doc, expected):
    # Validate the recalculated amounts independently, even when the file imported
    # with a modified price still contains the original cached result.
    assert doc["version"] == 2 and doc["data"] == expected
    result = doc["result"]
    assert result["valid"] is True and not result["issues"]
    values = tuple(result[k] for k in ("priceGross", "priceNet", "outputVat", "fullCosts", "profit"))
    assert values == {
        183000.61: (183000.61, 150000.50, 33000.11, 100000.40, 50000.10),
        244000.61: (244000.61, 200000.50, 44000.11, 100000.40, 100000.10),
    }[expected["proposedPrice"]]
    assert abs(result["margin"] - 100 * values[4] / values[1]) < 1e-8


def check_exchange(phase, role, root, target):
    frozen = root / "ProductData/calculator/data.sqlite3"
    sandbox = root / "Exchange" / role
    folder = sandbox / SUBFOLDER
    if any(p.resolve() != p for p in (frozen, folder)):
        raise RuntimeError("Unexpected calculation directory")
    before = snapshot(frozen)
    verify(before, "closed", root)
    if phase == "copy":
        sandbox.mkdir(parents=True, exist_ok=False)
        folder.mkdir(parents=True)
        (sandbox / "BrowserProfile").mkdir()
        target.parent.mkdir(parents=True)
        with closing(sqlite3.connect(frozen.as_uri() + "?mode=ro", uri=True)) as src, closing(sqlite3.connect(target)) as dst:
            src.backup(dst)
    after = snapshot(target)
    original = json.loads(before[0][0][2])
    # The migration adds the optional percentage base to older expense rows.
    for row in original["expenses"]:
        row.setdefault("customBase", 0)
    revised = dict(original, name=IMPORTED, proposedPrice=244000.61)
    if role == "editor" and phase in {"imported", "roundtrip", "exit"}:
        assert after[0] == before[0] and after[2] == before[2], "Import modified the saved calculation or history"
        (key, payload, stamp), = after[1]
        assert key == "new" and stamp and json.loads(payload) == revised, "Imported draft mismatch"
    else:
        assert after == before, "Unexpected write during read-only operation"
    files = {f.name for f in folder.iterdir()}
    if phase in {"copy", "cancel"}:
        assert not files, "Cancellation created a file"
    else:
        expected = {FIRST} if phase == "export" else {FIRST, INVALID, CHANGED}
        if phase in {"roundtrip", "exit"}:
            expected.add(FINAL)
        assert files == expected, "Unexpected file list in isolated exchange folder"
        for name in expected:
            path = folder / name
            assert path.resolve(strict=True) == path and path.is_file() and 0 < path.stat().st_size < 1_000_000
        initial = json.loads((folder / FIRST).read_text(encoding="utf-8-sig"))
        check_result(initial, original)
        for name, payload in ((INVALID, dict(original, priceVatRate=31)), (CHANGED, revised)):
            doc = dict(initial, data=payload)
            if phase == "export":
                with (folder / name).open("x", encoding="utf-8") as file:
                    json.dump(doc, file, ensure_ascii=False)
            else:
                assert json.loads((folder / name).read_text(encoding="utf-8")) == doc, "Test input changed"
        if FINAL in expected:
            check_result(json.loads((folder / FINAL).read_text(encoding="utf-8-sig")), revised)
    print(f"PASS calculator exchange {role} {phase}: files={len(list(folder.iterdir()))}, "
          f"drafts={len(after[1])}, unchanged record, history and integrity")


def main(phase, role=None):
    valid_phase = phase in PHASES if role is None else role in {"editor", "viewer"} and phase in EXCHANGE_PHASES
    if (sys.platform != "win32" or not __debug__ or not valid_phase or os.getenv("GITHUB_ACTIONS") != "true"
            or os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"
            or not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Dedicated Windows candidate required")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    marker = base / "ProductData/staff/attachments/qa-proof.txt"
    source = base / "ProductData/calculator/data.sqlite3"
    root = base / "CalculatorCheck"
    sandbox = root / "Exchange" / role if role else root
    profile, workspace = sandbox / "BrowserProfile", sandbox / "ProductData"
    target = workspace / "calculator/data.sqlite3"
    binary = base / "App/SBK-Tools-Fast.exe"
    if (not binary.is_file() or any(p.resolve() != p for p in (binary, source, marker, target, profile))
            or Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != workspace
            or Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile
            or marker.read_bytes() != "Свидетельство № 001. Учебный набор".encode()):
        raise RuntimeError("Expected the upgraded synthetic fixture and a separate calculator profile")
    verify(snapshot(source), "prepare", root)
    if role:
        return check_exchange(phase, role, root, target)
    if phase == "diagnose":
        return diagnose_save(snapshot(target), root)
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
    main(*sys.argv[1:])
