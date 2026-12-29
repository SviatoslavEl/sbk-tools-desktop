# Windows PowerShell 5.1, after upgrade_probe.ps1 -Update on a disposable runner.
# -NativeGestures is independent of -Extended. No print or external viewer in this run.
# -Extended -MarksOnly isolates template permissions, drafts and saved copies in both roles.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT,
      [switch]$Extended, [switch]$NativeGestures, [switch]$MarksOnly)
$ErrorActionPreference = 'Stop'
if ($NativeGestures -and $Extended) { throw 'Use a separate native gestures invocation' }
if ($MarksOnly -and !$Extended) { throw 'Use -MarksOnly with -Extended' }
. (Join-Path $PSScriptRoot 'upgrade_scanner_ui.ps1') -Revision $Revision -LibraryOnly
. Initialize-ScannerTest -Extra -Gestures:$NativeGestures

$allowed = @(
    'О программе','Техническая справка о сборке','Настройки','Перейти в режим просмотра',
    'Войти в режим редактирования','Сканер документов','Выбрать файл','Заменить файл',
    'Обработка документа','Объединение файлов','Конвертер файлов','2','3','4',
    'Выбрать несколько файлов','Добавить файлы','Выбрать папку','Конвертировать',
    'Показать лист 1','Показать лист 2','Показать лист 3',
    'Переместить лист 1 в конец','Переместить лист 2 в начало','Переместить лист 3 выше',
    'Переместить лист 1 ниже','Переместить лист 3 в начало','Переместить лист 4 выше',
    'Объединить 3 стр. из 2 файлов','Объединить 4 стр. из 3 файлов'
)
$inputs = @('Первый документ.pdf','Второй документ.pdf','Лист оранжевый.png','Лист бирюзовый.jpg') |
    ForEach-Object { Join-Path $testRoot $_ }
$mergeTitle = 'Выберите файлы в порядке объединения'
$folderTitle = 'Выберите папку для результатов конвертации'
$textKind = [Windows.Automation.ControlType]::Text

function Read-ExtraResult([ValidateSet('create','neighbors','two','three','convert','png','jpeg','actions','repeat',
                          'probe-direct','probe-tab','probe-click',
                          'cancelled','partial','complete','marked','recovered','templates','print')][string]$Action) {
    $record = python -I (Join-Path $PSScriptRoot 'upgrade_scanner_extra.py') $Action $mode
    if ($LASTEXITCODE -ne 0 -or !$record) { throw "Independent file check failed: $Action" }
    return ($record | ConvertFrom-Json).result
}
function Assert-ExtraInputs {
    if (Compare-Object $before @(Read-ScannerHashes -Sources $inputs)) {
        throw 'A source PDF, PNG, JPEG, upgrade database or test attachment changed'
    }
}
function Wait-ExtraText([string]$Value, [int]$Seconds = 15) {
    # Chromium can split a single line of interpolated text into multiple text runs.
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, $textKind)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $wanted = $Value -replace '\s',''
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost scanner window' }
        try {
            $lines = @($window.FindAll($descendants, $filter) | ForEach-Object { $_.Current.Name })
            if ((($lines -join '') -replace '\s','').Contains($wanted)) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 160
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    throw "Missing scanner text: $Value"
}
function Open-ExtraDocument([string]$Command, [string]$Path, [int[]]$Leaves) {
    $start = [Diagnostics.Stopwatch]::StartNew()
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    $name = [IO.Path]::GetFileName($Path)
    Invoke-ScanDialog $Command $openTitle 'Open' $Path
    $visible = @()
    for ($n=1; $n -le $Leaves.Count; $n++) {
        if ($n -gt 1) { Invoke-Scan "$n" }
        $null = Wait-ScanNode "Обработка страницы $n" $image -Seconds 45
        $null = Wait-ScanNode 'Страница целиком' $button -Enabled $true -Seconds 45
        Wait-ExtraText "$name · Страница $n из $($Leaves.Count)"
        $node = Wait-ScanNode "Обработка страницы $n" $image
        Assert-ScanOwner $node
        $rect = $node.Current.BoundingRectangle
        $wide = $Leaves[$n-1] -in @(3,5)
        if ($rect.IsEmpty -or $rect.Height -le 0 -or $rect.Width -le 0 -or ($rect.Width -gt $rect.Height) -ne $wide) {
            throw "Wrong page orientation for $name page $n, size $($rect.Width)x$($rect.Height)"
        }
        $visible += @{ page=$n; width=[int]$rect.Width; height=[int]$rect.Height }
    }
    if (Find-ScanNode "$($Leaves.Count+1)" $button) { throw "Unexpected extra page in $name" }
    $null = Wait-ScanNode 'Исходный файл не изменяется'
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $hash) { throw 'Opening changed a document' }
    Write-ScanEvent 'extra-document' 'pass' @{ file=$name; command=$Command; pages=$visible; elapsedMs=$start.ElapsedMilliseconds }
}
function Move-ExtraLeaf([string]$Command, [int]$Destination, [int]$SourceIndex, [int]$SourcePage) {
    Invoke-Scan $Command
    Start-Sleep -Milliseconds 160
    Invoke-Scan "Показать лист $Destination"
    $name = [IO.Path]::GetFileName($inputs[$SourceIndex])
    $label = "Предпросмотр страницы $SourcePage файла $name"
    $null = Wait-ScanNode $label $image -Seconds 30
    Wait-ScanNode 'Загружаем лист' -Gone -Seconds 45
    $node = Wait-ScanNode $label $image
    Assert-ScanOwner $node
    if (Find-ScanNode 'Не удалось обработать документ') { throw "Merge preview failed after $Command" }
    $rect = $node.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) { throw "Empty merge preview: $Command" }
    Write-ScanEvent 'extra-moved-preview' 'pass' @{ action=$Command; index=$Destination; file=$name; page=$SourcePage }
}
function Test-MergeNeighbor($Initial, $Current) {
    return ($Initial.present -and $Current.present -and $Initial.size -eq 64 -and $Current.size -eq 64 -and
        $Initial.sha256 -cmatch '^[0-9a-f]{64}$' -and $Initial.sha256 -ceq $Current.sha256 -and
        $Initial.modified -ceq $Current.modified -and $Initial.fileId -ceq $Current.fileId)
}
function Save-ExtraMerge([string]$Command, [string]$Name, [string]$Case) {
    $outputPath = Join-Path $folder $Name
    Invoke-ScanDialog $Command 'Сохранить объединённый PDF' 'Save' $outputPath
    $null = Wait-ScanNode 'Сохранить ещё одну копию' $button -Enabled $true -Seconds 120
    $null = Wait-ScanNode $outputPath $textKind
    $pdf = Read-ExtraResult $Case
    Assert-ExtraInputs
    $preserved = Test-MergeNeighbor $neighbors.$Case $pdf.neighbor
    $saved[$Case] = @{ file=$outputPath; proof=$pdf; preserved=$preserved }
    Write-ScanEvent "extra-merged-$Case" 'pass' $pdf
    # d4c05f01 consumed this name. Keep the error visible but collect both
    # outputs and run the restart checks before failing the whole job.
    $legacy = $Revision -eq 'd4c05f01c5d0d8e469e1081cb13751638f031a73'
    $detail = @{ before=$neighbors.$Case; after=$pdf.neighbor; knownLegacyRevision=$legacy }
    if ($preserved) {
        Write-ScanEvent "extra-merge-neighbor-$Case" 'pass' $detail
    } else {
        Write-ScanEvent "extra-merge-neighbor-$Case" 'error' $detail
        $mergeFailures.Add("$mode merge $Case changed the unrelated file (legacy=$legacy)")
    }
}
function Test-ExtraMerge {
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Open-ExtraDocument 'Заменить файл' $inputs[1] @(3)
    Assert-ExtraInputs
    Write-ScanEvent 'extra-replaced-source' 'pass' @{ before=2; next=1; firstPage='landscape' }

    Invoke-Scan 'Объединение файлов'
    Invoke-ScanDialog 'Выбрать несколько файлов' $mergeTitle 'Open' $inputs[0]
    $null = Wait-ScanNode 'Объединить 2 стр. из 1 файлов' $button -Enabled $false -Seconds 40
    Invoke-ScanDialog 'Добавить файлы' $mergeTitle 'Open' $inputs[1]
    $null = Wait-ScanNode 'Объединить 3 стр. из 2 файлов' $button -Enabled $true -Seconds 40
    $null = Wait-ScanNode 'Переместить лист 1 выше' $button -Enabled $false
    $null = Wait-ScanNode 'Переместить лист 3 ниже' $button -Enabled $false
    # 1 2 3 -> 2 3 1 -> 3 2 1 -> 3 1 2.
    Move-ExtraLeaf 'Переместить лист 1 в конец' 3 0 1
    Move-ExtraLeaf 'Переместить лист 2 в начало' 1 1 1
    Move-ExtraLeaf 'Переместить лист 3 выше' 2 0 1
    $neighbors = Read-ExtraResult 'neighbors'
    Save-ExtraMerge 'Объединить 3 стр. из 2 файлов' 'Два документа.pdf' 'two'

    # Add a different input type without losing the previous order or overwriting its PDF.
    Invoke-ScanDialog 'Добавить файлы' $mergeTitle 'Open' $inputs[2]
    $null = Wait-ScanNode 'Объединить 4 стр. из 3 файлов' $button -Enabled $true -Seconds 40
    $null = Wait-ScanNode 'Переместить лист 4 в конец' $button -Enabled $false
    # 3 1 2 4 -> 1 3 2 4 -> 2 1 3 4 -> 2 1 4 3.
    Move-ExtraLeaf 'Переместить лист 1 ниже' 2 1 1
    Move-ExtraLeaf 'Переместить лист 3 в начало' 1 0 2
    Move-ExtraLeaf 'Переместить лист 4 выше' 3 2 1
    Save-ExtraMerge 'Объединить 4 стр. из 3 файлов' 'Три документа.pdf' 'three'
}
function Test-ExtraRestart {
    $command = 'Выбрать файл'
    foreach ($case in @('two','three')) {
        if (!$saved.ContainsKey($case)) { continue }
        $path = $saved[$case].file
        $proof = $saved[$case].proof
        Open-ExtraDocument $command $path $proof.pages
        $result = Read-ExtraResult $case
        if ($result.sha256 -ne $proof.sha256) { throw "Changed merged copy after restart: $case" }
        if ($saved[$case].preserved -and !(Test-MergeNeighbor $proof.neighbor $result.neighbor)) {
            throw "Merge neighbor changed after restart: $case"
        }
        Assert-ExtraInputs
        Write-ScanEvent "extra-reopened-$case" 'pass' $result
        $command = 'Заменить файл'
    }
}

