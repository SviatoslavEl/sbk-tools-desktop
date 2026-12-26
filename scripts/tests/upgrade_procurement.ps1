# Windows PowerShell 5.1. A separate installed-app step after upgrade_probe.ps1.
# No desktop-wide input, direct DOM calls, or writes to the original upgrade fixture.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Isolated Windows candidate required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData'
$markerFile = Join-Path $original 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'ProcurementCheck'
$workspace = Join-Path $testRoot 'ProductData'
$browserFolder = Join-Path $testRoot 'BrowserProfile'
$helper = Join-Path $PSScriptRoot 'upgrade_procurement.py'
if ((Test-Path -LiteralPath $testRoot) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    [IO.File]::ReadAllText($markerFile) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'A new workspace and a verified synthetic upgrade fixture are required'
}
function Assert-BidsClosed {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Close previous QA session first' }
}
function Read-BidSourceHashes {
    $files = @(Get-ChildItem -LiteralPath $original -Recurse -File -Filter 'data.sqlite3' | Sort-Object FullName)
    if ($files.Count -lt 7) { throw 'Incomplete source workspace' }
    foreach ($file in $files) { $file.FullName + '=' + (Get-FileHash -LiteralPath $file.FullName).Hash }
    (Get-FileHash -LiteralPath $markerFile).Hash
}
function Test-BidDatabase([ValidateSet('prepare','cancelled','saved','restart')][string]$Phase) {
    python -I $helper $Phase
    if ($LASTEXITCODE -ne 0) { throw "Procurement database mismatch at $Phase" }
}
Assert-BidsClosed
$hashes = @(Read-BidSourceHashes)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$checkbox = [Windows.Automation.ControlType]::CheckBox
$searchLabel = 'Поиск по закупкам'
$procedureLabel = 'Номер процедуры'
$checkLabel = 'Заказчик не установил НМЦ'
$closeLabel = 'Закрыть карточку закупки'
$saveLabel = 'Сохранить закупку'
$discardLabel = 'Закрыть без сохранения'
$openPrefix = 'Открыть закупку Учебная заявка '
$selection = 'оРиОн'
$corrected = 'Уточнение 151-Б'
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'
$allRows = 1..301
$changedRows = @(151) + (1..150) + (152..301)

function Assert-BidChild {
    if ($app.HasExited -or $app.Path -ne $binary -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $browserFolder) { throw 'Unexpected procurement child or profile' }
}
function Find-BidNode([string]$Label, $Kind = $null) {
    Assert-BidChild
    $query = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    return $window.FindFirst($scope, $query)
}
function Wait-BidNode([string]$Label, $Kind = $null, [switch]$Gone) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $node = Find-BidNode $Label $Kind
            if ($Gone -and !$node) { return }
            if (!$Gone -and $node) { return $node }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($clock.ElapsedMilliseconds -lt 12000)
    throw "Procurement UIA timeout: $Label (expected absent=$Gone)"
}
function Invoke-BidNode([string]$Label, $Kind = $null) {
    $node = Wait-BidNode $Label $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled procurement command: $Label" }
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
    else { throw "No UIA invocation for $Label" }
}
function Get-BidValue([string]$Label) {
    $node = Wait-BidNode $Label $edit
    return $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Set-BidValue([string]$Label, [string]$Value) {
    if ($Label -eq $procedureLabel) {
        $null = Wait-BidNode $saveLabel $button
        $null = Wait-BidNode $closeLabel $button
    } elseif ($Label -ne $searchLabel) { throw 'Unexpected input' }
    $field = Get-BidValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only input: $Label" }
    $field.SetValue($Value)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ((Get-BidValue $Label).Current.Value -ceq $Value) { return }
        Start-Sleep -Milliseconds 90
    } while ($clock.ElapsedMilliseconds -lt 4500)
    throw "Value lost in $Label"
}

