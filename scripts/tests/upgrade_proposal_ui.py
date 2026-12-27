"""Private fixture and independent readback for upgrade_proposal_ui.ps1."""
from contextlib import ExitStack, closing
from datetime import date
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from zipfile import ZipFile

NUMBER = "QA-7731"
FIRST = "Поставка деталей"
SAVED = "Поставка датчиков"
POINTER_TITLE = "Поставка датчиков и кабеля"
DRAFT = "Отменённая правка"
PRIVATE = "QA_PRIVATE_726"


def verify(db, stage, root):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    row, = db.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records")
    key, label, raw, archived, created, updated = row
    data = json.loads(raw)
    edited = stage not in ("created", "dirty", "discarded")
    title = POINTER_TITLE if stage == "mouse" else SAVED if edited else FIRST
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
        assert len(history) == (3 if stage == "mouse" else 2) and history[1][:2] == (key, "updated")
        assert history[1][3] != created and json.loads(history[1][2]) == original
        assert history[-1][3] == updated and updated != created
        if stage == "mouse":
            assert history[2][:2] == (key, "updated") and updated != history[1][3]
            assert json.loads(history[2][2]) == dict(original, title=SAVED)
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
    verify_content(text, data)
    assert PRIVATE.encode() not in raw
    print(f"PASS proposal UI {path.suffix} readback: Unicode path {len(str(path))} chars, {len(raw)} bytes, "
          "dates, parties, line, discount, terms, total 225.02, private note excluded")


def verify_content(text, data):
    compact = "".join(text.split())
    for item in (NUMBER, SAVED, data["documentDate"], data["validUntil"], "Учебный исполнитель", "Заказчик Орион",
                 "Сервисный выезд", "2,5", "100,01", "Скидка 10%", "За 14 дней", "После приёмки",
                 "Стоимость без НДС: 225,02", "Итого к оплате: 225,02"):
        assert "".join(item.split()) in compact, "Missing expected public value"
    assert not any("".join(s.split()) in compact for s in (PRIVATE, DRAFT, FIRST))


def probe_document(data):
    # Rebuild a known public synthetic request without forwarding the private card.
    amounts = dict(netMinor="22502", vatMinor="0", grossMinor="22502")
    tax = {"kind": "none"}
    party = dict(shortName="", inn="", kpp="", ogrn="", address="", contact="", paymentDetails="")
    contact = dict(fullName="", position="", phone="", email="")
    return dict(schemaVersion=1, number=NUMBER, title=SAVED, revision=1, currency="RUB",
                documentDate=data["documentDate"], validUntil=data["validUntil"],
                issuer=dict(party, name="Учебный исполнитель"), recipient=dict(party, name="Заказчик Орион"),
                addressee=contact, contact=contact, terms=dict(introduction="", conclusion="", delivery="За 14 дней",
                                                             payment="После приёмки"),
                lines=[dict(title="Сервисный выезд", description="", unit="усл.", quantity="2.5", unitPrice="100.01",
                            priceBasis="gross", discountPercent="10", tax=tax, **amounts)],
                totals=dict(pricingVersion="proposal-pricing/1", byTax=[dict(tax=tax, **amounts)], **amounts),
                layout=dict(style="standard", accentColor="#245C48", footer="",
                            show=dict(address=True, requisites=True, contact=True, signer=True)), attachments=[])


def installed_paths(base):
    runtime = base / "App/scanner-runtime"
    engine = runtime / "resources/engine/sbk-document-engine.exe"
    soffice = runtime / "resources/office/windows/program/soffice.exe"
    for file in (engine, soffice, runtime / "resources/resource-manifest.json"):
        assert file.resolve(strict=True) == file and file.is_file()
    cache = Path(os.environ["LOCALAPPDATA"]) / "SBKTools/runtime-cache"
    assert cache.resolve(strict=True) == cache and cache.is_dir()
    assert len(cache.drive) == 2
    assert not os.getenv("SCANDOCUMENT_SOFFICE") and not os.getenv("SCANDOCUMENT_OFFICE_CACHE")
    return runtime, engine, soffice, cache


