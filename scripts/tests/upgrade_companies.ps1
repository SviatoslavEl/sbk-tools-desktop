# Windows PowerShell 5.1. Run as a separate step after the installed upgrade.
param([switch]$Attachments, [switch]$Extra)
$ErrorActionPreference = 'Stop'
if ($Attachments -and $Extra) { throw 'Choose one company scenario' }
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$root = Join-Path $base 'CompaniesCheck'
if ($Extra) {
    $root = Join-Path $root 'Extra'
    . (Join-Path $PSScriptRoot 'upgrade_companies_extra.ps1')
}
if ($Attachments) {
    $root = Join-Path $root 'Files'
    . (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
    . (Join-Path $PSScriptRoot 'upgrade_companies_files.ps1')
}
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Fresh directory and closed candidate required' }
$sourceHash = (Get-FileHash -LiteralPath $original).Hash
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CompanyTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$customer = 'АО «Пример»'
$performer = 'ООО «Демонстрация»'
$address = 'Учебная улица, дом 17'
$save = 'Сохранить компанию'
$close = 'Закрыть карточку компании'
$discard = 'Закрыть без сохранения'
$search = 'Быстрый поиск'

function Test-CompanyData([string]$Phase) {
    if ($Attachments) { $Phase = "files-$Phase" }
    $check = if ($Extra) { 'upgrade_companies_extra.py' } else { 'upgrade_companies.py' }
    python -I (Join-Path $PSScriptRoot $check) $Phase
    if ($LASTEXITCODE -ne 0) { throw "Company data failed at $Phase" }
}
function Assert-CompanyChild {
    if ($app.HasExited -or $app.Path -ne $binary -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) { throw 'Unexpected company window or workspace' }
}
function Wait-CompanyNode([string]$Label, $Kind = $null, [switch]$Gone, $Enabled = $null) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Label -eq $search -and $Kind -eq $edit) {
        # Depending on the WebView2 version, the input exposes the enclosing label or its title.
        $query = [Windows.Automation.OrCondition]::new($query,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Компания, ИНН, ФИО, телефон, документ…'))
    }
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-CompanyChild
        try {
            $item = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $query)
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 8000)
    throw "Companies UIA timeout: $Label (absent=$Gone enabled=$Enabled)"
}
function Invoke-CompanyNode([string]$Label, $Kind = $button) {
    $item = Wait-CompanyNode $Label $Kind -Enabled $true
    $pattern = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
    else { throw "No UIA command for $Label" }
}
function Get-CompanyValue([string]$Label) {
    $item = Wait-CompanyNode $Label $edit
    return $item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Set-CompanyValue([string]$Label, [string]$Value) {
    $field = Get-CompanyValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only company field: $Label" }
    $field.SetValue($Value)
    Start-Sleep -Milliseconds 180
    if ((Get-CompanyValue $Label).Current.Value -cne $Value) { throw "Lost input: $Label" }
}
function Send-CompanyKey([string]$Label, [string]$Key, $Kind = $button, [switch]$Focus) {
    $keys = @{ Tab='{TAB}'; BackTab='+{TAB}'; Space=' '; Enter='{ENTER}'; Esc='{ESC}'
        Home='{HOME}'; End='{END}'; Left='{LEFT}'; Right='{RIGHT}'; Backspace='{BACKSPACE}' }
    if (!$keys.ContainsKey($Key)) { throw 'Unexpected key' }
    $item = Wait-CompanyNode $Label $Kind -Enabled $true
    if ($Focus) { $item.SetFocus() }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$item.Current.HasKeyboardFocus -and $timer.ElapsedMilliseconds -lt 1800) { Start-Sleep -Milliseconds 70 }
    Assert-CompanyChild
    if (!$item.Current.HasKeyboardFocus -or [CompanyTestFocus]::GetForegroundWindow() -ne $handle) {
        throw "Blocked $Key without focus on $Label in test child"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 190
}
function Open-CompanyRegistry([bool]$Editor) {
    $role = if ($Editor) { 'Режим редактора' } else { 'Режим просмотра' }
    Invoke-CompanyNode 'Настройки' $null
    $command = if ($Editor) { 'Войти в режим редактирования' } else { 'Перейти в режим просмотра' }
    $opposite = if ($Editor) { 'Перейти в режим просмотра' } else { 'Войти в режим редактирования' }
    $target = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, "$role. Открыть настройки доступа")
    if (!$window.FindFirst([Windows.Automation.TreeScope]::Descendants, $target)) { Invoke-CompanyNode $command $null }
    $null = Wait-CompanyNode $opposite
    $null = Wait-CompanyNode "$role. Открыть настройки доступа"
    Invoke-CompanyNode 'Контрагенты' $null
    $null = Wait-CompanyNode 'Добавить компанию' $button -Enabled $Editor
    Invoke-CompanyNode 'Все'
    $prefix = if ($Editor) { 'Редактировать' } else { 'Открыть' }
    foreach ($name in @($customer, $performer)) {
        $null = Wait-CompanyNode "$prefix контрагента $name" $button -Enabled $true
        if (!$Editor) { Wait-CompanyNode "Редактировать контрагента $name" $button -Gone }
    }
    Write-Host "PASS companies role chip, add permission and both linked rows, editor=$Editor"
}
function Open-CompanyEditor([string]$Name, [string]$Expected) {
    Invoke-CompanyNode "Редактировать контрагента $Name"
    $null = Wait-CompanyNode $save $button -Enabled $true
    if ((Get-CompanyValue 'Полное название *').Current.Value -cne $Name -or
        (Get-CompanyValue 'Адрес').Current.Value -cne $Expected) { throw "Wrong company or address: $Name" }
}
function Test-CompanyMutation {
    Open-CompanyEditor $performer ''
    $draft = 'Отменённая правка'
    Set-CompanyValue 'Адрес' $draft
    Invoke-CompanyNode $close
    $null = Wait-CompanyNode $discard $button
    Invoke-CompanyNode 'Отмена'
    Wait-CompanyNode $discard $button -Gone
    if ((Get-CompanyValue 'Адрес').Current.Value -cne $draft) { throw 'Cancelled close lost draft' }
    Invoke-CompanyNode $close
    Invoke-CompanyNode $discard
    Wait-CompanyNode $close $button -Gone
    Open-CompanyEditor $performer ''
    Invoke-CompanyNode $close
    Wait-CompanyNode $close $button -Gone
    Open-CompanyEditor $customer ''
    Set-CompanyValue 'Адрес' $address
    Set-CompanyValue 'ИНН' '123'
    Invoke-CompanyNode $save
    $null = Wait-CompanyNode 'ИНН должен содержать 10 или 12 цифр без букв и пробелов внутри номера. Можно оставить поле пустым.'
    if ((Get-CompanyValue 'Адрес').Current.Value -cne $address) { throw 'Input lost on invalid save' }
    Test-CompanyData cancelled
    Write-Host 'PASS companies cancel retained draft, discard restored performer, invalid customer INN did not save'
    Set-CompanyValue 'ИНН' ''
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-CompanyNode $save
    Wait-CompanyNode $close $button -Gone
    Write-Host "PASS companies explicit save closed editor in $($timer.ElapsedMilliseconds) ms including UIA"
    Open-CompanyEditor $customer $address
    Invoke-CompanyNode $close
    Wait-CompanyNode $close $button -Gone
}
function Test-CompanyKeyboard([bool]$Editor) {
    $prefix = if ($Editor) { 'Редактировать' } else { 'Открыть' }
    Send-CompanyKey 'Внешние' Tab -Focus
    Send-CompanyKey 'Внутренние' BackTab
    Send-CompanyKey 'Внешние' Space
    $null = Wait-CompanyNode "$prefix контрагента $customer" $button
    Wait-CompanyNode "$prefix контрагента $performer" $button -Gone
    Send-CompanyKey 'Внешние' Tab
    Send-CompanyKey 'Внутренние' Enter
    $null = Wait-CompanyNode "$prefix контрагента $performer" $button
    Wait-CompanyNode "$prefix контрагента $customer" $button -Gone
    Invoke-CompanyNode 'Все'
    Set-CompanyValue $search 'Приме1р'
    $null = Wait-CompanyNode 'Нет совпадений'
    Send-CompanyKey $search End $edit -Focus
    foreach ($key in @('Left','Left','Right','Backspace')) { Send-CompanyKey $search $key $edit }
    if ((Get-CompanyValue $search).Current.Value -cne 'Пример') { throw 'Arrow keys moved caret incorrectly' }
    $null = Wait-CompanyNode "$prefix контрагента $customer" $button
    Wait-CompanyNode "$prefix контрагента $performer" $button -Gone
    Send-CompanyKey "$prefix контрагента $customer" Enter -Focus
    if ($Editor) {
        if ((Get-CompanyValue 'Адрес').Current.Value -cne $address) { throw 'Wrong filtered editor' }
        Send-CompanyKey 'Адрес' Esc $edit -Focus
        Wait-CompanyNode $close $button -Gone
    } else {
        $null = Wait-CompanyNode $address
        Send-CompanyKey 'Закрыть просмотр' Esc -Focus
        Wait-CompanyNode 'Закрыть просмотр' $button -Gone
    }
    if ((Get-CompanyValue $search).Current.Value -cne 'Пример') { throw 'Filter lost after Escape' }
    Set-CompanyValue $search ''
    $null = Wait-CompanyNode "$prefix контрагента $performer" $button
    Write-Host "PASS companies Tab, Shift-Tab, Space, Enter, arrows, Escape, both scopes, empty filter and re-open, editor=$Editor"
}
function Test-CompanySession([bool]$Restart) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Previous session still running' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected ready marker' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Companies app exited early' }
            Start-Sleep -Milliseconds 140
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 40000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'No ready company window' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $ready = $timer.ElapsedMilliseconds
        Invoke-CompanyNode 'О программе' $null
        Invoke-CompanyNode 'Техническая справка о сборке' $null
        if (!(Get-CompanyValue 'Информация о сборке').Current.Value.Contains($env:CANDIDATE_COMMIT)) { throw 'Wrong company build' }
        Write-Host "PASS companies installed $env:CANDIDATE_COMMIT restart=$Restart ready=$ready ms"
        if ($Extra) {
            Test-CompanyExtra $Restart
        } elseif ($Attachments) {
            Test-CompanyFiles $Restart
        } elseif (!$Restart) {
            Open-CompanyRegistry $true
            Test-CompanyMutation
        } else {
            Open-CompanyRegistry $false
            foreach ($name in @($customer, $performer)) {
                Invoke-CompanyNode "Открыть контрагента $name"
                $null = Wait-CompanyNode 'Закрыть просмотр' $button
                $null = Wait-CompanyNode "Просмотр: $name"
                Wait-CompanyNode $save $button -Gone
                Wait-CompanyNode 'Адрес' $edit -Gone
                if ($name -eq $customer) { $null = Wait-CompanyNode $address }
                else { Wait-CompanyNode $address -Gone }
                Invoke-CompanyNode 'Закрыть просмотр'
                Wait-CompanyNode 'Закрыть просмотр' $button -Gone
            }
            Test-CompanyData viewer
            Write-Host 'PASS companies restart: correct read-only cards, no address editor or save, no viewer writes'
            Open-CompanyRegistry $true
            foreach ($name in @($customer, $performer)) {
                $expected = if ($name -eq $customer) { $address } else { '' }
                Open-CompanyEditor $name $expected
                Invoke-CompanyNode $close
                Wait-CompanyNode $close $button -Gone
            }
            Write-Host 'PASS companies editor regained access, customer edit persisted and performer edit discarded after restart'
            Test-CompanyKeyboard $true
            Open-CompanyRegistry $false
            Test-CompanyKeyboard $false
        }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(15000))) { throw 'Companies app did not close normally' }
        $app.Dispose()
    }
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$elapsed = [Diagnostics.Stopwatch]::StartNew()
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-CompanyData prepare
    Test-CompanySession $false
    Test-CompanyData saved
    Test-CompanySession $true
    Test-CompanyData restart
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original).Hash -ne $sourceHash) { throw 'Source contract fixture was changed' }
    Write-Host 'PASS companies source database SHA256 unchanged'
}
Write-Host "PASS companies installed UI finished in $($elapsed.ElapsedMilliseconds) ms"
