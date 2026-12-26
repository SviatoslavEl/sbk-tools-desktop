# Windows PowerShell 5.1. Called immediately after Test-PaymentCard in the update phase.
# Only UIA patterns in the installed child's own tree. No desktop input or file chooser.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(Mandatory)][ValidateSet('editor','viewer')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $Revision -ne $env:CANDIDATE_COMMIT) {
    throw 'Only run against the candidate in the disposable Windows upgrade job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$app = Get-Process -Id $Child
if ($app.MainWindowHandle -eq [IntPtr]::Zero -or
    $app.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $base 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $base 'BrowserProfile') -or
    !(Test-Path -LiteralPath (Join-Path $base 'ProductData\staff\attachments\qa-proof.txt') -PathType Leaf)) {
    throw 'Expected the isolated application, WebView and upgrade fixture'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$root = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
if ($root.Current.ProcessId -ne $Child) { throw 'Unexpected root process' }
$scope = [Windows.Automation.TreeScope]::Descendants
$isEditor = $Mode -eq 'editor'
$access = if ($isEditor) { 'Режим редактора' } else { 'Режим просмотра' }
$open = 'Открыть договор 00042'
$select = 'Выбрать договор 00042'
$closeExport = 'Закрыть окно «Экспорт договоров»'
$closeCard = if ($isEditor) { 'Закрыть карточку договора' } else { 'Закрыть просмотр' }
$minLabel = 'Стоимость от, ₽'
$formats = @('Документы и сведения (ZIP)', 'Таблица CSV', 'Таблица XLSX')

function Find-ContractNode([string]$Name, $Kind = $null) {
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Name)
    if ($Kind) {
        $type = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind)
        $condition = [Windows.Automation.AndCondition]::new($condition, $type)
    }
    return $root.FindFirst($scope, $condition)
}

function Wait-ContractNode([string]$Name, $Kind = $null, [switch]$Gone) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $item = Find-ContractNode $Name $Kind
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React is replacing an element during navigation or filtering.
        }
        Start-Sleep -Milliseconds 100
    } while ($watch.ElapsedMilliseconds -lt 7000)
    throw "UIA transition failed: $Name (expected absent=$Gone)"
}

function Invoke-ContractButton([string]$Name) {
    $node = Wait-ContractNode $Name ([Windows.Automation.ControlType]::Button)
    if (!$node.Current.IsEnabled) { throw "Disabled command: $Name" }
    $pattern = $null
    if (!$node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        throw "Command does not support Invoke: $Name"
    }
    $pattern.Invoke()
}

function Set-ContractDisclosure([string]$Name, [bool]$Expanded, $Kind = $null) {
    $node = Wait-ContractNode $Name $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled disclosure: $Name" }
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        if ($Expanded) { $pattern.Expand() } else { $pattern.Collapse() }
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } else {
        $available = $node.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }
        throw "Unsupported disclosure: $Name ($($node.Current.ControlType.ProgrammaticName), $($available -join ', '))"
    }
    Write-Host "UIA $Mode $Name expanded=$Expanded via $($pattern.GetType().Name)"
}

function Assert-ContractList([int]$Selected) {
    $null = Wait-ContractNode $open
    $null = Wait-ContractNode "Экспорт ($Selected)"
    $box = Wait-ContractNode $select ([Windows.Automation.ControlType]::CheckBox)
    $toggle = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if (!$box.Current.IsEnabled -or [int]$toggle.Current.ToggleState -ne $Selected) {
        throw "Unexpected checkbox state for 00042, expected $Selected"
    }
    foreach ($label in @('Закрыть просмотр','Закрыть карточку договора',$closeExport)) {
        if (Find-ContractNode $label) { throw "Unexpected dialog after returning to list: $label" }
    }
}

