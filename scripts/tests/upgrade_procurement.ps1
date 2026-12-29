# Windows PowerShell 5.1. A separate installed-app step after upgrade_probe.ps1.
# Keys require a verified foreground child and focused control. No DOM calls or writes to the original fixture.
param([switch]$Extra)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Isolated Windows candidate required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData'
$markerFile = Join-Path $original 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'ProcurementCheck'
if ($Extra) { $testRoot = Join-Path $testRoot 'Extra' }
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
function Test-BidDatabase([ValidateSet('prepare','cancelled','saved','restart','created','package','exported','review')][string]$Phase) {
    python -I $helper $Phase
    if ($LASTEXITCODE -ne 0) { throw "Procurement database mismatch at $Phase" }
}
Assert-BidsClosed
$hashes = @(Read-BidSourceHashes)
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','WindowsBase','System.Windows.Forms')
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BidInput {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
}
'@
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
$combo = [Windows.Automation.ControlType]::ComboBox
$newTitle = 'Запрос цены QA302'
$newFields = [ordered]@{'Название *'=$newTitle; 'Заказчик *'='Учебный заказчик 302'; 'Предмет *'='Обследование QA302'; 'Номер процедуры'='КП-302'}
$newOpen = 'Открыть закупку ' + $newTitle
$proof = 'Представить отчёт QA302'
$docSearch = 'Поиск по документам, страницам и листам'
$grip = 'Ширина столбца «Закупка»'
$script:tableFailures = [Collections.Generic.List[string]]::new()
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
    $numeric = $Label -in @('Цена с НДС, ₽','Прямые затраты')
    if ($newFields.Contains($Label) -or $numeric -or $Label -in @('Точная формулировка','Источник / пункт документа','Ответственный')) {
        $null = Wait-BidNode $saveLabel $button
        $null = Wait-BidNode $closeLabel $button
    } elseif ($Label -notin @($searchLabel,$docSearch)) { throw 'Unexpected input' }
    $field = Get-BidValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only input: $Label" }
    $field.SetValue($Value)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $actual = (Get-BidValue $Label).Current.Value
        if ($numeric) { $actual = $actual -replace '\s','' }
        if ($actual -ceq $Value) { return }
        Start-Sleep -Milliseconds 90
    } while ($clock.ElapsedMilliseconds -lt 4500)
    throw "Value lost in $Label"
}

