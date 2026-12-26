# Windows PowerShell 5.1. Run after the main upgrade and restart sessions have closed.
# Two clean workspaces and two WebView2 profiles. Only dashboard preferences are saved.
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $Revision -ne $env:CANDIDATE_COMMIT) { throw 'Expected an isolated Windows candidate job' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$mainData = Join-Path $base 'ProductData'
$attachment = Join-Path $mainData 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'DashboardCheck'
if (!(Test-Path -LiteralPath $binary -PathType Leaf) -or
    !(Test-Path -LiteralPath $attachment -PathType Leaf) -or
    [IO.File]::ReadAllText($attachment) -cne 'Свидетельство № 001. Учебный набор' -or
    (Test-Path -LiteralPath $testRoot)) { throw 'Isolated upgrade and unused DashboardCheck directory required' }
function Assert-NoDashboardProcess {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) {
        throw 'Close the previous upgrade session before checking dashboard profiles'
    }
}
function Read-FixtureHashes {
    $files = @(Get-ChildItem -LiteralPath $mainData -File -Recurse -Filter 'data.sqlite3' | Sort-Object FullName)
    if ($files.Count -lt 7) { throw 'The main synthetic fixture is incomplete' }
    foreach ($file in $files) { $file.FullName + '=' + (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
    (Get-FileHash -LiteralPath $attachment -Algorithm SHA256).Hash
}
Assert-NoDashboardProcess
$before = @(Read-FixtureHashes)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$descendants = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$check = [Windows.Automation.ControlType]::CheckBox
$trigger = 'Настроить главную'
$closeLabel = 'Закрыть окно «Настроить главную»'
$taskUp = 'Переместить «Рабочая очередь» выше'
$paymentUp = 'Переместить «Контроль оплат» выше'
$registries = 'Карточки блока «Реестры»'
$choices = @('Закупки','Договоры','Сотрудники','Расчёты')
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'
$navigation = @('Главная','Настройки','О программе','Техническая справка о сборке',
    'Перейти в режим просмотра','Войти в режим редактирования',$trigger)
$dialogActions = @($taskUp,$registries,'По умолчанию','Отмена','Сохранить')

function Find-PreferenceNode([string]$Label, $Kind = $null) {
    $predicate = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $predicate = [Windows.Automation.AndCondition]::new($predicate,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    return $window.FindFirst($descendants, $predicate)
}
function Wait-PreferenceNode([string]$Label, $Kind = $null, [switch]$Gone, $Enabled = $null) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $found = Find-PreferenceNode $Label $Kind
            if ($Gone -and !$found) { return }
            if (!$Gone -and $found -and ($null -eq $Enabled -or $found.Current.IsEnabled -eq $Enabled)) { return $found }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React is updating the dialog or the workspace mode.
        }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 8500)
    throw "Dashboard preference node mismatch: $Label (absent=$Gone enabled=$Enabled)"
}
function Assert-PreferenceDialog {
    if (!(Find-PreferenceNode $closeLabel) -or $window.Current.ProcessId -ne $app.Id -or
        $env:SBK_TOOLS_WORKSPACE -ne $workspace -or $env:WEBVIEW2_USER_DATA_FOLDER -ne $browserProfile) {
        throw 'Only the private dashboard layout dialog can be changed'
    }
}
function Invoke-PreferenceNode([string]$Label) {
    if ($dialogActions -ccontains $Label) { Assert-PreferenceDialog }
    elseif ($navigation -cnotcontains $Label) { throw "Unexpected profile command: $Label" }
    # Both <summary> and the aria-haspopup / aria-expanded buttons can be
    # exposed as disclosures even when they have no Invoke pattern.
    $open = $Label -in @('Техническая справка о сборке',$trigger,$registries)
    $kind = if ($Label -in @($taskUp,'Отмена','Сохранить','По умолчанию')) { $button } else { $null }
    $item = Wait-PreferenceNode $Label $kind -Enabled $true
    $pattern = $null
    if ($open -and $item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
        $pattern.Expand()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        $types = $item.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }
        throw "No action on $Label ($($item.Current.ControlType.ProgrammaticName), $($types -join ', '))"
    }
    if ($open) { Write-Host "UIA dashboard $mode $Label via $($pattern.GetType().Name)" }
}
function Get-RegistryToggle([string]$Name) {
    $node = Wait-PreferenceNode $Name $check -Enabled $true
    $toggle = $null
    if (!$node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$toggle)) {
        throw "No Toggle pattern for registry choice: $Name"
    }
    return $toggle
}
function Assert-RegistryChoice([string]$Name,[bool]$On) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        $state = Get-RegistryToggle $Name
        if ([int]$state.Current.ToggleState -eq [int]$On) { return }
        Start-Sleep -Milliseconds 90
    } while ($watch.ElapsedMilliseconds -lt 3500)
    throw "Wrong registry checkbox state: $Name"
}
function Clear-RegistryChoice([string]$Name) {
    Assert-PreferenceDialog
    if ($choices -cnotcontains $Name) { throw 'Unexpected registry checkbox' }
    Assert-RegistryChoice $Name $true
    $entry = Get-RegistryToggle $Name
    $entry.Toggle()
    Assert-RegistryChoice $Name $false
}
function Assert-PreferenceOrder([bool]$Changed) {
    $null = Wait-PreferenceNode $taskUp $button -Enabled (!$Changed)
    $null = Wait-PreferenceNode $paymentUp $button -Enabled $Changed
}
function Open-Preferences([bool]$Changed) {
    Invoke-PreferenceNode $trigger
    $null = Wait-PreferenceNode $closeLabel
    Assert-PreferenceOrder $Changed
    Invoke-PreferenceNode $registries
    foreach ($name in $choices) { Assert-RegistryChoice $name (!$Changed -or $name -ne $hiddenChoice) }
}
function Assert-PreferencePage([bool]$Changed) {
    Wait-PreferenceNode $closeLabel -Gone
    $null = Wait-PreferenceNode 'Открыть справку: Главная'
    $null = Wait-PreferenceNode $chip
    foreach ($name in $choices) {
        if ($Changed -and $name -eq $hiddenChoice) { Wait-PreferenceNode "Открыть: $name" -Gone }
        else { $null = Wait-PreferenceNode "Открыть: $name" -Enabled $true }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $tasks = Wait-PreferenceNode 'Рабочая очередь'
        $payments = Wait-PreferenceNode 'Открыть сводку'
        $taskY = $tasks.Current.BoundingRectangle.Top
        $paymentY = $payments.Current.BoundingRectangle.Top
        if (![double]::IsInfinity($taskY) -and ![double]::IsInfinity($paymentY) -and
            $taskY -ne $paymentY -and ($taskY -lt $paymentY) -eq $Changed) { return }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "Unexpected queue and payments order: queue=$taskY payments=$paymentY"
}
function Enter-PreferencePage {
    Invoke-PreferenceNode 'О программе'
    if (!(Find-PreferenceNode 'Информация о сборке')) { Invoke-PreferenceNode 'Техническая справка о сборке' }
    $info = Wait-PreferenceNode 'Информация о сборке'
    $field = $null
    if (!$info.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$field)) {
        throw 'No Value pattern on the installed build field'
    }
    $value = $field.Current.Value
    if (!$value.Contains($Revision)) { throw 'Incorrect installed dashboard revision' }
    if (!(Find-PreferenceNode $chip)) {
        Invoke-PreferenceNode 'Настройки'
        if ($mode -eq 'viewer') { Invoke-PreferenceNode 'Перейти в режим просмотра' }
        else { Invoke-PreferenceNode 'Войти в режим редактирования' }
        $null = Wait-PreferenceNode $chip
    }
    Invoke-PreferenceNode 'Главная'
    $null = Wait-PreferenceNode 'Открыть справку: Главная'
}

