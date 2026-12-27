"""Disposable legacy company links and a new, unreferenced company. Windows CI only."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import sys
from uuid import UUID


common = runpy.run_path(str(Path(__file__).with_name("upgrade_companies.py")))
DIRECTORY = common["DIRECTORY"]
FOLDER = "attachments/contract-experience"
EXTRA = "Учебная карточка QA205"
SAMPLES = {"qa-198.txt": b"SBK company document QA198", "qa-191.txt": b"SBK authority QA191"}
BASE = {"prepare", "missing", "available", "opened", "contract-cancelled", "draft"}
ADDED = {"created", "saved", "viewer"}
ARCHIVED = {"archived", "cancelled"}
REMOVED = {"removed", "restart"}


def directory_fixture(before):
    # Older records may reference TXT even though the current picker rejects new TXT.
    def link(name):
        data = SAMPLES[name]
        return dict(relativePath=f"{FOLDER}/{name}", fileName=name, mimeType="text/plain",
                    sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())

    directory = json.loads(before[2][0])
    customer, performer = directory["companies"]
    assert not customer.get("documents") and not performer["authorizedSigners"]
    customer["documents"] = [dict(link("qa-198.txt"), id="78787878-0000-4000-8000-000000000198",
                                  name="Учебный документ QA198", type="Учредительный документ",
                                  issuedAt="", expiresAt="", number="", notes="")]
    performer["authorizedSigners"] = [dict(id="78787878-0000-4000-8000-000000000191",
                                           fullName="Учебный подписант QA191", position="", notes="",
                                           powerOfAttorneyNumber="QA191", issuedAt="", expiresAt="",
                                           document=link("qa-191.txt"))]
    return directory


def verify(root, before, after, phase):
    assert phase in BASE | ADDED | ARCHIVED | REMOVED
    expected = directory_fixture(before)
    history = after[3][len(before[3]):]
    assert after[:2] == before[:2] and after[3][:len(before[3])] == before[3], "Contract, ledger or history changed"
    actual = json.loads(after[2][0])
    if phase in BASE:
        assert actual == expected and not history and after[2][1] == before[2][1], "Unexpected company write"
    else:
        if phase in ADDED:
            new = actual["companies"][0]
            assert UUID(new["id"]).version == 4 and new["id"] not in (common["CUSTOMER"], common["PERFORMER"])
            assert new["name"] == EXTRA and not new["archived"] and new["scope"] == "external"
            assert not new.get("documents") and not new["authorizedSigners"] and not new["affiliations"]
            assert len(history) == 1
            expected["companies"].insert(0, new)
        else:
            raw, previous = json.loads((root / "created.json").read_text(encoding="utf-8"))
            new = json.loads(raw[0])["companies"][0]
            assert len(history) == 2 and list(history[0]) == previous[-1]
            key, action, old, when = history[1]
            assert (key, action) == ("company:" + new["id"], "updated") and json.loads(old) == new
            if phase in ARCHIVED:
                stamp = actual["companies"][0]["updatedAt"]
                assert stamp != new["updatedAt"] and when == after[2][1]
                expected["companies"].insert(0, dict(new, archived=True, updatedAt=stamp))
            else:
                # Deleting an unlinked company leaves the earlier history intact.
                archived, snapshots = json.loads((root / "archived.json").read_text(encoding="utf-8"))
                assert archived[1] != after[2][1] and [list(row) for row in after[3]] == snapshots
        assert history[0][:3] == ("company:" + new["id"], "created", None)
        assert actual == expected, "Wrong target, order or company metadata"
        stage = "created" if phase in ADDED else "archived" if phase in ARCHIVED else "removed"
        checkpoint = root / (stage + ".json")
        if stage == phase:
            with checkpoint.open("x", encoding="utf-8") as file:
                json.dump(after[2:], file)
        else:
            assert json.dumps(after[2:]) == checkpoint.read_text(encoding="utf-8"), f"Unexpected changes at {phase}"

    folder = root / "ProductData" / FOLDER
    assert folder.resolve(strict=True) == folder
    if phase == "available":
        for name, data in SAMPLES.items():
            with (folder / name).open("xb") as file:
                file.write(data)
    samples = {} if phase in ("prepare", "missing") else SAMPLES
    assert {f.name for f in folder.iterdir()} == set(samples)
    for name, data in samples.items():
        assert common["digest"](folder / name) == hashlib.sha256(data).hexdigest()
    print(f"PASS companies extra {phase}: {len(actual['companies'])} cards, {len(history)} changes, "
          f"{len(samples)} files, directory, linked contract, ledger and SQLite")


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Dedicated Windows candidate required")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    root = base / "CompaniesCheck/Extra"
    workspace, profile = root / "ProductData", root / "BrowserProfile"
    db = Path("contract-experience/data.sqlite3")
    source, target = original / db, workspace / db
    marker = original / "staff/attachments/qa-proof.txt"
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != workspace or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile or
            any(p.resolve() != p for p in (source, marker, target, profile)) or
            marker.read_bytes() != "Свидетельство № 001. Учебный набор".encode()):
        raise RuntimeError("Expected a disposable company fixture")
    with closing(common["read_only"](source)) as src:
        before = common["snapshot"](src)
        common["verify"](before, before, False)
        contract = json.loads(src.execute("SELECT payload FROM records").fetchone()[0])
        assert (contract["customerCompanyId"], contract["performingLegalEntityId"]) == (
            common["CUSTOMER"], common["PERFORMER"])
        if phase == "prepare":
            root.mkdir(parents=True, exist_ok=False)
            profile.mkdir()
            target.parent.mkdir(parents=True)
            (workspace / FOLDER).mkdir(parents=True)
            with closing(sqlite3.connect(target)) as dst, dst:
                src.backup(dst)
                dst.execute("UPDATE drafts SET payload=? WHERE key=?", (json.dumps(directory_fixture(before)), DIRECTORY))
    with closing(common["read_only"](target)) as dst:
        verify(root, before, common["snapshot"](dst), phase)


if __name__ == "__main__":
    main(sys.argv[1])
