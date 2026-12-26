# Windows PowerShell 5.1. Invoke as a separate step, after upgrade_probe.ps1 has closed the app.
# All writable state belongs to this job's disposable StaffExchange workspace and profile.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') {
    throw 'Only run against a packaged candidate in a GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$copy = Join-Path $base 'StaffExchange'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$fixtureTool = Join-Path $PSScriptRoot 'upgrade_staff_exchange.py'
if ((Test-Path -LiteralPath $copy) -or !(Test-Path -LiteralPath $program -PathType Leaf)) {
    throw 'A fresh personnel test directory and the installed candidate are required'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$importedRow = 'Редактировать сотрудника Импорт учебный QA'
function Get-StaffTestNode([string]$Label, $Kind = $null, [switch]$Gone) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Child process is gone' }
        try {
            $found = $window.FindFirst($scope, $filter)
            if ($Gone -and !$found) { return }
            if (!$Gone -and $found) { return $found }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 9000)
    throw "UIA failed: $Label (expected absent=$Gone)"
}
function Invoke-StaffTestNode([string]$Label, $Kind = $null) {
    $node = Get-StaffTestNode $Label $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled personnel command: $Label" }
    $action = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$action)) {
        $action.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$action)) {
        $action.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) {
        $action.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$action)) {
        $action.Select()
    } else { throw "No child UIA action for $Label" }
}
function Get-StaffTestValue([string]$Label) {
    $node = Get-StaffTestNode $Label $edit
    return $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}

function Test-StaffFileImport([string]$Filename, [string]$Email, [switch]$Update, [switch]$CancelPreview) {
    $caption = if ($Update) { 'Проверка обновления кадров' } else { 'Проверка импорта кадров' }
    $start = if ($Update) { 'Обновить из файла' } else { 'Добавить из файла' }
    Invoke-StaffTestNode $start $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Импорт кадров' -Action Open -Path (Join-Path $copy $Filename)
    $dismiss = "Закрыть окно «$caption»"
    $null = Get-StaffTestNode $dismiss $button
    $null = Get-StaffTestNode 'Проверка завершена'
    $run = Get-StaffTestNode 'Импортировать 1 сотрудников' $button
    if (!$run.Current.IsEnabled) { throw 'Expected to be able to import this preview' }
    if ($CancelPreview) {
        Invoke-StaffTestNode 'Отмена' $button
        Get-StaffTestNode $dismiss $button -Gone
        Get-StaffTestNode $importedRow $button -Gone
        Write-Host 'PASS staff exchange preview cancellation left no imported record in the list'
        return
    }
    Invoke-StaffTestNode 'Импортировать 1 сотрудников' $button
    Get-StaffTestNode $dismiss $button -Gone
    Invoke-StaffTestNode $importedRow $button
    try {
        if ((Get-StaffTestValue 'Email').Current.Value -cne $Email) { throw 'Imported e-mail mismatch' }
    } finally {
        Invoke-StaffTestNode 'Закрыть карточку сотрудника' $button
        Get-StaffTestNode 'Закрыть карточку сотрудника' $button -Gone
    }
    $null = Get-StaffTestNode $importedRow $button
    Write-Host "PASS staff exchange update=$Update reopened imported record containing $Email"
}
function Test-StaffTestApp {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $app = Start-Process $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited) { throw 'Test application exited before staff checks' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 50000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $program) {
            throw 'Isolated application failed to start'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Wrong process for test window' }
        Invoke-StaffTestNode 'О программе'
        Invoke-StaffTestNode 'Техническая справка о сборке'
        if (!(Get-StaffTestValue 'Информация о сборке').Current.Value.Contains($env:CANDIDATE_COMMIT)) {
            throw 'Unexpected installed revision'
        }
        Invoke-StaffTestNode 'Кадры'
        foreach ($name in @('Учебный аналитик А','Учебный аналитик Б','Учебная карточка обновления','Проверка архива QA')) {
            $null = Get-StaffTestNode "Редактировать сотрудника $name" $button
        }
        Invoke-StaffTestNode 'Добавить из файла' $button
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Импорт кадров' -Action Cancel
        $null = Get-StaffTestNode 'Экспорт (0)' $button
        Get-StaffTestNode 'Закрыть окно «Проверка импорта кадров»' $button -Gone
        Get-StaffTestNode $importedRow $button -Gone
        Write-Host 'PASS staff exchange cancel on owned native Open dialog'

        Invoke-StaffTestNode 'Выбрать сотрудника Учебный аналитик А' ([Windows.Automation.ControlType]::CheckBox)
        Invoke-StaffTestNode 'Экспорт (1)' $button
        Invoke-StaffTestNode 'Таблица XLSX' $button
        $output = Join-Path $copy 'Выбор QA.xlsx'
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Экспорт кадров в Excel' -Action Save -Path $output
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 180
            $result = Get-Item -LiteralPath $output -ErrorAction SilentlyContinue
            if ($result -and $result.Length -gt 0) {
                try {
                    $file = [IO.File]::Open($output,'Open','Read','None')
                    $file.Dispose()
                    break
                } catch [IO.IOException] { }
            }
        } while ($timer.ElapsedMilliseconds -lt 15000)
        python -I $fixtureTool workbooks
        if ($LASTEXITCODE -ne 0) { throw 'Could not verify staff XLSX or generate round-trip files' }
        Invoke-StaffTestNode 'Закрыть окно «Экспорт кадров»' $button
        Invoke-StaffTestNode 'Снять выбор (1)' $button
        $null = Get-StaffTestNode 'Экспорт (0)' $button
        Test-StaffFileImport 'Добавить QA.xlsx' 'qa1@example.test' -CancelPreview
        Test-StaffFileImport 'Добавить QA.xlsx' 'qa1@example.test'
        Test-StaffFileImport 'Обновить QA.xlsx' 'qa2@example.test' -Update
    } catch {
        Write-Warning "$($_.Exception.Message) $($_.ScriptStackTrace)"
        throw
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Test application did not close normally'
        }
    }
}

$saved = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = Join-Path $copy 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $copy 'BrowserProfile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    python -I $fixtureTool prepare
    if ($LASTEXITCODE -ne 0) { throw 'Could not create separate synthetic staff database' }
    Test-StaffTestApp
    python -I $fixtureTool verify
    if ($LASTEXITCODE -ne 0) { throw 'Staff data or history verification failed' }
    Write-Host "PASS staff exchange UI and database checks revision=$env:CANDIDATE_COMMIT"
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
}
