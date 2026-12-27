param([ValidateSet(125,150)][int]$Percent=125)
# Find out whether a disposable Windows session supports changing scale
# through the system Settings UI. The selector is restored before the original resolution.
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

& "$PSScriptRoot/upgrade_displays.ps1" -Inspect
if ([SbkUpgradeDisplay]::Count() -ne 1) {throw 'Expected one temporary screen'}
$base = [SbkUpgradeDisplay]::Current()
$target = [SbkUpgradeDisplay]::All() | Where-Object {
    $_.resolution -eq '1920x1080' -and $_.bits -eq $base.bits -and $_.flags -eq $base.flags
} | Select-Object -First 1
if (!$target -or [SbkUpgradeDisplay]::Change($base,$true) -or [SbkUpgradeDisplay]::Change($target,$true)) {
    throw 'The VM cannot apply and restore this display mode'
}
function Get-SettingsElements($Property, $Value) {
    $owners = @(Get-Process SystemSettings,ApplicationFrameHost -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -eq $settings -or $_.Path -eq (Join-Path $env:SystemRoot 'System32\ApplicationFrameHost.exe')
    } | ForEach-Object { $_.Id })
    $condition = [Windows.Automation.PropertyCondition]::new($Property, $Value)
    foreach ($win in $root.FindAll($t::Children,$c)) {
        if ($win.Current.ProcessId -in $owners) {
            $win.FindAll($t::Descendants,$condition) | Where-Object { $_.Current.ProcessId -in $owners }
        }
    }
}
function Find-Scale {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $items = @(Get-SettingsElements ([Windows.Automation.AutomationElement]::AutomationIdProperty) 'SystemSettings_Display_Scaling_ItemSizeOverride_ComboBox')
        if ($items.Count -eq 1 -and $items[0].Current.IsEnabled) {return $items[0]}
        Start-Sleep -Milliseconds 250
    } until ($clock.ElapsedMilliseconds -gt 12000)
    throw 'No unique active scale selector'
}
function Get-Scale {
    $box = Find-Scale
    $items = $box.FindAll($t::Descendants,$c) | Where-Object {$_.Current.Name -match '^\d{3}%'}
    $values = @($items | ForEach-Object { [int]($_.Current.Name -split '%')[0] } | Sort-Object -Unique)
    if ($values.Count -eq 1) { return $values[0] }
    $sel = $box.GetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern).Current.GetSelection()
    if ($sel.Count -eq 1 -and $sel[0].Current.Name -match '^(\d{3})%') {return [int]$Matches[1]}
    throw 'Cannot confirm the selected scale'
}
function Set-Scale([int]$Value) {
    $box = Find-Scale
    $expand = $box.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $expand.Expand()
    try {
        Start-Sleep -Milliseconds 650
        $list = @(Get-SettingsElements ([Windows.Automation.AutomationElement]::ControlTypeProperty) ([Windows.Automation.ControlType]::ListItem) | Where-Object {
            $_.Current.Name -match '^\d{3}%( \(Recommended\))?$' -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen
        })
        Write-Host "Scale options: $(($list | ForEach-Object {$_.Current.Name}) -join ', ')"
        $match = @($list | Where-Object { $_.Current.Name -match "^$Value%" })
        if ($match.Count -ne 1) { return $false }
        $match[0].GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
    } finally {
        try {$expand.Collapse()} catch [Windows.Automation.ElementNotAvailableException] {}
    }
    Start-Sleep -Milliseconds 2000
    $actual = Get-Scale
    if ($actual -ne $Value) { throw "Requested $Value%, read $actual%" }
    Write-Host "PASS selected scale $actual%"
    return $true
}
$initial = $null
try {
    if ([SbkUpgradeDisplay]::Change($target,$false)) { throw 'Could not change temporary mode' }
    Start-Sleep -Milliseconds 1200
    if ([SbkUpgradeDisplay]::Current().key -ne $target.key) {throw 'Resolution did not change'}
    Start-Process 'ms-settings:display'
    $initial = Get-Scale
    Write-Host "Initial scale $initial% on $($target.key)"
    if ($initial -ne 100) { throw 'Original selector not at 100%' }
    if (!(Set-Scale $Percent)) {Write-Host "BLOCKED $Percent% is not available on this display"; return}
    Write-Host "Scale selector confirmed $Percent%"
} finally {
    try {
        if ($initial -eq 100 -and (Get-Scale) -ne $initial) {
            if (!(Set-Scale $initial)) {throw 'Could not restore the system scale'}
        }
    } finally {
        if ([SbkUpgradeDisplay]::Change($base,$false)) {throw 'Could not restore original resolution'}
        Start-Sleep -Milliseconds 1200
        if ([SbkUpgradeDisplay]::Current().key -ne $base.key) {throw 'Original resolution not confirmed'}
        Write-Host "PASS restored $($base.key)"
    }
}
