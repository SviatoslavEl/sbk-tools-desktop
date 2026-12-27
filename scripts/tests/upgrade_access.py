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
import time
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


def inspect_db(db, separate_policy=False):
    db.execute("pragma trusted_schema=off")
    db.execute("pragma query_only=on")
    assert db.execute("pragma integrity_check").fetchall() == [("ok",)]
    assert db.execute("pragma user_version").fetchone() == (3,)
    rows = {}
    for table in ("records", "history", "drafts"):
        # The scheduled run and its status legitimately modify exactly this
        # draft. The mirror scenario validates its full payload separately.
        where = " where key != 'backup-policy-v1'" if separate_policy and table == "drafts" else ""
        data = db.execute(f"select * from {table}{where} order by rowid").fetchall()
        rows[table] = [len(data), digest(repr(data).encode())]
    return rows


def inventory(root, protected=False):
    result = {}
    for module in MODULES:
        path = regular(root / module / "data.sqlite3")
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=6)) as db:
            result[module] = inspect_db(db, protected and module == "settings")
            if module == "settings":
                raw = db.execute("select payload from drafts where key='qa-upgrade-marker'").fetchone()
                assert raw and json.loads(raw[0]) == {"size": 125}
    return result


def create_fixture(source, case, target, original, protected=False):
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
    if protected:
        # Seed a 6-hour schedule in its retry cooldown on the closed copy only.
        # Enabling protection in Settings resets this timer and runs the actual
        # scheduler. It must not publish a plaintext backup on the first launch.
        policy = dict(version=1, backupHours=6, retentionCount=10, retentionDays=180,
                      lastAttemptAt=int(time.time() * 1000), lastSuccessAt=0,
                      lastError="", lastBackupPath="")
        with closing(sqlite3.connect(regular(target / "settings/data.sqlite3"))) as db:
            db.execute("insert into drafts(key,payload,updated_at) values(?,?,?)",
                       ("backup-policy-v1", json.dumps(policy), "2026-01-01T10:00:00Z"))
            db.commit()
    save(case / "baseline.json", {"original": original, "rows": inventory(target, protected)})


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


def mirror_receipt(path, target, rows, attachments):
    # Decryption stays in the installed app. Compare the encrypted container
    # to the app's deep verification and check actual data again after restore.
    blob = regular(path).read_bytes()
    assert blob.startswith(b"SBKENC02") and not zipfile.is_zipfile(path)
    assert PROOF not in blob and EXTRA not in blob
    raw = regular(target / "logs" / f"backup-check-{digest(path.name.encode())}.json").read_bytes()
    report = json.loads(raw)
    check = report["check"]
    assert report["fileName"] == path.name and report["sizeBytes"] == len(blob)
    assert check["sha256"] == digest(blob) and check["missingLinks"] == 0
    assert check["attachments"] == attachments and check["files"] == len(MODULES) + attachments
    assert sorted(check["modules"]) == sorted(MODULES)
    assert all(check["records"][m] == rows[m]["records"][0] for m in MODULES)
    return dict(name=path.name, hash=digest(blob), receipt=digest(raw), checked=report["checkedAt"])