function Set-ExtraDestination([string]$Target, [switch]$Batch) {
    New-Item -ItemType Directory -Path $Target | Out-Null
    if ($Batch) {
        Invoke-ScanDialog 'Выбрать папку и проверить имена' 'Выберите папку для обработанных PDF' 'Folder' $Target
        return
    }
    Invoke-ScanDialog 'Выбрать папку' $folderTitle 'Folder' $Target
    $value = Wait-ScanNode $Target $textKind
    Assert-ScanOwner $value
    if ($value.Current.Name -cne $Target) { throw 'Selected output directory differs from the empty test folder' }
}
function Assert-ExtraQueue {
    foreach ($path in @($inputs[0],$inputs[2],$inputs[3])) {
        $label = 'Убрать ' + [IO.Path]::GetFileName($path)
        $null = Wait-ScanNode $label $button -Enabled $true
        $filter = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty, $label)
        if ($window.FindAll($descendants,$filter).Count -ne 1) { throw "Queue lost or duplicated $label" }
    }
}
function Test-ExtraSavedQueue([string]$Destination, $Checked) {
    # Both pickers already have a nonempty selection and completed results.
    # Cancel only through the verified application-owned native dialog.
    Invoke-Scan 'Конвертер файлов'
    $files = foreach ($index in @(2,3)) {
        [IO.Path]::GetFileNameWithoutExtension($inputs[$index]) + ' ' + [char]0x2014 + ' конвертация.pdf'
    }
    foreach ($choice in @('files','folder')) {
        $null = Wait-ScanNode 'Открыть папку' $button -Enabled $true
        if ($choice -eq 'files') {
            Invoke-ScanDialog 'Добавить файлы' 'Выберите файлы для конвертации' 'Cancel'
        } else {
            Invoke-ScanDialog 'Выбрать папку' $folderTitle 'Cancel'
        }
        Assert-ExtraQueue
        $null = Wait-ScanNode $Destination $textKind
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true
        $null = Wait-ScanNode 'Открыть папку' $button -Enabled $true
        Wait-ExtraText 'Сохранено файлов: 2'
        for ($i=0; $i -lt 2; $i++) {
            Wait-ExtraText $files[$i]
            $path = Join-Path $Destination $files[$i]
            if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $Checked[$i].sha256) {
                throw "Changed converted PDF after cancelling $choice"
            }
        }
        Assert-ExtraInputs
        Write-ScanEvent "extra-cancel-converter-$choice" 'pass' @{ queued=3; files=2; folderRetained=$true }
    }
    # Remove the middle item, then the remaining converted image, then the
    # already-PDF input. These commands must affect only this session's list.
    foreach ($index in @(2,3,0)) {
        $label = 'Убрать ' + [IO.Path]::GetFileName($inputs[$index])
        $allowed = @($allowed) + @($label)
        Invoke-Scan $label
        Wait-ScanNode $label $button -Gone
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled ($index -eq 2)
        if ($index -eq 2) {
            Wait-ExtraText 'Сохранено файлов: 1'
            Wait-ExtraText $files[1]
            Wait-ScanNode $files[0] $textKind -Gone
        } else {
            Wait-ScanNode 'Открыть папку' $button -Gone
            if ($index -eq 3) { Wait-ExtraText 'Уже в формате PDF' }
        }
    }
    Wait-ScanNode 'Файлы для конвертации' -Gone
    $null = Wait-ScanNode $Destination $textKind
    $after = @(Read-ExtraResult 'convert')
    if ($after.Count -ne 2 -or $after[0].sha256 -ne $Checked[0].sha256 -or $after[1].sha256 -ne $Checked[1].sha256) {
        throw 'Removing a queue item changed converted PDF files'
    }
    Assert-ExtraInputs
    Write-ScanEvent 'extra-clear-converter-queue' 'pass' @{ removed=3; files=2; unchanged=$true }
}
function Test-ExtraConvert {
    Invoke-Scan 'Конвертер файлов'
    $selectTitle = 'Выберите файлы для конвертации'
    Invoke-ScanDialog 'Добавить файлы' $selectTitle 'Open' $inputs[0]
    Wait-ExtraText 'Уже в формате PDF'
    $unavailable = Join-Path $folder 'Недоступная папка'
    Set-ExtraDestination $unavailable
    $null = Wait-ScanNode 'Конвертировать' $button -Enabled $false
    foreach ($index in @(2,2,3)) {
        Invoke-ScanDialog 'Добавить файлы' $selectTitle 'Open' $inputs[$index]
    }
    Assert-ExtraQueue
    $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true
    Write-ScanEvent 'extra-same-format-and-duplicate' 'pass' @{ queued=3; convertible=2 }
    # Move only this newly created empty directory. Do not change any Windows permissions.
    $moved = Join-Path $folder 'Перенесённая пустая папка'
    $dir = [IO.DirectoryInfo]::new($unavailable)
    if (!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $dir.GetFileSystemInfos().Length) {
        throw 'Not an empty private output directory'
    }
    $failure = $null
    try {
        [IO.Directory]::Move($unavailable, $moved)
        Invoke-Scan 'Конвертировать'
        Wait-ExtraText 'Выберите доступную папку сохранения' 40
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true -Seconds 40
        Assert-ExtraQueue
        if ((Test-Path -LiteralPath $unavailable) -or (Get-ChildItem -LiteralPath $moved -Force) -or
            (Find-ScanNode 'Открыть папку' $button)) { throw 'Unexpected result for an unavailable directory' }
        Write-ScanEvent 'extra-missing-folder' 'pass' @{ queueRetained=3 }
    } catch {
        # A missing error message should not hide the independent positive case.
        if ($app.HasExited -or $_.Exception.Message -like 'BLOCKED *') { throw }
        $failure = $_
        Write-ScanEvent 'extra-missing-folder' 'error' @{ reason=$_.Exception.Message }
    }

    $destination = Join-Path $folder 'Результаты'
    Set-ExtraDestination $destination
    Assert-ExtraQueue
    Invoke-Scan 'Конвертировать'
    Wait-ExtraText 'Сохранено файлов: 2' 60
    $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true
    $checked = @(Read-ExtraResult 'convert')
    if ($checked.Count -ne 2) { throw 'Expected two converted PDF proofs' }
    Assert-ExtraInputs
    Write-ScanEvent 'extra-converted' 'pass' @{ retry=(!$failure); files=$checked }
    Invoke-Scan 'Обработка документа'
    $command = 'Выбрать файл'
    for ($i=0; $i -lt 2; $i++) {
        $name = [IO.Path]::GetFileNameWithoutExtension($inputs[$i+2]) + ' ' + [char]0x2014 + ' конвертация.pdf'
        $path = Join-Path $destination $name
        Open-ExtraDocument $command $path $checked[$i].pages
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $checked[$i].sha256) {
            throw "Converted copy changed after reading $name"
        }
        $command = 'Заменить файл'
    }
    Assert-ExtraInputs
    Write-ScanEvent 'extra-reopened-converted' 'pass' @{ files=2; unchanged=$true }
    if ($Extended) { Test-ExtraSavedQueue $destination $checked }
    if ($failure) { throw $failure }
}

