# Windows PowerShell 5.1, after upgrade_scanner_ui.ps1 on the same disposable runner.
# Reopen only through Scanner. Extended checks use synthetic files and never submit a print job.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT,
      [switch]$Extended)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'upgrade_scanner_ui.ps1') -Revision $Revision -LibraryOnly
. Initialize-ScannerTest -Extra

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

function Set-ExtraOption([ValidateSet('PNG','JPEG','300 dpi','Template','Move','Reload','LastFile','PreviousFile')][string]$Choice) {
    $combo = [Windows.Automation.ControlType]::ComboBox
    if (!$Extended -and $Choice -notin @('PNG','JPEG','300 dpi')) { throw 'Extended actions disabled' }
    switch ($Choice) {
        'PNG' { $label = 'Формат результата'; $key = '{END}' }
        'JPEG' { $label = 'Формат результата'; $key = '{UP}' }
        '300 dpi' { $label = 'Разрешение страниц'; $key = '{END}' }
        'Template' { $label = 'Шаблон факсимиле'; $key = '{END}' }
        'Move' { $label = $activeMark; $key = '+{LEFT}'; $combo = $null }
        'Reload' { $label = $draftLabel; $key = '{F5}'; $combo = [Windows.Automation.ControlType]::CheckBox }
        'LastFile' { $label = 'Сохранённый файл'; $key = '{END}' }
        'PreviousFile' { $label = 'Сохранённый файл'; $key = '{UP}' }
    }
    $node = Wait-ScanNode $label $combo -Enabled $true
    Assert-ScanOwner $node
    if (!$node.Current.IsKeyboardFocusable) { throw "BLOCKED scanner: $label is not focusable" }
    $scroll = $null
    if ($node.Current.IsOffscreen -and $node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    $node.SetFocus()
    $stable = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 100
        $live = Find-ScanNode $label $combo
        if ($live -and [Windows.Automation.Automation]::Compare($live,$node) -and
            $live.Current.IsEnabled -and $live.Current.HasKeyboardFocus -and
            [ScannerFormatFocus]::GetForegroundWindow() -eq $handle) {
            $stable++
        } else { $stable = 0 }
    } while ($stable -lt 3 -and $clock.ElapsedMilliseconds -lt 4000)
    Assert-ScanOwner $node
    if ($stable -ne 3 -or !$node.Current.IsEnabled -or !$node.Current.HasKeyboardFocus -or
        [ScannerFormatFocus]::GetForegroundWindow() -ne $handle) {
        throw "BLOCKED scanner: lost focus on $label before selecting $Choice"
    }
    [Windows.Forms.SendKeys]::SendWait($key)
    Start-Sleep -Milliseconds 250
}

function Initialize-ExtraFocus {
    Add-Type -AssemblyName System.Windows.Forms
    if (!('ScannerFormatFocus' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ScannerFormatFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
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

$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$mode = 'fixture'
$scenario = 'extra'
Write-ScanEvent 'extra-created' 'pass' (Read-ExtraResult 'create')
$before = @(Read-ScannerHashes -Sources $inputs)
$errorsByMode = @()
$mergeFailures = [Collections.Generic.List[string]]::new()
try {
    foreach ($mode in @('editor','viewer')) {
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
