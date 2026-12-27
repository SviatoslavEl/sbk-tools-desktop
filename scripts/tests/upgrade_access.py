"""Verify an installed backup round-trip in the disposable Windows upgrade job."""
from contextlib import closing
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import zipfile


MODULES = ("settings", "calculator", "scanner", "contract-experience", "staff",
           "procurement", "tender-calendar", "commercial-proposals")
PERSON = "00000000-0000-4000-8000-000000000075"
PROOF = "Свидетельство № 001. Учебный набор".encode()
LEGACY = "staff/attachments/qa-proof.txt"
LINK = f"attachments/staff/{PERSON}/qa-proof.txt"
AFTER = f"attachments/staff/{PERSON}/qa-after.txt"
EXTRA = b"QA private post-backup attachment"
NAME = re.compile(r"sbk-tools-all-\d{8}-\d{6}-[a-f0-9]{32}\.sbkbackup")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    assert path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1, path
    return path


def save(path, data):
    with path.open("x", encoding="utf-8") as file:
        json.dump(data, file, sort_keys=True)


def load(path):
    return json.loads(regular(path).read_bytes())


def inspect_db(db):
    db.execute("pragma trusted_schema=off")
    db.execute("pragma query_only=on")
    assert db.execute("pragma integrity_check").fetchall() == [("ok",)]
    assert db.execute("pragma user_version").fetchone() == (3,)
    rows = {}
    for table in ("records", "history", "drafts"):
        data = db.execute(f"select * from {table} order by rowid").fetchall()
        rows[table] = [len(data), digest(repr(data).encode())]
    return rows


def inventory(root):
    result = {}
    for module in MODULES:
        path = regular(root / module / "data.sqlite3")
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=6)) as db:
            result[module] = inspect_db(db)
            if module == "settings":
                raw = db.execute("select payload from drafts where key='qa-upgrade-marker'").fetchone()
                assert raw and json.loads(raw[0]) == {"size": 125}
    return result


def create_fixture(source, case, target, original):
    case.mkdir()
    (case / "BrowserProfile").mkdir()
    (case / "Temp").mkdir()
    for module in MODULES:
        path = regular(source / module / "data.sqlite3")
        assert not any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-journal"))
        folder = target / module
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as src, \
                closing(sqlite3.connect(folder / "data.sqlite3")) as dst:
            src.backup(dst)
    # Convert only the copy's legacy attachment link to a current, checked link.
    with closing(sqlite3.connect(regular(target / "staff/data.sqlite3"))) as db:
        raw = db.execute("select payload from records where id=? and archived=0", (PERSON,)).fetchone()
        card = json.loads(raw[0])
        assert card["grade"] == "Контроль 2" and card["fullName"] == "Учебная карточка обновления"
        doc, = card["documents"]
        assert doc["relativePath"] == LEGACY and doc["sha256"] == digest(PROOF)
        assert doc["sizeBytes"] == len(PROOF)
        doc["relativePath"] = LINK
        db.execute("update records set payload=? where id=?", (json.dumps(card, ensure_ascii=False), PERSON))
        db.commit()
    (target / LINK).parent.mkdir(parents=True)
    with (target / LINK).open("xb") as file:
        file.write(PROOF)
    save(case / "baseline.json", {"original": original, "rows": inventory(target)})


def add_changes(target):
    # No app is running. Use insert only, so an existing draft is never replaced.
    assert not (target / ".workspace-editor.json").exists()
    with (target / AFTER).open("xb") as file:
        file.write(EXTRA)
    for module in MODULES:
        payload = {"module": module, "qa": "after-backup"}
        if module == "staff":
            payload["document"] = dict(relativePath=AFTER, sizeBytes=len(EXTRA), sha256=digest(EXTRA))
        with closing(sqlite3.connect(regular(target / module / "data.sqlite3"))) as db:
            db.execute("insert into drafts(key,payload,updated_at) values(?,?,?)",
                       ("qa-access-roundtrip", json.dumps(payload), "2026-01-01T10:00:00Z"))
            db.commit()