function Set-ExtraOption([ValidateSet('PNG','JPEG','300 dpi','Template','TemplateDown','Move','Reload','LastFile','PreviousFile')][string]$Choice) {
    $combo = [Windows.Automation.ControlType]::ComboBox
    if (!$Extended -and $Choice -notin @('PNG','JPEG','300 dpi') -and
        !($NativeGestures -and $Choice -in @('Template','TemplateDown','Move'))) { throw 'Extended actions disabled' }
    switch ($Choice) {
        'PNG' { $label = 'Формат результата'; $key = '{END}' }
        'JPEG' { $label = 'Формат результата'; $key = '{UP}' }
        '300 dpi' { $label = 'Разрешение страниц'; $key = '{END}' }
        'Template' { $label = 'Шаблон факсимиле'; $key = '{END}' }
        'TemplateDown' { $label = 'Шаблон факсимиле'; $key = '{DOWN}' }
        'Move' { $label = $activeMark; $combo = $null }
        'Reload' { $label = $draftLabel; $key = '{F5}'; $combo = [Windows.Automation.ControlType]::CheckBox }
        'LastFile' { $label = 'Сохранённый файл'; $key = '{END}' }
        'PreviousFile' { $label = 'Сохранённый файл'; $key = '{UP}' }
    }
    $printPick = $Choice -in @('LastFile','PreviousFile')
    $node = Wait-ScanNode $label $combo -Enabled $true
    Assert-ScanOwner $node
    if (!$node.Current.IsKeyboardFocusable) { throw "BLOCKED scanner: $label is not focusable" }
    $scroll = $null
    if ($node.Current.IsOffscreen -and $node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    if (!$printPick -or !$node.Current.HasKeyboardFocus) { $node.SetFocus() }
    $stable = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 100
        $live = Find-ScanNode $label $combo
        $ready = !$printPick -or ($live -and !$live.Current.IsOffscreen -and
            [ScannerFormatFocus]::NativeFocus($handle) -ceq 'Chrome_WidgetWin_1' -and
            [Windows.Automation.Automation]::Compare($live,[Windows.Automation.AutomationElement]::FocusedElement))
        if ($live -and [Windows.Automation.Automation]::Compare($live,$node) -and
            $ready -and $live.Current.IsEnabled -and $live.Current.HasKeyboardFocus -and
            [ScannerFormatFocus]::GetForegroundWindow() -eq $handle) {
            $stable++
        } else { $stable = 0 }
    } while ($stable -lt 3 -and $clock.ElapsedMilliseconds -lt 4000)
    Assert-ScanOwner $node
    if ($stable -ne 3 -or !$node.Current.IsEnabled -or !$node.Current.HasKeyboardFocus -or
        [ScannerFormatFocus]::GetForegroundWindow() -ne $handle) {
        throw "BLOCKED scanner: lost focus on $label before selecting $Choice"
    }
    if ($Choice -eq 'Move') { return (Move-ScannerStampLeft $node) }
    if ($printPick) {
        # Send one extended navigation key, only to the focused WebView2 select.
        # Keep the selected path assertion separate from keyboard delivery.
        $sent = [ScannerFormatFocus]::PrintChoice($handle,$app.Id,($Choice -eq 'LastFile'))
        Write-ScanEvent 'batch-choice-key' 'observed' @{ choice=$Choice; sent=$sent;
            native=[ScannerFormatFocus]::NativeFocus($handle); focused=$node.Current.HasKeyboardFocus }
        return
    }
    [Windows.Forms.SendKeys]::SendWait($key)
    Start-Sleep -Milliseconds 250
}

