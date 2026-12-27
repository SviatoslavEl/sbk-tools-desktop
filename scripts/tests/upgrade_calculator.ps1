# Windows PowerShell 5.1. Run in its own step after installed_update.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -cnotmatch '^[0-9a-f]{40}$') { throw 'Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\calculator\data.sqlite3'
$root = Join-Path $base 'CalculatorCheck'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Closed app and a fresh calculator directory required' }
$sourceHash = (Get-FileHash -LiteralPath $original).Hash
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
. (Join-Path $PSScriptRoot 'upgrade_calculator_extra.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CalculatorTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$combo = [Windows.Automation.ControlType]::ComboBox
$title = 'Учебный расчёт 047'
$nameField = 'Название расчёта'
$cost = 'Себестоимость'
$offer = 'Предлагаемая цена'
$save = 'Сохранить в базу'
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'

function Test-CalculatorData([string]$Phase, [string]$Role) {
    $scriptPath = Join-Path $PSScriptRoot 'upgrade_calculator.py'
    if ($Role) { python -I $scriptPath $Phase $Role } else { python -I $scriptPath $Phase }
    if ($LASTEXITCODE -ne 0) { throw "Calculator database mismatch at $Phase" }
}
function Assert-CalculatorChild {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $binary -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) { throw 'Unexpected calculator child or profile' }
}
function Write-CalculatorNavigationState {
    Assert-CalculatorChild
    # Only the synthetic child, and only known navigation labels. Do not copy
    # any field values or unrelated window content into the CI log.
    $diagnostic = [Collections.Generic.List[string]]::new()
    foreach ($node in $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)) {
        try {
            $info = $node.Current
            if ($info.Name -notmatch '^(?:[1-5]\. (?:Задача|Расходы|Условия|Конкуренты|Итог)|Действия с расчётом|Подсказка к шагу [1-5]|Импорт|Экспорт|Сохранить в базу|Есть изменения|В базе|Черновик|Проверьте результат действия\.)$') { continue }
            $state = ''
            $pattern = $null
            if ($info.Name -eq 'Действия с расчётом' -and
                $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
                $state = " menu=$($pattern.Current.ExpandCollapseState)"
            }
            $diagnostic.Add("$($info.Name) kind=$($info.ControlType.ProgrammaticName) enabled=$($info.IsEnabled) focusable=$($info.IsKeyboardFocusable) focused=$($info.HasKeyboardFocus) offscreen=$($info.IsOffscreen)$state")
        } catch [Windows.Automation.ElementNotAvailableException] { }
    }
    Write-Host "Calculator navigation: foreground=$([CalculatorTestFocus]::GetForegroundWindow() -eq $handle) $($diagnostic -join ' | ')"
}
function Wait-CalculatorNode([string]$Label, $Kind = $null, $Enabled = $null, [switch]$Focusable) {
    $named = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $typed = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind)
        $named = [Windows.Automation.AndCondition]::new($named, $typed)
    }
    if ($Focusable) {
        $named = [Windows.Automation.AndCondition]::new($named, [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty, $true))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-CalculatorChild
        try {
            # Unit suffixes and validation errors can become part of the numeric field label.
            if ($Kind -eq $edit -and $Label -in @($cost, $offer, 'Значение')) {
                $prefix = '^' + [regex]::Escape($Label) + '(?:\s|₽|%|$)'
                $items = @($window.FindAll($scope, $typed) | Where-Object { $_.Current.Name.Trim() -cmatch $prefix })
                if ($items.Count -gt 1) { throw "Ambiguous calculator field $Label" }
                $item = $items[0]
            } else {
                $item = $window.FindFirst($scope, $named)
            }
            if ($item -and (!$Focusable -or $item.Current.IsKeyboardFocusable) -and
                ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 6000)
    Write-CalculatorNavigationState
    throw "Calculator UI timeout for $Label (requiredEnabled=$Enabled requireFocusable=$Focusable)"
}
function Invoke-CalculatorNode([string]$Label) {
    if ($Label -notin @('О программе','Техническая справка о сборке','Калькулятор','Настройки',
        'Войти в режим редактирования','Перейти в режим просмотра','1. Задача')) { throw 'Unexpected navigation' }
    $node = Wait-CalculatorNode $Label $null $true
    $action = $null
    Assert-CalculatorChild
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$action)) { $action.Invoke() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$action)) { $action.Select() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) { $action.Expand() }
    else { throw "No UIA action for $Label" }
}
function Get-CalculatorFocus([string]$Label, $Kind) {
    # WebView2 can replace UIA nodes while the disabled fieldset reopens after a save.
    # Reacquire the named control without ever replaying the key or the save.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $node = Wait-CalculatorNode $Label $Kind $true -Focusable
        Assert-CalculatorChild
        try {
            if ($node.Current.HasKeyboardFocus) { return $node }
            $scroll = $null
            if ($node.Current.IsOffscreen -and $node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
                $scroll.ScrollIntoView()
            }
            $node.SetFocus()
            Start-Sleep -Milliseconds 80
            if ($node.Current.HasKeyboardFocus) { return $node }
        } catch [Windows.Automation.ElementNotAvailableException] {
        } catch [System.InvalidOperationException] { }
        Start-Sleep -Milliseconds 90
    } while ($timer.ElapsedMilliseconds -lt 2400)
    throw "Calculator could not focus $Label in test child"
}
function Send-CalculatorKey([string]$Label, [string]$Key, $Kind = $button, [switch]$Focus) {
    $keys = @{ Tab='{TAB}'; BackTab='+{TAB}'; Space=' '; Enter='{ENTER}'; Up='{UP}'; Down='{DOWN}'
        SelectAll='^a'; Delete='{DELETE}'; End='{END}'; Esc='{ESC}' }
    if (!$keys.ContainsKey($Key)) { throw 'Unexpected calculator key' }
    if ($Focus) { $node = Get-CalculatorFocus $Label $Kind }
    else { $node = Wait-CalculatorNode $Label $Kind $true }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    # A UIA focus event can precede WebView2 routing keyboard input to the
    # new target. For saves and disclosure toggles, reacquire the same enabled
    # node across three samples before sending the only Enter.
    $critical = $Key -eq 'Enter' -and $Label -in @($save,'Действия с расчётом')
    if ($critical) {
        $stable = 0
        do {
            $current = Wait-CalculatorNode $Label $Kind $true
            if ([Windows.Automation.Automation]::Compare($current,$node) -and
                $current.Current.HasKeyboardFocus -and !$current.Current.IsOffscreen -and
                [CalculatorTestFocus]::GetForegroundWindow() -eq $handle) {
                $stable++
                if ($stable -eq 3) { break }
            } else { $stable = 0 }
            Start-Sleep -Milliseconds 100
        } while ($timer.ElapsedMilliseconds -lt 2400)
        if ($stable -ne 3) {
            Write-CalculatorNavigationState
            throw "BLOCKED calculator Enter without stable focus on $Label"
        }
    } else {
        while (!$node.Current.HasKeyboardFocus -and $timer.ElapsedMilliseconds -lt 1800) { Start-Sleep -Milliseconds 60 }
    }
    Assert-CalculatorChild
    if (!$node.Current.HasKeyboardFocus -or !$node.Current.IsEnabled -or [CalculatorTestFocus]::GetForegroundWindow() -ne $handle) {
        Write-CalculatorNavigationState
        throw "Blocked $Key without focus on $Label in test child"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    if ($critical) { Write-Host "OBS calculator Enter once target=$Label stable=3 focusMs=$($timer.ElapsedMilliseconds)" }
    Start-Sleep -Milliseconds 180
}
function Test-CalculatorField([string]$Label, [string]$Expected, [switch]$Write) {
    if ($Write) {
        if ($Label -notin @($nameField, $cost, $offer)) { throw 'Unexpected input' }
        $node = Get-CalculatorFocus $Label $edit
        $field = $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        if ($field.Current.IsReadOnly) { throw "Read-only calculator field $Label" }
        Assert-CalculatorChild
        $field.SetValue($Expected)
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $node = Wait-CalculatorNode $Label $edit $true
        $actual = $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if (($actual -replace '\s',' ') -ceq $Expected) { return }
        Start-Sleep -Milliseconds 90
    } while ($clock.ElapsedMilliseconds -lt 3500)
    throw "Calculator input mismatch for $Label. Expected $Expected, received $actual"
}
function Assert-CalculatorText([string[]]$Expected, [switch]$Gone) {
    # This pinned installer predates the Russian decimal separator in percent().
    # Keep the precise amount and the locale contract for every newer build.
    if ($env:CANDIDATE_COMMIT -ceq '7b8c091e35e9bb99a89747cb716db1156c6fcb54') {
        $Expected = @($Expected | ForEach-Object {
            if ($_ -cmatch '^Маржа -?[0-9]+,[0-9]%$') { $_.Replace(',', '.') } else { $_ }
        })
    }
    # Match the complete label and amount, even when WebView2 splits them across nodes.
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text)
    $cache = [Windows.Automation.CacheRequest]::new()
    $cache.Add([Windows.Automation.AutomationElement]::NameProperty)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-CalculatorChild
        $active = $cache.Activate()
        try { $nodes = $window.FindAll($scope, $filter) }
        finally { $active.Dispose() }
        $text = (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s','' -replace '−','-'
        $missing = @($Expected | Where-Object { !$text.Contains(($_ -replace '\s','')) })
        if ($Gone -and $missing.Count -eq $Expected.Count) { return }
        if (!$Gone -and !$missing.Count) {
            Write-Host "PASS calculator UIA: $($Expected -join ', ')"
            return
        }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 4500)
    if ($Gone) { throw "Calculator text still visible: $($Expected -join ', ')" }
    $margins = [regex]::Matches($text, 'Маржа-?[0-9]+[.,][0-9]+%') | ForEach-Object { $_.Value }
    throw "Calculator UI readback failed. Missing $($missing -join ', '). Displayed margins: $($margins -join ', ')"
}
function Test-CalculatorSave([ValidateSet('created','updated')][string]$Phase) {
    try {
        Send-CalculatorKey $save Enter -Focus
        Assert-CalculatorText @('В базе')
        $null = Wait-CalculatorNode $save $button $false
        Test-CalculatorData $Phase
    } catch {
        # Diagnose a failed postcondition without pressing Save again or
        # accepting a DB write in place of the required on-screen status.
        $failure = $_
        Write-Warning "Calculator save $Phase failed. Capturing the current UI and read-only database state."
        try { Write-CalculatorNavigationState } catch { Write-Warning 'Calculator UI diagnostics unavailable' }
        try { Test-CalculatorData diagnose } catch { Write-Warning 'Calculator database diagnostics unavailable' }
        throw $failure
    }
}
function Test-CalculatorEditor {
    $null = Wait-CalculatorNode $save $button $true
    Test-CalculatorField $nameField $title -Write
    Send-CalculatorKey $cost SelectAll $edit -Focus
    Send-CalculatorKey $cost Delete $edit
    Test-CalculatorField $cost ''
    Assert-CalculatorText @('Введите число.', 'Проверьте поля')
    foreach ($label in @($save, 'Далее', 'Создать КП')) { $null = Wait-CalculatorNode $label $button $false }
    Write-Host 'PASS calculator empty cost blocks save, next step and proposal'
    Test-CalculatorField $cost '25 000,4' -Write
    Send-CalculatorKey $cost Up $edit -Focus
    Test-CalculatorField $cost '25 000,41'
    Send-CalculatorKey $cost Down $edit
    Test-CalculatorField $cost '25 000,4'
    Send-CalculatorKey $cost Tab $edit
    Send-CalculatorKey 'Цель' BackTab $combo
    $field = Wait-CalculatorNode $cost $edit
    if (!$field.Current.HasKeyboardFocus) { throw 'Focus did not return to cost' }
    Test-CalculatorField 'Значение' '20'
    # (25 000.40 + 45 000 + 30 000) / 0.8 = 125 000.50 net. VAT is 27 500.11.
    Assert-CalculatorText @('Цена с НДС 152 500,61 ₽', 'Прибыль 25 000,10 ₽', 'Маржа 20,0%')
    Test-CalculatorData draft
    Test-CalculatorSave created
    Write-Host 'PASS calculator editor grouping, arrow keys, Tab, reverse Tab, 20% margin, 152500.61 gross, profit 25000.10, first save'
    # Reach the preceding task button using the actual tab order. Space is blocked
    # unless the price-to-margin button itself has received focus from the cost field.
    Send-CalculatorKey $cost BackTab $edit -Focus
    Send-CalculatorKey 'Проверить прибыль' Space
    Test-CalculatorField $offer '183 000,61' -Write
    Assert-CalculatorText @('Цена с НДС 183 000,61 ₽', 'Прибыль 50 000,10 ₽', 'Маржа 33,3%', 'Есть изменения')
    Test-CalculatorSave updated
    Write-Host 'PASS calculator editor Space, price reversal, 183000.61 gross, profit 50000.10, second save'
}
function Test-CalculatorRestart {
    $null = Wait-CalculatorNode $save $button $true
    Send-CalculatorKey 'Текущий расчёт' End $combo -Focus
    Test-CalculatorField $nameField $title
    Test-CalculatorField $cost '25 000,4'
    Test-CalculatorField $offer '183 000,61'
    $null = Wait-CalculatorNode $save $button $false
    Send-CalculatorKey '5. Итог' Enter -Focus
    Send-CalculatorKey 'НДС и состав затрат' Enter $null -Focus
    Assert-CalculatorText @('Цена с НДС 183 000,61 ₽', 'Прибыль 50 000,10 ₽', 'Маржа 33,3%',
        'Без НДС 150 000,50 ₽', 'Полные затраты 100 000,40 ₽', 'Выходной НДС 33 000,11 ₽',
        'Прямые затраты 25 000,40 ₽', 'Доп. расходы 75 000 ₽')
    Test-CalculatorData restart
    Write-Host 'PASS calculator restart, selected persisted calculation, net 150000.50, VAT 33000.11, full costs 100000.40'
    Invoke-CalculatorNode '1. Задача'
    Invoke-CalculatorNode 'Настройки'
    Invoke-CalculatorNode 'Перейти в режим просмотра'
    $null = Wait-CalculatorNode $viewerChip
    Invoke-CalculatorNode 'Калькулятор'
    Test-CalculatorField $nameField $title
    Test-CalculatorField $offer '183 000,61'
    Test-CalculatorField $offer '61 000' -Write
    Assert-CalculatorText @('Цена с НДС 61 000 ₽', 'Прибыль -50 000,40 ₽', 'Маржа -100,0%', 'Убыток.')
    $null = Wait-CalculatorNode $save $button $false
    Send-CalculatorKey '5. Итог' Space -Focus
    Assert-CalculatorText @('Без НДС 50 000 ₽', 'Полные затраты 100 000,40 ₽', 'Прибыль -50 000,40 ₽')
    $null = Wait-CalculatorNode $save $button $false
    Test-CalculatorData viewer
    Write-Host 'PASS calculator viewer recalculated loss -50000.40 and net 50000, warning and disabled save, no writes'
}
function Start-CalculatorSession([bool]$Restart, [string]$ExchangeRole) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Previous application still running' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected ready marker' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Calculator app exited early' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 30000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'No ready calculator window' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $ready = $timer.ElapsedMilliseconds
        Invoke-CalculatorNode 'О программе'
        Invoke-CalculatorNode 'Техническая справка о сборке'
        $info = Wait-CalculatorNode 'Информация о сборке' $edit
        if (!$info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value.Contains($env:CANDIDATE_COMMIT)) {
            throw 'Unexpected calculator build'
        }
        Write-Host "PASS calculator installed $env:CANDIDATE_COMMIT restart=$Restart ready=$ready ms"
        $null = Wait-CalculatorNode $editorChip
        Invoke-CalculatorNode 'Калькулятор'
        if ($ExchangeRole) { Test-CalculatorExchange $ExchangeRole }
        elseif ($Restart) { Test-CalculatorRestart }
        else { Test-CalculatorEditor }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $binary -or !$app.CloseMainWindow() -or !$app.WaitForExit(15000))) {
            throw 'Calculator child did not close normally'
        }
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
    Test-CalculatorData prepare
    Start-CalculatorSession $false
    Start-CalculatorSession $true
    Test-CalculatorData closed
    Test-CalculatorCopies
    Test-CalculatorData closed
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original).Hash -ne $sourceHash) { throw 'Original upgraded calculator database was changed' }
    Write-Host 'PASS calculator original database SHA256 unchanged'
}
Write-Host "PASS calculator installed UI finished in $($elapsed.ElapsedMilliseconds) ms"
