"""Private fixture and independent readback for upgrade_proposal_ui.ps1."""
from contextlib import closing
from datetime import date
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from zipfile import ZipFile

NUMBER = "QA-7731"
FIRST = "Поставка деталей"
SAVED = "Поставка датчиков"
DRAFT = "Отменённая правка"
PRIVATE = "QA_PRIVATE_726"


def verify(db, stage, root):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    row, = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records")
    key, label, raw, archived, created, updated = row
    data = json.loads(raw)
    edited = stage not in ("created", "dirty", "discarded")
    title = SAVED if edited else FIRST
    assert key and not archived and label == NUMBER + " · " + title
    assert data["kind"] == "proposal" and data["status"] == "draft" and data["revision"] == 1
    assert data["number"] == NUMBER and data["title"] == title and data["internalNote"] == PRIVATE
    assert (date.fromisoformat(data["validUntil"]) - date.fromisoformat(data["documentDate"])).days == 30
    assert data["issuer"]["name"] == "Учебный исполнитель" and data["recipient"]["name"] == "Заказчик Орион"
    assert data["deliveryTerms"] == "За 14 дней" and data["paymentTerms"] == "После приёмки"
    line, = data["lines"]
    assert line["title"] == "Сервисный выезд" and line["tax"] == {"kind": "none"} and line["priceBasis"] == "gross"
    assert (line["quantity"], line["unitPrice"], line["discountPercent"]) == ("2.5", "100.01", "10")
    baseline = root / "created.json"
    if stage == "created":
        with baseline.open("x", encoding="utf-8") as file:
            json.dump([key, created, data], file)
    original_key, stamp, original = json.loads(baseline.read_text(encoding="utf-8"))
    assert key == original_key and stamp == created and data == dict(original, title=title)
    history = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    assert history[0] == (key, "created", None, created)
    if edited:
        assert len(history) == 2 and history[1][:2] == (key, "updated") and updated != created
        assert history[1][3] == updated and json.loads(history[1][2]) == original
    else:
        assert len(history) == 1 and created == updated
    drafts = db.execute("SELECT key,payload FROM drafts WHERE key LIKE 'proposal:%'").fetchall()
    if stage in ("dirty", "session-draft"):
        (draft_key, raw_draft), = drafts
        draft = json.loads(raw_draft)
        assert draft_key == "proposal:" + key and draft["recordId"] == key and draft["baseUpdatedAt"] == updated
        assert draft["data"] == dict(data, title=DRAFT)
    else:
        assert not drafts, "Stale editor draft after saving or discarding"
    print(f"PASS proposal UI SQLite {stage}: one record, {len(history)} history, {len(drafts)} drafts, integrity")
    return data


def verify_export(path, data):
    raw = path.read_bytes()
    if path.suffix == ".docx":
        from docx import Document
        with ZipFile(io.BytesIO(raw)) as archive:
            for name in archive.namelist():
                assert PRIVATE.encode() not in archive.read(name), "Private marker in DOCX"
        doc = Document(io.BytesIO(raw))
        assert len(doc.tables[0].rows) == 2
        text = "".join(doc.element.body.xpath(".//w:t/text()"))
    else:
        from pypdf import PdfReader
        pdf = PdfReader(io.BytesIO(raw))
        assert pdf.metadata.title == SAVED and not pdf.metadata.author and PRIVATE not in str(pdf.metadata)
        text = "".join(page.extract_text() or "" for page in pdf.pages)
    compact = "".join(text.split())
    for item in (NUMBER, SAVED, data["documentDate"], data["validUntil"], "Учебный исполнитель", "Заказчик Орион",
                 "Сервисный выезд", "2,5", "100,01", "Скидка 10%", "За 14 дней", "После приёмки",
                 "Стоимость без НДС: 225,02", "Итого к оплате: 225,02"):
        assert "".join(item.split()) in compact, f"{path.suffix} missing {item}"
    assert PRIVATE.encode() not in raw and not any("".join(s.split()) in compact for s in (PRIVATE, DRAFT, FIRST))
    print(f"PASS proposal UI {path.suffix} readback: Unicode path {len(str(path))} chars, {len(raw)} bytes, "
          "dates, parties, line, discount, terms, total 225.02, private note excluded")


def main(stage, output=None):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only a disposable Windows candidate runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    source = base / "ProductData"
    proof = source / "staff/attachments/qa-proof.txt"
    root = base / "ProposalCheck"
    work, profile = root / "ProductData", root / "BrowserProfile"
    module = Path("commercial-proposals/data.sqlite3")
    db_path = work / module
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == work
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == profile
    assert all(path.resolve() == path for path in (source / module, proof, db_path, profile))
    assert proof.read_text(encoding="utf-8") == "Свидетельство № 001. Учебный набор"
    with closing(sqlite3.connect((source / module).as_uri() + "?mode=ro", uri=True)) as src:
        for table in ("records", "history", "drafts"):
            assert not src.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone(), "Expected an empty proposal fixture"
        if stage == "prepare":
            root.mkdir()
            db_path.parent.mkdir(parents=True)
            profile.mkdir()
            with closing(sqlite3.connect(db_path)) as target:
                src.backup(target)
            print("PASS proposal UI isolated empty SQLite backup")
            return
    assert stage in ("created", "dirty", "discarded", "saved", "viewer", "session-draft", "restart", "export", "final")
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as conn:
        data = verify(conn, stage, root)
    if stage == "export":
        path = Path(output)
        assert path.resolve(strict=True) == path and path.is_relative_to(root / "Exports")
        assert path.suffix in (".pdf", ".docx") and path.is_file()
        verify_export(path, data)


if __name__ == "__main__":
    main(*sys.argv[1:])