function Select-ExtraTemplate {
    # Each isolated profile contains exactly one verified template. WebView2
    # can keep the combo focused without consuming End after a file dialog.
    $combo = [Windows.Automation.ControlType]::ComboBox
    $label = 'Шаблон факсимиле'
    $notice = 'Пресет загружен. Проверьте положение на документе.'
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, $textKind)
    $null = Wait-ScanNode 'Обработка страницы 2' $image
    $null = Wait-ScanNode 'Добавить факсимиле' $button -Enabled $true
    $originalCombo = Wait-ScanNode $label $combo -Enabled $true
    Assert-ScanOwner $originalCombo
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $attempts = 1
    $samples = 0
    $state = @{ attempts=1; combo=$true }
    $unchanged = $true
    Set-ExtraOption 'Template'
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost scanner window selecting preset' }
        try {
            $text = ($window.FindAll($descendants,$filter) | ForEach-Object { $_.Current.Name }) -join ''
            $text = $text -replace '\s',''
            $selector = Find-ScanNode $label $combo
            $stampNode = Find-ScanNode $activeMark
            $state = @{ attempts=$attempts; elapsedMs=$clock.ElapsedMilliseconds; combo=($null -ne $selector);
                enabled=($selector -and $selector.Current.IsEnabled); activeMark=($null -ne $stampNode);
                notice=$text.Contains(($notice -replace '\s','')); busy=$text.Contains('Работаемсфаксимиле');
                rejected=$text.Contains('Пресетнезагружен'); error=($null -ne (Find-ScanNode 'Не удалось обработать документ')) }
            if ($state.rejected -or $state.error) {
                Write-ScanEvent 'extra-template-load' 'error' $state
                throw 'Scanner reported an error while loading the template'
            }
            if ($state.notice -and $state.activeMark -and !$state.combo -and !$state.busy) {
                Assert-ScanOwner $stampNode
                $null = Wait-ScanNode 'Сохранить готовый пресет' $button -Enabled ($mode -eq 'editor')
                Write-ScanEvent 'extra-template-load' 'pass' $state
                return
            }
            if (!$state.enabled -or $state.busy -or $state.notice -or $state.activeMark -or
                ![Windows.Automation.Automation]::Compare($selector,$originalCombo)) { $unchanged = $false }
            $samples++
            if ($unchanged -and $attempts -eq 1 -and $samples -ge 5 -and $clock.ElapsedMilliseconds -gt 3000) {
                # Never retry a rejected, pending or even partially applied choice.
                Assert-ScanOwner $selector
                Write-ScanEvent 'extra-template-combo-unchanged' 'observed' $state
                $attempts++
                Set-ExtraOption 'TemplateDown'
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            $unchanged = $false
        }
        Start-Sleep -Milliseconds 180
    } while ($clock.Elapsed.TotalSeconds -lt 20)
    Write-ScanEvent 'extra-template-load' 'error' $state
    throw 'Missing loaded template notice or editable stamp in scanner'
}

function Initialize-ExtraFocus {
    Add-Type -AssemblyName System.Windows.Forms
    if (!('ScannerFormatFocus' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ScannerFormatFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiState state);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint kind);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder s,int n);
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    public static string NativeFocus(IntPtr window) {
        GuiState state=new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if (GetForegroundWindow()!=window || !GetGUIThreadInfo(0,ref state)) return "unavailable";
        if (state.focus==IntPtr.Zero) return "none";
        if (state.focus==window) return "root";
        if (GetAncestor(state.focus,2)!=window) return "other";
        var s=new System.Text.StringBuilder(128);
        GetClassName(state.focus,s,s.Capacity);
        return s.ToString().StartsWith("Chrome_") ? s.ToString() : "other-child";
    }
    // INPUT contains a union whose largest member is MOUSEINPUT (32 bytes on Windows x64).
    [StructLayout(LayoutKind.Explicit, Size=40)] struct Input {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(12)] public uint flags;
    }
    static void Check(IntPtr window,int child) {
        int pid;
        if (IntPtr.Size!=8 || window==IntPtr.Zero || GetForegroundWindow()!=window ||
            GetWindowThreadProcessId(window,out pid)==0 || pid!=child)
            throw new InvalidOperationException("BLOCKED unexpected scanner keyboard owner or architecture");
        foreach (int key in new int[]{9,0x10,0x11,0x12,0x25,0x5B,0x5C})
            if (GetAsyncKeyState(key)<0) throw new InvalidOperationException("BLOCKED a key is already down");
    }
    public static void Tab(IntPtr window,int child) {
        Check(window,child);
        int size=Marshal.SizeOf(typeof(Input));
        Input[] keys = { new Input { type=1, key=9 }, new Input { type=1, key=9, flags=2 } };
        uint sent=SendInput(2,keys,size);
        if(sent==1) SendInput(1,new Input[]{keys[1]},size);
        if(sent!=2) throw new InvalidOperationException("Incomplete Tab event");
    }
    public static uint PrintChoice(IntPtr window,int child,bool last) {
        Check(window,child);
        ushort key=(ushort)(last ? 0x23 : 0x26); // End or Up
        if (GetAsyncKeyState(key)<0 || NativeFocus(window)!="Chrome_WidgetWin_1")
            throw new InvalidOperationException("BLOCKED print chooser keyboard unavailable");
        int size=Marshal.SizeOf(typeof(Input));
        Input[] keys={ new Input { type=1, key=key, flags=1 }, new Input { type=1, key=key, flags=3 } };
        uint sent=SendInput(2,keys,size);
        if(sent==1) SendInput(1,new Input[]{keys[1]},size);
        if(sent!=2) throw new InvalidOperationException("Incomplete print chooser key");
        return sent;
    }
    public static uint BackTab(IntPtr window,int child) {
        return ShiftKey(window,child,9,0);
    }
    public static uint ShiftLeft(IntPtr window,int child) {
        return ShiftKey(window,child,0x25,1);
    }
    static uint ShiftKey(IntPtr window,int child,ushort key,uint flags) {
        Check(window,child);
        Input[] keys = {
            new Input { type=1, key=0x10 },          // Shift down
            new Input { type=1, key=key, flags=flags },
            new Input { type=1, key=key, flags=flags|2u },
            new Input { type=1, key=0x10, flags=2 }
        };
        int size=Marshal.SizeOf(typeof(Input));
        uint sent=SendInput(4,keys,size);
        if (sent==2) SendInput(1,new Input[]{keys[2]},size);
        if (sent>0 && sent<4) SendInput(1,new Input[]{keys[3]},size);
        return sent;
    }
}
'@
    }
}
function Test-ExtraFormats {
    Initialize-ExtraFocus
    Invoke-Scan 'Конвертер файлов'
    Invoke-ScanDialog 'Добавить файлы' 'Выберите файлы для конвертации' 'Open' $inputs[0]
    Wait-ExtraText 'Уже в формате PDF'
    $label = 'Убрать ' + [IO.Path]::GetFileName($inputs[0])
    $checked = @{}
    foreach ($format in @('png','jpeg')) {
        $null = Wait-ScanNode $label $button -Enabled $true
        Set-ExtraDestination (Join-Path $folder $format)
        if ($format -eq 'png') {
            $null = Wait-ScanNode 'Конвертировать' $button -Enabled $false
            Set-ExtraOption 'PNG'
            $null = Wait-ScanNode 'Разрешение страниц' ([Windows.Automation.ControlType]::ComboBox) -Enabled $true
        } else {
            Set-ExtraOption 'JPEG'
            Set-ExtraOption '300 dpi'
        }
        Wait-ScanNode 'Открыть папку' $button -Gone
        Invoke-Scan 'Конвертировать'
        Wait-ExtraText 'Сохранено файлов: 2' 60
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true
        $proof = @(Read-ExtraResult $format)
        if ($proof.Count -ne 2) { throw "Expected two $format page images" }
        $checked[$format] = $proof
        Assert-ExtraInputs
        Write-ScanEvent "extra-format-$format" 'pass' @{ files=$proof }
    }
    if ($Extended) {
        $directory = Join-Path $folder 'jpeg'
        $originalTimes = foreach ($file in $checked['jpeg']) {
            (Get-Item -LiteralPath (Join-Path $directory $file.name)).LastWriteTimeUtc.Ticks
        }
        Invoke-Scan 'Конвертировать'
        # A previous success label may still be visible while React starts the repeat.
        $watch = [Diagnostics.Stopwatch]::StartNew()
        while (@(Get-ChildItem -LiteralPath $directory -File -Filter '*.jpg').Count -lt 4) {
            if ($app.HasExited -or $watch.Elapsed.TotalSeconds -gt 60) { throw 'Repeated JPEG files missing' }
            Start-Sleep -Milliseconds 160
        }
        Wait-ExtraText 'Сохранено файлов: 2' 30
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled $true
        $repeat = @(Read-ExtraResult 'repeat')
        if ($repeat.Count -ne 2) { throw 'Expected two additional JPEG files' }
        for ($i=0; $i -lt 2; $i++) {
            $original = $checked['jpeg'][$i]
            $path = Join-Path $directory $original.name
            if ((Get-Item -LiteralPath $path).LastWriteTimeUtc.Ticks -ne $originalTimes[$i] -or
                (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $original.sha256 -or
                $repeat[$i].sha256 -ne $original.sha256) { throw 'Repeat changed a JPEG page' }
        }
        Assert-ExtraInputs
        Write-ScanEvent 'extra-repeat-jpeg' 'pass' @{ files=$repeat; originalsUnchanged=$true }
    }
    Invoke-Scan 'Обработка документа'
    $command = 'Выбрать файл'
    foreach ($format in @('png','jpeg')) {
        foreach ($file in $checked[$format]) {
            $path = Join-Path (Join-Path $folder $format) $file.name
            Open-ExtraDocument $command $path @($file.page)
            if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $file.sha256) {
                throw "Changed $format output after reopening page $($file.page)"
            }
            $command = 'Заменить файл'
        }
        Assert-ExtraInputs
        Write-ScanEvent "extra-reopened-$format" 'pass' @{ files=2; unchanged=$true }
    }
}