# A single UIA cache request avoids thousands of cross-process Name lookups.
function Read-BidNames($Kind = $button) {
    Assert-BidChild
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $query = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind)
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
            $labels = @(Read-BidNames)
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
# Role and mode switches use the app's own controls. Only fixed keys may be
# sent, and only to a focused descendant of this installed Windows child.
function Send-BidKey([string]$Label, [ValidateSet('Down','Home','Right','Enter')][string]$Key, $Kind = $null) {
    $keys = @{Down='{DOWN}'; Home='{HOME}'; Right='+{RIGHT}'; Enter='{ENTER}'}
    $node = Wait-BidNode $Label $Kind
    if (!$node.Current.IsEnabled -or [BidInput]::GetForegroundWindow() -ne $handle) { throw "No active owner for $Label" }
    $node.SetFocus()
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 80
        if ($node.Current.HasKeyboardFocus) { break }
    } while ($watch.ElapsedMilliseconds -lt 1800)
    Assert-BidChild
    if (!$node.Current.HasKeyboardFocus -or !$node.Current.IsEnabled -or [BidInput]::GetForegroundWindow() -ne $handle) {
        throw "Unexpected keyboard target for $Label"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 235
}
function Select-BidStage([int]$Number, [string]$Stage, [int]$Section = 0) {
    $null = Wait-BidNode $closeLabel $button
    $menu = 'Этап подготовки закупки'
    if (Find-BidNode $menu $combo) {
        Send-BidKey $menu Home $combo
        for ($i = 1; $i -lt $Number; $i++) { Send-BidKey $menu Down $combo }
    } else {
        $labels = @(Read-BidNames | Where-Object { ($_ -replace '\s','') -ceq (("$Number" + $Stage) -replace '\s','') })
        if ($labels.Count -ne 1) { throw "Missing or ambiguous procurement stage $Number $Stage" }
        Invoke-BidNode $labels[0] $button
    }
    $menu = "Раздел этапа «$Stage»"
    $null = Wait-BidNode $menu $combo
    for ($i = 0; $i -lt $Section; $i++) { Send-BidKey $menu Down $combo }
}
function Test-BidScroll([bool]$Editor) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $list = Wait-BidNode 'Список закупок'
    foreach ($number in @(151,301,151)) {
        $node = Wait-BidNode ($openPrefix + $number) $button
        $scroll = $null
        if ($node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
            $scroll.ScrollIntoView()
        } else { $node.SetFocus() }
        $watch = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 150
            $bounds = $list.Current.BoundingRectangle
            $rect = $node.Current.BoundingRectangle
            $x = $rect.Left + $rect.Width / 2
            $y = $rect.Top + $rect.Height / 2
            $visible = !$node.Current.IsOffscreen -and $rect.Width -gt 0 -and $rect.Height -gt 0 -and
                       $bounds.Contains($x,$y) -and $window.Current.BoundingRectangle.Contains($x,$y)
            if ($visible) { break }
        } while ($watch.ElapsedMilliseconds -lt 3000)
        if (!$visible) { throw "Button $number did not scroll into the visible registry" }
        $opposite = if ($number -eq 151) { 301 } else { 151 }
        $other = Wait-BidNode ($openPrefix + $opposite) $button
        if (!$other.Current.IsOffscreen -and $bounds.IntersectsWith($other.Current.BoundingRectangle)) {
            throw 'Both extreme rows are simultaneously visible'
        }
        Open-BidCard $number $Editor $true
        Invoke-BidNode $closeLabel $button
        Wait-BidNode $closeLabel $button -Gone
        $list = Wait-BidNode 'Список закупок'
    }
    Assert-BidRows $changedRows $Editor
    Write-Host "PASS procurement scroll 151 first, 301 last, 151 first, visible centers, procedure and order, editor=$Editor, UIA $($clock.ElapsedMilliseconds) ms"
}
function Get-BidWidth {
    $list = (Wait-BidNode 'Список закупок').Current.BoundingRectangle
    $edge = (Wait-BidNode $grip).Current.BoundingRectangle
    if ($edge.Width -le 0 -or $list.Width -le 0) { throw 'Unmeasurable column edge' }
    return [Math]::Round($edge.Left + $edge.Width / 2 - $list.Left)
}
function Test-BidTable([bool]$Editor) {
    if ((Get-BidValue $searchLabel).Current.Value) { Invoke-BidNode 'Сбросить все' $button }
    Assert-BidRows $changedRows $Editor
    Invoke-BidNode 'Подробно' $button
    $null = Wait-BidNode 'Ширина столбца «Площадка»'
    try { Test-BidScroll $Editor }
    catch {
        $script:tableFailures.Add($_.Exception.Message)
        Write-Host "FAIL procurement scroll editor=$Editor $($_.Exception.Message)"
        if (Find-BidNode $closeLabel $button) {
            Invoke-BidNode $closeLabel $button
            Wait-BidNode $closeLabel $button -Gone
        }
    }
    if ($Editor) {
        Wait-BidNode 'Сбросить ширину' $button -Gone
        $script:beforeWidth = Get-BidWidth
        Send-BidKey $grip Right
        $null = Wait-BidNode 'Сбросить ширину' $button
        $script:afterWidth = Get-BidWidth
        $scale = [BidInput]::GetDpiForWindow($handle) / 96.0
        if ($scale -le 0 -or [Math]::Abs($script:afterWidth - $script:beforeWidth - 32*$scale) -gt 2) {
            throw "Unexpected column width $script:beforeWidth to $script:afterWidth at scale $scale"
        }
        Write-Host "PASS procurement Shift+Right changed first column edge $script:beforeWidth to $script:afterWidth px, scale=$scale"
    } else {
        $null = Wait-BidNode 'Сбросить ширину' $button
        if ([Math]::Abs((Get-BidWidth) - $script:afterWidth) -gt 2) { throw 'Column width lost on restart' }
        Send-BidKey $grip Enter
        Wait-BidNode 'Сбросить ширину' $button -Gone
        if ([Math]::Abs((Get-BidWidth) - $script:beforeWidth) -gt 2) { throw 'Wrong default column width' }
        Invoke-BidNode 'Кратко' $button
        Wait-BidNode 'Ширина столбца «Площадка»' -Gone
        Write-Host 'PASS procurement persisted column geometry in viewer after restart and Enter restored initial size'
    }
}

