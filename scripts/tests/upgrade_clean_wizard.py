"""Drive only the child NSIS installer on a disposable GitHub Windows runner."""
import ctypes as c
from ctypes import wintypes as w
import hashlib
import os
from pathlib import Path
import runpy
import subprocess as sp
import sys
import time

if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
        or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
        or os.environ.get("RUNNER_OS") != "Windows" or not os.environ.get("RUNNER_TEMP")):
    raise RuntimeError("Only run in a disposable GitHub-hosted Windows job")
phase, exe, target = sys.argv[1:]
root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
package = Path(exe).resolve(strict=True)
install = Path(target).resolve(strict=phase == "update")
candidate = root / "candidate"
if (install != root / "qa-upgrade" / "App" or package.parent != candidate
        or list(candidate.glob("SBK-Tools-Fast-Setup-*-x64.exe")) != [package]):
    raise RuntimeError("Expected one candidate and an isolated installation path")
if phase == "update":
    if (not (install / ".sbk-tools-fast-installation").is_file()
            or not (install / "SBK-Tools-Fast.exe").is_file()
            or not (root / "qa-upgrade/ProductData/staff/attachments/qa-proof.txt").is_file()):
        raise RuntimeError("Expected the original installation and synthetic record")
elif (phase not in {"cancel", "clean"} or install.exists()
      or not (install.parent / "ProductData/qa-clean-proof.txt").is_file()):
    raise RuntimeError("Expected an unused installation path and synthetic clean-install record")
with package.open("rb") as binary:
    digest = hashlib.file_digest(binary, "sha256").hexdigest()
if Path(str(package) + ".sha256").read_text(encoding="utf-8-sig").strip() != f"{digest}  {package.name}":
    raise RuntimeError("Candidate checksum mismatch")
require_gui = runpy.run_path(str(Path(__file__).with_name("installer_progress_probe.py")))["require_gui"]
with package.open("rb") as binary:
    require_gui(binary.read(4096), package.name)
print(f"Wizard: verified candidate {package.name} SHA256={digest}")

user = c.WinDLL("user32", use_last_error=True)
kernel = c.WinDLL("kernel32", use_last_error=True)
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
def bind(dll, name, result, *args):
    method = getattr(dll, name)
    method.restype, method.argtypes = result, args
    return method

