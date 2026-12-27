"""Synthetic bid + commercial proposal, only under the disposable upgrade runner."""
from contextlib import closing
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import sys
from zipfile import ZipFile


base_checks = runpy.run_path(str(Path(__file__).with_name("upgrade_procurement.py")))
read_only = base_checks["read_only"]
BID = "procurement"
PROPOSALS = "commercial-proposals"
KEY = "00000000-0000-4000-8000-000000000303"
TITLE = "Комплект QA303"
PARTY = "Заказчик QA303"
SUBJECT = "Поставка деталей QA303"
APPROVER = "Проверяющий QA303"
APPLICANT = "22222222-2222-4222-8222-222222222222"
ISSUER = "Учебный исполнитель"
OFFER = "QA-303"
NOTE = "QA303_PRIVATE"
STAMP = "2026-03-01T10:00:00Z"
PROOF = "Согласие QA303"
DOCUMENTS = (
    ("old", "consent", "QA303_SUPERSEDED", "Предыдущая версия.docx"),
    ("current", "consent", PROOF, "Согласие 303.docx"),
    ("other", "private", "QA303_NOT_SELECTED", "Внутренний файл.docx"),
)
PHASES = ("prepare", "unchanged", "approved", "cancel", "zip", "change", "recover", "retry",
          "archived", "restored", "no-offer", "offer", "docx", "pdf", "review")


def attachment(work, file_name):
    path = work / "attachments" / BID / KEY / file_name
    assert path.resolve() == path
    return path


def extra_bid(contents):
    _, _, data, _ = base_checks["bid"](151)
    data.update(name=TITLE, customer=PARTY, subject=SUBJECT, applicantId=APPLICANT, notes=NOTE,
                procedureId="QA303", revision=3)
    for criterion in data["goNoGoCriteria"]:
        criterion["status"] = "Соответствует"
    data["goNoGoDecision"].update(calculated="Участвовать", confirmed="Участвовать", author="QA",
                                decidedAt=STAMP, inputRevision=3)
    data["participationScenarios"] = [dict(id="qa-price", name="Расчёт QA303", model="Самостоятельно",
        selected=True, customerPriceGross=1220000, directCosts=900000, vatRate=22, overheadCosts=0,
        financingCosts=0, minimumPrice=0, partnerShare=0)]
    for version, doc, text, file_name in DOCUMENTS:
        content = contents[version]
        data["documentVersions"].append(dict(
            documentId=doc, versionId=version, fileName=file_name, sha256=sha256(content).hexdigest(),
            sizeBytes=len(content), mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            source="Учебный документ", relativePath=f"attachments/{BID}/{KEY}/{file_name}", addedAt=STAMP,
            processingStatus="Обработан", extractionEngineVersion="qa", warnings=[], extractedText=text,
            fragments=[dict(id=version, locator="Абзац 1", text=text)]))
    current = data["documentVersions"][1]
    current["supersedesVersionId"] = "old"
    data["requirements"] = [dict(
        id="proof", category="Квалификация", text=PROOF, mandatory=True, evidenceKind="Документ",
        evidence=PROOF, status="Подтверждено", statusBasis="Проверено", source="ТЗ, пункт 1", responsible="QA",
        internalDeadline="", expiresDate="", question="", comments="", history=[], evidenceLinks=[
            dict(id="ref", kind="Документ", documentId="consent", versionId="current", sourceSha256=current["sha256"],
                 locator="Абзац 1", excerpt=PROOF, stale=False, capturedAt=STAMP, capturedBy="QA")])]
    common = dict(done=False, dueDate="", responsible="QA", validation="", approvedBy="", includeInPackage=False)
    data["checklist"] = [
        dict(**common, id="public", text=PROOF, mandatory=True, requirementId="proof", fileVersionId=""),
        dict(**common, id="other", text=NOTE, mandatory=False, fileVersionId="other"),
    ]
    return data