def verify_office_cache(base, data):
    """Positive control for a pinned, fixed Windows candidate only, after UI shutdown."""
    runtime, engine, _, cache = installed_paths(base)
    private = cache / ("instance-" + str(uuid.uuid4()))
    private.mkdir()
    with ExitStack() as cleanup:
        cleanup.callback(shutil.rmtree, private)
        folder = private / "proposal-jobs" / str(uuid.uuid4())
        (folder / "assets").mkdir(parents=True)
        guard = private / "o-existing"
        guard.mkdir()
        (guard / "control").write_bytes(b"untouched")
        before = set(private.iterdir())
        prefix = "\\\\?\\"
        config = folder / "config.json"
        config.write_text(json.dumps(dict(document=probe_document(data), format="pdf", assets=[],
                                          workdir=prefix + str(folder)), ensure_ascii=False), encoding="utf-8")
        options = dict(os.environ, SCANDOCUMENT_RESOURCE_ROOT=str(runtime), SCANDOCUMENT_OFFICE_CACHE=str(private),
                       PYTHONDONTWRITEBYTECODE="1")
        observed = set()
        initialized = False
        start = time.monotonic()
        with subprocess.Popen([str(engine), "proposal", "--config", prefix + str(config)], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=options,
                              creationflags=subprocess.CREATE_NO_WINDOW) as child:
            try:
                while True:
                    try:
                        stdout, _ = child.communicate(timeout=0.1)
                        break
                    except subprocess.TimeoutExpired:
                        if time.monotonic() - start > 60:
                            raise TimeoutError("Proposal cache check exceeded 60 seconds") from None
                        for path in set(private.iterdir()) - before:
                            observed.add(path)
                            initialized |= (path / "user").is_dir()
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate()
        # Check the worker's own cleanup before the test removes its fixture.
        assert len(observed) == 1 and initialized, "No unique active LibreOffice user profile in instance cache"
        profile, = observed
        old_profile = folder / "office/office-profile"
        assert len(str(profile)) + 50 < len(str(old_profile)) and not old_profile.exists()
        assert set(private.iterdir()) == before and not profile.exists(), "Leaked LibreOffice profile"
        assert (guard / "control").read_bytes() == b"untouched", "Unrelated profile was modified"
        assert child.returncode == 0 and stdout.strip(), "Installed engine failed with short office profile"
        event = json.loads(stdout.splitlines()[-1])
        pdf = folder / "proposal.pdf"
        assert event["type"] == "complete" and event["outputPath"] == prefix + str(pdf)
        assert event["outputBytes"] == pdf.stat().st_size and event["sha256"] == hashlib.sha256(pdf.read_bytes()).hexdigest()
        for path in (folder / "proposal.docx", pdf):
            verify_export(path, data)
        print("PASS proposal cache " + json.dumps(dict(
            revision=os.environ["CANDIDATE_COMMIT"], jobChars=len(str(folder)), oldProfileChars=len(str(old_profile)),
            activeProfileChars=len(str(profile)), initialized=initialized, removed=True, siblingIntact=True,
            verified=True, elapsedMs=round((time.monotonic() - start) * 1000))), flush=True)


