"""Create and verify an independent personnel DB for the installed Windows upgrade tests."""
from contextlib import closing
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys


CARD = "00000000-0000-4000-8000-000000000075"
ARCHIVE = "00000000-0000-4000-8000-000000000099"
TITLE = "Учебная карточка обновления"
PROOF = "Свидетельство № 001. Учебный набор".encode()
ATTACHMENT = Path("attachments", "qa-proof.txt")
DB = "data.sqlite3"


def read_db(folder):
    return sqlite3.connect((folder / DB).as_uri() + "?mode=ro", uri=True)


def history(db, record):
    return db.execute(
        "SELECT id, action, snapshot, created_at FROM history WHERE record_id=? ORDER BY id", (record,)
    ).fetchall()


def records(db):
    return {key: (title, json.loads(payload), flag) for key, title, payload, flag in
            db.execute("SELECT id, title, payload, archived FROM records")}


def extra_rows(template):
    # Both eligible people match the same position. Their IDs determine the reserve order.
    result = {}
    for i, letter in enumerate(("А", "Б"), 1):
        person = deepcopy(template)
        person.update(fullName=f"Учебный аналитик {letter}", documents=[], disclosureAllowed=True,
                      startDate="2020-01-01", availableFrom="2020-01-01", availableTo="2099-12-31")
        person["organizationalAssignments"][0].update(id=f"job-{i}", startDate="2020-01-01")
        result[f"00000000-0000-4000-8000-00000000001{i}"] = person
    target = deepcopy(template)
    target["organizationalAssignments"][0].update(id="job-long", department="Аттестация")
    target.update(fullName="Проверка архива QA", documents=[
        dict(id=f"document-{i}", type="Сертификат", category="certificate", name=f"Документ QA {i:03}",
             seriesNumber=f"QA-{i:03}", issuer="Демо", issuedDate="2022-01-01",
             unlimited=False, expiresDate="2099-01-01", comment="") for i in range(1, 62)
    ])
    result[ARCHIVE] = target
    return result


def check_source(folder, db):
    assert (folder / ATTACHMENT).read_bytes() == PROOF
    original = records(db)
    assert set(original) == {CARD}
    name, person, flag = original[CARD]
    assert name == person["fullName"] == TITLE and not flag
    assert person["grade"] == "Контроль 2"
    assert person["documents"][0]["sha256"] == hashlib.sha256(PROOF).hexdigest()
    changes = history(db, CARD)
    assert len(changes) >= 2 and changes[-1][1] == "updated"
    assert json.loads(changes[-1][2])["grade"] == "Контроль 1"
    return person, changes


def prepare(source, target):
    # No live SQLite or WebView profile directories are copied. Only the single
    # seeded registry is read via SQLite backup after the upgrade app has exited.
    with closing(read_db(source)) as src:
        person, _ = check_source(source, src)
        target.mkdir(parents=True, exist_ok=False)
        (target / ATTACHMENT).parent.mkdir()
        (target / ATTACHMENT).write_bytes(PROOF)
        with closing(sqlite3.connect(target / DB)) as dest:
            src.backup(dest)
            with dest:
                for key, row in extra_rows(person).items():
                    dest.execute(
                        "INSERT INTO records (id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                        (key, row["fullName"], json.dumps(row, ensure_ascii=False),
                         "2026-01-02T10:00:00Z", "2026-01-02T10:00:00Z"))
            assert len(records(dest)) == 4 and not history(dest, ARCHIVE)
    print("PASS staff extra separate SQLite copy, 4 employees and 62 certificates")


def verify(source, target, restored=False):
    with closing(read_db(source)) as src, closing(read_db(target)) as dst:
        person, before = check_source(source, src)
        assert dst.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert (target / ATTACHMENT).read_bytes() == PROOF
        rows = records(dst)
        assert len(rows) == 4
        after = history(dst, CARD)
        assert after[:-1] == before and after[-1][1] == "version-restored"
        assert json.loads(after[-1][2]) == person
        assert rows[CARD] == (TITLE, json.loads(before[-1][2]), 0)
        print("PASS staff extra restore: exact prior payload, original snapshots retained, one new snapshot")
        changes = history(dst, ARCHIVE)
        assert [c[1] for c in changes] == (["archived", "restored"] if restored else ["archived"])
        for key, row in extra_rows(person).items():
            assert rows[key] == (row["fullName"], row, int(key == ARCHIVE and not restored))
            if key != ARCHIVE:
                assert not history(dst, key)
        print("PASS archive: archived once, restored once, 4 intact cards" if restored else
              "PASS staff extra archive: exactly one archive event and 3 other active records")
        print("PASS staff extra source and copied attachment intact, synthetic DB integrity ok")


def main(action):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only the isolated Windows job can use the installed test fixture")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    isolated = root / "StaffCheck"
    source = root / "ProductData" / "staff"
    target = isolated / "ProductData" / "staff"
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != target.parent or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != isolated / "BrowserProfile" or
            any(p.resolve() != p for f in (source, target) for p in (f / DB, f / ATTACHMENT))):
        raise RuntimeError("Unexpected personnel test path")
    if action == "prepare":
        if isolated.exists():
            raise FileExistsError("A fresh personnel test folder is required")
        prepare(source, target)
    elif action in ("verify", "restored"):
        verify(source, target, restored=action == "restored")
    else:
        raise ValueError("Unexpected test phase")


if __name__ == "__main__":
    main(sys.argv[1])