def prepare(original, folder):
    from docx import Document
    work = folder / "ProductData"
    folder.mkdir(parents=True, exist_ok=False)
    (folder / "BrowserProfile").mkdir()
    (folder / "Output").mkdir()
    work.mkdir()
    base_checks["resources"](original, work, True)
    with closing(read_only(work / "contract-experience/data.sqlite3")) as db:
        raw, = db.execute("SELECT payload FROM drafts WHERE key='company-directory-v1'").fetchone()
        [company] = [c for c in json.loads(raw)["companies"] if c["id"] == APPLICANT]
        assert company["scope"] == "internal" and not any(company.get(k) for k in (
            "archived", "accessDenied", "exportForbidden", "restrictedFields"))
    for module in (BID, PROPOSALS):
        src_path = original / module / "data.sqlite3"
        dst_path = work / module / "data.sqlite3"
        assert src_path.resolve(strict=True) == src_path
        dst_path.parent.mkdir()
        with closing(read_only(src_path)) as src, closing(sqlite3.connect(dst_path)) as dst:
            for table in ("records", "history"):
                assert not src.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
            src.backup(dst)
    contents = {}
    for version, _, text, name in DOCUMENTS:
        stream = BytesIO()
        document = Document()
        document.add_paragraph(text)
        document.save(stream)
        path = attachment(work, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        contents[version] = stream.getvalue()
        with path.open("xb") as target:
            target.write(contents[version])
        with (folder / (version + ".docx")).open("xb") as target:
            target.write(contents[version])
    with closing(sqlite3.connect(work / BID / "data.sqlite3")) as db, db:
        db.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                   (KEY, TITLE, json.dumps(extra_bid(contents), ensure_ascii=False), STAMP, STAMP))


def verify_bid(db, contents, phase):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    [row] = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records").fetchall()
    key, label, raw, archived, created, updated = row
    assert (key, label, created) == (KEY, TITLE, STAMP) and archived == int(phase == "archived")
    expected = extra_bid(contents)
    changes = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    if phase in ("prepare", "unchanged"):
        assert not changes and updated == STAMP
    else:
        actions = ["updated"]
        if PHASES.index(phase) >= PHASES.index("archived"):
            actions.append("archived")
        if PHASES.index(phase) >= PHASES.index("restored"):
            actions.append("restored")
        assert [(i, a) for i, a, _, _ in changes] == [(KEY, a) for a in actions]
        assert changes[-1][-1] == updated and all(c[2] is None for c in changes[1:])
        assert json.loads(changes[0][2]) == expected
        expected["checklist"][0].update(fileVersionId="current", approvedBy=APPROVER, includeInPackage=True,
                                      approvedHash=expected["documentVersions"][1]["sha256"], reviewedRevision=3, done=True)
    actual = json.loads(raw)
    assert actual == expected, [k for k in actual.keys() | expected.keys() if actual.get(k) != expected.get(k)]
    print(f"PASS procurement extra SQLite {phase}: one bid, all fields, archived={archived}, "
          f"history={[c[1] for c in changes]}, original snapshot and integrity")


def verify_bundle(path, expected):
    digest = sha256(expected).hexdigest()
    with ZipFile(path) as archive:
        assert archive.testzip() is None and not archive.comment
        assert archive.namelist() == ["Опись.txt", "Документы/001.docx"], "Unexpected files or duplicate ZIP members"
        manifest = archive.read("Опись.txt").decode("utf-8").splitlines()
        assert manifest == ["Опись документов · рабочий комплект", f"Документы/001.docx  {digest}"]
        content = archive.read("Документы/001.docx")
        assert content == expected and sha256(content).hexdigest() == digest
    from docx import Document
    assert [paragraph.text for paragraph in Document(BytesIO(content)).paragraphs] == [PROOF]
    print(f"PASS procurement extra {path.name}: reopened ZIP, CRC and exact inventory, current DOCX bytes, SHA256,"
          " paragraph, no prior version, private attachment or original filenames")