def probe_paths(base, root, data):
    """Only on the disposable runner, after the installed child closed. Log lengths, never paths."""
    from pypdf import PdfReader

    runtime, engine, soffice, cache = installed_paths(base)
    assert len(root.drive) == 2
    env = dict(os.environ, SCANDOCUMENT_RESOURCE_ROOT=str(runtime), PYTHONDONTWRITEBYTECODE="1")
    document = probe_document(data)
    failed = []
    with ExitStack() as cleanup:
        # Only newly created, unique directories are removed. Never inspect another
        # instance or borrow its profile, even on this synthetic Windows desktop.
        def instance(parent):
            private = parent / ("instance-" + str(uuid.uuid4()))
            private.mkdir()
            cleanup.callback(shutil.rmtree, private)
            return private

        def job(parent, short=False):
            folder = instance(parent)
            if not short:
                folder = folder / "proposal-jobs" / str(uuid.uuid4())
            (folder / "assets").mkdir(parents=True)
            return folder

        scratch = Path(cleanup.enter_context(tempfile.TemporaryDirectory(dir=root, prefix="qa-")))
        # Match the LocalAppData directory length on the runner temp drive.
        other = scratch / ("x" * (len(str(cache)) - len(str(scratch)) - 1))
        other.mkdir()
        assert len(str(other)) == len(str(cache))
        # Last two runs cross a long/short office profile with short/long I/O
        # on the very same verified DOCX, using only the installed bundled engine.
        for case in ("cache", "temp", "cache-short", "temp-short", "plain", "clean-env",
                     "long-io-short-profile", "short-io-long-profile"):
            folder = job(other if case.startswith("temp") else cache, case.endswith("-short") or case.startswith("short-io"))
            office = folder / "office"
            profile = (job(cache, case.endswith("short-profile")) / "office/office-profile"
                       if case.endswith("-profile") else office / "office-profile")
            result = {"case": case, "jobChars": len(str(folder)), "profileChars": len(str(profile)),
                      "sameDriveAsEngine": folder.drive == engine.drive, "sameDriveAsTemp": folder.drive == root.drive}
            prefix = "" if case == "plain" else "\\\\?\\"
            options = env.copy()
            if case == "clean-env":
                for key in ("PYTHONPATH", "PYTHONHOME", "SBK_TOOLS_WORKSPACE", "WEBVIEW2_USER_DATA_FOLDER",
                            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "SBK_ONEFILE_GUI_READY_TOKEN"):
                    options.pop(key, None)
            try:
                if case.endswith("-profile"):
                    office.mkdir()
                    profile.mkdir(parents=True)
                    out = office / "office-output"
                    out.mkdir()
                    input_file = office / "office-input.docx"
                    source, = (root / "Exports/editor").rglob("*.docx")
                    assert source.resolve(strict=True) == source
                    verify_export(source, data)
                    shutil.copyfile(source, input_file)
                    options.update(HOME=prefix + str(profile), TMPDIR=prefix + str(office),
                                   SAL_USE_VCLPLUGIN="svp", SAL_DISABLE_OPENCL="1")
                    for key in list(options):
                        if key.lower() in ("http_proxy", "https_proxy", "ftp_proxy", "all_proxy"):
                            del options[key]
                    command = [str(soffice), "-env:UserInstallation=" + profile.as_uri(), "--headless", "--invisible",
                               "--nologo", "--nodefault", "--nolockcheck", "--norestore", "--convert-to",
                               "pdf:writer_pdf_Export", "--outdir", prefix + str(out), prefix + str(input_file)]
                    proc = subprocess.run(command, cwd=prefix + str(office), env=options, stdin=subprocess.DEVNULL,
                                          capture_output=True, timeout=30,
                                          creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)
                    result.update(exit=proc.returncode, type="bundled-office")
                    assert proc.returncode == 0
                    # Raw Office output precedes the app's metadata pass. Validate text here.
                    reader = PdfReader(out / "office-input.pdf")
                    verify_content("".join(page.extract_text() or "" for page in reader.pages), data)
                else:
                    config = dict(document=document, format="pdf", assets=[], workdir=prefix + str(folder))
                    (folder / "config.json").write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
                    proc = subprocess.run([str(engine), "proposal", "--config", prefix + str(folder / "config.json")],
                                          env=options, stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
                    result["exit"] = proc.returncode
                    event = json.loads(proc.stdout.splitlines()[-1])
                    result["type"] = event["type"]
                    result["missingConversion"] = "не смог отобразить DOCX" in event.get("message", "")
                    assert proc.returncode == 0 and event["type"] == "complete"
                    for ext in (".docx", ".pdf"):
                        verify_export(folder / ("proposal" + ext), data)
                result["verified"] = True
            except Exception as exc:
                result["exception"] = type(exc).__name__
                failed.append(case)
            try:
                result["maxProfileChars"] = max((len(str(p)) for p in profile.rglob("*")), default=0)
            except OSError:
                result["maxProfileChars"] = None
            result["files"] = [p for p in ("proposal.docx", "proposal.pdf", "office/office-input.docx",
                                           "office/office-output/office-input.pdf") if (folder / p).is_file()]
            print("PROPOSAL PATH " + json.dumps(result), flush=True)
    assert not failed, "Installed worker failed for " + ", ".join(failed)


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
    assert stage in ("created", "dirty", "discarded", "saved", "viewer", "session-draft", "restart", "export", "final", "probe", "mouse")
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as conn:
        data = verify(conn, stage, root)
    requested = os.getenv("SBK_QA_PROPOSAL_CACHE_COMMIT")
    if stage == "probe" or (stage == "final" and requested):
        try:
            if stage == "probe":
                probe_paths(base, root, data)
            else:
                assert requested == os.environ["CANDIDATE_COMMIT"], "Mismatched cache-test candidate"
                verify_office_cache(base, data)
        except OSError as exc:
            raise RuntimeError(f"Proposal probe OS error {exc.errno}") from None
    if stage == "export":
        path = Path(output)
        assert path.resolve(strict=True) == path and path.is_relative_to(root / "Exports")
        assert path.suffix in (".pdf", ".docx") and path.is_file()
        verify_export(path, data)


if __name__ == "__main__":
    main(*sys.argv[1:])