# Run only on a fresh isolated runner, or in a sibling of the earlier scanner sessions.
function Read-GestureResult([ValidateSet('create','reference','moved','recalled')][string]$Case) {
    $checker = @'
import json, os, runpy, sqlite3, sys
from pathlib import Path
from contextlib import closing
from PIL import Image
helper, mode, action = sys.argv[1:]
qa = runpy.run_path(helper)
require = qa["require"]
require(sys.platform == "win32" and os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_OS") == "Windows" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
        "Disposable Windows runner required")
parent = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade/ScannerNative"
require(parent.parent.resolve(strict=True) == parent.parent and parent.resolve() == parent, "Redirected scanner root")
root = parent / "Gestures"
if action == "create":
    parent.mkdir(exist_ok=True)
    require(parent.resolve(strict=True) == parent and not root.exists(), "Use a fresh test folder")
    qa["create"](root)
    mark = root / qa["MARK"]
    with mark.open("xb") as stream:
        Image.new("RGB", (250, 100), (175, 14, 195)).save(stream, "PNG")
    proof = dict(mark=qa["checksum"](mark))
else:
    require(mode in ("viewer", "editor") and action in ("reference", "moved", "recalled"), "Invalid gesture case")
    folder = root / (mode + "-drag")
    require(folder.resolve(strict=True) == folder, "Redirected gesture folder")
    pdf = folder / (action + ".pdf")
    proof = qa["inspect_mark"](pdf)
    db = folder / "ProductData/scanner/data.sqlite3"
    require(db.is_file() and db.resolve(strict=True) == db, "Missing private template database")
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        require(conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "Database integrity")
        rows = [json.loads(row[0]) for row in conn.execute("SELECT payload FROM records WHERE archived=0")]
        history, = conn.execute("SELECT COUNT(*) FROM history").fetchone()
    presets = [row for row in rows if row.get("kind") == "facsimile-template"]
    expected = 0 if action == "reference" and mode == "editor" else 1
    require(len(presets) == expected, "Unexpected number of saved templates")
    proof["database"] = dict(records=len(rows), history=history, templates=expected)
    if presets:
        proof["database"].update(qa["inspect_templates"](root, folder))
        preset = presets[0]["facsimilePreset"]
        require(preset["applyTo"] == "current" and preset["rotation"] == 0, "Wrong template page or rotation")
        proof["preset"] = {key: preset[key] for key in ("x", "y", "width")}
print(json.dumps(proof))
'@
    $result = $checker | python -I -B - (Join-Path $PSScriptRoot 'upgrade_scanner_extra.py') $mode $Case
    if ($LASTEXITCODE -ne 0 -or !$result) { throw "Independent gesture verification failed: $Case" }
    return ($result | ConvertFrom-Json)
}

