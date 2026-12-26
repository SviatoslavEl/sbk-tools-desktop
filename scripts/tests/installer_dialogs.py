"""Exercise the small NSIS fixture left by test_windows_installer_regressions.ps1.

Run only on the same disposable Windows runner. No desktop-wide input, external
programs or production installations. Every command targets our own child PID.
"""
from __future__ import annotations

import ctypes as c
from ctypes import wintypes as w
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
from contextlib import contextmanager


REPO = Path(__file__).resolve().parents[2]
FIXTURE = b"SBK installer test fixture\n"
PRODUCT = "СБК Инструменты"


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def snapshot(folder):
    return {str(p.relative_to(folder)): sha256(p.read_bytes()).hexdigest() if p.is_file() else "dir"
            for p in folder.rglob("*")}


def bind(dll, name, result, *args):
    method = getattr(dll, name)
    method.restype, method.argtypes = result, args
    return method


class Native:
    def __init__(self):
        user = c.WinDLL("user32", use_last_error=True)
        kernel = c.WinDLL("kernel32", use_last_error=True)
        self.callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        self.top = bind(user, "EnumWindows", w.BOOL, self.callback, w.LPARAM)
        self.nested = bind(user, "EnumChildWindows", w.BOOL, w.HWND, self.callback, w.LPARAM)
        self.pid = bind(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
        self.visible = bind(user, "IsWindowVisible", w.BOOL, w.HWND)
        self.enabled = bind(user, "IsWindowEnabled", w.BOOL, w.HWND)
        self.item = bind(user, "GetDlgItem", w.HWND, w.HWND, c.c_int)
        self.number = bind(user, "GetDlgCtrlID", c.c_int, w.HWND)
        self.style = bind(user, "GetWindowLongW", w.LONG, w.HWND, c.c_int)
        self.kind = bind(user, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
        self.post = bind(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
        self.send = bind(user, "SendMessageTimeoutW", c.c_size_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM,
                         w.UINT, w.UINT, c.POINTER(c.c_size_t))
        self.open_file = bind(kernel, "CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID,
                              w.DWORD, w.DWORD, w.HANDLE)
        self.close = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)

    def verify_lock(self, path):
        # Probe DELETE permission only. Do not actually delete, rename or write.
        probe = self.open_file(str(path), 0x10000, 7, None, 3, 0x80, None)
        if probe != c.c_void_p(-1).value:
            self.close(probe)
            raise RuntimeError("The test handle did not block replacement")
        require(c.get_last_error() == 32, "Expected ERROR_SHARING_VIOLATION")

    @contextmanager
    def lock(self, path):
        # GENERIC_READ, SHARE_READ | SHARE_WRITE, OPEN_EXISTING. No SHARE_DELETE.
        handle = self.open_file(str(path), 0x80000000, 3, None, 3, 0x80, None)
        if handle == c.c_void_p(-1).value:
            raise c.WinError(c.get_last_error())
        try:
            self.verify_lock(path)
            yield
        finally:
            require(self.close(handle), "Test lock disappeared")


class Wizard:
    def __init__(self, process, api):
        self.process, self.api = process, api

    def owned(self, h):
        pid = w.DWORD()
        return bool(h and self.api.pid(h, c.byref(pid)) and pid.value == self.process.pid)

    def windows(self, parent=None):
        hits = []

        @self.api.callback
        def visit(h, _):
            if self.owned(h) and self.api.visible(h):
                hits.append(h)
            return True

        if parent is None:
            self.api.top(visit, 0)
        elif self.owned(parent):
            self.api.nested(parent, visit, 0)
        return hits

    def kind(self, h):
        name = c.create_unicode_buffer(96)
        self.api.kind(h, name, len(name))
        return name.value.lower()

    def wait(self, stage, predicate):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            require(self.process.poll() is None, f"Unexpected exit at {stage}: {self.process.returncode}")
            result = predicate()
            if result:
                return result
            time.sleep(.04)
        controls = [[(self.kind(c), self.api.number(c), self.api.enabled(c)) for c in self.windows(h)]
                    for h in self.windows()]
        raise TimeoutError(f"{stage}: visible controls {controls}")

    def ready(self, h):
        return self.owned(h) and self.api.visible(h) and self.api.enabled(h)

    def dialog(self, *buttons, exclude=None):
        return self.wait(f"dialog {buttons}", lambda: next((h for h in self.windows()
                         if h != exclude and self.ready(h) and self.kind(h) == "#32770"
                         and all(self.ready(self.api.item(h, i)) for i in buttons)), None))

    def control(self, number):
        return self.wait(f"control {number}", lambda: next((h for h in self.windows(self.main)
                         if self.api.number(h) == number and self.ready(self.main)), None))

    def message(self, h, code, param=0, data=0):
        result = c.c_size_t()
        require(self.process.poll() is None and self.owned(h) and self.api.visible(h), "Stale window")
        if not self.api.send(h, code, param, data, 2, 3000, c.byref(result)):
            raise c.WinError(c.get_last_error())
        return result.value

    def text(self, h):
        buf = c.create_unicode_buffer(65536)
        self.message(h, 0x000D, len(buf), c.addressof(buf))  # WM_GETTEXT, marshalled by User32
        return buf.value

    def post(self, h, code, param, data=0):
        require(self.process.poll() is None and self.ready(h), "Stale or disabled window")
        if not self.api.post(h, code, param, data):
            raise c.WinError(c.get_last_error())

    def click(self, h, number):
        button = self.wait(f"button {number}", lambda: self.api.item(h, number)
                           if self.ready(h) and self.ready(self.api.item(h, number)) else None)
        require(self.ready(button) and self.api.item(h, number) == button, "Button changed")
        self.post(h, 0x0111, number, button)  # WM_COMMAND / BN_CLICKED
        print(f"Wizard PID={self.process.pid}, dialog={h}, button={number}", flush=True)

    def dismiss(self, h, number):
        self.click(h, number)
        self.wait("modal dismissal", lambda: not self.owned(h) and self.ready(self.main))

    def welcome(self):
        prompt = self.dialog(6, 7)
        self.click(prompt, 6)
        self.wait("update accepted", lambda: not self.owned(prompt))
        self.main = self.dialog(1, 2)

    def components(self, destination):
        self.welcome()
        self.click(self.main, 1)
        self.control(1000)
        self.click(self.main, 1)
        require(Path(self.text(self.control(1019))) == destination, "Wrong installation destination")
        self.click(self.main, 1)
        self.control(1032)

    def finish(self):
        def run_box():
            boxes = [h for h in self.windows(self.main) if self.kind(h) == "button"
                     and self.api.style(h, -16) & 0xF == 3 and self.ready(h)]
            return boxes[0] if len(boxes) == 1 and self.ready(self.api.item(self.main, 1)) else None
        checkbox = self.wait("finish page", run_box)
        self.message(checkbox, 0x00F1, 0)
        require(self.message(checkbox, 0x00F0) == 0, "Launch option did not turn off")
        self.click(self.main, 1)
        self.exit(0)

    def exit(self, expected):
        code = self.process.wait(timeout=20)
        require(code == expected, f"Expected exit {expected}, got {code}")


def regression():
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or not os.environ.get("RUNNER_TEMP")):
        raise RuntimeError("Only run after the isolated GitHub Windows regression suite")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    sandbox, = [p for p in root.glob("sbk-installer-regression-*")
                if re.fullmatch(r"sbk-installer-regression-[0-9a-f-]{36}", p.name)]
    results = root / "sbk-installer-regression-results"
    stage = sandbox / "compiler"
    package = stage / "SBK-Tools-Fast-Setup.exe"
    for path in (results, sandbox, stage, package):
        require(path.resolve(strict=True) == path, "Unexpected fixture location")
    cases = json.loads((results / "results.json").read_text(encoding="utf-8-sig"))
    require(all(row["result"] == "passed" for row in cases) and
            any(row["name"] == "visible-update-wizard-and-live-extractor" for row in cases), "Need the tested fixture")
    require((stage / "windows-installed.nsi").read_bytes() == (REPO / "scripts/windows-installed.nsi").read_bytes(),
            "Unexpected NSIS template")
    binary = package.read_bytes()
    for payload in ("payload.tar.zst", "sbk-installed-extractor.exe"):
        require((stage / payload).read_bytes() in binary, f"Missing original {payload}")
    api = Native()
    base = sandbox / "dialogs"
    base.mkdir()
    target = base / "СБК Tools isolated"
    program = target / "SBK-Tools-Fast.exe"
    locked = target / "scanner-runtime/resources/ocr/windows/bin/tesseract.exe"
    data = target / "ProductData"
    external = base / "cancel-uninstall.exe"
    log_name = "SBK-Tools-Fast-Install-Error.log"
    checks = []

    @contextmanager
    def run(label, *, silent=False, uninstall=False):
        work = base / label
        work.mkdir()
        log = work / log_name
        exe = external if uninstall else package
        args = f"_?={target}" if uninstall else ("/S " if silent else "") + f"/D={target}"
        start = time.monotonic()
        child = subprocess.Popen(f'"{exe}" {args}', executable=str(exe), cwd=work,
                                 env={**os.environ, "TEMP": str(work), "TMP": str(work)})
        entry = {"case": label, "pid": child.pid, "passed": False}
        checks.append(entry)
        try:
            yield Wizard(child, api), log
            require(child.poll() is not None, "Wizard still open")
            # transaction.rs keeps a stable file for the OS lock across installations.
            pending = [p.name for p in base.glob(".sbk-tools-fast-*")
                       if not (re.fullmatch(r"\.sbk-tools-fast-installer-lock-[a-f0-9]{64}", p.name)
                               and p.is_file() and not p.is_symlink() and p.stat().st_size == 0)]
            require(not pending and not (target / ".sbk-tools-fast-update-pending").exists(),
                    f"Unfinished installation transaction: {pending}")
            entry["passed"] = True
            print(f"PASS {label}", flush=True)
        finally:
            if child.poll() is None:
                child.kill()  # Never stop any other PID, including a process holding a lock.
                child.wait(timeout=10)
            entry.update(exitCode=child.returncode, seconds=round(time.monotonic() - start, 3))
            if log.is_file():
                shutil.copyfile(log, results / f"dialog-{label}.log")
            (results / "dialogs.json").write_text(json.dumps(checks, indent=2), encoding="utf-8")

    with run("seed", silent=True) as (wizard, log):
        wizard.exit(0)
        require(program.read_bytes() == locked.read_bytes() == FIXTURE, "Expected synthetic program components")
        require((target / ".sbk-tools-fast-installation").is_file(), "Fixture not marked")
    program.write_bytes(b"synthetic old application")
    locked.write_bytes(b"synthetic old OCR")
    data.mkdir()
    (data / "settings.json").write_text('{"scale":125}', encoding="utf-8")
    (data / "records.json").write_text('[{"amount":100000}]', encoding="utf-8")
    (data / "Акт.txt").write_bytes(b"synthetic attachment")
    (target / "user-file.txt").write_bytes(b"synthetic unrelated file")
    original, preserved = snapshot(target), snapshot(data)
    shortcut = Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs" / PRODUCT / f"{PRODUCT}.lnk"
    link = shortcut.read_bytes()

    def unchanged():
        require(snapshot(target) == original and shortcut.read_bytes() == link, "Installation, data or link changed")

    def no_extraction(log, *, rejected_path=False):
        detail = log.read_text(encoding="utf-8", errors="replace")
        require(detail.startswith("Installer initialized. Destination: "), "Missing NSIS initialization record")
        if rejected_path:
            require("\nDirectory is not writable: " in detail, "Missing directory diagnostic after NSIS header")
        require(not any(marker in detail for marker in ("Extractor ", "Preflight (", "Staging: ")),
                "Unexpected extraction")
        unchanged()

    with run("decline-update") as (wizard, log):
        wizard.click(wizard.dialog(6, 7), 7)
        wizard.exit(2)  # .onInit aborts before the wizard begins.
        no_extraction(log)

    with run("cancel-while-locked") as (wizard, log):
        wizard.components(target)
        with api.lock(locked):
            wizard.click(wizard.main, 1)
            warning = lock_warning(wizard, log, 1)
            wizard.dismiss(warning, 2)
            # Failure page has Close (IDCANCEL) enabled and Next disabled.
            wizard.wait("aborted installation", lambda: wizard.ready(api.item(wizard.main, 2))
                        and not wizard.ready(api.item(wizard.main, 1)))
            wizard.click(wizard.main, 2)
            wizard.exit(2)
            api.verify_lock(locked)
            unchanged()

    with run("retry-then-release") as (wizard, log):
        wizard.components(target)
        with api.lock(locked):
            wizard.click(wizard.main, 1)
            first = lock_warning(wizard, log, 1)
            wizard.click(first, 4)
            wizard.wait("first alert closed", lambda: not wizard.owned(first))
            second = lock_warning(wizard, log, 2)
            api.verify_lock(locked)
            unchanged()
        wizard.click(second, 4)
        wizard.finish()
        detail = log.read_text(encoding="utf-8", errors="replace")
        require(detail.count("Preflight (stable directory):") == 3 and detail.count("Staging: ") == 1
                and "Application components replaced" in detail, "Retry did not complete exactly one transaction")
        require(locked.read_bytes() == program.read_bytes() == FIXTURE, "Old program or OCR component remains")
        require(snapshot(data) == preserved and (target / "user-file.txt").read_bytes() == b"synthetic unrelated file",
                "Update changed synthetic data or unrelated files")
    original, link = snapshot(target), shortcut.read_bytes()

    # NSIS _?= keeps the uninstaller in our child process, without a detached copy.
    shutil.copyfile(target / "uninstall.exe", external)
    with run("decline-uninstall", uninstall=True) as (wizard, log):
        wizard.click(wizard.dialog(1, 2), 2)
        wizard.exit(1)
        unchanged()

    with run("close-and-escape") as (wizard, log):
        wizard.welcome()
        wizard.post(wizard.main, 0x0112, 0xF060)  # WM_SYSCOMMAND / SC_CLOSE
        wizard.dismiss(wizard.dialog(6, 7), 7)
        wizard.post(api.item(wizard.main, 1), 0x0100, 0x1B, 0x00010001)  # WM_KEYDOWN / Escape
        wizard.click(wizard.dialog(6, 7), 6)
        wizard.exit(1)
        no_extraction(log)

    with run("navigation-and-directory-recovery") as (wizard, log):
        wizard.welcome()
        wizard.post(api.item(wizard.main, 1), 0x0100, 0x0D, 0x001C0001)  # WM_KEYDOWN / Enter
        licence = wizard.control(1000)
        wizard.click(wizard.main, 3)
        wizard.wait("back to welcome", lambda: not wizard.owned(licence) and wizard.ready(api.item(wizard.main, 1)))
        wizard.click(wizard.main, 1)
        licence = wizard.control(1000)
        wizard.message(licence, 0x0115, 7)  # WM_VSCROLL / SB_BOTTOM
        end = (REPO / "LICENSE").read_text(encoding="utf-8").splitlines()[-1]
        require(wizard.message(licence, 0x00CE) > 0 and wizard.text(licence).strip().endswith(end),
                "Licence did not scroll or the final line is missing")
        wizard.click(wizard.main, 1)
        edit = wizard.control(1019)
        # Compare the complete original record, including the destination.
        no_extraction(log)
        initial = log.read_bytes()
        blocker = base / "unavailable"
        # Create a file where a parent directory was expected *after* NSIS has
        # accepted the path. This exercises the second validation on Next.
        put_directory(wizard, edit, blocker / "App")
        blocker.write_bytes(b"synthetic path conflict")
        wizard.click(wizard.main, 1)
        # A single-button MB_OK message box can expose IDCANCEL (2) so
        # Escape closes it. Check the actual warning before using its only button.
        warning = wizard.dialog(exclude=wizard.main)
        controls = wizard.windows(warning)
        buttons = [h for h in controls if wizard.kind(h) == "button" and wizard.ready(h)]
        text = " ".join(wizard.text(h) for h in controls if wizard.kind(h) == "static")
        require(len(buttons) == 1 and api.number(buttons[0]) in (1, 2)
                and "нет прав записи или путь недоступен" in text and "Выберите папку" in text,
                "Unexpected directory warning or ambiguous dismissal button")
        no_extraction(log, rejected_path=True)
        before_retry = log.read_bytes()
        require(before_retry.startswith(initial), "Directory error overwrote the initial diagnostic")
        wizard.dismiss(warning, api.number(buttons[0]))
        put_directory(wizard, wizard.control(1019), target)
        wizard.click(wizard.main, 1)
        wizard.control(1032)
        wizard.click(wizard.main, 2)
        wizard.click(wizard.dialog(6, 7), 6)
        wizard.exit(1)
        require(blocker.read_bytes() == b"synthetic path conflict", "Path conflict file changed")
        require(log.read_bytes() == before_retry, "The log changed after the corrected path was cancelled")
        no_extraction(log, rejected_path=True)
        print("PASS initialization and directory diagnostics preserved, no extraction", flush=True)


def put_directory(wizard, edit, path):
    value = c.create_unicode_buffer(str(path))
    wizard.message(edit, 0x000C, 0, c.addressof(value))  # WM_SETTEXT
    wizard.wait("valid destination", lambda: wizard.ready(wizard.api.item(wizard.main, 1)))
    require(Path(wizard.text(edit)) == path, "Directory edit truncated its contents")


def lock_warning(wizard, log, attempt):
    warning = wizard.dialog(4, 2)  # IDRETRY / IDCANCEL
    text = " ".join(wizard.text(h) for h in wizard.windows(warning) if wizard.kind(h) == "static")
    require(all(t in text for t in ("tesseract.exe", "Windows 32", "Повторить", log.name)),
            "Visible warning does not identify the file, sharing violation, retry action and diagnostic")
    detail = log.read_text(encoding="utf-8", errors="replace")
    require(detail.count("Preflight (stable directory):") == attempt and "Staging: " not in detail,
            "Unexpected preflight retry count or early staging")
    bar, = [h for h in wizard.windows(wizard.main) if wizard.api.number(h) == 1004]
    require(not wizard.api.style(bar, -16) & 8, "Marquee still running while awaiting a decision")
    return warning


if __name__ == "__main__":
    regression()
