param(
    [switch]$Baseline,
    [ValidatePattern('^[0-9a-f]{40}$')][string]$BaselineRevision = 'def16fda08e106cb408a303143c24073f9540c98'
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') { throw 'Only run on isolated Windows CI' }
$root = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$install = Join-Path $root 'App'
$env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$application = Join-Path $install 'SBK-Tools-Fast.exe'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'BrowserProfile'
if ($Baseline) {
    $package = Join-Path $env:RUNNER_TEMP 'original.exe'
    $revision = $BaselineRevision
    if (Test-Path $root) { throw 'New isolated folder expected' }
    New-Item -ItemType Directory -Path $env:SBK_TOOLS_WORKSPACE -Force | Out-Null
} else {
    $files = @(Get-ChildItem "$env:RUNNER_TEMP\candidate" -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
    if ($files.Count -ne 1 -or -not (Test-Path $application)) { throw 'Need one installer and an existing installation' }
    $package = $files[0].FullName
    $digest = (Get-FileHash $package).Hash.ToLowerInvariant()
    if ((Get-Content "$package.sha256" -Raw).Trim() -ne "$digest  $($files[0].Name)") { throw 'Installer checksum mismatch' }
    Write-Host "Verified $($files[0].Name) SHA256 $digest"
    $revision = $env:CANDIDATE_COMMIT
    $previous = (Get-FileHash $application).Hash
}
function Test-Record([string]$Action) {
    python scripts/tests/upgrade_fixture.py $Action
    if ($LASTEXITCODE -ne 0) { throw "Fixture verification failed: $Action" }
}
function Test-Window([string]$Stage) {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process $application -PassThru
    try {
        while (!(Test-Path $marker) -and $timer.Elapsed.TotalSeconds -lt 50) {
            if ($app.HasExited) { throw 'Unexpected process exit' }
            Start-Sleep -Milliseconds 100
        }
        if (!(Test-Path $marker)) { throw 'App did not react' }
        Write-Host "$Stage ready in $($timer.ElapsedMilliseconds) ms"
        $deadline = (Get-Date).AddSeconds(45)
        while (@(Get-ChildItem $env:SBK_TOOLS_WORKSPACE -Filter 'data.sqlite3' -Recurse).Count -lt 7 -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 300
        }
        powershell.exe -NoProfile -File scripts/tests/upgrade_ui.ps1 -Child $app.Id -Revision $revision -Phase $Stage
        if ($LASTEXITCODE -ne 0) { throw "UI Automation failed: $Stage" }
    } finally {
        $app.Refresh()
        if (!$app.HasExited) {
            if (!$app.CloseMainWindow() -or !$app.WaitForExit(20000)) { throw 'Application did not close normally' }
        }
    }
}
$clock = [Diagnostics.Stopwatch]::StartNew()
if ($Baseline) {
    $setup = Start-Process $package -ArgumentList @('/S',"/D=$install") -PassThru
    if (!$setup.WaitForExit(600000) -or $setup.ExitCode -ne 0) { throw "Installer failure: $($setup.ExitCode)" }
} else {
    & "$PSScriptRoot/upgrade_wizard.ps1" -Package $package -Install $install
}
Write-Host "Setup finished in $($clock.ElapsedMilliseconds) ms"
if ($Baseline) {
    Test-Window 'initialize'
    Test-Record 'seed'
    Test-Window 'original'
    Test-Record 'original'
} else {
    if ((Get-FileHash $application).Hash -eq $previous) { throw 'Installer did not update application' }
    Test-Record 'before-launch'
    foreach ($stage in @('update','restart')) {
        Test-Window $stage
        Test-Record $stage
    }
}