def verify_offer(db, phase):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    rows = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records").fetchall()
    history = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    assert not db.execute("SELECT key FROM drafts WHERE key LIKE 'proposal:%'").fetchall()
    if PHASES.index(phase) < PHASES.index("offer"):
        assert not rows and not history
        return
    [(key, title, raw, archived, created, updated)] = rows
    assert not archived and updated == created and history == [(key, "created", None, created)]
    assert title == OFFER + " · " + TITLE
    data = json.loads(raw)
    assert data["kind"] == "proposal" and data["status"] == "draft" and data["revision"] == 1
    assert (data["number"], data["title"], data["issuer"]["name"], data["recipient"]["name"]) == (
        OFFER, TITLE, ISSUER, PARTY)
    source = data["source"]
    assert source["tool"] == BID and source["recordId"] == KEY and source["sourceRevision"] == "3"
    assert not source["wasUnsaved"] and source["priceOrigin"] == "Сценарий «Расчёт QA303» · выбранный"
    [line] = data["lines"]
    assert line["title"] == SUBJECT and line["priceBasis"] == "gross" and line["tax"] == {"kind": "vat", "rate": 22}
    assert Decimal(line["unitPrice"]) == 1220000 and Decimal(line["quantity"]) == 1
    assert "directCosts" not in raw and NOTE not in raw and "QA303_NOT_SELECTED" not in raw
    print(f"PASS procurement extra {phase}: one saved proposal, bid ID, revision, gross 1220000, VAT 22%, "
          "parties, single position, no internal costs, notes or leftover drafts")
    return data


def check_output(path, data):
    raw = path.read_bytes()
    if path.suffix == ".docx":
        from docx import Document
        with ZipFile(BytesIO(raw)) as archive:
            assert archive.testzip() is None
            assert not any(NOTE.encode() in archive.read(name) for name in archive.namelist())
        text = "".join(Document(BytesIO(raw)).element.body.xpath(".//w:t/text()"))
    else:
        from pypdf import PdfReader
        pdf = PdfReader(BytesIO(raw))
        assert pdf.metadata.title == TITLE and not pdf.metadata.author and NOTE not in str(pdf.metadata)
        text = "".join(page.extract_text() or "" for page in pdf.pages)
    compact = "".join(text.split())
    for item in (OFFER, TITLE, PARTY, ISSUER, SUBJECT, data["documentDate"], data["validUntil"],
                 "Стоимость без НДС: 1 000 000,00", "НДС 22%: 220 000,00", "Итого к оплате: 1 220 000,00"):
        assert "".join(item.split()) in compact, f"{path.suffix}: missing {item}"
    for marker in (NOTE, "QA303_NOT_SELECTED", "QA303_SUPERSEDED", "900000", "РасчётQA303", "directCosts"):
        assert marker not in compact
    print(f"PASS procurement extra {path.name}: reopened {len(raw)} bytes, public amounts, dates and parties, "
          "no internal costs, price source or private notes")


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", "")) or phase not in PHASES):
        raise RuntimeError("Only a dedicated hosted Windows candidate runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    folder = base / "ProcurementCheck" / "Extra"
    work = folder / "ProductData"
    profile = folder / "BrowserProfile"
    output = folder / "Output"
    marker = original / "staff/attachments/qa-proof.txt"
    assert marker.resolve(strict=True) == marker and marker.read_bytes() == base_checks["MARKER"]
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == work
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == profile
    assert all(p.resolve() == p for p in (work, profile, output))
    if phase == "prepare":
        prepare(original, folder)
    contents = {}
    for version, _, _, name in DOCUMENTS:
        source = folder / (version + ".docx")
        assert source.resolve(strict=True) == source
        contents[version] = source.read_bytes()
        path = attachment(work, name)
        assert path.stat().st_nlink == 1
        before = contents[version]
        if phase == "recover" and version == "current":
            assert path.read_bytes() == before + b"QA303_CHANGED"
            path.write_bytes(before)
        assert path.read_bytes() == before
    for module in (BID, PROPOSALS):
        target = work / module / "data.sqlite3"
        assert target.resolve(strict=True) == target
        with closing(read_only(target)) as db:
            if module == BID:
                verify_bid(db, contents, phase)
            else:
                data = verify_offer(db, phase)
    expected = set()
    for name in ("zip", "retry"):
        if PHASES.index(phase) >= PHASES.index(name):
            path = output / (name + ".zip")
            expected.add(path.name)
            verify_bundle(path, contents["current"])
    for ext in ("docx", "pdf"):
        if PHASES.index(phase) >= PHASES.index(ext):
            path = output / ("QA-303." + ext)
            expected.add(path.name)
            check_output(path, data)
    assert {p.name for p in output.iterdir()} == expected, "Unexpected output or temporary files"
    if phase == "review":
        base_checks["resources"](original, work)
    if phase == "change":
        path = attachment(work, DOCUMENTS[1][3])
        path.write_bytes(contents["current"] + b"QA303_CHANGED")
        assert path.read_bytes() != contents["current"]


if __name__ == "__main__":
    main(sys.argv[1])
