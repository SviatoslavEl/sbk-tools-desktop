"""Independent checks for the installed staff editor, on disposable CI copies only."""

from contextlib import closing
from copy import deepcopy
import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import sqlite3
import sys

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
IMAGE = "Проверка 2.1.PnG"


def regular(path):
    assert path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1
    return path


def verify_files(root, card, doc):
    data = regular(root.parent / IMAGE).read_bytes()
    assert data == PNG
    assert doc["fileName"] == IMAGE and doc["sizeBytes"] == len(data)
    assert doc["sha256"] == hashlib.sha256(data).hexdigest() and doc["mimeType"] == "image/png"
    assert doc["disclosureBlocked"] is True and not doc.get("verifiedOn") and not doc.get("verificationSource")
    stored = Path(doc["relativePath"])
    expected = Path("attachments", "staff", card)
    assert stored.parent == expected and stored.name.endswith("-" + IMAGE)
    assert regular(root / stored).read_bytes() == data
    assert [p for p in (root / "attachments" / "staff").rglob("*") if p.is_file()] == [root / stored]


def check_payload(case, root, card, old, updated):
    expected = deepcopy(old)
    if case == "Recovery":
        expected["grade"] = "Контроль 3"
    else:
        doc, = updated["documents"]
        verify_files(root, card, doc)
        changes = ("relativePath", "fileName", "sizeBytes", "sha256", "mimeType",
                   "verifiedOn", "verificationSource", "disclosureBlocked")
        for key in changes:
            if key in doc:
                expected["documents"][0][key] = doc[key]
    assert updated == expected, "Unexpected concurrent changes in staff payload"


def check_date_payload(root, card, original, attached, updated):
    check_payload("Upload", root, card, original, attached)
    expected = deepcopy(attached)
    assert expected["documents"][0]["expiresDate"] == "2029-01-01"
    expected["documents"][0]["expiresDate"] = ""
    assert updated == expected, "Clearing expiry must not affect any other staff or attachment field"


def run(case, stage):
    if (sys.platform != "win32" or not __debug__ or os.getenv("RUNNER_OS") != "Windows" or
            os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only a disposable Windows job may use this test")
    assert case in ("Recovery", "Upload")
    assert stage in ("prepare", "paused", "viewer", "regained", "saved", "restart", "dateSaved", "dateRestart")
    tool = runpy.run_path(str(Path(__file__).with_name("upgrade_staff_copy.py")))
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    job = temp / "qa-upgrade"
    box = job / "StaffInput" / case
    root = box / "ProductData"
    source, target = job / "ProductData" / "staff", root / "staff"
    assert box.resolve() == box and source.resolve(strict=True) == source
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == root
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == box / "BrowserProfile"
    proof, card, database = tool["ATTACHMENT"], tool["CARD"], tool["DB"]
    regular(source / database)
    regular(source / proof)
    with closing(tool["read_db"](source)) as src:
        person, history = tool["check_source"](source, src)
        if stage == "prepare":
            assert not box.exists()
            target.mkdir(parents=True, exist_ok=False)
            (target / proof).parent.mkdir()
            (target / proof).write_bytes(tool["PROOF"])
            with closing(sqlite3.connect(target / database)) as db:
                src.backup(db)
            if case == "Upload":
                (box / IMAGE).write_bytes(PNG)
                (box / "Пустой тест.png").touch(exist_ok=False)
        regular(target / database)
        assert regular(target / proof).read_bytes() == tool["PROOF"]
        with closing(tool["read_db"](target)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            rows = tool["records"](db)
            assert set(rows) == {card}
            snapshots = tool["history"](db, card)
            assert not any(p.is_file() for p in (root / "attachment-staging" / "staff").rglob("*"))
            if stage in ("dateSaved", "dateRestart"):
                assert case == "Upload"
                title, updated, archived = rows[card]
                assert title == tool["TITLE"] and not archived
                assert snapshots[:-2] == history and [row[1] for row in snapshots[-2:]] == ["updated", "updated"]
                assert json.loads(snapshots[-2][2]) == person
                attached = json.loads(snapshots[-1][2])
                check_date_payload(root, card, person, attached, updated)
                print("PASS staff Upload", stage, "two updates, both snapshots, only expiry changed, PNG and legacy intact")
            elif stage in ("saved", "restart"):
                title, updated, archived = rows[card]
                assert title == tool["TITLE"] and not archived
                assert snapshots[:-1] == history and snapshots[-1][1] == "updated"
                assert json.loads(snapshots[-1][2]) == person
                check_payload(case, root, card, person, updated)
                print("PASS staff", case, stage, "one update, matching payload, history and attachment bytes")
            else:
                assert rows == tool["records"](src) and snapshots == history
                print("PASS staff", case, stage, "no write, intact grade, history and attachment bytes")


if __name__ == "__main__":
    run(*sys.argv[1:])