function Initialize-ScannerPointer {
    Initialize-ExtraFocus
    if ('ScannerPointer' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class ScannerPointer {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint kind);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Point p);
    [DllImport("user32.dll")] static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out Point p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder name,int n);
    delegate bool WindowProc(IntPtr w,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumThreadWindows(int thread,WindowProc call,IntPtr data);
    static void Check(IntPtr h, int owner, int x, int y) {
        int pid;
        if (h == IntPtr.Zero || GetForegroundWindow()!=h || GetWindowThreadProcessId(h,out pid)==0 ||
            pid!=owner || GetAncestor(WindowFromPhysicalPoint(new Point { x=x, y=y }),2)!=h)
            throw new InvalidOperationException("BLOCKED pointer outside the scanner test window");
    }
    public static void Move(IntPtr h, int owner, int x, int y) {
        Check(h,owner,x,y);
        if (!SetPhysicalCursorPos(x,y)) throw new InvalidOperationException("BLOCKED no desktop pointer");
    }
    static void Ready(IntPtr h, int owner, int x, int y) {
        Point p;
        Check(h,owner,x,y);
        if (!GetPhysicalCursorPos(out p) || p.x!=x || p.y!=y || GetAsyncKeyState(1)<0)
            throw new InvalidOperationException("BLOCKED pointer changed");
    }
    static void Send(params uint[] flags) {
        Input[] events=new Input[flags.Length];
        for (int i=0; i<flags.Length; ++i) events[i].mouse.flags=flags[i];
        int size=Marshal.SizeOf(typeof(Input));
        uint sent=SendInput((uint)events.Length,events,size);
        if (sent!=events.Length) {
            if (sent%2==1) SendInput(1,new Input[]{events[1]},size);
            throw new InvalidOperationException("Incomplete native pointer event");
        }
    }
    public static void DoubleClick(IntPtr h,int owner,int x,int y) {
        Ready(h,owner,x,y);
        Send(2,4,2,4);
    }
    public static void Click(IntPtr h,int owner,int x,int y) {
        Ready(h,owner,x,y);
        Send(2,4);
    }
    public static void Drag(IntPtr h,int owner,int x,int y,int dx,int dy) {
        Ready(h,owner,x,y);
        Check(h,owner,x+dx,y+dy);
        Send(2);
        try {
            Thread.Sleep(100);
            for (int i=1;i<=12;++i) {
                Move(h,owner,x+dx*i/12,y+dy*i/12);
                Thread.Sleep(35);
            }
            Check(h,owner,x+dx,y+dy);
        } finally { Send(4); }
    }
    public static int Dialogs(Process child,IntPtr root) {
        int count=0;
        child.Refresh();
        foreach (ProcessThread thread in child.Threads) {
            EnumThreadWindows(thread.Id,delegate(IntPtr w,IntPtr data) {
                int pid;
                if(IsWindowVisible(w) && GetWindowThreadProcessId(w,out pid)!=0 && pid==child.Id &&
                   GetAncestor(w,3)==root) {
                    var s=new StringBuilder(128);
                    if(GetClassName(w,s,s.Capacity)>0 && s.ToString()=="#32770") count++;
                }
                return true;
            },IntPtr.Zero);
        }
        return count;
    }
}
'@
}