def check_mirror(case, target, paths, baseline, log, stage, restored):
    mirror = case.parent / "Mirror"
    assert mirror.resolve(strict=True) == mirror
    copy, = mirror.iterdir()
    assert all(p.suffix == ".enc" and NAME.fullmatch(p.stem) for p in paths)
    original = target / "backups" / copy.name
    assert original in paths and regular(copy).read_bytes() == regular(original).read_bytes()
    auto = mirror_receipt(original, target, baseline["rows"], 1)
    # The scheduler publishes the file before it commits lastSuccessAt. Wait
    # only for this status, never submit a second job or rewrite the policy.
    deadline = time.monotonic() + 15
    database = regular(target / "settings/data.sqlite3").as_uri() + "?mode=ro"
    while True:
        with closing(sqlite3.connect(database, uri=True)) as db:
            row, = db.execute("select payload from drafts where key='backup-policy-v1'").fetchall()
            policy = json.loads(row[0])
        if stage != "created" or policy.get("lastSuccessAt") or policy.get("lastError"):
            break
        if time.monotonic() >= deadline:
            raise TimeoutError("No success status for the automatic mirror")
        time.sleep(0.15)
    # Session passwords and the mirror path must never be in the shared policy.
    assert set(policy) == {"version", "protection", "backupHours", "retentionCount", "retentionDays",
                           "lastAttemptAt", "lastSuccessAt", "lastError", "lastBackupPath"}
    assert policy["version"] == 2 and policy["protection"] == "session-password"
    assert policy["backupHours"] == 6 and policy["retentionCount"] == 10 and policy["retentionDays"] == 180
    assert not policy["lastError"]
    if restored:
        # The scheduled snapshot predates the success status for that same run.
        assert policy["lastAttemptAt"] > 0 and not policy["lastSuccessAt"] and not policy["lastBackupPath"]
    else:
        assert policy["lastSuccessAt"] > 0 and Path(policy["lastBackupPath"]) == original
    if stage == "created":
        save(case / "automatic.json", auto)
    assert auto == load(case / "automatic.json"), "Automatic copy or its receipt changed"
    if restored:
        safety, = [p for p in paths if p != original]
        assert f"restore completed; safety backup: {safety.name}" in log
        evidence = mirror_receipt(safety, target, load(case / "changed.json"), 2)
        if stage == "restored":
            save(case / "safety.json", evidence)
        previous = load(case / "safety.json")
        if stage == "safety":
            assert evidence["hash"] == previous["hash"] and evidence["name"] == previous["name"]
            assert datetime.fromisoformat(evidence["checked"]) > datetime.fromisoformat(previous["checked"])
            save(case / "checked-safety.json", evidence)
        if stage in ("safety", "finished"):
            previous = load(case / "checked-safety.json")
        assert evidence == previous
        assert not any((p / ".sbk-restore-pending").exists() for p in (target, target / "backups"))


def verify(base, stage, protected=False):
    source, case = base / "ProductData", base / "AccessCheck"
    if protected:
        assert case.resolve() == case
        if stage == "prepare":
            case.mkdir(exist_ok=True)
            (case / "Mirror").mkdir()
        case = case / "Protected"
    target = case / "ProductData"
    assert source.resolve(strict=True) == source and target.resolve() == target
    assert regular(source / LEGACY).read_bytes() == PROOF
    original = {m: digest(regular(source / m / "data.sqlite3").read_bytes()) for m in MODULES}
    if stage == "prepare":
        create_fixture(source, case, target, original, protected)
    baseline = load(case / "baseline.json")
    assert baseline["original"] == original, "Original upgrade database changed"
    assert regular(target / LINK).read_bytes() == PROOF
    after = stage == "ready"
    restored = stage in ("restored", "restart", "safety", "finished")
    expected = load(case / "changed.json") if after else baseline["rows"]
    assert inventory(target, protected) == expected, f"Live database contents differ at {stage}"
    assert not (target / AFTER).exists() if not after else regular(target / AFTER).read_bytes() == EXTRA
    if stage == "prepare":
        return
    backups = target / "backups"
    assert backups.resolve(strict=True) == backups
    paths = sorted(backups.glob("*.sbkbackup*"))
    assert len(paths) == (2 if restored else 1)
    log = regular(target / "logs/backup-restore.log").read_text(encoding="utf-8")
    assert log.count("backup completed") == len(paths) and log.count("restore completed") == int(restored)
    if protected:
        check_mirror(case, target, paths, baseline, log, stage, restored)
    else:
        assert all(NAME.fullmatch(p.name) for p in paths)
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
        changed = inventory(target, protected)
        for module in MODULES:
            assert changed[module]["drafts"][0] == expected[module]["drafts"][0] + 1
        save(case / "changed.json", changed)
    if restored and not protected:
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
    stage, revision, *mode = sys.argv[1:]
    assert mode in ([], ["mirror"])
    protected = bool(mode)
    extra = ("safety", "finished") if protected else ("verified", "viewer")
    assert stage in ("prepare", "created", "change", "ready", "restored", "restart", *extra)
    assert re.fullmatch("[a-f0-9]{40}", revision) and os.environ["CANDIDATE_COMMIT"] == revision
    temp = Path(os.environ["RUNNER_TEMP"])
    assert re.fullmatch(r"[a-zA-Z]:", temp.drive) and temp.resolve(strict=True) == temp
    base = temp / "qa-upgrade"
    assert base.resolve(strict=True) == base
    case = base / "AccessCheck"
    if protected:
        case = case / "Protected"
    for var, leaf in (("SBK_TOOLS_WORKSPACE", "ProductData"), ("WEBVIEW2_USER_DATA_FOLDER", "BrowserProfile")):
        path = Path(os.environ[var])
        assert path == case / leaf and path.resolve() == path
    verify(base, stage, protected)
    print("PASS access mirror" if protected else "PASS access", stage, "8 databases, history, drafts, synthetic proof and original hashes")


if __name__ == "__main__":
    main()