function Test-ContractReset([string]$Reset) {
    Set-ContractDisclosure 'Фильтры (0)' $true
    $inputBox = Wait-ContractNode $minLabel ([Windows.Automation.ControlType]::Edit)
    $field = $inputBox.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($field.Current.IsReadOnly -or $field.Current.Value) { throw 'Expected an empty, editable amount filter' }
    # upgrade_fixture.py sets both the contract and current plan price to 100000 RUB.
    $field.SetValue('100001')
    $null = Wait-ContractNode 'Фильтры (1)'
    $null = Wait-ContractNode 'Ничего не найдено'
    Wait-ContractNode $open -Gone
    Set-ContractDisclosure 'Фильтры (1)' $false
    Invoke-ContractButton $Reset
    $null = Wait-ContractNode 'Фильтры (0)'
    Wait-ContractNode 'Сбросить фильтры' -Gone
    Assert-ContractList 0
    Write-Host "PASS update $Mode contract 00042 $Reset cleared evidence filter 100001 and restored row"
}

function Test-ContractOpen {
    $button = Wait-ContractNode $open ([Windows.Automation.ControlType]::Button)
    if (!$button.Current.IsEnabled -or (Find-ContractNode 'Редактировать договор 00042')) {
        throw 'Incorrect accessible name or unavailable Open command'
    }
    Invoke-ContractButton $open
    $null = Wait-ContractNode $closeCard
    if ($isEditor) {
        $save = Wait-ContractNode 'Сохранить договор' ([Windows.Automation.ControlType]::Button)
        if (!$save.Current.IsEnabled) { throw 'Expected an editable contract' }
        $null = Wait-ContractNode '00042'
    } else {
        $null = Wait-ContractNode 'Договор 00042'
        $null = Wait-ContractNode 'Действующая цена'
        if (Find-ContractNode 'Сохранить договор') { throw 'Unexpected Save command in the read-only card' }
    }
    Invoke-ContractButton $closeCard
    Wait-ContractNode $closeCard -Gone
    Assert-ContractList 0
    Write-Host "PASS update $Mode contract UIA name '$open', correct card and close without saving"
}

function Switch-ContractSelection([int]$Expected) {
    $box = Wait-ContractNode $select ([Windows.Automation.ControlType]::CheckBox)
    $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
    Assert-ContractList $Expected
}

function Test-ContractExport([int]$Count) {
    # WebView2 can expose the aria-expanded dialog button as ExpandCollapse instead of Invoke.
    Set-ContractDisclosure "Экспорт ($Count)" $true ([Windows.Automation.ControlType]::Button)
    $null = Wait-ContractNode $closeExport
    $enabled = $isEditor -and $Count -eq 1
    foreach ($format in $formats) {
        $command = Wait-ContractNode $format ([Windows.Automation.ControlType]::Button)
        if ($command.Current.IsEnabled -ne $enabled) { throw "Unexpected availability of $format with $Count selected" }
    }
    if (!$isEditor) { $null = Wait-ContractNode 'Для выгрузки договоров включите режим редактора.' }
    if ($Count -eq 1) {
        Set-ContractDisclosure 'Записи и вложения (1)' $true
        $null = Wait-ContractNode '00042 · АО «Пример»'
    } else {
        $null = Wait-ContractNode 'Отметьте нужные строки в реестре.'
    }
    Invoke-ContractButton $closeExport
    Wait-ContractNode $closeExport -Gone
    Assert-ContractList $Count
    Write-Host "PASS update $Mode contract 00042 selected=$Count ZIP/CSV/XLSX enabled=$enabled, closed without export"
}

$null = Wait-ContractNode "$access. Открыть настройки доступа"
$null = Wait-ContractNode 'Открыть справку: Реестр договоров'
Assert-ContractList 0
Test-ContractReset 'Сбросить фильтры'
Test-ContractReset 'Сбросить все'
Test-ContractOpen
Test-ContractExport 0
# Toggle twice through the UIA provider. This checks repeated activation, not a pointer dblclick.
Switch-ContractSelection 1
Switch-ContractSelection 0
Write-Host "PASS update $Mode contract 00042 repeated UIA Toggle 0-1-0, no card opened"
Switch-ContractSelection 1
Test-ContractExport 1
Switch-ContractSelection 0
Write-Host "QA_WINDOW_CONTRACT revision=$Revision mode=$Mode id=00042 resets=2 open=pass export=pass repeatedToggle=pass pointerDoubleClick=untested"
