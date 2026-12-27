"""Verify the installed company editor against a private SQLite backup."""
from base64 import b64decode
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZipFile


DIRECTORY = "company-directory-v1"
ADDRESS = "Учебная улица, дом 17"
CUSTOMER = "33333333-3333-4333-8333-333333333333"
PERFORMER = "22222222-2222-4222-8222-222222222222"
SAMPLES = ("Образец 01.rtf", "Образец 02.rtf")
# Two 4x3 PNGs of equal size and different colours. Check against immutable bytes.
POWERS = ("Доверенность 01.png", "Доверенность 02.png")
PNG = (
    b64decode("iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGMQLN8NRww4OQAffA8lFSUVHAAAAABJRU5ErkJggg=="),
    b64decode("iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGPYXS4IRww4OQAvbA8lr0eXbwAAAABJRU5ErkJggg=="),
)
LIMIT = 100 * 1024 * 1024
FILE_PHASES = {"prepare": 0, "empty": 0, "pending": 0, "added": 1, "replaced": 2, "signer-pending": 2,
               "signer-added": 3, "signer-cancelled": 3, "signer-replaced": 4, "saved": 4, "viewer": 4,
               "removed": 5, "limit": 5, "signer-removed": 6, "restart": 6}
EDIT_ORDER = (CUSTOMER, CUSTOMER, PERFORMER, PERFORMER, CUSTOMER, PERFORMER)
CONTACT = "Учебный контакт QA-0107"
REGISTRY_PHASES = {"prepare": 0, "contact": 1, "export-cancelled": 1, "editor": 1, "saved": 1,
                   "viewer": 1, "restore-cancelled": 1, "restored": 2, "archive-cancelled": 2,
                   "archived": 3, "protected": 3, "active": 4, "restart": 4}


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


def create_samples(root):
    for name, data in zip(POWERS, PNG, strict=True):
        (root / name).write_bytes(data)
    for i, name in enumerate(SAMPLES, 1):
        (root / name).write_bytes((r"{\rtf1\ansi QA company " + str(i) + "}").encode())
    (root / "Пустой.rtf").touch(exist_ok=False)
    (root / "Неверный.txt").write_bytes(b"Unsupported test input")
    for name, length in (("Предел.rtf", LIMIT), ("Сверх.rtf", LIMIT + 1)):
        with (root / name).open("xb") as file:
            file.write(br"{\rtf1\ansi ")
            padding = b"A" * (1024 * 1024)
            while file.tell() < length - 1:
                file.write(padding[:length - 1 - file.tell()])
            file.write(b"}")
        assert (root / name).stat().st_size == length


def digest(path):
    assert path.resolve(strict=True) == path and path.is_file()
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_stored(stored, doc, source):
    assert doc["fileName"] == source.name and doc["sizeBytes"] == source.stat().st_size
    assert doc["relativePath"].startswith("attachments/contract-experience/")
    path = stored.pop(doc["relativePath"])
    assert digest(path) == digest(source) == doc["sha256"].lower()
    return path


