"""Extra visible NSIS checks after upgrade_clean.ps1, only in its disposable clean job."""
from contextlib import closing, contextmanager
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sqlite3
import stat
import subprocess as sp
import time
import uuid

HERE = Path(__file__).resolve().parent
UI = runpy.run_path(str(HERE / "installer_dialogs.py"))
require = UI["require"]
require_gui = runpy.run_path(str(HERE / "installer_progress_probe.py"))["require_gui"]
PRODUCT = UI["PRODUCT"]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def snapshot(*roots):
    # Include empty directories. Never follow links outside the synthetic trees.
    entries = {}

    def visit(path):
        info = path.stat(follow_symlinks=False)
        require(not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, "Redirected test file")
        if stat.S_ISDIR(info.st_mode):
            entries[path] = None
            for child in path.iterdir():
                visit(child)
        else:
            require(stat.S_ISREG(info.st_mode), "Unexpected file type")
            entries[path] = digest(path)

    for root in roots:
        visit(root)
    return entries


def check_registration(install, version):
    import winreg

    keys = {
        r"Software\SBK\ToolsFast": {"InstallDir": str(install), "StartMenuFolder": PRODUCT},
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\ru.sbk.tools.fast": {
            "DisplayName": PRODUCT, "DisplayVersion": version, "InstallLocation": str(install),
            "DisplayIcon": str(install / "SBK-Tools-Fast.exe"),
            "UninstallString": f'"{install / "uninstall.exe"}"',
            "QuietUninstallString": f'"{install / "uninstall.exe"}" /S',
        },
    }
    for key, fields in keys.items():
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
            for name, value in fields.items():
                require(winreg.QueryValueEx(handle, name)[0] == value, f"Unexpected registration: {name}")


def verified_copy(source, folder, expected):
    target = folder / source.name
    require(not target.exists() and source.resolve(strict=True) == source, "Invalid source or destination")
    shutil.copyfile(source, target)
    require(digest(target) == expected, "Temporary executable does not match the verified package")
    with target.open("rb") as stream:
        require_gui(stream.read(4096), target.name)
    return target


@contextmanager
def child_process(exe, arguments, folder, env):
    # NSIS /D= and _?= must be last, with the path unquoted even when it contains spaces.
    require(exe.resolve(strict=True) == exe and folder.resolve(strict=True) == folder, "Redirected executable")
    local = dict(env, TEMP=str(folder), TMP=str(folder), TMPDIR=str(folder))
    child = sp.Popen(f'"{exe}"{arguments}', executable=str(exe), cwd=folder, env=local)
    try:
        yield UI["Wizard"](child, UI["Native"]())
    finally:
        if child.poll() is None:
            child.kill()  # Only this child handle, never a process selected by name.
            child.wait(timeout=15)


def restart(app, folder, env, revision, data):
    token = str(uuid.uuid4())
    marker = folder / f"SBKTools-ready-{token}.marker"
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    started = time.monotonic()
    with child_process(app, "", folder, dict(env, SBK_ONEFILE_GUI_READY_TOKEN=token)) as window:
        while not (marker.is_file() and window.windows()):
            require(window.process.poll() is None and time.monotonic() - started < 60, "Missing application window")
            time.sleep(.15)
        elapsed = round(1000 * (time.monotonic() - started))
        pid = window.process.pid
        sp.run([shell, "-NoProfile", "-File", HERE / "upgrade_ui.ps1", "-Child", str(pid),
                "-Revision", revision, "-Phase", "initialize"], timeout=120, env=env, check=True)
        require(window.process.poll() is None, "Application exited before normal close")
        command = rf"""
$ErrorActionPreference = 'Stop'
$app = Get-Process -Id {pid}
if ($app.Path -ne (Join-Path $env:RUNNER_TEMP 'qa-upgrade\App\SBK-Tools-Fast.exe')) {{ throw 'Wrong image' }}
$assistants = Get-CimInstance Win32_Process -Filter 'ParentProcessId = {pid}' |
    Where-Object Name -In 'MeshCentralAssistant.exe','EnotDesk-win-x64.exe'
if ($assistants -or !$app.CloseMainWindow()) {{ throw 'Unexpected assistant or application close failure' }}
"""
        sp.run([shell, "-NoProfile", "-Command", command], check=True, timeout=30, env=env)
        window.exit(0)
    databases = list(data.glob("*/data.sqlite3"))
    require(len(databases) >= 7, "Missing test databases")
    for path in databases:
        require(path.resolve(strict=True) == path, "Unexpected database location")
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
                    and db.execute("PRAGMA user_version").fetchone() == (3,), "Invalid synthetic database")
    return {"pid": pid, "readyMs": elapsed, "databases": len(databases)}