function Assert-NewBid([bool]$Editor) {
    Assert-BidFlag $true $Editor
    foreach ($label in $newFields.Keys) {
        $node = Wait-BidNode $label $edit
        if ($node.Current.IsEnabled -ne $Editor -or (Get-BidValue $label).Current.Value -cne $newFields[$label]) {
            throw "New bid field mismatch for $label"
        }
    }
    if ((Get-BidValue 'НМЦ').Current.Value) { throw 'New bid displays a ceiling' }
    if (!$Editor) { Wait-BidNode $saveLabel $button -Gone }
}
function Test-BidCreate {
    Set-BidValue $searchLabel $newTitle
    Assert-BidRows @() $true
    foreach ($discard in @($true,$false)) {
        Invoke-BidNode 'Добавить закупку' $button
        $null = Wait-BidNode 'Новая закупка'
        foreach ($label in $newFields.Keys) {
            if ((Get-BidValue $label).Current.Value) { throw "New form leaked $label from discarded data" }
            Set-BidValue $label $newFields[$label]
        }
        Switch-BidFlag $true
        Assert-NewBid $true
        if ($discard) {
            Invoke-BidNode $closeLabel $button
            Invoke-BidNode $discardLabel $button
            Wait-BidNode $closeLabel $button -Gone
            Assert-BidRows @() $true
            Test-BidDatabase 'restart'
            Write-Host 'PASS procurement new bid discarded, no extra row or history event'
        }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-BidNode $saveLabel $button
    Wait-BidNode 'Новая закупка' -Gone
    $null = Wait-BidNode $saveLabel $button
    $null = Wait-BidNode $newTitle
    Assert-NewBid $true
    Write-Host "PASS procurement created and displayed commercial bid with no NMC in $($timer.ElapsedMilliseconds) ms including UIA"
    Invoke-BidNode $closeLabel $button
    Wait-BidNode $closeLabel $button -Gone
    Test-BidDatabase 'created'
}
function Open-NewBid([bool]$Editor) {
    if ((Get-BidValue $searchLabel).Current.Value) { Invoke-BidNode 'Сбросить все' $button }
    $null = Wait-BidNode $newOpen $button
    $null = Wait-BidNode ($openPrefix + '301') $button
    $labels = @(Read-BidNames | Where-Object { $_ -clike 'Открыть закупку *' })
    $expected = @($newOpen) + @($changedRows | ForEach-Object { $openPrefix + ('{0:000}' -f $_) })
    if (($labels -join '|') -cne ($expected -join '|')) { throw 'Creation or restart altered automatic update order' }
    Set-BidValue $searchLabel $newTitle
    $null = Wait-BidNode ($openPrefix + '151') $button -Gone
    $labels = @(Read-BidNames | Where-Object { $_ -clike 'Открыть закупку *' })
    if ($labels.Count -ne 1 -or $labels[0] -cne $newOpen) { throw 'New bid filter is not unique' }
    Invoke-BidNode $newOpen $button
    Assert-NewBid $Editor
    Write-Host "PASS procurement order by latest update: new first, 151 second, 300 other IDs unchanged, one unique match, editor=$Editor"
}
function Wait-BidTexts([string[]]$Texts, [int]$Timeout = 7000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $visible = (@(Read-BidNames ([Windows.Automation.ControlType]::Text)) -join '') -replace '\s',''
        $missing = @($Texts | Where-Object { !$visible.Contains(($_ -replace '\s','')) })
        if (!$missing.Count) { return }
        Start-Sleep -Milliseconds 180
    } while ($clock.ElapsedMilliseconds -lt $Timeout)
    throw "Missing procurement text: $($missing -join ', ')"
}
function Test-BidDocument([bool]$Editor) {
    Select-BidStage 5 'Документы'
    $null = Wait-BidNode $docSearch $edit
    $add = 'Добавить PDF, DOCX или XLSX'
    if ($Editor) {
        $path = Join-Path $testRoot 'qa302.docx'
        $digest = (Get-FileHash -LiteralPath $path).Hash.ToLowerInvariant()
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Invoke-BidNode $add $button
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Документ закупки' -Action Open -Path $path
        Wait-BidTexts @('Добавлена версия qa302.docx', $digest) 35000
        Write-Host "PASS procurement DOCX local extraction, version and SHA256 in $($timer.ElapsedMilliseconds) ms including UIA and native picker"
    } else {
        Wait-BidNode $add $button -Gone
        $null = Wait-BidNode 'qa302.docx'
    }
    Set-BidValue $docSearch 'НетФрагмента995'
    $null = Wait-BidNode 'Совпадений нет.'
    Set-BidValue $docSearch 'qA302'
    Wait-BidNode 'Совпадений нет.' -Gone
    Wait-BidTexts @($proof)
    Write-Host "PASS procurement document search miss and exact extracted text editor=$Editor"
}
function Test-BidRequirement {
    # The same combo survives section changes. Wait for the card and then
    # the matrix to render before sending each Down exactly once.
    Select-BidStage 1 'Требования'
    $section = 'Раздел этапа «Требования»'
    $null = Wait-BidNode $procedureLabel $edit
    Send-BidKey $section Down $combo
    Wait-BidNode $procedureLabel $edit -Gone
    $null = Wait-BidNode 'Добавить требование' $button
    Wait-BidNode 'Пробелы в чек-лист' $button -Gone
    Write-Host 'PASS procurement requirements card to compliance matrix before second Down'
    Send-BidKey $section Down $combo
    $null = Wait-BidNode 'Пробелы в чек-лист' $button
    Invoke-BidNode 'Добавить требование' $button
    Set-BidValue 'Точная формулировка' $proof
    Set-BidValue 'Источник / пункт документа' 'ТЗ, пункт 7'
    Set-BidValue 'Ответственный' 'Инженер QA302'
    Send-BidKey 'Связать с текущей версией документа' Down $combo
    $digest = (Get-FileHash -LiteralPath (Join-Path $testRoot 'qa302.docx')).Hash.ToLowerInvariant()
    Wait-BidTexts @("SHA-256 $digest", $proof)
    Invoke-BidNode 'Пробелы в чек-лист' $button
    Start-Sleep -Milliseconds 200
    Invoke-BidNode 'Пробелы в чек-лист' $button
    Select-BidStage 6 'Проверка и подача' 1
    if ((Get-BidValue 'Пункт').Current.Value -cne $proof -or (Get-BidValue 'Ответственный').Current.Value -cne 'Инженер QA302') {
        throw 'Checklist lost the requirement or its owner'
    }
    Write-Host 'PASS procurement linked current source digest and converted a missing requirement to a checklist item with its owner'
}
function Test-BidTeam([bool]$Editor) {
    Select-BidStage 4 'Опыт и команда'
    foreach ($label in @('Добавить Опыт','Добавить Команда')) {
        $node = Wait-BidNode $label $combo
        if ($node.Current.IsEnabled -ne $Editor) { throw "Incorrect permissions for $label" }
        if ($Editor) { Send-BidKey $label Down $combo }
    }
    Wait-BidTexts @('Учебная карточка обновления','00042','Данные снимка совпадают с текущим реестром.')
    $rows = @(Read-BidNames | Where-Object { $_ -ceq 'Удалить' })
    if ($rows.Count -ne 2) { throw 'Expected two selected snapshots' }
    Write-Host "PASS procurement linked staff and contract visible, both selectors editor=$Editor"
}
function Test-BidFinance([bool]$Editor) {
    Select-BidStage 3 'Цена' 1
    $add = Wait-BidNode 'Добавить сценарий' $button
    if ($add.Current.IsEnabled -ne $Editor) { throw 'Wrong scenario permissions' }
    if ($Editor) {
        Invoke-BidNode 'Добавить сценарий' $button
        Set-BidValue 'Цена с НДС, ₽' '1220000'
        Set-BidValue 'Прямые затраты' '900000'
    }
    if ((Get-BidValue 'НДС, %').Current.Value -ne '22' -or
        ((Get-BidValue 'Цена с НДС, ₽').Current.Value -replace '\s','') -cne '1220000' -or
        ((Get-BidValue 'Прямые затраты').Current.Value -replace '\s','') -cne '900000') {
        throw 'Wrong stored financial inputs'
    }
    Wait-BidTexts @('Цена без НДС 1000000,00₽','НДС 220000,00₽','Итого 1220000,00₽','Прибыль: 100000,00₽','Маржа: 10.0%')
    Send-BidKey 'Раздел этапа «Цена»' Down $combo
    Wait-BidTexts @('Для переторжки нужна НМЦ, от которой считаются шаги снижения.')
    if ((Wait-BidNode 'Экспорт таблицы' $button).Current.IsEnabled) { throw 'Unexpected export of empty rebid' }
    Write-Host "PASS procurement net=1000000 VAT=220000 gross=1220000 costs=900000 profit=100000 margin=10%; no NMC blocks rebid export, editor=$Editor"
}
function Test-BidExport([ValidateSet('editor','viewer')][string]$Role) {
    Select-BidStage 5 'Документы' 2
    $null = Wait-BidNode 'Сводка и матрица HTML' $button
    $saved = [ordered]@{'Сводка и матрица HTML'='Сводка закупки'; 'Чек-лист XLSX'='Чек-лист подачи'}
    foreach ($command in $saved.Keys) {
        $extension = $command.Split(' ')[-1].ToLowerInvariant()
        $path = Join-Path $testRoot "$Role.$extension"
        if ($Role -eq 'editor') {
            $before = @(Get-ChildItem -LiteralPath $testRoot -File | Sort-Object Name | ForEach-Object { $_.Name })
            Invoke-BidNode $command $button
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $saved[$command] -Action Cancel
            Wait-BidNode 'Подготовка документа…' -Gone
            $after = @(Get-ChildItem -LiteralPath $testRoot -File | Sort-Object Name | ForEach-Object { $_.Name })
            if (($before -join '|') -cne ($after -join '|')) { throw "Cancelled export changed test directory" }
            Write-Host "PASS procurement $extension export cancelled, test directory unchanged"
        }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Invoke-BidNode $command $button
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $saved[$command] -Action Save -Path $path
        do {
            Start-Sleep -Milliseconds 140
            $result = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
        } while ((!$result -or !$result.Length) -and $timer.ElapsedMilliseconds -lt 20000)
        if (!$result -or !$result.Length) { throw "No $extension after confirmed save" }
        Wait-BidNode 'Подготовка документа…' -Gone
        Write-Host "PASS procurement $Role $extension export bytes=$($result.Length), UIA and OS dialog $($timer.ElapsedMilliseconds) ms"
    }
}
function Test-BidWorkflow([bool]$Editor) {
    Select-BidMode $Editor
    Invoke-BidNode 'Закупки'
    $null = Wait-BidNode $searchLabel $edit
    if ($Editor) { Test-BidCreate }
    Open-NewBid $Editor
    Test-BidDocument $Editor
    if ($Editor) { Test-BidRequirement }
    Test-BidTeam $Editor
    Test-BidFinance $Editor
    if ($Editor) {
        Invoke-BidNode $saveLabel $button
        $null = Wait-BidNode 'Закупка сохранена в рабочей папке.'
        Test-BidDatabase 'package'
        Test-BidExport editor
    } else { Test-BidExport viewer }
    Invoke-BidNode $closeLabel $button
    Wait-BidNode $closeLabel $button -Gone
    $null = Wait-BidNode $newOpen $button
}
function Test-BidTableSafely([bool]$Editor) {
    try { Test-BidTable $Editor }
    catch {
        $script:tableFailures.Add($_.Exception.Message)
        Write-Host "FAIL procurement table editor=$Editor $($_.Exception.Message)"
    }
}