function Get-ScannerPoint($Node,[switch]$NoFocus) {
    Assert-ScanOwner $Node
    $scroll = $null
    if (!$NoFocus -and $Node.Current.IsKeyboardFocusable) { $Node.SetFocus() }
    if ($Node.Current.IsOffscreen -and $Node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    Start-Sleep -Milliseconds 280
    $bounds = $Node.Current.BoundingRectangle
    if (!$Node.Current.IsEnabled -or $Node.Current.IsOffscreen -or $bounds.IsEmpty -or $bounds.Width -lt 20 -or $bounds.Height -lt 12) {
        throw 'BLOCKED scanner target is not visible or enabled'
    }
    $point = [Windows.Point]::new([int]($bounds.Left+$bounds.Width/2),[int]($bounds.Top+$bounds.Height/2))
    [ScannerPointer]::Move($handle,$app.Id,$point.X,$point.Y)
    Start-Sleep -Milliseconds 180
    Assert-ScanOwner $Node
    $hit = [Windows.Automation.AutomationElement]::FromPoint($point)
    for ($i=0; $hit -and $i -lt 8; $i++) {
        if ([Windows.Automation.Automation]::Compare($Node,$hit)) { return $point }
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    throw "BLOCKED pointer misses scanner control $($Node.Current.Name)"
}
function Get-MarkBox {
    $markNode = Wait-ScanNode $activeMark -Enabled $true
    $pageNode = Wait-ScanNode 'Обработка страницы 2' $image
    Assert-ScanOwner $markNode
    Assert-ScanOwner $pageNode
    $m = $markNode.Current.BoundingRectangle
    $p = $pageNode.Current.BoundingRectangle
    if ($m.IsEmpty -or $p.IsEmpty -or $p.Width -lt 130 -or $p.Height -lt 160 -or
        $m.Width -lt 20 -or $m.Height -lt 12 -or $m.Left -lt ($p.Left-3) -or $m.Top -lt ($p.Top-3) -or
        $m.Right -gt ($p.Right+3) -or $m.Bottom -gt ($p.Bottom+3)) {
        throw "BLOCKED incomplete page or stamp bounds: page=$p mark=$m"
    }
    return @{ x=($m.Left-$p.Left)/$p.Width; y=($m.Top-$p.Top)/$p.Height;
              width=$m.Width/$p.Width; height=$m.Height/$p.Height; pageWidth=$p.Width; pageHeight=$p.Height }
}
function Get-StampFocus {
    if ($app.HasExited -or [ScannerFormatFocus]::GetForegroundWindow() -ne $handle) {
        throw 'BLOCKED foreground changed while checking the scanner focus'
    }
    $stampControl = Find-ScanNode $activeMark
    $canvas = Find-ScanNode 'Полотно документа'
    Assert-ScanOwner $stampControl
    Assert-ScanOwner $canvas
    $focused = [Windows.Automation.AutomationElement]::FocusedElement
    $target = if ($focused -and [Windows.Automation.Automation]::Compare($stampControl,$focused)) { 'stamp' }
              elseif ($focused -and [Windows.Automation.Automation]::Compare($canvas,$focused)) { 'page' }
              else { 'other' }
    return @{ target=$target; stamp=$stampControl.Current.HasKeyboardFocus; page=$canvas.Current.HasKeyboardFocus;
              native=[ScannerFormatFocus]::NativeFocus($handle) }
}
function Move-ScannerStampLeft($Node,[ValidateSet('direct','tab','click','png','switch')][string]$Method = 'direct') {
    # Focusing the editable mark can scroll the page on the next animation frame.
    # Measure after focus, and wait for a stable UIA result without repeating input.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $baseline = $null
    $stable = 0
    do {
        $sample = Get-MarkBox
        if ($baseline -and $sample.x -eq $baseline.x -and $sample.y -eq $baseline.y -and
            $sample.pageWidth -eq $baseline.pageWidth -and $sample.pageHeight -eq $baseline.pageHeight) {
            $stable++
        } else { $stable = 1 }
        $baseline = $sample
        if ($stable -lt 3) { Start-Sleep -Milliseconds 120 }
    } while ($stable -lt 3 -and $clock.ElapsedMilliseconds -lt 4000)
    Assert-ScanOwner $Node
    $live = Find-ScanNode $activeMark
    $focus = Get-StampFocus
    Write-ScanEvent 'extra-before-shift-left' 'observed' @{ method=$Method; box=$baseline; focus=$focus }
    # In the click probe only, a cancelled pointer default can leave focus
    # on the document itself. Measure this case without refocusing the stamp.
    $onPage = $Method -eq 'click' -and $focus.target -eq 'page' -and $focus.page
    if ($Method -in @('png','switch') -and ($focus.target -ne 'stamp' -or !$focus.stamp -or $focus.page)) {
        throw "The active stamp lost keyboard focus before Shift+Left ($Method)"
    }
    if ($stable -ne 3 -or !$live -or ![Windows.Automation.Automation]::Compare($live,$Node) -or
        !$live.Current.IsEnabled -or (!$live.Current.HasKeyboardFocus -and !$onPage)) {
        throw 'BLOCKED scanner: stamp focus or geometry changed before Shift+Left'
    }
    $sent = [ScannerFormatFocus]::ShiftLeft($handle,$app.Id)
    if ($sent -ne 4) { throw "Incomplete scanner Shift+Left input: $sent of 4" }
    $clock.Restart()
    $stable = 0
    $last = $null
    do {
        Start-Sleep -Milliseconds 120
        $sample = Get-MarkBox
        $pixels = ($baseline.x - $sample.x) * $baseline.pageWidth
        $expected = $baseline.pageWidth * .01
        # UIA rounds each horizontal edge separately at fractional pixel offsets.
        $valid = $pixels -ge 1 -and [math]::Abs($pixels - $expected) -le 1 -and
            $baseline.pageWidth -eq $sample.pageWidth -and $baseline.pageHeight -eq $sample.pageHeight -and
            $baseline.y -eq $sample.y -and $baseline.height -eq $sample.height -and
            [math]::Abs(($baseline.width - $sample.width) * $baseline.pageWidth) -le 1.001
        if (!$valid) { $stable = 0 }
        elseif ($last -and $last.x -eq $sample.x) { $stable++ }
        else { $stable = 1 }
        $last = $sample
    } while ($stable -lt 3 -and $clock.ElapsedMilliseconds -lt 5000)
    $proof = @{ method=$Method; focus=$focus; afterFocus=(Get-StampFocus);
        initial=$baseline; adjusted=$sample; movedBy=[math]::Round($pixels,3); expectedPx=$expected;
        events=$sent; stableSamples=$stable; elapsedMs=$clock.ElapsedMilliseconds }
    if ($stable -lt 3 -or $onPage) {
        Write-ScanEvent 'extra-keyboard-move' 'error' $proof
        # Save the failed result for independent PDF measurement. Both
        # Test-ExtraMark and Test-PngMotion reject every invalid UI move.
        if ($scenario -in @('marks','marks-png-motion')) { return $proof }
        throw "Expected one Shift+Left movement ($expected px), measured $pixels px"
    }
    Write-ScanEvent 'extra-keyboard-move' 'pass' $proof
    return $proof
}
function Assert-MarkBox($Expected, $Actual, [switch]$Preset) {
    $fields = if ($Preset) { @('x','y','width') } else { @('x','y','width','height') }
    foreach ($key in $fields) {
        if ($null -eq $Expected.$key -or $null -eq $Actual.$key -or
            [math]::Abs($Expected.$key - $Actual.$key) -gt .015) {
            throw "Mark $key differs from preview. Expected $($Expected.$key), found $($Actual.$key)"
        }
    }
}
function Move-GestureMark {
    $node = Wait-ScanNode $activeMark -Enabled $true
    $point = Get-ScannerPoint $node
    $initial = Get-MarkBox
    Assert-MarkBox $facts.reference.box $initial
    $dx = [int](-.16 * $initial.pageWidth)
    $dy = [int](-.12 * $initial.pageHeight)
    Assert-ScanOwner $node
    [ScannerPointer]::Drag($handle,$app.Id,$point.X,$point.Y,$dx,$dy)
    Start-Sleep -Milliseconds 400
    $dragged = Get-MarkBox
    $expected = $initial.Clone()
    $expected.x += $dx/$initial.pageWidth
    $expected.y += $dy/$initial.pageHeight
    Assert-MarkBox $expected $dragged
    $adjusted = (Set-ExtraOption 'Move').adjusted
    $expected.x -= .01
    Assert-MarkBox $expected $adjusted
    if (($dragged.x - $adjusted.x) -lt .004 -or ($dragged.x - $adjusted.x) -gt .016) {
        throw 'Shift+Left did not move the stamp by 1 percent'
    }
    Write-ScanEvent 'native-mouse-and-keyboard' 'pass' @{ initial=$initial; dragged=$dragged; adjusted=$adjusted }
}
function Save-GesturePdf([string]$Case) {
    $facts.screen = Get-MarkBox
    Invoke-Scan 'Зафиксировать'
    $null = Wait-ScanNode 'Изменить зафиксированное факсимиле Метка QA.png'
    $target = Join-Path $folder "$Case.pdf"
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $target
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $null = Wait-ScanNode $target $textKind
}
function Test-GestureMark([string]$Case) {
    # Give the viewer one saved reference in its own empty workspace.
    if ($Case -eq 'reference' -and $mode -eq 'viewer') { Set-ScanRole 'editor' }
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    if ($Case -eq 'recalled' -or ($Case -eq 'moved' -and $mode -eq 'viewer')) {
        Select-ExtraTemplate
    } else {
        Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
        Invoke-Scan 'Печать · 40 мм'
    }
    $null = Wait-ScanNode $activeMark -Enabled $true
    Start-Sleep -Milliseconds 450
    if ($Case -eq 'moved') { Move-GestureMark }
    $savePreset = 'Сохранить готовый пресет'
    if (($Case -eq 'reference' -and $mode -eq 'viewer') -or ($Case -eq 'moved' -and $mode -eq 'editor')) {
        Invoke-Scan $savePreset
        Wait-ExtraText 'Пресет «Метка QA» сохранён.'
        $null = Wait-ScanNode $savePreset $button -Enabled $true
    } elseif ($Case -eq 'moved') {
        $disabled = Wait-ScanNode $savePreset $button -Enabled $false
        Assert-ScanOwner $disabled
        $attempt = $null
        $facts.refusal = 'disabled'
        if ($disabled.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$attempt)) {
            try { $attempt.Invoke(); $facts.refusal = 'disabled-no-write' }
            catch [Windows.Automation.ElementNotEnabledException] { $facts.refusal = 'not-enabled' }
        }
        Start-Sleep -Milliseconds 300
        $null = Wait-ScanNode $savePreset $button -Enabled $false
        if (Find-ScanNode 'Пресет «Метка QA» сохранён.') { throw 'Viewer reported a saved template' }
    }
    Save-GesturePdf $Case
}
function Test-NativeMarks {
    $facts = @{}
    foreach ($case in @('reference','moved','recalled')) {
        Test-ScanSession $mode -Restart:($case -ne 'reference') -Run { Test-GestureMark $case }
        $file = Read-GestureResult $case
        Assert-MarkBox $facts.screen $file.box
        if ($case -eq 'moved') {
            if ($file.sha256 -eq $facts.reference.sha256 -or
                ($facts.reference.box.x - $file.box.x) -lt .13 -or ($facts.reference.box.y - $file.box.y) -lt .08) {
                throw 'Expected a clear left and upward displacement in the saved PDF'
            }
        }
        if ($case -ne 'reference') {
            $template = if ($mode -eq 'editor' -and $case -eq 'moved') { $file }
                        elseif ($mode -eq 'editor') { $facts.moved } else { $facts.reference }
            Assert-MarkBox $template.box $file.preset -Preset
            if ($case -eq 'recalled') { Assert-MarkBox $template.box $file.box }
            if ($mode -eq 'viewer' -and (!$facts.refusal -or
                $file.database.digest -ne $facts.reference.database.digest -or
                $file.database.history -ne $facts.reference.database.history)) {
                throw 'Viewer changed the private scanner database'
            }
        }
        $facts[$case] = $file
        Assert-ExtraInputs
        Write-ScanEvent "native-mark-$case" 'pass' $file
    }
    $result = if ($mode -eq 'editor') { 'saved' } else { $facts.refusal }
    Write-ScanEvent 'native-template-permission' 'pass' @{ action=$result; reloaded=$true; templates=1 }
}

function Test-NativePicker([string]$Kind,[string]$Command,[string]$Title) {
    $target = Wait-ScanNode $Command $button -Enabled $true
    $point = Get-ScannerPoint $target
    if ([ScannerPointer]::Dialogs($app,$handle)) { throw 'BLOCKED unexpected initial scanner dialog' }
    Assert-ScanOwner $target
    # Queue both primary-button strokes before waiting for a shell response.
    [ScannerPointer]::DoubleClick($handle,$app.Id,$point.X,$point.Y)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $seen = [IntPtr]::Zero
    $samples = 0
    try {
        do {
            if ($app.HasExited) { throw 'Scanner closed during native double click' }
            $count = [ScannerPointer]::Dialogs($app,$handle)
            $current = [UpgradeDialogOwner]::Find($handle,$app.Id,$Title)
            if ($count -gt 1) { throw "Double click opened $count dialogs" }
            if ($seen -ne [IntPtr]::Zero -and ($count -ne 1 -or $current -ne $seen)) {
                throw 'Expected a single stable dialog after double click'
            }
            if ($count -eq 1 -and $current -ne [IntPtr]::Zero) {
                $seen = $current
                $samples++
            }
            Start-Sleep -Milliseconds 100
        } while ($samples -lt 7 -and $clock.Elapsed.TotalSeconds -lt 15)
        if ($samples -lt 7) { throw "No stable owned $Kind dialog after double click" }
    } finally {
        if (!$app.HasExited -and [UpgradeDialogOwner]::Find($handle,$app.Id,$Title) -ne [IntPtr]::Zero) {
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action Cancel
        }
    }
    # Detect a second dialog queued behind the first one as well.
    for ($i=0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 100
        if ([ScannerPointer]::Dialogs($app,$handle)) {
            if ([UpgradeDialogOwner]::Find($handle,$app.Id,$Title) -ne [IntPtr]::Zero) {
                Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action Cancel
            }
            throw "A second $Kind dialog appeared after cancellation"
        }
    }
    Invoke-ScanDialog $Command $Title 'Cancel'
    $null = Wait-ScanNode $Command $button -Enabled $true
    $null = Wait-ScanNode 'Убрать Лист оранжевый.png' $button -Enabled $true
    $null = Wait-ScanNode 'Папка не выбрана'
    $null = Wait-ScanNode 'Конвертировать' $button -Enabled $false
    if ([ScannerPointer]::Dialogs($app,$handle)) { throw 'Picker remained after retry' }
    Assert-ExtraInputs
    Write-ScanEvent "native-picker-$Kind" 'pass' @{ strokes=2; dialogs=1; stableSamples=$samples;
        afterCancel=0; retryCancelled=$true; retained='PNG'; folderSelected=$false }
}
function Test-NativePickers {
    Invoke-Scan 'Конвертер файлов'
    $title = 'Выберите файлы для конвертации'
    Invoke-ScanDialog 'Добавить файлы' $title 'Open' $inputs[2]
    $null = Wait-ScanNode 'Убрать Лист оранжевый.png' $button -Enabled $true
    Test-NativePicker 'files' 'Добавить файлы' $title
    Test-NativePicker 'folder' 'Выбрать папку' $folderTitle
}
function Invoke-NativeGestures {
    $mode = 'fixture'
    $scenario = 'gestures'
    Write-ScanEvent 'native-fixtures' 'pass' (Read-GestureResult 'create')
    Initialize-ScannerPointer
    $mark = Join-Path $testRoot 'Метка QA.png'
    $inputs = @($inputs) + @($mark)
    $before = @(Read-ScannerHashes -Sources $inputs)
    $allowed = @($allowed) + @('Добавить факсимиле','Печать · 40 мм','Сохранить готовый пресет','Зафиксировать','Сохранить PDF')
    $activeMark = 'Факсимиле: перемещайте стрелками или мышью, меняйте размер и поворот ручками'
    $failures = @()
    try {
        foreach ($mode in @('editor','viewer')) {
            foreach ($scenario in @('pickers','drag')) {
                try {
                    if ($scenario -eq 'pickers') { Test-ScanSession $mode -Run { Test-NativePickers } }
                    else { Test-NativeMarks }
                    Assert-ExtraInputs
                    Write-ScanEvent "native-closed-$scenario"
                } catch {
                    $reason = $_.Exception.Message
                    $status = if ($reason -match 'BLOCKED') { 'blocked' } else { 'error' }
                    Write-ScanEvent "native-session-$scenario" $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
                    $failures += "$mode $scenario $reason"
                }
            }
        }
    } finally {
        foreach ($key in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
        }
        Assert-ExtraInputs
        $mode = 'fixture'
        $scenario = 'gestures'
        Write-ScanEvent 'native-unchanged-sha256'
    }
    if ($failures.Count) { throw ($failures -join ' | ') }
}

$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
if ($NativeGestures) { Invoke-NativeGestures; return }
$mode = 'fixture'
$scenario = 'extra'
Write-ScanEvent 'extra-created' 'pass' (Read-ExtraResult 'create')
$before = @(Read-ScannerHashes -Sources $inputs)
$errorsByMode = @()
$mergeFailures = [Collections.Generic.List[string]]::new()
try {
    foreach ($mode in @('editor','viewer')) {
        if ($MarksOnly) { continue }
        $saved = @{}
        foreach ($stage in @('merge','restart','convert','formats')) {
            if ($stage -eq 'restart' -and !$saved.Count) { continue }
            $scenario = if ($stage -eq 'restart') { 'merge' } else { $stage }
            try {
                switch ($stage) {
                    'merge'   { Test-ScanSession $mode -Run { Test-ExtraMerge } }
                    'restart' { Test-ScanSession $mode -Restart -Run { Test-ExtraRestart } }
                    'convert' { Test-ScanSession $mode -Run { Test-ExtraConvert } }
                    'formats' { Test-ScanSession $mode -Run { Test-ExtraFormats } }
                }
                Assert-ExtraInputs
                Write-ScanEvent "extra-closed-$stage"
            } catch {
                $reason = $_.Exception.Message
                $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
                Write-ScanEvent "extra-session-$stage" $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
                $errorsByMode += "$mode $stage $reason"
            }
        }
    }
    if ($Extended) {
        . (Join-Path $PSScriptRoot 'upgrade_scanner_actions.ps1')
    }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    Assert-ExtraInputs
    $mode = 'fixture'
    $scenario = 'extra'
    Write-ScanEvent 'extra-unchanged-sha256'
}
$errorsByMode += @($mergeFailures)
if ($errorsByMode.Count) { throw ($errorsByMode -join ' | ') }