enum_windows = bind(user, "EnumWindows", w.BOOL, callback, w.LPARAM)
enum_children = bind(user, "EnumChildWindows", w.BOOL, w.HWND, callback, w.LPARAM)
owner = bind(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
visible = bind(user, "IsWindowVisible", w.BOOL, w.HWND)
enabled = bind(user, "IsWindowEnabled", w.BOOL, w.HWND)
minimized = bind(user, "IsIconic", w.BOOL, w.HWND)
control_id = bind(user, "GetDlgCtrlID", c.c_int, w.HWND)
item = bind(user, "GetDlgItem", w.HWND, w.HWND, c.c_int)
parent_of = bind(user, "GetParent", w.HWND, w.HWND)
style = bind(user, "GetWindowLongW", w.LONG, w.HWND, c.c_int)
class_name = bind(user, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
bounds = bind(user, "GetClientRect", w.BOOL, w.HWND, c.POINTER(w.RECT))
post = bind(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
send = bind(user, "SendMessageTimeoutW", c.c_size_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM,
            w.UINT, w.UINT, c.POINTER(c.c_size_t))

class ProcessEntry(c.Structure):
    _fields_ = [("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD),
                ("heap", c.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
                ("parent", w.DWORD), ("priority", w.LONG), ("flags", w.DWORD),
                ("name", w.WCHAR * 260)]

snapshot = bind(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)
first = bind(kernel, "Process32FirstW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
advance = bind(kernel, "Process32NextW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
close = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
open_process = bind(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
image = bind(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))
wait = bind(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)

def children():
    handle = snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if handle == c.c_void_p(-1).value:
        raise c.WinError(c.get_last_error())
    found = {}
    try:
        entry = ProcessEntry()
        entry.size = c.sizeof(entry)
        more = first(handle, c.byref(entry))
        while more:
            if entry.parent == setup.pid:
                found[entry.name.lower()] = entry.pid
            more = advance(handle, c.byref(entry))
        if c.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise c.WinError(c.get_last_error())
    finally:
        close(handle)
    return found

# Test an actual running extractor, not just its PE header. The observer has
# no console of its own. Only ERROR_INVALID_HANDLE proves the target has none.
observer = """
import ctypes as c, sys
k = c.WinDLL("kernel32", use_last_error=True)
if k.AttachConsole(int(sys.argv[1])):
    k.FreeConsole()
    sys.exit(1)
error = c.get_last_error()
sys.exit(0 if error == 6 else 1000 + error)
"""

def check_extractor():
    pid = children().get("sbk-installed-extractor.exe")
    if not pid:
        return False
    process = open_process(0x101000, False, pid)  # QUERY_LIMITED_INFORMATION | SYNCHRONIZE
    if not process:
        if c.get_last_error() == 87:  # Already finished preflight.
            return False
        raise c.WinError(c.get_last_error())
    try:
        path = c.create_unicode_buffer(32768)
        size = w.DWORD(len(path))
        if not image(process, 0, path, c.byref(size)):
            if wait(process, 0) == 0:
                return False
            raise c.WinError(c.get_last_error())
        helper = Path(path.value)
        # --check may finish very quickly. Require the real extraction phase.
        if not helper.with_name("payload.tar.zst").is_file():
            return False
        if children().get(helper.name.lower()) != pid or wait(process, 0) != 258:
            return False
        require_gui(helper.read_bytes(), helper.name)
        # A hidden console can still be attached. Start the observer detached
        # so its own console cannot make AttachConsole fail with access denied.
        probe = sp.run([sys.executable, "-I", "-S", "-c", observer, str(pid)],
                       creationflags=sp.DETACHED_PROCESS, timeout=10)
        if probe.returncode == 1:
            raise RuntimeError("The live extractor owns a console")
        if probe.returncode != 0:
            raise RuntimeError(f"Could not establish extractor console state, observer code={probe.returncode}")
        if wait(process, 0) != 258:  # WAIT_TIMEOUT: still running after the sample
            return False
        print(f"PASS extractor PID={pid} parent={setup.pid} GUI subsystem, no attached console")
        return True
    finally:
        close(process)

def owned(hwnd):
    pid = w.DWORD()
    return bool(hwnd and owner(hwnd, c.byref(pid)) and pid.value == setup.pid)

def windows(parent=None):
    found = []
    @callback
    def visit(hwnd, _):
        if owned(hwnd) and visible(hwnd):
            found.append(hwnd)
        return True
    if parent is None:
        enum_windows(visit, 0)
    elif owned(parent):
        enum_children(parent, visit, 0)
    return found

def kind(hwnd):
    name = c.create_unicode_buffer(128)
    class_name(hwnd, name, len(name))
    return name.value.lower()

def message(hwnd, code, param=0, data=0):
    result = c.c_size_t()
    if setup.poll() is not None or not owned(hwnd) or not visible(hwnd):
        raise RuntimeError("Installer control disappeared")
    if not send(hwnd, code, param, data, 2, 3000, c.byref(result)):  # SMTO_ABORTIFHUNG
        raise c.WinError(c.get_last_error())
    return result.value

def ready(dialog, button_id):
    button = item(dialog, button_id)
    return (owned(dialog) and visible(dialog) and enabled(dialog) and not minimized(dialog)
            and owned(button) and visible(button) and enabled(button))

def click(dialog, button_id, stage):
    if setup.poll() is not None or not ready(dialog, button_id):
        raise RuntimeError(f"Dialog changed before {stage}")
    target = item(dialog, button_id)
    if not owned(target) or not post(dialog, 0x0111, button_id, target):  # WM_COMMAND / BN_CLICKED
        raise RuntimeError(f"Cannot submit {stage}")
    print(f"Wizard: {stage}, elapsed={time.monotonic() - started:.2f}s")

def until(stage, find, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if setup.poll() is not None:
            raise RuntimeError(f"Installer exited during {stage}, code={setup.returncode}")
        result = find()
        if result:
            return result
        time.sleep(0.08)
    controls = [[(control_id(h), kind(h)) for h in windows(d)] for d in windows()]
    raise TimeoutError(f"Wizard timed out at {stage}, visible controls={controls}")

def dialog_with(*ids):
    return next((d for d in windows() if all(ready(d, i) for i in ids)), None)

def page_control(number):
    if ready(wizard, 1):
        return next((h for h in windows(wizard) if control_id(h) == number), None)

def check_directory(edit, expected):
    text = c.create_unicode_buffer(32768)
    message(edit, 0x000D, len(text), c.addressof(text))  # WM_GETTEXT, cross-process marshalled
    if not text.value or Path(text.value).resolve(strict=phase == "update") != expected:
        raise RuntimeError("Wizard destination is not the isolated installation")

def directory_round_trip(edit):
    page = parent_of(edit)
    browse = until("browse button", lambda: next(
        (h for h in windows(page) if kind(h) == "button" and enabled(h) and parent_of(h) == page), None))
    click(page, control_id(browse), "open folder picker")
    picker = until("folder picker", lambda: next(
        (d for d in windows() if d != wizard and ready(d, 2) and kind(d) == "#32770"), None))
    click(picker, 2, "cancel folder picker")
    until("return from picker", lambda: not owned(picker) and ready(wizard, 1))
    check_directory(edit, install)
    # Exercise WM_SETTEXT, EN_CHANGE and Back with a path containing spaces and Cyrillic.
    alternative = install.with_name("Проверка пути")
    for path in (alternative, install):
        value = c.create_unicode_buffer(str(path))
        message(edit, 0x000C, 0, c.addressof(value))
        until("valid destination", lambda: ready(wizard, 1))
        check_directory(edit, path)
        if path == alternative:
            click(wizard, 1, "temporary directory selection")
            until("components", lambda: page_control(1032))
            click(wizard, 3, "back to directory")
            edit = until("directory restored", lambda: page_control(1019))
            check_directory(edit, path)
    print("PASS picker cancellation, editable destination and Back preserve the intended path")

def select_components(tree):
    # TVM_GETNEXTITEM returns opaque handles. No cross-process pointers or desktop input.
    required = message(tree, 0x110A, 0)
    desktop = message(tree, 0x110A, 1, required)
    if not required or not desktop or message(tree, 0x1105) != 2:
        raise RuntimeError("Expected two installation components")

    def states():  # TVM_GETITEMSTATE, TVIS_STATEIMAGEMASK
        return tuple((message(tree, 0x1127, node, 0xF000) & 0xF000) >> 12
                     for node in (required, desktop))

    if states() != (5, 1):  # NSIS image indexes: required checked, optional unchecked
        raise RuntimeError(f"Incorrect component defaults: {states()}")
    message(tree, 0x110B, 9, desktop)  # TVM_SELECTITEM, TVGN_CARET
    if message(tree, 0x110A, 9) != desktop:
        raise RuntimeError("Could not select desktop shortcut")
    # In the optional second clean run, actively toggle the option off before
    # installing. The cancellation rehearsal exercises both states in every job.
    leave_unchecked = phase == "cancel" or (phase == "clean" and os.environ.get("SBK_QA_NO_DESKTOP") == "1")
    for expected in ([2, 1] if leave_unchecked else [2]):
        message(tree, 0x0102, 32, 1)  # WM_CHAR VK_SPACE, NSIS tree subclass
        until("desktop shortcut toggle", lambda: states() == (5, expected))
        print(f"PASS required component checked and locked, desktop selected={expected == 2}")

def run_wizard():
    global wizard
    if phase == "update":
        confirm = until("update prompt", lambda: dialog_with(6, 7), 120)
        click(confirm, 6, "confirm existing installation")
        wizard = until("welcome", lambda: dialog_with(1, 2) if not owned(confirm) else None)
    else:
        wizard = until("fresh welcome", lambda: dialog_with(1, 2), 120)
    if phase == "cancel":
        click(wizard, 2, "request cancellation")
        confirm = until("abort warning", lambda: dialog_with(6, 7))
        click(confirm, 7, "decline cancellation")
        until("welcome restored", lambda: not owned(confirm) and ready(wizard, 1))
    click(wizard, 1, "welcome")
    until("license", lambda: page_control(1000))
    click(wizard, 1, "license")
    edit = until("directory", lambda: page_control(1019))
    check_directory(edit, install)
    if phase == "cancel":
        directory_round_trip(edit)
    click(wizard, 1, "verified directory")
    tree = until("components", lambda: page_control(1032))
    if phase != "update":
        select_components(tree)
    if phase == "cancel":
        click(wizard, 2, "cancel at component selection")
        confirm = until("confirm cancellation", lambda: dialog_with(6, 7))
        click(confirm, 6, "confirm cancellation")
        if setup.wait(timeout=30) != 1 or owned(wizard) or owned(confirm) or children():
            raise RuntimeError(f"Unexpected cancellation result: {setup.returncode}")
        print("PASS cancellation declined, then accepted, wizard closed without child processes")
        return
    click(wizard, 1, "install selected components")

    requested = details = False
    sampled = False
    first_seen = last_seen = None
    def progress():
        nonlocal sampled, first_seen, last_seen, requested, details
        if not enabled(wizard) and any(d != wizard and enabled(d) for d in windows()):
            raise RuntimeError("Unexpected modal dialog during installation")
        controls = windows(wizard)
        for h in controls:
            if control_id(h) == 1004 and kind(h) == "msctls_progress32":
                if phase == "clean" and not details:
                    page = parent_of(h)
                    for child in controls:
                        if parent_of(child) != page:
                            continue
                        if kind(child) == "button" and enabled(child) and not requested:
                            click(page, control_id(child), "show installation details")
                            requested = True
                        if kind(child) == "syslistview32" and message(child, 0x1004):  # LVM_GETITEMCOUNT
                            details = True
                            print("PASS visible nonempty installation details")
                area = w.RECT()
                if (style(h, -16) & 8 and not minimized(wizard) and bounds(h, c.byref(area))
                        and area.right > 0 and area.bottom > 0):  # PBS_MARQUEE
                    last_seen = time.monotonic()
                    if first_seen is None:
                        first_seen = last_seen
                        print(f"Wizard: visible marquee {area.right}x{area.bottom}")
                    if not sampled:
                        sampled = check_extractor()
                return None
        if ready(wizard, 1):
            # NSIS finish page contains one auto-checkbox: MUI_FINISHPAGE_RUN.
            checks = [h for h in controls if kind(h) == "button" and style(h, -16) & 15 == 3]
            if len(checks) == 1 and enabled(checks[0]):
                return checks[0]
        return None

    run = until("installation and finish page", progress, 600)
    if phase == "clean" and (not requested or not details or message(run, 0x00F0) != 1):
        raise RuntimeError("Missing details action, installation log or default run option")
    if message(run, 0x00F0) == 1:  # BM_GETCHECK / BST_CHECKED
        message(run, 0x00F1, 0)    # BM_SETCHECK / BST_UNCHECKED
    if message(run, 0x00F0) != 0:
        raise RuntimeError("Could not disable automatic launch")
    if phase == "clean":
        message(run, 0x00F1, 1)
        if message(run, 0x00F0) != 1:
            raise RuntimeError("Could not enable automatic launch")
        click(wizard, 1, "finish and launch")
    else:
        click(wizard, 1, "finish without launching")
    if setup.wait(timeout=30) != 0 or owned(wizard):
        raise RuntimeError(f"Installer did not close normally, code={setup.returncode}")
    if phase == "clean":
        launched = children().get("sbk-tools-fast.exe")
        if not launched:
            raise RuntimeError("Finish page did not start the installed application")
        with (install.parent / "qa-first-launch.pid").open("x", encoding="ascii") as output:
            output.write(str(launched))
    elif "sbk-tools-fast.exe" in children():
        raise RuntimeError("Unexpected automatic application launch")
    if not sampled or first_seen is None or last_seen - first_seen < 0.25:
        raise RuntimeError("Missing sustained visible marquee or live extractor observation")
    launch = f"auto-launch PID={launched}" if phase == "clean" else "no auto-launch"
    print(f"PASS wizard closed normally, {launch}, marquee samples span {last_seen-first_seen:.2f}s")

started = time.monotonic()
# NSIS requires /D to be the last argument, unquoted even if it contains spaces.
setup = sp.Popen(f'"{package}" /D={install}', executable=str(package))
try:
    run_wizard()
finally:
    if setup.poll() is None:
        # Never stop any unrelated process by name, window title or path.
        setup.kill()
        setup.wait(timeout=15)