# A single UIA cache request avoids thousands of cross-process Name lookups.
function Read-BidButtons {
    Assert-BidChild
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $query = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, $button)
    $active = $request.Activate()
    try { $nodes = $window.FindAll($scope, $query) }
    finally { $active.Dispose() }
    foreach ($node in $nodes) { $node.Cached.Name }
}
function Assert-BidRows([int[]]$Expected, [bool]$Editor) {
    $wanted = @($Expected | ForEach-Object { $openPrefix + ('{0:000}' -f $_) })
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $labels = @(Read-BidButtons)
            $rows = @($labels | Where-Object { $_ -clike 'Открыть закупку *' })
            $archive = @($labels | Where-Object { $_ -clike 'Архивировать Учебная заявка *' })
            $rightCount = if ($Editor) { $archive.Count -eq $wanted.Count } else { $archive.Count -eq 0 }
            if ($rightCount -and ($labels -ccontains 'Добавить закупку') -eq $Editor -and
                $rows.Count -eq $wanted.Count -and ($rows -join '|') -ceq ($wanted -join '|')) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 150
    } while ($clock.ElapsedMilliseconds -lt 18000)
    $sample = ($rows | Select-Object -First 4) -join ', '
    throw "Procurement rows: expected $($wanted.Count), found $($rows.Count), archive buttons $($archive.Count), first: $sample"
}
function Select-BidMode([bool]$Editor) {
    $chip = if ($Editor) { $editorChip } else { $viewerChip }
    if (!(Find-BidNode $chip)) {
        Invoke-BidNode 'Настройки'
        if ($Editor) { Invoke-BidNode 'Войти в режим редактирования' }
        else { Invoke-BidNode 'Перейти в режим просмотра' }
    }
    $null = Wait-BidNode $chip
}
function Test-BidSearch([bool]$Editor, [bool]$Changed, [string]$Phase) {
    $full = if ($Changed) { $changedRows } else { $allRows }
    $matchesWanted = if ($Changed) { @(151,1,301) } else { @(1,151,301) }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-BidNode 'Закупки'
    $null = Wait-BidNode $searchLabel $edit
    if ((Get-BidValue $searchLabel).Current.Value) { Invoke-BidNode 'Сбросить все' $button }
    Assert-BidRows $full $Editor
    Write-Host "PASS procurement $Phase registry 301 rows, IDs and order, editor=$Editor, UIA elapsed $($timer.ElapsedMilliseconds) ms"
    $timer.Restart()
    Set-BidValue $searchLabel $selection
    Assert-BidRows $matchesWanted $Editor
    Write-Host "PASS procurement $Phase case-insensitive customer, subject and platform search, 3 of 301, UIA elapsed $($timer.ElapsedMilliseconds) ms"
    Set-BidValue $searchLabel 'Нетсведений991177'
    $null = Wait-BidNode 'Ничего не найдено'
    Assert-BidRows @() $Editor
    Set-BidValue $searchLabel 'Заказчик 301'
    Assert-BidRows @(301) $Editor
    Invoke-BidNode 'Сбросить все' $button
    Assert-BidRows $full $Editor
    if ((Get-BidValue $searchLabel).Current.Value) { throw 'Reset left a filter active' }
    Set-BidValue $searchLabel $selection
    Assert-BidRows $matchesWanted $Editor
    Write-Host "PASS procurement $Phase empty, single match, full reset and repeated search"
}

