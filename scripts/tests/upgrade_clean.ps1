# Run in a second, fresh GitHub-hosted job with the same verified candidate.
# The VM is discarded by CI. Never uninstall or remove ProductData from this test.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run in a disposable GitHub-hosted Windows job'
}
$root = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$install = Join-Path $root 'App'
$logs = Join-Path $env:RUNNER_TEMP 'sbk-clean-logs'
if ((Test-Path -LiteralPath $root) -or (Test-Path -LiteralPath $logs)) { throw 'Need a fresh VM' }
$files = @(Get-ChildItem -LiteralPath "$env:RUNNER_TEMP\candidate" -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ($files.Count -ne 1 -or $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$' -or
    !($files[0].Name -match '^SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe$')) {
    throw 'Expected one test candidate and its full Git revision'
}
$version = $Matches[1]
$package = $files[0].FullName
$appExe = Join-Path $install 'SBK-Tools-Fast.exe'
$uninstallExe = Join-Path $install 'uninstall.exe'
$settings = 'HKCU:\Software\SBK\ToolsFast'
$registration = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ru.sbk.tools.fast'
$name = 'СБК Инструменты'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) $name
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcut = Join-Path $desktop "$name.lnk"
$legacy = Join-Path $desktop ($name + ' ' + [char]0x2014 + ' быстрый запуск.lnk')
if ($env:SBK_QA_NO_DESKTOP -and $env:SBK_QA_NO_DESKTOP -notin @('0', '1')) {
    throw 'Set SBK_QA_NO_DESKTOP to 1 for the unchecked clean install, 0 or unset for the default'
}
$noDesktop = $env:SBK_QA_NO_DESKTOP -eq '1'
$env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'BrowserProfile'
$env:TMP = $env:TEMP = Join-Path $root 'Temp'
$diagnostic = Join-Path $env:TEMP 'SBK-Tools-Fast-Install-Error.log'
$proof = Join-Path $env:SBK_TOOLS_WORKSPACE 'qa-clean-proof.txt'

function Assert-NoInstallation {
    foreach ($path in @($install, $settings, $registration, $menu, $shortcut, $legacy, (Join-Path $root 'Проверка пути'))) {
        if (Test-Path -LiteralPath $path) { throw "Expected an unused path: $path" }
    }
}

function Assert-Proof {
    if ((Get-FileHash -LiteralPath $proof).Hash -ne $hash) { throw 'Synthetic workspace file changed' }
    if ($noDesktop -and ((Test-Path -LiteralPath $shortcut) -or (Test-Path -LiteralPath $legacy))) {
        throw 'A desktop shortcut appeared despite the unchecked option'
    }
    if ((Test-Path -LiteralPath "$install\.sbk-tools-fast-update-pending") -or
        (Get-ChildItem -LiteralPath $root -Force | Where-Object Name -Match '^\.sbk-tools-fast-(installing|previous)-')) {
        throw 'Installation left a recovery journal or staging directories'
    }
}

function Invoke-Wizard([string]$Phase) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        python -I -u "$PSScriptRoot/upgrade_clean_wizard.py" $Phase $package $install
        if ($LASTEXITCODE -ne 0) { throw "Wizard test failed at $Phase" }
    } finally {
        if (Test-Path -LiteralPath $diagnostic) {
            Copy-Item -LiteralPath $diagnostic -Destination (Join-Path $logs "$Phase.log")
        }
    }
    $report = Get-Content -LiteralPath $diagnostic -Raw
    if ($report -notmatch 'Installer initialized\.') { throw 'Missing NSIS initialization log' }
    if ($Phase -eq 'cancel') {
        if ($report -match 'Extractor |Staging:') { throw 'Cancellation started extraction' }
    } elseif (!$report.Contains('Preflight (stable directory):') -or
              !$report.Contains('Application components replaced') -or $report.Contains('ERROR:')) {
        throw 'Missing or failed extraction stages'
    }
    Assert-Proof
    Write-Host "PASS $Phase wizard and diagnostic log in $($timer.ElapsedMilliseconds) ms"
}

function Assert-Installation {
    $product = Get-ItemProperty -LiteralPath $settings
    $entry = Get-ItemProperty -LiteralPath $registration
    if ($product.InstallDir -ne $install -or $product.StartMenuFolder -ne $name -or
        $entry.DisplayName -ne $name -or $entry.DisplayVersion -ne $version -or
        $entry.InstallLocation -ne $install -or $entry.DisplayIcon -ne $appExe -or
        $entry.UninstallString -ne ('"' + $uninstallExe + '"') -or
        $entry.QuietUninstallString -ne ('"' + $uninstallExe + '" /S')) {
        throw 'Incorrect installation registration'
    }
    # Read the stored Unicode paths without resolving, executing or repairing the .lnk.
    Add-Type -Path (Join-Path $PSScriptRoot 'InstallerRegressionShortcuts.cs')
    $shell = New-Object -ComObject WScript.Shell
    $links = @("$menu\$name.lnk", "$menu\Удалить $name.lnk")
    if (!$noDesktop) { $links = @($shortcut) + $links }
    foreach ($link in $links) {
        $target = if ($link -eq "$menu\Удалить $name.lnk") { $uninstallExe } else { $appExe }
        if (!(Test-Path -LiteralPath $link -PathType Leaf)) { throw "Shortcut absent: $link" }
        $info = [InstallerRegressionShortcuts]::Read($link)
        $legacyTarget = try { $shell.CreateShortcut($link).TargetPath } catch { 'unavailable' }
        Write-Host "Shortcut $link native=$($info.TargetPath) directory=$($info.WorkingDirectory) automation=$legacyTarget"
        if ($info.TargetPath -ne $target -or $info.WorkingDirectory -ne $install -or
            $info.Arguments -or !(Test-Path -LiteralPath $info.TargetPath -PathType Leaf)) {
            throw "Incorrect target, working directory or arguments: $link"
        }
    }
    foreach ($path in @($appExe, $uninstallExe, "$install\.sbk-tools-fast-installation",
                        "$install\sbk-scanner-worker.exe", "$install\scanner-runtime\resources\resource-manifest.json",
                        "$install\licenses\NSIS-COPYING", "$install\LICENSE", "$install\THIRD_PARTY_LICENSES.md")) {
        if ((Get-Item -LiteralPath $path -Force).Length -le 0) { throw "Empty package file: $path" }
    }
    foreach ($component in 'enotdesk', 'meshcentral_assistant') {
        python -I "$PSScriptRoot/../stage_$component.py" --root $install --verify
        if ($LASTEXITCODE -ne 0) { throw "Invalid installed component: $component" }
    }
    $checked = if ($noDesktop) { 'no desktop shortcut and both Start menu shortcut targets' }
               else { 'desktop and Start menu shortcut targets' }
    Write-Host "PASS $version registration, $checked, licences and packaged assistants"
}

