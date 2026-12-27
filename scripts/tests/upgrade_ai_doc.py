"""Read a synthetic Word 97 document with the updated Windows installation, offline."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
from pathlib import Path


OLE = bytes.fromhex("d0cf11e0a1b11ae1")
CONTENT = ("Проверка источника QA771", "Сумма 1398,72 руб.")


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main(*, analysis=False):
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_OS") != "Windows" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or not os.environ.get("RUNNER_TEMP") or not re.fullmatch("[a-f0-9]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only run on the isolated Windows upgrade runner")
    from docx import Document

    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    app = base / "App"
    resources = app / "scanner-runtime/resources"
    engine = resources / "engine/sbk-document-engine.exe"
    office = resources / "office/windows/program/soffice.exe"
    manifest = resources / "resource-manifest.json"
    for path in (app / ".sbk-tools-fast-installation", app / "SBK-Tools-Fast.exe", engine, office, manifest):
        require(path.resolve(strict=True) == path and path.is_file(), "Expected an isolated installation")
    entries = json.loads(manifest.read_text(encoding="utf-8"))["resources"]

    def verify():
        for binary in (engine, office):
            entry = entries[binary.relative_to(resources).as_posix()]
            require(entry["sizeBytes"] == binary.stat().st_size and entry["sha256"] == digest(binary),
                    "Installed binary differs from its manifest")

    verify()
    folder = base / ("AiAnalysis" if analysis else "AiDocCheck")
    folder.mkdir()
    profile = folder / "office"
    profile.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith("SCANDOCUMENT_") and
           k not in ("PYTHONPATH", "PYTHONHOME", "TESSDATA_PREFIX", "SBK_TOOLS_WORKSPACE")}
    env.update(SCANDOCUMENT_RESOURCE_ROOT=str(resources.parent), TEMP=str(folder), TMP=str(folder),
               TMPDIR=str(folder), HOME=str(profile), SAL_USE_VCLPLUGIN="svp", SAL_DISABLE_OPENCL="1",
               PYTHONDONTWRITEBYTECODE="1", HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
    original, source = folder / "fixture.docx", folder / "fixture.doc"
    document = Document()
    for line in CONTENT:
        document.add_paragraph(line)
    document.save(original)
    first_hash = digest(original)

    start = time.perf_counter()
    subprocess.run([str(office), "-env:UserInstallation=" + profile.as_uri(), "--headless", "--invisible",
                    "--nologo", "--nodefault", "--norestore", "--convert-to", "doc:MS Word 97",
                    "--outdir", str(folder), str(original)], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                   capture_output=True, timeout=30, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    require(source.read_bytes().startswith(OLE), "The installed converter did not produce Word 97 format")
    source_hash = digest(source)

    def extract(path, *, rejected=False, **options):
        before = digest(path)
        config = folder / "request.json"
        config.write_text(json.dumps({"inputPath": str(path), "protocolVersion": 2, **options}), encoding="utf-8")
        response = subprocess.run([str(engine), "extract", "--config", str(config)], cwd=folder, env=env,
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=25,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
        event = json.loads(response.stdout)
        require(before == digest(path), "Extraction changed the input bytes")
        if rejected:
            require(response.returncode != 0 and event.get("type") == "error" and event.get("class") == "ValueError"
                    and "DOC" in event.get("message", "") and not event.get("fragments"), "Invalid DOC accepted")
        else:
            require(response.returncode == 0 and event.get("type") == "extraction" and event["protocolVersion"] == 2,
                    "Expected the installed extraction protocol")
            require(event["fileName"] == path.name and event["sha256"] == before
                    and event["sizeBytes"] == path.stat().st_size, "Source identity was lost")
        return event

    result = extract(source)
    require(result["originalMimeType"] == "application/msword" and result["fragments"]
            and result["extractionEngineVersion"] == "sbk-local-extractor/2", "Missing original Word metadata")
    for line in CONTENT:
        require(line in result["extractedText"] and any(line in f["text"] for f in result["fragments"]),
                "Missing Cyrillic text or amount in Word fragments")
    print(f"PASS AI DOC Word 97 round trip, original MIME, SHA256, size and text, ms={round((time.perf_counter()-start)*1000)}")
    unchanged = extract(source, knownSha256=source_hash)
    require(unchanged["unchanged"] is True and unchanged["fragments"] == [], "Unchanged DOC was not recognized")
    print("PASS AI DOC identical bytes returned a cache hit with no repeated fragments")
    # Only an inert container identifier, with no executable content.
    wrong = folder / "wrong.doc"
    wrong.write_bytes(OLE + "Workbook\0".encode("utf-16le"))
    extract(wrong, rejected=True)
    require(digest(original) == first_hash and digest(source) == source_hash, "A source file changed")
    verify()
    print("PASS AI DOC non-Word container rejected, originals and installed binaries unchanged")
    if analysis:
        return folder, extract


if __name__ == "__main__":
    main()