def verify_files(root, before, after, phase):
    workspace = root / "ProductData"
    # A discard removes the temporary file asynchronously after the drawer unmounts.
    pending = {"pending": SAMPLES[0], "limit": "Предел.rtf", "signer-pending": POWERS[0]}.get(phase)
    staging = workspace / "attachment-staging/contract-experience"
    deadline = time.monotonic() + 4
    while True:
        files = [f for f in staging.rglob("*") if f.is_file()]
        if pending or not files or time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    assert len(files) == int(bool(pending)), "Unexpected staging contents"
    if pending:
        assert files[0].name.endswith("-" + pending) and digest(files[0]) == digest(root / pending)
    count = FILE_PHASES[phase]
    original = json.loads(before[2][0])
    customer, performer = original["companies"]
    current = json.loads(after[2][0])
    history = after[3][len(before[3]):]
    assert after[:2] == before[:2] and after[3][:len(before[3])] == before[3]
    edits = EDIT_ORDER[:count]
    assert [r[:2] for r in history] == [("company:" + key, "updated") for key in edits]
    cards = {c["id"]: c for c in current["companies"]}
    assert set(cards) == {CUSTOMER, PERFORMER}
    if not count:
        verify(before, after, False)
    else:
        assert history[-1][3] == after[2][1]
        order = (CUSTOMER, PERFORMER) if edits[-1] == CUSTOMER else (PERFORMER, CUSTOMER)
        assert current == dict(original, companies=[cards[key] for key in order])

    def timeline(key):
        return [json.loads(row[2]) for row in history if row[0] == "company:" + key] + [cards[key]]

    versions = timeline(CUSTOMER)
    assert versions[0] == customer
    stored = {f.relative_to(workspace).as_posix(): f for f in (workspace / "attachments").rglob("*") if f.is_file()}
    for i, version in enumerate(versions[1:]):
        assert version["updatedAt"] != versions[i]["updatedAt"]
        assert version == dict(customer, documents=version["documents"], updatedAt=version["updatedAt"])
        if i == 2:
            assert version["documents"] == []
            continue
        doc, = version["documents"]
        source = root / SAMPLES[i]
        assert doc["id"] and doc["id"] == versions[1]["documents"][0]["id"]
        assert doc["name"] == source.stem and doc["type"] == "Учредительный документ"
        verify_stored(stored, doc, source)
    versions = timeline(PERFORMER)
    assert versions[0] == performer
    for i, version in enumerate(versions[1:]):
        assert version["updatedAt"] != versions[i]["updatedAt"]
        signers = version["authorizedSigners"]
        assert version == dict(performer, authorizedSigners=signers, updatedAt=version["updatedAt"])
        if i == 2:
            assert signers == []
            continue
        signer, = signers
        assert signer["id"] and signer["id"] == versions[1]["authorizedSigners"][0]["id"]
        assert signer == dict(id=signer["id"], fullName="Учебный подписант", powerOfAttorneyNumber="QA-01",
                              position="", notes="", issuedAt="", expiresAt="", document=signer["document"])
        path = verify_stored(stored, signer["document"], root / POWERS[i])
        assert path.read_bytes() == PNG[i], "Unexpected power of attorney contents"
    assert not stored, "Unreferenced permanent copy"
    # Compare exact snapshots across a failed save, a cancelled picker and process exits.
    checkpoints = {"signer-pending": "replaced", "signer-cancelled": "signer-added",
                   "saved": "signer-replaced", "viewer": "signer-replaced", "restart": "signer-removed"}
    if phase in checkpoints.values():
        with (root / f"{phase}.json").open("x", encoding="utf-8") as file:
            json.dump(after[2:], file)
    elif phase in checkpoints:
        expected = (root / f"{checkpoints[phase]}.json").read_text(encoding="utf-8")
        assert json.dumps(after[2:]) == expected, f"Unexpected change at {phase}"
    print(f"PASS companies files {phase}: {count} edits, metadata, SHA256, history copies, staging and SQLite")


