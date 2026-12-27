# Find out whether a disposable Windows session supports changing scale
# through the system Settings UI. No registry writes or synthetic DPI flags.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run in a disposable GitHub-hosted Windows job'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [Windows.Automation.AutomationElement]::RootElement
$t = [Windows.Automation.TreeScope]
$c = [Windows.Automation.Condition]::TrueCondition
$settings = Join-Path $env:SystemRoot 'ImmersiveControlPanel\SystemSettings.exe'
if (!(Test-Path -LiteralPath $settings)) { Write-Host 'BLOCKED No display Settings on this Windows image'; return }
try { Start-Process 'ms-settings:display' } catch {
    Write-Host "BLOCKED Windows Settings unavailable ($($_.Exception.GetType().Name))"
    return
}
$clock = [Diagnostics.Stopwatch]::StartNew()
$controls = @()
do {
    Start-Sleep -Milliseconds 500
    $owners = @(Get-Process SystemSettings,ApplicationFrameHost -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -eq $settings -or $_.Path -eq (Join-Path $env:SystemRoot 'System32\ApplicationFrameHost.exe')
    } | ForEach-Object { $_.Id })
    $controls = @(foreach ($win in $root.FindAll($t::Children,$c)) {
        if ($win.Current.ProcessId -in $owners) {
            $win.FindAll($t::Descendants,$c) | Where-Object {
                $_.Current.AutomationId -match 'Dpi|Scaling|Scale|Resolution' -or
                $_.Current.Name -match 'Scale|sizing|^\d{3}%|display resolution|size of text|remote session'
            }
        }
    })
} until ($controls.Count -gt 0 -or $clock.ElapsedMilliseconds -gt 15000)
if (!$controls.Count) { Write-Host 'BLOCKED No scaling selector exposed on this image'; return }
foreach ($el in $controls) {
    $q = $el.Current
    Write-Host ("DISPLAY-CONTROL " + (@{id=$q.AutomationId; label=$q.Name; type=$q.ControlType.ProgrammaticName; enabled=$q.IsEnabled; visible=!$q.IsOffscreen} | ConvertTo-Json -Compress))
}