function Test-Application([string]$Stage) {
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = if ($Stage -eq 'first') {
        Get-Process -Id ([int](Get-Content -LiteralPath "$root\qa-first-launch.pid" -Raw))
    } else {
        Start-Process -FilePath $appExe -PassThru
    }
    # Start-Process can return before the image path becomes queryable.
    # Refetch this exact PID and require the expected path before using its window.
    $started = [Diagnostics.Stopwatch]::StartNew()
    $pidToCheck = $app.Id
    do {
        if ($app.HasExited) { throw "Early exit at $Stage before image verification, status $($app.ExitCode)" }
        $owner = Get-Process -Id $pidToCheck -ErrorAction Stop
        if ($owner.Path) { break }
        Start-Sleep -Milliseconds 100
    } while ($started.Elapsed.TotalSeconds -lt 10)
    if ($owner.Path -ne $appExe -or $app.HasExited) {
        throw "Unexpected executable at $Stage for PID $pidToCheck, reported '$($owner.Path)', expected '$appExe'"
    }
    Write-Host "PASS $Stage confirmed PID $pidToCheck path $($owner.Path) in $($started.ElapsedMilliseconds) ms"
    $app = $owner
    try {
        $deadline = (Get-Date).AddSeconds(60)
        do {
            if ($app.HasExited) { throw "Premature application exit during $Stage" }
            $app.Refresh()
            if ((Test-Path -LiteralPath $marker) -and $app.MainWindowHandle -ne 0 -and
                @(Get-ChildItem -LiteralPath $env:SBK_TOOLS_WORKSPACE -Filter data.sqlite3 -Recurse).Count -ge 7) { break }
            if ((Get-Date) -ge $deadline) { throw "Missing ready signal, window or databases during $Stage" }
            Start-Sleep -Milliseconds 150
        } while ($true)
        powershell.exe -NoProfile -File "$PSScriptRoot/upgrade_ui.ps1" -Child $app.Id -Revision $env:CANDIDATE_COMMIT -Phase initialize
        if ($LASTEXITCODE -ne 0) { throw "UI Automation failed at $Stage" }
        $assistants = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id)" |
            Where-Object Name -In 'MeshCentralAssistant.exe','EnotDesk-win-x64.exe'
        if ($assistants) { throw 'Unexpected assistant child process' }
    } finally {
        $app.Refresh()
        if (!$app.HasExited) {
            if (!$app.CloseMainWindow() -or !$app.WaitForExit(20000)) { throw 'Application did not close normally' }
        }
    }
    Assert-Proof
    @'
import os, sqlite3
from pathlib import Path
root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade/ProductData"
dbs = sorted(root.glob("*/data.sqlite3"))
if len(dbs) < 7:
    raise RuntimeError("Missing workspace databases")
for path in dbs:
    if path.resolve(strict=True) != path:
        raise RuntimeError("Unexpected database location")
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute("PRAGMA user_version").fetchone() != (3,):
            raise RuntimeError("Integrity check or schema version failed")
print("PASS", len(dbs), "workspace databases intact with schema version 3")
'@ | python -I
    if ($LASTEXITCODE -ne 0) { throw "Database verification failed at $Stage" }
    Write-Host "PASS $Stage application window, build revision, normal close and preserved synthetic file"
}

Assert-NoInstallation
New-Item -ItemType Directory -Path $logs, $env:SBK_TOOLS_WORKSPACE, $env:TEMP -Force | Out-Null
Start-Transcript -LiteralPath (Join-Path $logs 'transcript.log') | Out-Null
try {
    Set-Content -LiteralPath $proof -Value 'Synthetic workspace sentinel' -Encoding UTF8
    $hash = (Get-FileHash -LiteralPath $proof).Hash
    Invoke-Wizard 'cancel'
    Assert-NoInstallation
    if (@(Get-ChildItem -LiteralPath $env:SBK_TOOLS_WORKSPACE -Force).Count -ne 1) {
        throw 'Unexpected files in the workspace after cancellation'
    }
    Write-Host 'PASS cancellation left no files, shortcuts or registry entries and preserved the workspace'
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    Invoke-Wizard 'clean'
    Test-Application 'first'
    Assert-Installation
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    Test-Application 'restart'
} finally {
    Stop-Transcript | Out-Null
}