def inspect_archive(path, target, rows, after):
    """Only parse known files in memory. Never extract paths from a manifest."""
    regular(path)
    assert NAME.fullmatch(path.name)
    receipt = regular(target / "logs" / f"backup-check-{digest(path.name.encode())}.json")
    raw = receipt.read_bytes()
    report = json.loads(raw)
    check = report["check"]
    sha = digest(path.read_bytes())
    assert report["fileName"] == path.name and report["sizeBytes"] == path.stat().st_size
    assert check["sha256"] == sha and check["missingLinks"] == 0
    docs = {LINK: PROOF, **({AFTER: EXTRA} if after else {})}
    expected = {f"{m}/data.sqlite3" for m in MODULES} | set(docs)
    with zipfile.ZipFile(path) as archive:
        assert len(archive.namelist()) == len(expected) + 1
        assert set(archive.namelist()) == expected | {"manifest.json"}
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["product"] == "sbk-tools-desktop" and manifest["backupFormatVersion"] == 2
        assert manifest["schemaVersion"] == 3 and sorted(manifest["modules"]) == sorted(MODULES)
        assert check["modules"] == manifest["modules"] and check["createdAt"] == manifest["createdAt"]
        assert datetime.fromisoformat(report["checkedAt"]) >= datetime.fromisoformat(manifest["createdAt"])
        assert set(manifest["files"]) == expected and check["attachments"] == len(docs)
        assert check["files"] == len(expected)
        assert check["unpackedBytes"] == sum(meta["sizeBytes"] for meta in manifest["files"].values())
        for name, metadata in manifest["files"].items():
            data = archive.read(name)
            assert digest(data) == metadata["sha256"] and len(data) == metadata["sizeBytes"]
            if name in docs:
                assert data == docs[name]
            else:
                module = name.split("/")[0]
                with closing(sqlite3.connect(":memory:")) as db:
                    db.deserialize(data)
                    assert inspect_db(db) == rows[module], module
                    assert check["records"][module] == rows[module]["records"][0]
    return {"name": path.name, "hash": sha, "receipt": digest(raw), "checked": report["checkedAt"]}


def verify(base, stage):
    source, case = base / "ProductData", base / "AccessCheck"
    target = case / "ProductData"
    assert source.resolve(strict=True) == source and target.resolve() == target
    assert regular(source / LEGACY).read_bytes() == PROOF
    original = {m: digest(regular(source / m / "data.sqlite3").read_bytes()) for m in MODULES}
    if stage == "prepare":
        create_fixture(source, case, target, original)
    baseline = load(case / "baseline.json")
    assert baseline["original"] == original, "Original upgrade database changed"
    assert regular(target / LINK).read_bytes() == PROOF
    after = stage == "ready"
    restored = stage in ("restored", "restart")
    expected = load(case / "changed.json") if after else baseline["rows"]
    assert inventory(target) == expected, f"Live database contents differ at {stage}"
    assert not (target / AFTER).exists() if not after else regular(target / AFTER).read_bytes() == EXTRA
    if stage == "prepare":
        return
    backups = target / "backups"
    assert backups.resolve(strict=True) == backups
    paths = sorted(backups.glob("*.sbkbackup*"))
    assert len(paths) == (2 if restored else 1) and all(NAME.fullmatch(p.name) for p in paths)
    log = regular(target / "logs/backup-restore.log").read_text(encoding="utf-8")
    assert log.count("backup completed") == len(paths) and log.count("restore completed") == int(restored)
    if stage == "created":
        save(case / "manual.json", inspect_archive(paths[0], target, expected, False))
        return
    initial = load(case / "manual.json")
    manual = backups / initial["name"]
    assert manual in paths
    verified = inspect_archive(manual, target, baseline["rows"], False)
    assert verified["hash"] == initial["hash"]
    if stage == "verified":
        assert datetime.fromisoformat(verified["checked"]) > datetime.fromisoformat(initial["checked"])
        save(case / "verified.json", verified)
        return
    assert verified == load(case / "verified.json"), "Viewer or recovery rewrote the manual receipt"
    assert load(backups / "pinned.json") == [manual.name]
    if stage == "change":
        add_changes(target)
        changed = inventory(target)
        for module in MODULES:
            assert changed[module]["drafts"][0] == expected[module]["drafts"][0] + 1
        save(case / "changed.json", changed)
    if restored:
        safety, = [p for p in paths if p != manual]
        assert f"restore completed; safety backup: {safety.name}" in log
        evidence = inspect_archive(safety, target, load(case / "changed.json"), True)
        if stage == "restored":
            save(case / "safety.json", evidence)
        assert evidence == load(case / "safety.json")
        assert not any((p / ".sbk-restore-pending").exists() for p in (target, backups))


def main():
    if not __debug__ or sys.platform != "win32" or os.getenv("GITHUB_ACTIONS") != "true" or \
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted":
        raise RuntimeError("Only a disposable hosted Windows upgrade job is permitted")
    stage, revision = sys.argv[1:]
    assert stage in ("prepare", "created", "verified", "viewer", "change", "ready", "restored", "restart")
    assert re.fullmatch("[a-f0-9]{40}", revision) and os.environ["CANDIDATE_COMMIT"] == revision
    temp = Path(os.environ["RUNNER_TEMP"])
    assert re.fullmatch(r"[a-zA-Z]:", temp.drive) and temp.resolve(strict=True) == temp
    base = temp / "qa-upgrade"
    assert base.resolve(strict=True) == base
    for var, leaf in (("SBK_TOOLS_WORKSPACE", "ProductData"), ("WEBVIEW2_USER_DATA_FOLDER", "BrowserProfile")):
        path = Path(os.environ[var])
        assert path == base / "AccessCheck" / leaf and path.resolve() == path
    verify(base, stage)
    print("PASS access", stage, "8 databases, history, drafts, synthetic proof and original hashes")


if __name__ == "__main__":
    main()