# The Windows shell tree on some hosted images has no UIA SelectionPattern.
# Ask MSAA for the name of the native caret item, without reading foreign
# memory or sending any action from this observer.
TREE_READER = r"""
using System;
using System.Runtime.InteropServices;
using Accessibility;

public static class FolderTreeReader {
    [DllImport("oleacc.dll")]
    static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IAccessible value);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp,
        uint flags, uint timeout, out IntPtr result);

    static IntPtr Query(IntPtr tree, uint message, IntPtr parameter) {
        IntPtr result;
        if (SendMessageTimeout(tree, message, parameter, IntPtr.Zero, 2, 2000, out result) == IntPtr.Zero)
            throw new InvalidOperationException("Tree query timed out");
        return result;
    }

    public static string SelectedName(IntPtr tree) {
        IntPtr item = Query(tree, 0x110A, new IntPtr(9)); // TVGN_CARET
        if (item == IntPtr.Zero) return null;
        Guid iid = typeof(IAccessible).GUID;
        IAccessible client;
        Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(tree, 0xFFFFFFFC, ref iid, out client));
        if (client == null) return null;
        object selected = client.accSelection;
        string name = null;
        var element = selected as IAccessible;
        if (element != null) name = element.get_accName(0);
        else if (selected is int && (int)selected != 0) name = client.get_accName(selected);
        if (String.IsNullOrEmpty(name)) {
            // TVM_MAPHTREEITEMTOACCID takes the item in wParam.
            IntPtr id = Query(tree, 0x112B, item);
            if (id != IntPtr.Zero) name = client.get_accName(id.ToInt32());
        }
        return item == Query(tree, 0x110A, new IntPtr(9)) ? name : null;
    }
}
"""


