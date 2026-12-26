# Exercise the exact packaged NSIS executable, after upgrade_probe.ps1 -Baseline.
# No desktop input, focus changes or global window messages.
param(
    [Parameter(Mandatory)][string]$Package,
    [Parameter(Mandatory)][string]$Install
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run in a disposable GitHub-hosted Windows job'
}

# Python 3.12 is already provisioned for checking the synthetic data. Use its
# standard Win32 bindings so the runner needs no desktop-automation packages.
python -I -u "$PSScriptRoot/upgrade_clean_wizard.py" update $Package $Install
if ($LASTEXITCODE -ne 0) { throw 'Visible NSIS upgrade test failed' }
