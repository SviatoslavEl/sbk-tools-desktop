# Synthetic QA on a dedicated GitHub-hosted desktop only. No user machine or shared directory.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'GitHub Windows runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$root = Join-Path $base 'HelpAndSearch'
$source = Join-Path $base 'ProductData\staff'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    [IO.File]::ReadAllText((Join-Path $source 'attachments\qa-proof.txt')) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Closed app and a verified synthetic staff folder required'
}
$backupHash = (Get-FileHash -LiteralPath (Join-Path $source 'data.sqlite3')).Hash
$env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'Profile'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
New-Item -ItemType Directory -Path $env:SBK_TOOLS_WORKSPACE,$env:WEBVIEW2_USER_DATA_FOLDER -Force | Out-Null
Copy-Item -LiteralPath $source -Destination (Join-Path $env:SBK_TOOLS_WORKSPACE 'staff') -Recurse
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbkTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
function Assert-HelpChild {
    if ($app.HasExited -or $app.Path -ne $program -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle) { throw 'Unexpected application child or window' }
}
function Find-HelpItem([string]$Label, $Kind = $null, [switch]$Gone) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $item = $window.FindFirst($scope, $query)
        if ($Gone -and !$item) { return }
        if (!$Gone -and $item) { return $item }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw "Help and search UIA: $Label (absent=$Gone)"
}
function Invoke-HelpItem([string]$Label) {
    $item = Find-HelpItem $Label
    $pattern = $null
    if (!$item.Current.IsEnabled) { throw "Disabled $Label" }
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
    else { throw "Missing UIA command $Label" }
}
function Test-HelpKey([string]$Label, [ValidateSet('Enter','Space','Tab','BackTab','Esc','Search')][string]$Key, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true)
    $item = Find-HelpItem $Label $Kind
    if (!$item.Current.HasKeyboardFocus) {
        $named = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty,$Label)
        $item = $window.FindFirst($scope, [Windows.Automation.AndCondition]::new($filter,$named))
        if (!$item -or ($Kind -and $item.Current.ControlType -ne $Kind)) {
            $active = $window.FindFirst($scope, $filter)
            throw "Unexpected focus before $Key (expected $Label, actual $($active.Current.Name))"
        }
    }
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Esc='{ESC}'; Search='^k' }
    Assert-HelpChild
    if (!$item.Current.HasKeyboardFocus -or !$item.Current.IsEnabled -or [SbkTestFocus]::GetForegroundWindow() -ne $handle) {
        throw "BLOCKED keyboard: no focus on the expected $Label before $Key"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 270
}
function Test-HelpAndSearch([string]$Mode) {
    Invoke-HelpItem 'О программе'
    $title = 'Техническая справка о сборке'
    $copy = 'Скопировать информацию о сборке'
    $info = 'Информация о сборке'
    $search = 'Что найти?'
    $close = 'Закрыть окно «Поиск по рабочей папке»'
    $row = 'Учебная карточка обновления'
    $summary = Find-HelpItem $title
    $summary.SetFocus()
    Start-Sleep -Milliseconds 180
    Test-HelpKey $title Enter
    $details = Find-HelpItem $info $edit
    $pattern = $details.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    $expected = $pattern.Current.Value
    if (!$pattern.Current.IsReadOnly -or !$expected.Contains($env:CANDIDATE_COMMIT)) { throw 'Wrong build or editable support text' }
    Write-Host "PASS help $Mode Enter, read-only build text and installed revision $env:CANDIDATE_COMMIT"
    Test-HelpKey $title Tab
    Test-HelpKey $info BackTab
    Test-HelpKey $title Space
    Find-HelpItem $info $edit -Gone
    Test-HelpKey $title BackTab
    Test-HelpKey $copy Enter
    $null = Find-HelpItem 'Информация о сборке скопирована.'
    if (([Windows.Forms.Clipboard]::GetText() -replace '\r\n',"`n") -cne ($expected -replace '\r\n',"`n")) {
        throw 'Copied information differs from the read-only text'
    }
    Write-Host "PASS help $Mode Tab, Shift-Tab, Space, reverse focus, Enter and exact clipboard content"
    $copyButton = Find-HelpItem $copy $button
    $copyButton.SetFocus()
    Start-Sleep -Milliseconds 180
    Test-HelpKey $copy Search $button
    $null = Find-HelpItem $close $button
    $field = Find-HelpItem $search $edit
    if (!$field.Current.HasKeyboardFocus) { throw 'No autofocus on search after Ctrl+K' }
    Test-HelpKey $search Tab $edit
    Test-HelpKey 'Раздел' BackTab ([Windows.Automation.ControlType]::ComboBox)
    Test-HelpKey $search BackTab $edit
    # The connectivity action is rendered inside the modal header after its close button.
    Test-HelpKey 'Связь и диагностика' BackTab $button
    Test-HelpKey $close Enter $button
    Find-HelpItem $close $button -Gone
    Write-Host "PASS help $Mode Ctrl+K, initial focus, Tab, reverse focus, Enter closes via X"
    Invoke-HelpItem 'Глобальный поиск'
    $null = Find-HelpItem $close $button
    $field = Find-HelpItem $search $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('нет-такой-строки-54791')
    $checked = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $messages = @($window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -like 'Совпадений нет.*' })
        if ($messages.Count) { break }
        Start-Sleep -Milliseconds 150
    } while ($checked.ElapsedMilliseconds -lt 9000)
    if (!$messages.Count) { throw 'Empty query state was not displayed' }
    $field.SetFocus()
    Start-Sleep -Milliseconds 120
    Test-HelpKey $search Esc $edit
    Find-HelpItem $close $button -Gone
    Write-Host "PASS help $Mode empty query result, Esc closes search"
    Invoke-HelpItem 'Глобальный поиск'
    $field = Find-HelpItem $search $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($row)
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $matchesFound = @($window.FindAll($scope,$buttons) | Where-Object { $_.Current.Name.Contains($row) -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen })
        if ($matchesFound.Count -eq 1) { break }
        Start-Sleep -Milliseconds 160
    } while ($timer.ElapsedMilliseconds -lt 6500)
    if ($matchesFound.Count -ne 1) { throw 'Expected one staff result in search' }
    $matchesFound[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Find-HelpItem $close $button -Gone
    if ($Mode -eq 'editor') {
        $field = Find-HelpItem 'Грейд' $edit
        if ($field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -cne 'Контроль 2') { throw 'Wrong search target' }
        Invoke-HelpItem 'Закрыть карточку сотрудника'
    } else {
        $null = Find-HelpItem 'Закрыть просмотр'
        Find-HelpItem 'Сохранить карточку' $button -Gone
        Invoke-HelpItem 'Закрыть просмотр'
    }
    Write-Host "PASS help $Mode reopened search, one matching result, correct staff card, closed without saving"
}
$env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
$marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
if (Test-Path -LiteralPath $marker) { throw 'Unexpected ready marker' }
$app = Start-Process $program -PassThru
try {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited) { throw 'Application exited during startup' }
        Start-Sleep -Milliseconds 150
        $app.Refresh()
    } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $clock.ElapsedMilliseconds -lt 50000)
    $handle = $app.MainWindowHandle
    if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'App did not start' }
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    Assert-HelpChild
    Test-HelpAndSearch editor
    Invoke-HelpItem 'Настройки'
    Invoke-HelpItem 'Перейти в режим просмотра'
    $null = Find-HelpItem 'Войти в режим редактирования'
    Test-HelpAndSearch viewer
} finally {
    if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) { throw 'Test application did not close normally' }
    $app.Dispose()
    if ((Get-FileHash -LiteralPath (Join-Path $source 'data.sqlite3')).Hash -ne $backupHash) { throw 'Isolated fixture changed' }
}