def wait_tree_name(wizard, tree, expected):
    # SHBrowseForFolder expands its initial path asynchronously. A deep enough
    # TVGN_CARET can still be one of the intermediate folders. Read the actual
    # selected item in this HWND only. Keep all interaction in the PID guard.
    require(wizard.ready(tree) and wizard.kind(tree) == "systreeview32", "Folder tree disappeared")
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    command = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes')
$owner = Get-Process -Id ([int]$env:SBK_PICKER_PID)
$handle = [IntPtr]::new([long]$env:SBK_PICKER_TREE)
$tree = [Windows.Automation.AutomationElement]::FromHandle($handle)
$pattern = $null
if (!$tree.TryGetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern, [ref]$pattern)) {
    Add-Type -AssemblyName Accessibility
    Add-Type -TypeDefinition $env:SBK_PICKER_READER -ReferencedAssemblies ([Accessibility.IAccessible].Assembly.Location)
    Write-Host 'Picker: reading the native selection through MSAA'
}
$timer = [Diagnostics.Stopwatch]::StartNew()
$matchesInRow = 0
do {
    if ($owner.HasExited -or $tree.Current.ProcessId -ne $owner.Id -or
        $tree.Current.NativeWindowHandle -ne $handle.ToInt32() -or $tree.Current.ClassName -ine 'SysTreeView32') {
        throw 'Folder tree no longer belongs to the installer'
    }
    try {
        $name = $null
        if ($pattern) {
            $items = $pattern.Current.GetSelection()
            if ($items.Length -eq 1 -and $items[0].Current.ProcessId -eq $owner.Id) {
                $name = $items[0].Current.Name
            }
        } else {
            $name = [FolderTreeReader]::SelectedName($handle)
        }
        if ($name -ceq $env:SBK_PICKER_EXPECTED) {
            $matchesInRow++
            if ($matchesInRow -ge 3) { exit 0 }
        } else { $matchesInRow = 0 }
    } catch [Windows.Automation.ElementNotAvailableException] { $matchesInRow = 0 }
    Start-Sleep -Milliseconds 100
} while ($timer.ElapsedMilliseconds -lt 10000)
throw ('The expected folder did not become the stable selection, observed length=' + $name.Length)
"""
    env = dict(os.environ, SBK_PICKER_PID=str(wizard.process.pid), SBK_PICKER_TREE=str(tree),
               SBK_PICKER_EXPECTED=expected, SBK_PICKER_READER=TREE_READER)
    sp.run([shell, "-NoProfile", "-NonInteractive", "-Command", command], check=True, timeout=20, env=env)
    require(wizard.process.poll() is None and wizard.ready(tree), "Folder tree owner changed")
    print(f"Picker verified stable tree selection {ascii(expected)}")


def check_directory_field(wizard, edit, expected, stage):
    # The native picker closes before NSIS finishes handling its result.
    # Require the full path to remain correct, never rewrite the edit to pass.
    start = time.monotonic()
    consecutive = 0
    previous = None
    while time.monotonic() - start < 5:
        actual = wizard.text(edit)
        if actual != previous:
            previous = actual
            prefix = str(expected.parents[2]) + "\\"
            tail = ascii(actual[len(prefix):]) if actual.startswith(prefix) else "<outside test subtree>"
            print(f"Directory {stage}: expected={len(str(expected))}, actual={len(actual)}, tail={tail}")
        if actual.removesuffix("\\") == str(expected):
            consecutive += 1
            if consecutive == 3:
                return
        else:
            consecutive = 0
        time.sleep(.1)
    raise RuntimeError(f"Directory {stage}: did not retain the exact selected path {ascii(str(expected))}")


def select_parent(wizard, edit, initial):
    # NSIS initializes the tree to the current directory. Select its existing
    # parent, named exactly like the NSIS suffix, so it must not be added twice.
    require(Path(wizard.text(edit)) == initial, "Incorrect starting directory")
    parent_of = UI["bind"](c.WinDLL("user32"), "GetParent", w.HWND, w.HWND)
    page = parent_of(edit)
    # A group box also has the Win32 class Button. Select the command
    # by its caption instead of assuming there is only one enabled button.
    buttons = [(h, wizard.text(h).replace("&", "").strip()) for h in wizard.windows(page)
               if wizard.kind(h) == "button" and parent_of(h) == page and wizard.ready(h)]
    commands = [h for h, caption in buttons if caption.casefold().startswith(("обзор", "browse"))]
    require(len(commands) == 1, f"Unexpected directory controls: {[(wizard.api.number(h), t) for h,t in buttons]}")
    browse = commands[0]
    wizard.click(page, wizard.api.number(browse))
    picker = wizard.dialog(2, exclude=wizard.main)
    tree = wizard.wait("folder tree", lambda: next((h for h in wizard.windows(picker)
                       if wizard.kind(h) == "systreeview32" and wizard.ready(h)), None))

    def caret():
        return wizard.message(tree, 0x110A, 9)  # TVM_GETNEXTITEM, TVGN_CARET

    wait_tree_name(wizard, tree, initial.name)
    seed = caret()
    require(seed, "Missing initial selection")
    target = wizard.message(tree, 0x110A, 3, seed)  # TVGN_PARENT
    ancestor = target
    for _ in range(4):
        require(ancestor, "Unexpected shallow folder tree")
        ancestor = wizard.message(tree, 0x110A, 3, ancestor)
    require(ancestor and caret() == seed, "Initial folder changed before selecting the parent")
    require(wizard.message(tree, 0x110B, 9, target), "Could not select the parent folder")  # TVM_SELECTITEM
    wizard.wait("selected parent", lambda: caret() == target and wizard.ready(wizard.api.item(picker, 1)))
    wait_tree_name(wizard, tree, initial.parent.name)
    require(caret() == target and wizard.message(tree, 0x110A, 3, seed) == target,
            "Folder tree changed before confirmation")
    wizard.dismiss(picker, 1)
    check_directory_field(wizard, edit, initial.parent, "after OK")


def browse_copy(package, folder, env, logs):
    selected = (folder / "Тест длинного пути с пробелами и кириллицей" /
                "Установка в выбранный каталог организации" / "SBK Tools Fast")
    initial = selected / "Начальная папка"
    initial.mkdir(parents=True)
    require(initial.resolve(strict=True) == initial and 130 <= len(str(selected)) < 225, "Invalid path fixture")
    before = snapshot(selected)
    log = folder / "SBK-Tools-Fast-Install-Error.log"
    try:
        with child_process(package, f" /D={initial}", folder, env) as wizard:
            # The full package verifies its CRC before showing the welcome page.
            start = time.monotonic()
            while not any(wizard.ready(wizard.api.item(h, 1)) and wizard.ready(wizard.api.item(h, 2))
                          for h in wizard.windows()):
                require(wizard.process.poll() is None and time.monotonic() - start < 120, "Missing welcome page")
                time.sleep(.1)
            wizard.main = wizard.dialog(1, 2)
            wizard.click(wizard.main, 1)
            wizard.control(1000)
            wizard.click(wizard.main, 1)
            select_parent(wizard, wizard.control(1019), initial)
            wizard.click(wizard.main, 1)
            wizard.control(1032)
            wizard.click(wizard.main, 3)
            check_directory_field(wizard, wizard.control(1019), selected, "after Back")
            wizard.click(wizard.main, 2)
            wizard.click(wizard.dialog(6, 7), 6)
            wizard.exit(1)
    finally:
        if log.is_file():
            shutil.copyfile(log, logs / "followup-path.log")
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
    require(len(lines) == 1 and lines[0].startswith("Installer initialized. Destination: ")
            and snapshot(selected) == before, "Unexpected extraction, warning or folder change")
    return len(str(selected))


def shortcut_paths(no_desktop):
    desktop = Path(os.environ["USERPROFILE"]) / "Desktop"
    menu = Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs" / PRODUCT
    links = (menu / f"{PRODUCT}.lnk", menu / f"Удалить {PRODUCT}.lnk")
    current = desktop / f"{PRODUCT}.lnk"
    if no_desktop:
        legacy = desktop / f"{PRODUCT} \u2014 быстрый запуск.lnk"
        require(desktop.is_dir() and not os.path.lexists(current) and not os.path.lexists(legacy),
                "Unexpected desktop shortcut after unchecked installation")
        return links
    return (current, *links)


def main():
    require(os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_OS") == "Windows" and os.environ.get("GITHUB_JOB") == "clean"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and os.environ.get("RUNNER_TEMP"),
            "Only run after upgrade_clean.ps1 on a disposable GitHub Windows runner")
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    revision = os.environ["CANDIDATE_COMMIT"]
    base, logs = root / "qa-upgrade", root / "sbk-clean-logs"
    install, data, browser = base / "App", base / "ProductData", base / "BrowserProfile"
    proof = data / "qa-clean-proof.txt"
    app, uninstall = install / "SBK-Tools-Fast.exe", install / "uninstall.exe"
    package, = (root / "candidate").glob("SBK-Tools-Fast-Setup-*-x64.exe")
    sidecar = Path(str(package) + ".sha256")
    for path in (base, install, data, proof, logs, logs / "clean.log", logs / "cancel.log",
                 base / "qa-first-launch.pid", app, uninstall, install / ".sbk-tools-fast-installation",
                 package, sidecar):
        require(path.resolve(strict=True) == path, "Unexpected isolated fixture location")
    require(browser.resolve() == browser and proof.read_text(encoding="utf-8-sig").strip()
            == "Synthetic workspace sentinel", "Expected an isolated clean workspace")
    match = re.fullmatch(r"SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe", package.name)
    require(match and re.fullmatch("[0-9a-f]{40}", revision), "Expected a CI test package")
    version = match[1]
    check_registration(install, version)
    fingerprint = digest(package)
    require(sidecar.read_text(encoding="utf-8-sig").strip() == f"{fingerprint}  {package.name}",
            "Wrong package fingerprint")
    no_desktop = os.environ.get("SBK_QA_NO_DESKTOP") == "1"
    env = dict(os.environ, SBK_TOOLS_WORKSPACE=str(data), WEBVIEW2_USER_DATA_FOLDER=str(browser),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--force-renderer-accessibility")
    work = base / "qa-clean-followup"
    cancel, launch, browse = work / "cancel", work / "launch", work / "browse"
    work.mkdir()
    for folder in (cancel, launch, browse):
        folder.mkdir()
    report = {"revision": revision, "version": version, "sha256": fingerprint, "desktopRequested": not no_desktop}
    try:
        print(f"Verified package {package.name} SHA256={fingerprint}")
        before = snapshot(install, data, *shortcut_paths(no_desktop))
        external = verified_copy(uninstall, cancel, before[uninstall])
        # _?= prevents delegation. Send only IDCANCEL, never the confirmation button.
        with child_process(external, f" _?={install}", cancel, env) as wizard:
            wizard.click(wizard.dialog(1, 2), 2)
            wizard.exit(1)
        require(snapshot(install, data, *shortcut_paths(no_desktop)) == before, "Cancellation changed files, links or data")
        check_registration(install, version)
        report["cancelUninstall"] = {"exitCode": 1, "unchangedEntries": len(before)}
        print(f"PASS uninstall cancelled, registration and {len(before)} paths and file hashes unchanged")
        result = restart(app, launch, env, revision, data)
        require(digest(proof) == before[proof], "Application changed the proof file")
        report["restart"] = result
        print(f"PASS after cancellation: application window, revision, normal exit, proof, {result}")
        setup = verified_copy(package, browse, fingerprint)
        current_data = snapshot(data)
        length = browse_copy(setup, browse, env, logs)
        require(snapshot(data) == current_data and snapshot(install, *shortcut_paths(no_desktop))
                == {p: v for p, v in before.items() if not p.is_relative_to(data)}, "Browse altered a test tree")
        check_registration(install, version)
        report["browse"] = {"pathLength": length, "exitCode": 1}
        print(f"PASS Browse selected {length} characters including Cyrillic and spaces, Next and Back preserved "
              "the exact directory, no extraction or modification")
    finally:
        with (logs / "followup.json").open("x", encoding="utf-8") as file:
            json.dump(report, file, indent=2)


if __name__ == "__main__":
    main()
