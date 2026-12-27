"""Installed Windows UIA. Only the empty-profile catalog and readiness probe are simulated."""

from __future__ import annotations

import hashlib
import json
import os
import runpy
import secrets
import subprocess
import time
import zipfile
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer

# The shared fixture builder enforces the disposable Windows runner and verifies installed binaries.
DOC = runpy.run_path(str(Path(__file__).with_name("upgrade_ai_doc.py")))
require, digest = DOC["require"], DOC["digest"]
SYSTEM_SHA256 = "dc9b5c757fbee345277cf7c095b9186c0b62a950bb74a05d0c21ce5a019dc3c6"
MODEL = "qa-offline"
PROBE = "Проверка связи. Ответь только словом ОК."


def workbook(path):
    package = "http://schemas.openxmlformats.org/package/2006/relationships"
    rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    with zipfile.ZipFile(path, "x") as archive:
        archive.writestr("[Content_Types].xml", f"""
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="{mime}.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="{mime}.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="{mime}.worksheet+xml"/>
</Types>""")
        archive.writestr("_rels/.rels", f'<Relationships xmlns="{package}"><Relationship Id="r1" '
                         f'Type="{rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        archive.writestr("xl/_rels/workbook.xml.rels", f'<Relationships xmlns="{package}">'
                         f'<Relationship Id="r1" Type="{rel}/worksheet" Target="worksheets/sheet1.xml"/>'
                         f'<Relationship Id="r2" Type="{rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>')
        archive.writestr("xl/workbook.xml", f'<workbook xmlns="{sheet}" xmlns:r="{rel}"><sheets>'
                         '<sheet name="Смета" sheetId="1" r:id="r1"/>'
                         '<sheet name="Архив" sheetId="2" state="hidden" r:id="r2"/></sheets></workbook>')
        for i, label in enumerate(("Текущая цена", "Старый расчёт QA18"), 1):
            value = '<c r="B1"><v>13841.25</v></c>' if i == 1 else ""
            archive.writestr(f"xl/worksheets/sheet{i}.xml", f'<worksheet xmlns="{sheet}"><sheetData>'
                             f'<row r="1"><c r="A1" t="inlineStr"><is><t>{label}</t></is></c>{value}</row>'
                             '</sheetData></worksheet>')


def valid_probe(body):
    try:
        system = body["messages"][0]["content"]
        return hashlib.sha256(system.encode("utf-8")).hexdigest() == SYSTEM_SHA256 and body == {
            "model": MODEL, "stream": False, "options": {"num_predict": 2048},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": PROBE}],
        }
    except (AttributeError, IndexError, KeyError, TypeError):
        return False


class ProbeHandler(BaseHTTPRequestHandler):
    timeout = 4

    def log_message(self, *_):
        pass  # Never persist headers, path or request data.

    def handle_one_request(self):
        super().handle_one_request()
        self.close_connection = True

    def do_GET(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            require(self.client_address[0] == "127.0.0.1" and self.headers.get("Host") == self.server.host
                    and not any(h in self.headers for h in ("Authorization", "Transfer-Encoding", "Cookie")),
                    "Unexpected probe headers")
            if self.server.completed == 0:
                require(self.command == "GET" and self.path == self.server.prefix + "/api/tags"
                        and length == 0, "Expected only an empty catalog request")
                response = {"models": [{"name": MODEL}]}
            else:
                require(self.server.completed == 1 and self.command == "POST"
                        and self.path == self.server.prefix + "/api/chat" and 0 < length <= 4096,
                        "Expected only a bounded readiness probe")
                require(valid_probe(json.loads(self.rfile.read(length))), "Unexpected probe content")
                response = {"done": True, "done_reason": "stop", "message": {"content": "ОК"}}
            payload = json.dumps(response, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            self.server.completed += 1
        except (AssertionError, ValueError, OSError):
            self.server.rejected = True
            self.send_error(403)

    do_POST = do_GET

    def send_error(self, code, *args, **kwargs):
        self.server.rejected = True
        super().send_error(code, "Unexpected request")


def exercise(folder, role):
    exe = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    marker = folder / f"{role}.closed"
    nonce = secrets.token_hex(16)
    require(not marker.exists(), "Duplicate readiness marker")
    # TCPServer binds a literal address without resolving a hostname or creating a background listener.
    server = TCPServer(("127.0.0.1", 0), ProbeHandler)
    try:
        server.timeout = 0.25
        server.completed, server.rejected = 0, False
        server.host = f"127.0.0.1:{server.server_address[1]}"
        server.prefix = "/" + nonce
        # The workflow runs under PowerShell 7. Its module path cannot be used to
        # discover Desktop 5.1's Get-FileHash and UI Automation dependencies.
        env = {k: v for k, v in os.environ.items() if k.upper() != "PSMODULEPATH"}
        env.update(PSModulePath=str(exe.parent / "Modules"), SBK_AI_CHECK_ROLE=role,
                   SBK_AI_CHECK_ENDPOINT=f"http://{server.host}{server.prefix}")
        child = subprocess.Popen([str(exe), "-NoProfile", "-NonInteractive", "-File",
                                  str(Path(__file__).with_name("upgrade_ai.ps1")), "-Phase", "Analysis"],
                                 env=env, stdin=subprocess.DEVNULL)
        deadline = time.monotonic() + 55
        while server.completed < 2 and not server.rejected and child.poll() is None and time.monotonic() < deadline:
            server.handle_request()
    finally:
        server.server_close()
    if server.completed == 2 and not server.rejected:
        marker.write_text(nonce, encoding="ascii")
        print(f"PASS AI {role} simulated local catalog and fixed probe only. Listener closed before files.", flush=True)
    else:
        print(f"FAIL AI {role} simulated service completed={server.completed}, rejected={server.rejected}", flush=True)
    result = child.wait()
    return result == 0 and server.completed == 2 and not server.rejected


def main():
    folder, extract = DOC["main"](analysis=True)
    path = folder / "fixture.xlsx"
    workbook(path)
    sources = {p: digest(p) for p in (path, folder / "fixture.doc")}
    visible = extract(path)
    require(visible["extractedText"] == "Текущая цена\t13841.25" and
            [s["included"] for s in visible["sheets"]] == [True, False]
            and [s["state"] for s in visible["sheets"]] == ["visible", "hidden"], "Wrong default XLSX content")
    both = extract(path, includeHiddenSheets=True, selectedSheets=["1", "2"])
    require(" ".join(both["extractedText"].split()) == "Текущая цена 13841.25 Старый расчёт QA18"
            and [s["included"] for s in both["sheets"]] == [True, True]
            and [f["sheetId"] for f in both["fragments"]] == ["1", "2"]
            and both["fragments"][1]["includedByUser"] is True, "Wrong explicit XLSX content")
    print("PASS AI installed XLSX visible/hidden selection, text, provenance and SHA256", flush=True)
    results = []
    for role in ("editor", "viewer"):
        try:
            results.append(exercise(folder, role))
        finally:
            require(all(digest(p) == before for p, before in sources.items()), "Analysis modified an input")
            print(f"PASS AI {role} DOC and XLSX SHA256 unchanged", flush=True)
    require(all(results), "Installed analysis checks failed")


if __name__ == "__main__":
    main()