def verify_company_book(path, editor, report=False):
    headers = ["Краткое наименование", "Полное наименование", "ИНН", "КПП", "ОГРН", "Адрес",
               "Тип компании", "ID карточки"]
    expected = {"B2": "АО «Пример»", "G2": "Внешняя", "H2": CUSTOMER}
    if editor:
        headers.append("Рабочие контакты")
        expected["I2"] = CONTACT
    expected.update({chr(65 + i) + "1": name for i, name in enumerate(headers)})
    assert path.resolve(strict=True) == path and path.is_file()
    if report:
        print(f"Company XLSX {path.name}: {path.stat().st_size} bytes, SHA256 {digest(path)}", flush=True)
    with ZipFile(path) as book:
        assert book.testzip() is None, "Damaged XLSX"
        sheets = [p for p in book.namelist() if re.fullmatch(r"xl/worksheets/[^/]+\.xml", p)]
        assert sheets == ["xl/worksheets/sheet1.xml"], "Expected exactly one worksheet"
        sheet, = ET.fromstring(book.read("xl/workbook.xml")).findall(".//{*}sheet")
        assert sheet.get("name") == "Контрагенты", "Wrong worksheet title"
        strings = ["".join(el.itertext()) for el in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        data = ET.fromstring(book.read("xl/worksheets/sheet1.xml"))
        assert not data.findall(".//{*}f"), "Unexpected formula"
        cells = {}
        for cell in data.findall(".//{*}c"):
            ref = cell.get("r")
            assert cell.get("t") == "s" and ref not in cells, f"Unexpected or duplicate cell {ref}"
            cells[ref] = strings[int(cell.findtext("{*}v"))]
        differing = sorted(ref for ref in cells.keys() | expected.keys() if cells.get(ref) != expected.get(ref))
        assert not differing, f"Incorrect cells: {differing}"
        assert set(strings) == set(expected.values()), "Unexpected data in shared strings"
    if report:
        print(f"PASS company {path.name}: selected {CUSTOMER} only, {len(headers)} columns, contact={editor}", flush=True)


def verify_registry(root, before, after, phase):
    count = REGISTRY_PHASES[phase]
    original = json.loads(before[2][0])
    customer, performer = original["companies"]
    assert not customer["contact"] and not customer["archived"]
    if count == 0:
        verify(before, after, False)
    else:
        baseline = len(before[3])
        assert after[:2] == before[:2] and after[3][:baseline] == before[3]
        history = after[3][baseline:]
        assert len(history) == count and history[-1][3] == after[2][1], "Missing or duplicate company update"
        assert all(r[:2] == ("company:" + CUSTOMER, "updated") for r in history)
        current = json.loads(after[2][0])
        assert current == dict(original, companies=[current["companies"][0], performer])
        versions = [json.loads(row[2]) for row in history] + [current["companies"][0]]
        assert versions[0] == customer
        for i, version in enumerate(versions[1:], 1):
            assert version["updatedAt"] and version["updatedAt"] != versions[i-1]["updatedAt"]
            assert version == dict(customer, contact=CONTACT if i == 1 else "", archived=i == 3,
                                   updatedAt=version["updatedAt"]), f"Unexpected changes in version {i}"
        checkpoint = root / f"registry-{count}.json"
        if phase in ("contact", "restored", "archived", "active"):
            with checkpoint.open("x", encoding="utf-8") as file:
                json.dump(after[2:], file)
        else:
            assert json.dumps(after[2:]) == checkpoint.read_text(encoding="utf-8"), f"Unexpected write at {phase}"
    modes = () if phase in {"prepare", "contact", "export-cancelled"} else (
        ("editor",) if phase in {"editor", "saved"} else ("editor", "viewer"))
    print(f"PASS companies registry {phase}: {count} edits, linked IDs, history and SQLite", flush=True)
    failures = root / "registry-errors.txt"
    expected = {mode + ".xlsx" for mode in modes}
    actual = {p.name for p in root.glob("*.xlsx")}
    problems = []
    if expected != actual:
        problems.append(f"missing={sorted(expected - actual)}, unexpected={len(actual - expected)}")
    for mode in modes:
        path = root / (mode + ".xlsx")
        if path.name not in actual:
            continue
        try:
            verify_company_book(path, mode == "editor", report=mode == phase)
        except (AssertionError, BadZipFile, OSError, ET.ParseError, KeyError, IndexError, ValueError, TypeError) as error:
            problems.append(f"{path.name}: {type(error).__name__} {error if isinstance(error, AssertionError) else ''}")
    if problems:
        reason = f"XLSX {phase}: {'; '.join(problems)}"
        print(f"FAIL company {reason}", flush=True)
        if not modes or phase == "restart":
            raise AssertionError(reason)
        # A workbook failure must not mask archive and history defects. Remember
        # it across both processes and fail the run after the final integrity check.
        with failures.open("a", encoding="utf-8") as file:
            file.write(reason + "\n")
    if phase == "restart":
        if failures.exists():
            raise AssertionError(f"Company checks failed:\n{failures.read_text(encoding='utf-8-sig')}")
        print("PASS company registry: both XLSX files, UI receipts and SQLite rechecked")


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Dedicated Windows candidate required")
    files = phase.startswith("files-")
    registry = files and os.getenv("SBK_QA_COMPANY_REGISTRY_ONLY") == "true"
    phase = phase.removeprefix("files-")
    phases = REGISTRY_PHASES if registry else FILE_PHASES
    if phase not in (phases if files else {"prepare", "cancelled", "saved", "viewer", "restart"}):
        raise ValueError(phase)
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    marker = original / "staff/attachments/qa-proof.txt"
    root = base / "CompaniesCheck"
    if files:
        root = root / ("Registry" if registry else "Files")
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
            root.mkdir(parents=files, exist_ok=False)
            target.parent.mkdir(parents=True)
            profile.mkdir()
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
            if files and not registry:
                create_samples(root)
    with closing(read_only(target)) as dst:
        after = snapshot(dst)
    if registry:
        return verify_registry(root, before, after, phase)
    if files:
        return verify_files(root, before, after, phase)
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
