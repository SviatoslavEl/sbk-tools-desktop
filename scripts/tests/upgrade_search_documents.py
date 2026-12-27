"""Isolated Windows search fixture. Use real attachments without opening external documents."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import runpy
from contextlib import closing
import sys

from docx import Document


def check_bids(root, stage):
    """Reuse the tender scenario and check the whole registry after keyboard navigation."""
    fixture = runpy.run_path(str(Path(__file__).with_name("upgrade_procurement.py")))
    source = root.parents[1] / "ProductData/procurement/data.sqlite3"
    target = root / "procurement/data.sqlite3"
    assert source.resolve(strict=True) == source and target.resolve() == target
    with closing(fixture["read_only"](source)) as src:
        assert src.execute("SELECT COUNT(*) FROM records").fetchone() == (0,)
        if stage == "seed":
            target.parent.mkdir(exist_ok=False)
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
                fixture["seed"](dst)
    with closing(fixture["read_only"](target)) as dst:
        fixture["verify"](dst, False)
    print("PASS search fixture", stage, "301 tender payloads, timestamps, order and empty history")


def main(stage):
    if (not __debug__ or os.name != 'nt' or os.environ.get('GITHUB_ACTIONS') != 'true'
            or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'):
        raise RuntimeError('A GitHub-hosted Windows desktop is required')
    root = Path(os.environ["SBK_TOOLS_WORKSPACE"])
    database = root / 'staff/data.sqlite3'
    assert root == Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade/HelpAndSearch/ProductData'
    assert database.resolve(strict=True) == database
    check_bids(root, stage)
    folder = root / 'attachments/staff/qa-index'
    assert folder.resolve() == folder
    pk = '00000000-0000-4000-8000-000000000075'
    with sqlite3.connect(database.as_uri() + ('?mode=rw' if stage == 'seed' else '?mode=ro'), uri=True) as db:
        data, = db.execute("SELECT payload FROM records WHERE id=? AND archived=0", (pk,)).fetchone()
        payload = json.loads(data)
        assert payload["grade"] == "Контроль 2"
        if stage == "seed":
            old, = payload["documents"]
            assert old["fileName"] == "qa-proof.txt"
            folder.mkdir(parents=True, exist_ok=False)
            docs = []
            for n in range(6):
                file = folder / f"Вложение {n + 1}.docx"
                document = Document()
                document.add_paragraph(f"Учебный текст {n + 11} " +
                                       ("ЛИСТОПАД75642 " + "проверка " * 35 + "конец88192" if n == 4 else "для поиска"))
                document.save(file)
                docs.append(dict(old, id=f"test-proof-{n}", name=f"Учебное вложение {n + 1}", seriesNumber=str(90+n),
                                 relativePath=file.relative_to(root).as_posix(), fileName=file.name, sizeBytes=file.stat().st_size,
                                 sha256=hashlib.sha256(file.read_bytes()).hexdigest(),
                                 mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
            payload["documents"] = docs
            data = json.dumps(payload, ensure_ascii=False)
            assert db.execute("UPDATE records SET payload=? WHERE id=?", (data, pk)).rowcount == 1
            (root.parent / 'expected.json').write_text(data, encoding='utf-8')
        else:
            assert stage == "verify"
            assert payload == json.loads((root.parent / 'expected.json').read_text(encoding="utf-8"))
            assert "ЛИСТОПАД75642" not in data and "конец88192" not in data
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert len(payload["documents"]) == 6
        for n, doc in enumerate(payload["documents"]):
            file = folder / f"Вложение {n+1}.docx"
            assert doc["relativePath"] == file.relative_to(root).as_posix()
            assert file.resolve(strict=True) == file
            assert hashlib.sha256(file.read_bytes()).hexdigest() == doc["sha256"]
    print("PASS search fixture", stage, "staff payload, six document hashes and SQLite integrity")


if __name__ == "__main__":
    main(sys.argv[1])
