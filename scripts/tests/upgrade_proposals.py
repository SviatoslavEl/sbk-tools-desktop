"""Read back four synthetic offers from the installed Windows document engine.

Use python -I scripts/tests/upgrade_proposals.py after upgrade_scanner.py.
Only the aggregate JSON report survives. No application profile or network input.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import struct
import subprocess
import tempfile
import time
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from PIL import Image
from pypdf import PdfReader

PRIVATE = "QA_PRIVATE_UNSELECTED"
PUBLIC = "Только выбранное приложение.".encode()
DRAFT = "ЧЕРНОВИК ДЛЯ ПРОВЕРКИ"
QUESTION = "Уточнить основание начала срока"
TOTALS = ("netMinor", "vatMinor", "grossMinor")


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def compact(text):
    return "".join(text.split())


def money(value):
    return f"{int(value) // 100},{int(value) % 100:02d}"


def amounts(net, tax):
    return dict(zip(TOTALS, map(str, (net, tax, net + tax)), strict=True))


def fixture(count, mode=None):
    company = dict(shortName="", inn="", kpp="", ogrn="", address="", contact="", paymentDetails="")
    contact = dict(fullName="", position="", phone="", email="")
    vat = {"kind": "vat", "rate": 20}
    totals = amounts(1000000 * count, 200000 * count)
    lines = [dict(title=f"Услуга QA{i:04d}", description="", unit="усл.", quantity="1",
                  unitPrice="12000", priceBasis="gross", discountPercent="0", tax=vat,
                  **amounts(1000000, 200000)) for i in range(1, count + 1)]
    data = dict(schemaVersion=1, number=f"КП-2030-{count}", revision=2, documentDate="2030-01-01",
                validUntil="2030-01-31", title="Акт сдачи‑приемки № 17", currency="RUB",
                issuer=dict(company, name="Тестовый исполнитель"), recipient=dict(company, name="Тестовый заказчик"),
                addressee=contact, contact=contact, lines=lines,
                totals=dict(pricingVersion="proposal-pricing/1", **totals, byTax=[dict(tax=vat, **totals)]),
                layout=dict(style="standard", accentColor="#245C48", footer="Контрольный образец",
                            show=dict(address=True, requisites=True, contact=True, signer=True)),
                attachments=[])
    if not mode:
        lines[0]["description"] = "Акт сдачи‑приемки, ₽ и №, буквы ЁЙ."
        data["terms"] = dict(introduction="", delivery="В течение 30 дней.", payment="После приёмки.", conclusion="")
        return data
    data["schemaVersion"] = 2
    data["commercial"] = {
        "version": 1, "mode": mode,
        "sections": [
            {"anchor": "s1", "title": "Состав работ", "blocks": [
                {"anchor": "s1b1", "kind": "paragraph", "style": "lead", "content": [
                    {"kind": "text", "text": "Перечень услуг. См. "},
                    {"kind": "local-ref", "target": "s2"}, {"kind": "text", "text": "."}]},
                {"anchor": "s1b2", "kind": "table", "columns": ["Результат", "Порядок передачи"],
                 "rows": [[[{"kind": "text", "text": "Отчёт"}],
                           [{"kind": "text", "text": "Согласно пункту "}, {"kind": "local-ref", "target": "s2b1"}]]]},
            ]},
            {"anchor": "s2", "title": "Сроки и оплата", "blocks": [
                {"anchor": "s2b1", "kind": "paragraph", "style": "body", "content": [
                    {"kind": "text", "text": "Передача через 30 дней."}]},
            ]},
        ],
        "unresolved": [{"section": "s2", "message": QUESTION}] if mode == "review-draft" else [],
    }
    return data


def prepare_zip(data, folder):
    # Three lines: 0.1 × 0.2, a trillion, and a half-kopeck rounding boundary.
    small = {"kind": "vat", "rate": 22}
    exempt = {"kind": "none"}
    data["lines"][0].update(quantity="0.1", unitPrice="0.2", priceBasis="net", tax=small, **amounts(2, 0))
    data["lines"][1].update(unitPrice="1000000000000", tax=exempt, **amounts(100000000000000, 0))
    data["lines"][2].update(quantity="3", unitPrice="0.005", tax=exempt, **amounts(2, 0))
    data["totals"].update(**amounts(100000000000004, 0), byTax=[
        dict(tax=small, **amounts(2, 0)), dict(tax=exempt, **amounts(100000000000002, 0))])
    data["layout"]["style"] = "compact"
    logo = folder / "logo.png"
    exif = Image.Exif()
    exif[0x013B] = PRIVATE
    Image.new("RGB", (400, 120), "#245C48").save(logo, exif=exif)
    chosen = folder / "selected.txt"
    chosen.write_bytes(PUBLIC)
    (folder / "excluded.txt").write_text(PRIVATE, encoding="utf-8")
    files = []

    def asset(path, name, mime):
        digest = sha(path.read_bytes())
        files.append({"path": str(path), "sha256": digest})
        return dict(fileName=name, sizeBytes=path.stat().st_size, sha256=digest, mimeType=mime)

    data["attachments"].append(asset(chosen, "Условия.txt", "text/plain"))
    data["layout"]["logo"] = asset(logo, "Логотип.png", "image/png")
    return files


def check_zip(folder, data):
    name = "Приложения/001-Условия.txt"
    expected = {"Коммерческое предложение.docx", "Коммерческое предложение.pdf", name, "Перечень.json"}
    with ZipFile(folder / "proposal.zip") as archive:
        require(len(archive.infolist()) == 4 and set(archive.namelist()) == expected, "Unexpected ZIP member")
        require(archive.read(name) == PUBLIC, "Attachment bytes changed")
        require(json.loads(archive.read("Перечень.json")) == {
            "schemaVersion": 1, "number": data["number"], "revision": data["revision"],
            "files": [dict(name=name, sizeBytes=len(PUBLIC), sha256=sha(PUBLIC))]}, "Wrong ZIP manifest")
        for ext in ("docx", "pdf"):
            require(archive.read("Коммерческое предложение." + ext) == (folder / ("proposal." + ext)).read_bytes(),
                    "ZIP does not contain the verified " + ext)


def glyph_bounds(raw, code):
    # TrueType directory offsets, loca → glyf. A valid Unicode map alone
    # cannot distinguish a real ruble sign from a replacement square.
    def read(fmt, offset):
        return struct.unpack_from(">" + fmt, raw, offset)[0]

    tables = {}
    for i in range(read("H", 4)):
        entry = 12 + i * 16
        tables[raw[entry:entry + 4]] = read("I", entry + 8)
    def glyph_index():
        # LibreOffice embeds a subset. Its character codes can differ from glyph IDs.
        cmap = tables[b"cmap"]
        for i in range(read("H", cmap + 2)):
            base = cmap + read("I", cmap + 8 + 8 * i)
            fmt = read("H", base)
            if fmt == 0 and code < 256:
                index = read("B", base + 6 + code)
            elif fmt == 6 and 0 <= code - read("H", base + 6) < read("H", base + 8):
                index = read("H", base + 10 + 2 * (code - read("H", base + 6)))
            elif fmt == 4:
                stride = read("H", base + 6)
                index = 0
                for end in range(base + 14, base + 14 + stride, 2):
                    first = read("H", end + stride + 2)
                    if first <= code <= read("H", end):
                        delta = read("h", end + 2 * stride + 2)
                        pos = end + 3 * stride + 2
                        step = read("H", pos)
                        mapped = read("H", pos + step + 2 * (code - first)) if step else code
                        index = (mapped + delta) % 65536 if mapped else 0
                        break
            else:
                continue
            if index:
                return index
        raise AssertionError(f"Embedded glyph not mapped for code {code}")

    glyph = glyph_index()
    long_offsets = read("H", tables[b"head"] + 50)
    start = tables[b"loca"] + glyph * (4 if long_offsets else 2)
    a, b = struct.unpack_from(">II" if long_offsets else ">HH", raw, start)
    require(a < b and glyph > 0, "Empty embedded glyph")
    return struct.unpack_from(">hhhhh", raw, tables[b"glyf"] + a * (1 if long_offsets else 2))


def check_fonts(pdf):
    # (contour count, xMin, yMin, xMax, yMax) from the pinned TTF resources.
    expected = {("Regular", "2011"): (-1, 40, 229, 282, 307), ("Regular", "20BD"): (2, 10, 0, 543, 714),
                ("Bold", "2011"): (-1, 28, 206, 291, 330), ("Bold", "20BD"): (2, 10, 0, 583, 714)}
    seen = set()
    for page in pdf.pages:
        for reference in page["/Resources"]["/Font"].get_object().values():
            font = reference.get_object()
            family = str(font["/BaseFont"]).split("+")[-1].lstrip("/")
            require(family in {"SBKProposalSans-Regular", "SBKProposalSans-Bold"}, "Substituted PDF font " + family)
            raw = font["/FontDescriptor"]["/FontFile2"].get_data()
            cmap = font["/ToUnicode"].get_data().decode("ascii")
            for code, char in re.findall(r"<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>", cmap):
                key = family.split("-")[-1], char.upper()
                if key in expected:
                    require(glyph_bounds(raw, int(code, 16)) == expected[key], f"Wrong glyph geometry {key}")
                    seen.add(key)
    require(seen == set(expected), "Required embedded glyphs absent")


def check_links(pdf):
    page_ids = {page.indirect_reference.idnum for page in pdf.pages}
    count = 0
    for page in pdf.pages:
        for ref in page.get("/Annots", []):
            annotation = ref.get_object()
            if annotation.get("/Subtype") != "/Link":
                continue
            destination = annotation.get("/Dest")
            if destination is None:
                action = annotation["/A"]
                require(action["/S"] == "/GoTo", "Unexpected external link")
                destination = action["/D"]
            target = destination.get_object()[0]
            require(target.idnum in page_ids and target.get_object()["/Type"] == "/Page", "Orphan PDF link")
            count += 1
    require(count >= 2, "Section or paragraph reference missing")


def check_text(data, fmt, text):
    mode = data.get("commercial", {}).get("mode")
    expected = [item["title"][-4:] for item in data["lines"]]
    totals = data["totals"]
    for value in (data["issuer"]["name"], data["recipient"]["name"], data["title"], data["number"],
                  data["documentDate"], data["validUntil"], "Стоимость без НДС:" + money(totals["netMinor"]),
                  "Итого к оплате:" + money(totals["grossMinor"])):
        require(compact(value) in text, f"{fmt}: missing {value}")
    for group in totals["byTax"]:
        label = f"НДС{group['tax']['rate']}%:" + money(group["vatMinor"]) if group["tax"]["kind"] == "vat" else (
            "БезНДС:" + money(group["grossMinor"]))
        require(label in text, f"{fmt}: missing {label}")
    require(re.findall(r"QA(\d{4})", text) == expected, f"{fmt}: missing, reordered or duplicated line")
    require((compact(DRAFT) in text) == (mode == "review-draft"), f"{fmt}: draft heading")
    require(text.count(compact(QUESTION)) == int(mode == "review-draft"), f"{fmt}: draft question")
    require(PRIVATE not in text and "relativePath" not in text, f"{fmt}: private material")
    if mode:
        for marker in ("раздел2", "Согласнопункту2.1", "Передачачерез30дней."):
            require(marker in text, f"{fmt}: missing {marker}")


def check_pair(folder, data, result):
    count = len(data["lines"])
    mode = data.get("commercial", {}).get("mode")
    docx = (folder / "proposal.docx").read_bytes()
    with ZipFile(io.BytesIO(docx)) as package:
        for name in package.namelist():
            require(PRIVATE.encode() not in package.read(name), "Private marker in DOCX")
        if data["layout"].get("logo"):
            require(any(n.startswith("word/media/") for n in package.namelist()), "DOCX logo absent")
    document = Document(io.BytesIO(docx))
    require(len(document.tables[0].rows) == count + 1, "Wrong number of DOCX rows")
    full_text = "".join(document.element.body.xpath(".//w:t/text()"))
    check_text(data, "DOCX", compact(full_text))
    raw = (folder / "proposal.pdf").read_bytes()
    pdf = PdfReader(io.BytesIO(raw))
    require(len(pdf.pages) == result["pageCount"] >= (2 if count >= 20 else 1), "PDF page count")
    require(pdf.metadata.title == data["title"] and not pdf.metadata.author, "Incorrect PDF metadata")
    require(PRIVATE.encode() not in raw and PRIVATE not in str(pdf.metadata), "Private marker in PDF")
    pages = [compact(page.extract_text() or "") for page in pdf.pages]
    require(all((compact(DRAFT) in page) == (mode == "review-draft") for page in pages), "Draft footer status")
    check_text(data, "PDF", "".join(pages))
    if mode:
        check_links(pdf)
    if count == 1:
        check_fonts(pdf)
        require("ЁЙ" in "".join(pages), "Cyrillic text changed")
    if data["layout"].get("logo"):
        require(any(ref.get_object().get("/Subtype") == "/Image" for page in pdf.pages
                    if "/XObject" in page["/Resources"] for ref in page["/Resources"]["/XObject"].values()), "PDF logo absent")
    else:
        require(len(result["previewPages"]) == len(pages), "Preview count")
        for index, path in enumerate(result["previewPages"], 1):
            require(Path(path).resolve() == folder / f"page-{index}.png", "Unexpected preview order or location")
            with Image.open(path) as image:
                require(image.format == "PNG" and image.width > 600 and image.height > 900, "Preview dimensions")
                low, high = image.convert("L").getextrema()
                require(low < 100 and high > 220, "Empty preview")
    return len(pages)


def exercise(engine, env, root, report):
    def call(label, command, **config):
        request = root / (label + ".json")
        request.write_text(json.dumps(config, default=str, ensure_ascii=False), encoding="utf-8")
        started = time.monotonic()
        proc = subprocess.run([str(engine), command, "--config", str(request)], cwd=root, env=env,
                              capture_output=True, timeout=100)
        ms = round((time.monotonic() - started) * 1000, 1)
        events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        require(events, f"{label}: no events, code={proc.returncode}")
        result = events[-1]
        report["operations"][label] = {"elapsedMs": ms, "event": result["type"], "exitCode": proc.returncode}
        print(f"PROPOSAL {label}: {ms} ms, event={result['type']}", flush=True)
        require(proc.returncode == 0 and result["type"] == "complete", f"{label}: {result.get('message')}")
        return result

    def passed(label, **details):
        report["verified"][label] = details
        print(f"PASS PROPOSAL {label} {json.dumps(details)}", flush=True)

    def verify_case(label, count, mode, fmt):
        folder = root / label
        (folder / "assets").mkdir(parents=True)
        data = fixture(count, mode)
        assets = prepare_zip(data, folder / "assets") if fmt == "zip" else []
        original = {p: sha(p.read_bytes()) for p in (folder / "assets").iterdir()}
        result = call(label, "proposal", document=data, workdir=folder, format=fmt, assets=assets)
        output = folder / ("proposal.zip" if fmt == "zip" else "proposal.pdf")
        require(Path(result["outputPath"]).resolve(strict=True) == output and
                output.stat().st_size == result["outputBytes"] and sha(output.read_bytes()) == result["sha256"],
                "Unexpected output path, size or digest")
        pages = check_pair(folder, data, result)
        if fmt == "zip":
            check_zip(folder, data)
            require(all(sha(p.read_bytes()) == digest for p, digest in original.items()), "Source changed")
        passed(label, lines=count, mode=mode or "standard", pages=pages, previews=len(result["previewPages"]),
               grossMinor=data["totals"]["grossMinor"], sha256=result["sha256"])

    def verify_submission():
        package = root / "submission"
        package.mkdir()
        (package / "КП.pdf").write_bytes((root / "preview-1/proposal.pdf").read_bytes())
        stats = call("check-submission", "checkSubmission", protocolVersion=2, inputPath=package, priceMinor=1200000,
                     vatRate=20, customer="Тестовый заказчик", required=[])
        require(stats["protocolVersion"] == 2 and stats["fileCount"] == stats["parsedCount"] == 1 and
                not stats["findings"] and stats["checks"]["price"] == 2 and stats["checks"]["vat"] == 1 and
                stats["checks"]["customer"] == 1, f"Submission mismatch: {stats['checks']}, {len(stats['findings'])} findings")
        passed("check-submission", **stats["checks"], findings=0)

    errors = []
    for case in [("preview-1", 1, None, "preview"), ("check-submission",), ("preview-20", 20, "review-draft", "preview"),
                 ("zip", 3, None, "zip"), ("preview-1000", 1000, "final", "preview")]:
        try:
            if case[0] == "check-submission":
                verify_submission()
            else:
                verify_case(*case)
        except Exception as exc:
            print(f"FAIL PROPOSAL {case[0]} {type(exc).__name__}: {exc}", flush=True)
            errors.append(exc)
    if errors:
        raise ExceptionGroup("Proposal checks failed", errors)


def main():
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_OS") != "Windows" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or not os.environ.get("RUNNER_TEMP")):
        raise RuntimeError("Only run in a disposable GitHub-hosted Windows job")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    app = root / "qa-upgrade/App"
    runtime = app / "scanner-runtime"
    resources = runtime / "resources"
    engine = resources / "engine/sbk-document-engine.exe"
    for path in (app / ".sbk-tools-fast-installation", app / "sbk-scanner-worker.exe", engine,
                 resources / "office/windows/program/soffice.exe", resources / "resource-manifest.json"):
        require(path.resolve(strict=True) == path and path.is_file(), "Expected an isolated installed application")
    folder = root / "sbk-proposals-results"
    folder.mkdir()
    report = {"revision": os.environ.get("CANDIDATE_COMMIT"), "engineSha256": sha(engine.read_bytes()),
              "operations": {}, "verified": {}, "complete": False}
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(dir=root, prefix="qa-kp-") as private:
            env = {key: value for key, value in os.environ.items()
                   if key not in {"PYTHONPATH", "PYTHONHOME", "TESSDATA_PREFIX", "SBK_TOOLS_WORKSPACE"}
                   and not key.startswith("SCANDOCUMENT_")}
            env.update(SCANDOCUMENT_RESOURCE_ROOT=str(runtime), PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1",
                       TEMP=private, TMP=private, TMPDIR=private,
                       HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
            exercise(engine, env, Path(private), report)
        report["complete"] = True
    finally:
        report["elapsedMs"] = round((time.monotonic() - started) * 1000, 1)
        print(f"PROPOSAL total {report['elapsedMs']} ms", flush=True)
        (folder / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