function Test-BidSession([bool]$Restart, [switch]$Extended, [string]$Scenario = '') {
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
        if ($Extra) {
            switch ($Scenario) {
                'bundle' {
                    Test-ExtraBundle
                    Test-ExtraArchive
                }
                'handoff' { Test-ExtraOffer }
                'review' { Test-ExtraReview }
                default { throw 'Unexpected procurement extra scenario' }
            }
        } elseif ($Extended) {
            Test-BidWorkflow (!$Restart)
        } elseif (!$Restart) {
            Select-BidMode $true
            Test-BidSearch $true $false 'editor'
            Test-BidSelection $true $false
            Test-BidEdit
            Test-BidTableSafely $true
        } else {
            Select-BidMode $false
            Test-BidSearch $false $true 'viewer-restart'
            Test-BidSelection $false $true
            Test-BidTableSafely $false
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
    if ($Extra) {
        . (Join-Path $PSScriptRoot 'upgrade_procurement_extra.ps1')
        Invoke-BidExtra
    } else {
        Test-BidDatabase 'prepare'
        Test-BidSession $false
        Test-BidDatabase 'saved'
        Test-BidSession $true
        Test-BidDatabase 'restart'
        Test-BidSession $false -Extended
        Test-BidDatabase 'exported'
        Test-BidSession $true -Extended
        Test-BidDatabase 'review'
        if ($script:tableFailures.Count) { throw ($script:tableFailures -join ' | ') }
    }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    if (Compare-Object $hashes @(Read-BidSourceHashes)) { throw 'Original fixture or attachment changed during procurement checks' }
    Write-Host 'PASS procurement original fixture database and attachment SHA256 unchanged'
}