function Assert-BidFlag([bool]$On, [bool]$Editor) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $node = Wait-BidNode $checkLabel $checkbox
        $pattern = $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if ($node.Current.IsEnabled -eq $Editor -and [int]$pattern.Current.ToggleState -eq [int]$On) { return }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "Wrong no-ceiling checkbox state, editor=$Editor, checked=$On"
}
function Switch-BidFlag([bool]$On) {
    $null = Wait-BidNode $saveLabel $button
    Assert-BidFlag (!$On) $true
    $node = Wait-BidNode $checkLabel $checkbox
    $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
    Assert-BidFlag $On $true
}
function Open-BidCard([int]$Number, [bool]$Editor, [bool]$Changed) {
    $suffix = '{0:000}' -f $Number
    $expected = if ($Number -eq 151 -and $Changed) { $corrected } else { "Процедура $suffix" }
    Invoke-BidNode ($openPrefix + $suffix) $button
    $null = Wait-BidNode $closeLabel $button
    $field = Wait-BidNode $procedureLabel $edit
    if ($field.Current.IsEnabled -ne $Editor) { throw "Procedure permissions mismatch for $suffix" }
    if ((Get-BidValue $procedureLabel).Current.Value -cne $expected) { throw "Wrong procedure or row $suffix" }
    if ($Editor) {
        $saveButton = Wait-BidNode $saveLabel $button
        if (!$saveButton.Current.IsEnabled) { throw 'Save disabled in editor' }
    } else { Wait-BidNode $saveLabel $button -Gone }
    Assert-BidFlag ($Number -eq 151) $Editor
    if ($Number -eq 151 -and (Get-BidValue 'НМЦ').Current.Value -ne '') {
        throw 'An absent customer ceiling must not be a zero-ruble price in the card'
    }
}
function Close-BidCard {
    Invoke-BidNode $closeLabel $button
    Wait-BidNode $closeLabel $button -Gone
    $null = Wait-BidNode $searchLabel $edit
    if ((Get-BidValue $searchLabel).Current.Value -cne $selection) { throw 'Search changed after closing a card' }
}
function Test-BidSelection([bool]$Editor, [bool]$Changed) {
    $ids = if ($Changed) { @(151,1,301) } else { @(1,151,301) }
    foreach ($number in $ids) {
        Open-BidCard $number $Editor $Changed
        Close-BidCard
        Assert-BidRows $ids $Editor
    }
    Write-Host "PASS procurement first, middle and last filtered rows: procedure, NMC, save permissions and return, editor=$Editor changed=$Changed"
}
function Test-BidEdit {
    Open-BidCard 151 $true $false
    $unsaved = 'Отменённая правка 151'
    Set-BidValue $procedureLabel $unsaved
    Invoke-BidNode $closeLabel $button
    $null = Wait-BidNode 'Закрыть без сохранения?'
    Invoke-BidNode 'Отмена' $button
    Wait-BidNode $discardLabel $button -Gone
    if ((Get-BidValue $procedureLabel).Current.Value -cne $unsaved) { throw 'Cancel lost the draft' }
    Invoke-BidNode $closeLabel $button
    Invoke-BidNode $discardLabel $button
    Wait-BidNode $discardLabel $button -Gone
    Wait-BidNode $closeLabel $button -Gone
    Assert-BidRows @(1,151,301) $true
    Open-BidCard 151 $true $false
    Write-Host 'PASS procurement cancel dismissal kept the draft, explicit discard reopened original 151'
    Set-BidValue $procedureLabel $corrected
    Switch-BidFlag $false
    Invoke-BidNode $saveLabel $button
    $null = Wait-BidNode 'Укажите НМЦ больше нуля или отметьте, что заказчик её не установил.'
    if ((Get-BidValue $procedureLabel).Current.Value -cne $corrected) { throw 'NMC validation lost the edit' }
    Test-BidDatabase 'cancelled'
    Write-Host 'PASS procurement preparation without NMC requires confirmation, input preserved, no write after discard or invalid save'
    Switch-BidFlag $true
    Wait-BidNode 'Ошибки сохранения закупки' -Gone
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-BidNode $saveLabel $button
    $null = Wait-BidNode 'Закупка сохранена в рабочей папке.'
    Write-Host "PASS procurement save acknowledged in $($timer.ElapsedMilliseconds) ms including UIA"
    Close-BidCard
    Assert-BidRows @(151,1,301) $true
    Open-BidCard 151 $true $true
    Close-BidCard
    Write-Host 'PASS procurement saved edited procedure without NMC, record 151 moved to first and reopened'
}
function Test-BidSession([bool]$Restart) {
    Assert-BidsClosed
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected pre-existing ready marker' }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Procurement child exited early' }
            Start-Sleep -Milliseconds 140
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $clock.ElapsedMilliseconds -lt 50000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'No ready child window' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Assert-BidChild
        $readyMs = $clock.ElapsedMilliseconds
        Invoke-BidNode 'О программе'
        if (!(Find-BidNode 'Информация о сборке' $edit)) { Invoke-BidNode 'Техническая справка о сборке' }
        $version = (Get-BidValue 'Информация о сборке').Current.Value
        if (!$version.Contains($env:CANDIDATE_COMMIT)) { throw 'Wrong installed procurement build' }
        $size = $window.Current.BoundingRectangle
        Write-Host "PASS procurement installed $env:CANDIDATE_COMMIT restart=$Restart, ready $readyMs ms, UIA window $($size.Width)x$($size.Height)"
        if (!$Restart) {
            Select-BidMode $true
            Test-BidSearch $true $false 'editor'
            Test-BidSelection $true $false
            Test-BidEdit
        } else {
            Select-BidMode $false
            Test-BidSearch $false $true 'viewer-restart'
            Test-BidSelection $false $true
            Select-BidMode $true
            Invoke-BidNode 'Закупки'
            $null = Wait-BidNode $searchLabel $edit
            if ((Get-BidValue $searchLabel).Current.Value -cne $selection) { Set-BidValue $searchLabel $selection }
            Assert-BidRows @(151,1,301) $true
            Open-BidCard 151 $true $true
            Close-BidCard
            Write-Host 'PASS procurement restart, viewer blocked from writing and editor regained access to saved record'
        }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Procurement test child did not close normally'
        }
        $app.Dispose()
    }
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $browserFolder
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-BidDatabase 'prepare'
    Test-BidSession $false
    Test-BidDatabase 'saved'
    Test-BidSession $true
    Test-BidDatabase 'restart'
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    if (Compare-Object $hashes @(Read-BidSourceHashes)) { throw 'Original fixture or attachment changed during procurement checks' }
    Write-Host 'PASS procurement original fixture database and attachment SHA256 unchanged'
}