function Test-PreferenceSession([bool]$Restart) {
    Assert-NoDashboardProcess
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Preference session exited prematurely' }
            $app.Refresh()
            if ((Test-Path -LiteralPath $marker) -and $app.MainWindowHandle -ne [IntPtr]::Zero) { break }
            Start-Sleep -Milliseconds 140
        } while ($clock.Elapsed.TotalSeconds -lt 50)
        if (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero -or
            $app.Path -ne $binary) { throw 'The installed dashboard application did not start as expected' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Unexpected preference window' }
        Enter-PreferencePage
        if (!(Get-ChildItem -LiteralPath $browserProfile -Force | Select-Object -First 1) -or
            !(Get-ChildItem -LiteralPath $workspace -File -Recurse -Filter 'data.sqlite3' | Select-Object -First 1)) {
            throw 'The independent WebView2 profile or workspace was not initialized'
        }
        Assert-PreferencePage $Restart
        Open-Preferences $Restart
        if (!$Restart) {
            foreach ($name in $choices) { Clear-RegistryChoice $name }
            $null = Wait-PreferenceNode 'Сохранить' $button -Enabled $false
            $null = Wait-PreferenceNode 'Выберите хотя бы одну карточку в блоке «Реестры» или скройте его.'
            Invoke-PreferenceNode 'Отмена'
            Assert-PreferencePage $false
            Write-Host "PASS dashboard profile $mode empty registry selection blocked and cancelled"
            Open-Preferences $false
            Clear-RegistryChoice $hiddenChoice
            Invoke-PreferenceNode $taskUp
            Assert-PreferenceOrder $true
            Invoke-PreferenceNode 'Сохранить'
            Assert-PreferencePage $true
            Write-Host "PASS dashboard profile $mode task queue first, hidden registry $hiddenChoice, three visible"
        } else {
            Write-Host "PASS dashboard profile $mode after restart: order and all registry choices persisted for $Revision"
            Invoke-PreferenceNode 'По умолчанию'
            Assert-PreferenceOrder $false
            Invoke-PreferenceNode 'Сохранить'
            Assert-PreferencePage $false
            Open-Preferences $false
            Invoke-PreferenceNode 'Отмена'
            Assert-PreferencePage $false
            Write-Host "PASS dashboard profile $mode restored default order and four registries"
        }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Dashboard preference session did not close normally'
        }
        $app.Dispose()
    }
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$errorsByMode = @()
try {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    foreach ($mode in @('editor','viewer')) {
        $chip = if ($mode -eq 'editor') { $editorChip } else { $viewerChip }
        $hiddenChoice = if ($mode -eq 'editor') { 'Сотрудники' } else { 'Договоры' }
        $workspace = Join-Path $testRoot "$mode\ProductData"
        $browserProfile = Join-Path $testRoot "$mode\BrowserProfile"
        New-Item -ItemType Directory -Path $workspace -Force | Out-Null
        New-Item -ItemType Directory -Path $browserProfile -Force | Out-Null
        $env:SBK_TOOLS_WORKSPACE = $workspace
        $env:WEBVIEW2_USER_DATA_FOLDER = $browserProfile
        try {
            Test-PreferenceSession $false
            Test-PreferenceSession $true
        } catch {
            $errorsByMode += "$mode $($_.Exception.Message) $($_.ScriptStackTrace)"
            Write-Warning $errorsByMode[-1]
        }
    }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    if (Compare-Object $before @(Read-FixtureHashes)) { throw 'Upgrade database or attachment changed during the preference test' }
    Write-Host 'PASS dashboard profile main fixture database and attachment SHA256 unchanged'
}
if ($errorsByMode.Count) { throw ($errorsByMode -join ' | ') }
