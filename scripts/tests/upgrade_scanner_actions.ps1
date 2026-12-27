# Dot-sourced by upgrade_scanner_extra.ps1 -Extended on a disposable installed Windows runner.
# All actions are scoped to a verified synthetic session. No external document viewer.
if (!$Extended -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $testRoot -ne (Join-Path $env:RUNNER_TEMP 'qa-upgrade\ScannerNative\Extra') -or
    !$Revision -or $Revision -ne $env:CANDIDATE_COMMIT) { throw 'Isolated scanner session required' }
Initialize-ExtraFocus
$allowed += @('Пакетная обработка','Выбрать папку и проверить имена','Сохранить неготовые файлы',
    'Отменить','Другой пакет','Печать','Отмена','Добавить факсимиле','Печать · 40 мм',
    'Сохранить готовый пресет','Зафиксировать','Изменить','Сохранить изменения',
    'Сохранить PDF','Другой файл','Восстановить черновик')
$batchTitle = 'Выберите файлы для пакета'
$draftLabel = 'Черновик настроек в этом окне'
$activeMark = 'Факсимиле: перемещайте стрелками или мышью, меняйте размер и поворот ручками'
$mark = Join-Path $testRoot 'Метка QA.png'
$queue = Join-Path $testRoot 'Очередь QA'
$queueNames = @('01 QA.pdf','02 QA.pdf','03 QA.pdf')
$scenario = 'actions'
$mode = 'fixture'
Write-ScanEvent 'extra-action-fixtures' 'pass' (Read-ExtraResult 'actions')
Assert-ExtraInputs
$inputs = @($inputs) + @($mark) + @($queueNames | ForEach-Object { Join-Path $queue $_ })
$before = @(Read-ScannerHashes -Sources $inputs)

function Assert-QueueFolder {
    foreach ($path in @($queue,$testRoot,(Split-Path $testRoot),$base)) {
        $dir = Get-Item -LiteralPath $path -Force
        if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'BLOCKED redirected scanner folder'
        }
    }
    $entries = @(Get-ChildItem -LiteralPath $queue -Force)
    if ($entries.Count -ne 3 -or (Compare-Object $queueNames @($entries.Name))) { throw 'Unexpected batch files' }
    foreach ($entry in $entries) {
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'BLOCKED redirected input'
        }
    }
    Assert-ExtraInputs
}

function Open-ExtraQueue {
    # First cancel a normal picker. The common helper also provides scoped HWND validation.
    Invoke-ScanDialog 'Пакетная обработка' $batchTitle 'Cancel'
    $null = Wait-ScanNode 'Пакетная обработка' $button -Enabled $true
    if (Find-ScanNode 'Выбрать папку и проверить имена' $button) { throw 'Cancel selected a batch' }
    Assert-QueueFolder
    Invoke-Scan 'Пакетная обработка'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $dlg = [UpgradeDialogOwner]::Find($handle,$app.Id,$batchTitle)
        if ($dlg -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 100
    } while ($clock.ElapsedMilliseconds -lt 10000)
    if ($dlg -eq [IntPtr]::Zero) { throw 'BLOCKED scanner batch file picker not found' }
    function Assert-QueueDialog {
        if ($app.HasExited -or $app.Path -ne $binary -or
            ![UpgradeDialogOwner]::Owned($handle,$dlg,$app.Id,$batchTitle)) {
            throw 'BLOCKED changed batch dialog owner'
        }
    }
    try {
        # Navigate to the synthetic folder first. Only select the three fixed names
        # after they are all visible under this exact picker.
        foreach ($text in @(($queue + '\'), '"01 QA.pdf" "02 QA.pdf" "03 QA.pdf"')) {
            Assert-QueueDialog
            Assert-QueueFolder
            $clock.Restart()
            do {
                $edit = [UpgradeDialogOwner]::Control($handle,$dlg,$app.Id,$batchTitle,$true)
                if ($edit -ne [IntPtr]::Zero) { break }
                Start-Sleep -Milliseconds 120
            } while ($clock.ElapsedMilliseconds -lt 6000)
            if (![UpgradeDialogOwner]::SetFileName($handle,$dlg,$app.Id,$batchTitle,$edit,$text)) {
                throw 'BLOCKED batch file name input unavailable'
            }
            Start-Sleep -Milliseconds 240
            if (![UpgradeDialogOwner]::CheckFileName($handle,$dlg,$app.Id,$batchTitle,$edit,$text)) {
                throw 'BLOCKED batch filenames did not match'
            }
            $ok = [UpgradeDialogOwner]::Control($handle,$dlg,$app.Id,$batchTitle,$false)
            if (![UpgradeDialogOwner]::Confirm($handle,$dlg,$app.Id,$batchTitle,$ok)) {
                throw 'No response from verified batch Open button'
            }
            if ($text -eq ($queue + '\')) {
                $dialog = [Windows.Automation.AutomationElement]::FromHandle($dlg)
                $list = [Windows.Automation.PropertyCondition]::new(
                    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem)
                $clock.Restart()
                do {
                    Start-Sleep -Milliseconds 180
                    Assert-QueueDialog
                    $names = @($dialog.FindAll($descendants,$list) | Where-Object {
                        $_.Current.ProcessId -eq $app.Id -and !$_.Current.IsOffscreen
                    } | ForEach-Object { $_.Current.Name -replace '\.pdf$','' })
                    if ($names.Count -eq 3 -and !(Compare-Object @('01 QA','02 QA','03 QA') $names)) { break }
                } while ($clock.ElapsedMilliseconds -lt 8000)
                if ($names.Count -ne 3 -or (Compare-Object @('01 QA','02 QA','03 QA') $names)) {
                    throw "BLOCKED expected three visible synthetic PDF rows. Count=$($names.Count)"
                }
            }
        }
        Wait-ExtraText 'Выбрано файлов: 3'
        Assert-QueueFolder
        Write-ScanEvent 'batch-three-selected'
    } finally {
        if ([UpgradeDialogOwner]::Owned($handle,$dlg,$app.Id,$batchTitle)) {
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $batchTitle -Action Cancel
        }
    }
}

function Test-ExtraBatch {
    Open-ExtraDocument 'Выбрать файл' $inputs[1] @(3)
    Open-ExtraQueue
    $destination = Join-Path $folder 'Пакет'
    Set-ExtraDestination $destination -Batch
    $save = 'Сохранить неготовые файлы'
    $null = Wait-ScanNode $save $button -Enabled $true
    $expected = foreach ($name in $queueNames) {
        $leaf = [IO.Path]::GetFileNameWithoutExtension($name) + ' ' + [char]0x2014 + ' обработано.pdf'
        Wait-ExtraText $leaf
        Join-Path $destination $leaf
    }
    if (Get-ChildItem -LiteralPath $destination -Force) { throw 'Batch planning created a file' }
    Invoke-Scan $save
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $expected[0] -PathType Leaf)) {
        if ($app.HasExited -or $clock.Elapsed.TotalSeconds -gt 75) { throw 'First batch result missing' }
        Start-Sleep -Milliseconds 70
    }
    # A worker's atomic rename can precede its completion event by a few milliseconds.
    Start-Sleep -Milliseconds 280
    if (Test-Path -LiteralPath $expected[1]) { throw 'Second document completed before cancellation' }
    Invoke-Scan 'Отменить'
    Wait-ExtraText 'Сохранена часть пакета' 45
    Wait-ExtraText 'Готовые результаты не изменены'
    $null = Wait-ScanNode $save $button -Enabled $true
    $partial = @(Read-ExtraResult 'partial')
    if ($partial.Count -ne 1) { throw 'Unexpected partial result count' }
    $time = (Get-Item -LiteralPath $expected[0]).LastWriteTimeUtc.Ticks
    Assert-ExtraInputs
    Write-ScanEvent 'batch-cancelled-after-first' 'pass' $partial[0]
    Invoke-Scan $save
    Wait-ExtraText 'Пакет готов' 150
    $null = Wait-ScanNode $save $button -Enabled $false
    $complete = @(Read-ExtraResult 'complete')
    if ($complete.Count -ne 3 -or $partial[0].sha256 -ne $complete[0].sha256 -or
        (Get-Item -LiteralPath $expected[0]).LastWriteTimeUtc.Ticks -ne $time) {
        throw 'Retry lost or replaced a completed result'
    }
    Assert-ExtraInputs
    Write-ScanEvent 'batch-retry' 'pass' @{ files=$complete }
    # Three completed files cause the app to show its own chooser, before
    # the system dialog. The only exit used here is the chooser's Cancel.
    Invoke-Scan 'Печать'
    $null = Wait-ScanNode 'Открыть окно печати' $button -Enabled $true
    $null = Wait-ScanNode $expected[0] $textKind
    Set-ExtraOption 'LastFile'
    $null = Wait-ScanNode $expected[2] $textKind
    Set-ExtraOption 'PreviousFile'
    $null = Wait-ScanNode $expected[1] $textKind
    Invoke-Scan 'Отмена'
    Wait-ScanNode 'Открыть окно печати' $button -Gone
    Write-ScanEvent 'batch-print-choice-cancelled' 'pass' @{ order=@(1,3,2) }
    Invoke-Scan 'Другой пакет'
    for ($i=0; $i -lt 3; $i++) {
        Open-ExtraDocument 'Заменить файл' $expected[$i] $complete[$i].pages
        if ((Get-FileHash -LiteralPath $expected[$i] -Algorithm SHA256).Hash -ne $complete[$i].sha256) {
            throw 'A reopened batch result changed'
        }
    }
    Assert-ExtraInputs
    Write-ScanEvent 'batch-reopened-three' 'pass' @{ files=3; pages=6 }
}

function Test-ExtraPrintCancel([string]$Pdf) {
    # Use only the already verified result, and only on a runner with local
    # virtual printers. No simulated keystrokes or positive button action.
    Add-Type -AssemblyName System.Drawing
    $printers = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters)
    if (!$printers.Count -or @($printers | Where-Object { $_ -notin @('Microsoft Print to PDF','Microsoft XPS Document Writer') }).Count) {
        Write-ScanEvent 'print-dialog' 'blocked' @{ reason='No exclusively local virtual printer setup' }
        return
    }
    if ($Pdf -ne (Join-Path $folder 'Метка.pdf') -or $app.HasExited -or
        $app.Path -ne $binary -or (Get-CimInstance Win32_PrintJob)) { throw 'BLOCKED unexpected print test data' }
    $null = Wait-ScanNode $Pdf $textKind
    $beforePrint = (Get-FileHash -LiteralPath $Pdf -Algorithm SHA256).Hash
    $executable = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $started = Get-Date
    Invoke-Scan 'Печать'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $closed = $false
    do {
        Start-Sleep -Milliseconds 180
        $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id) AND Name = 'powershell.exe'" |
            Where-Object { $_.ExecutablePath -eq $executable -and $_.CreationDate -ge $started.AddSeconds(-1) -and
                $_.CommandLine.Contains('SBK_PRINT_PDF') -and $_.CommandLine.Contains('System.Windows.Forms.PrintDialog') })
        if ($children.Count -gt 1 -or $app.HasExited) { throw 'BLOCKED ambiguous print process' }
        if ($children.Count -ne 1) { continue }
        $child = Get-Process -Id $children[0].ProcessId -ErrorAction SilentlyContinue
        if (!$child -or $child.HasExited -or $child.Path -ne $executable) { continue }
        $hwnd = $child.MainWindowHandle
        if ($hwnd -eq [IntPtr]::Zero) { continue }
        $dialog = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
        if ($dialog.Current.ProcessId -ne $child.Id -or $dialog.Current.ClassName -ne '#32770' -or
            $dialog.Current.Name -notin @('Print','Печать') -or $dialog.Current.IsOffscreen) { continue }
        $close = $null
        if (!$dialog.TryGetCurrentPattern([Windows.Automation.WindowPattern]::Pattern,[ref]$close)) { continue }
        $child.Refresh()
        if ($child.HasExited -or $app.HasExited -or $hwnd -ne $child.MainWindowHandle -or
            $dialog.Current.ProcessId -ne $child.Id -or $dialog.Current.NativeWindowHandle -ne $hwnd.ToInt32()) {
            throw 'BLOCKED print window changed'
        }
        $close.Close()
        if (!$child.WaitForExit(12000)) { throw 'Print dialog child did not exit after cancellation' }
        $closed = $true
        break
    } while ($clock.Elapsed.TotalSeconds -lt 35)
    if (!$closed) { throw 'BLOCKED no verified Windows print dialog to close' }
    $null = Wait-ScanNode 'Печать отменена или не завершена.'
    if ((Get-CimInstance Win32_PrintJob) -or
        (Get-FileHash -LiteralPath $Pdf -Algorithm SHA256).Hash -ne $beforePrint) {
        throw 'Unexpected print job or changed PDF'
    }
    Write-ScanEvent 'print-dialog' 'pass' @{ cancelled=$true; emptyQueue=$true; unchanged=$true }
}

function New-ExtraTemplate {
    # The viewer's empty test profile is first seeded as an editor in a
    # separate launch, and only the synthetic rectangle is eligible.
    if ($mode -eq 'viewer') { Set-ScanRole 'editor' }
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    Invoke-Scan 'Печать · 40 мм'
    Invoke-Scan 'Сохранить готовый пресет'
    Wait-ExtraText 'Пресет «Метка QA» сохранён.'
    Invoke-Scan 'Зафиксировать'
    $null = Wait-ScanNode 'Изменить зафиксированное факсимиле Метка QA.png'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' (Join-Path $folder 'Образец.pdf')
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    Write-ScanEvent 'prepared-synthetic-template' 'pass' @{ role='editor'; seededFor=$mode }
}

function Test-ExtraMark {
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Set-ExtraOption 'Template'
    Wait-ExtraText 'Пресет загружен. Проверьте положение на документе.'
    $null = Wait-ScanNode 'Сохранить готовый пресет' $button -Enabled ($mode -eq 'editor')
    Invoke-Scan 'Зафиксировать'
    $fixed = 'Изменить зафиксированное факсимиле Метка QA.png'
    $null = Wait-ScanNode $fixed
    Invoke-Scan 'Изменить'
    $node = Wait-ScanNode $activeMark
    $page = Wait-ScanNode 'Обработка страницы 2' $image
    $beforeMove = $node.Current.BoundingRectangle
    $beforePage = $page.Current.BoundingRectangle
    Set-ExtraOption 'Move'
    $node = Wait-ScanNode $activeMark
    $afterMove = $node.Current.BoundingRectangle
    $afterPage = (Wait-ScanNode 'Обработка страницы 2' $image).Current.BoundingRectangle
    $movement = ($beforeMove.X - $beforePage.X) - ($afterMove.X - $afterPage.X)
    if ($beforeMove.IsEmpty -or $afterMove.IsEmpty -or $beforePage.IsEmpty -or $afterPage.IsEmpty -or
        $beforePage.Width -ne $afterPage.Width -or $movement -lt 1) {
        throw 'Synthetic mark did not move to the left'
    }
    Invoke-Scan 'Сохранить изменения'
    $null = Wait-ScanNode $fixed
    Wait-ExtraText 'Зафиксировано факсимиле: 1'
    $target = Join-Path $folder 'Метка.pdf'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $target
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $proof = Read-ExtraResult 'marked'
    Assert-ExtraInputs
    Write-ScanEvent 'selected-moved-and-saved' 'pass' @{ movedBy=$movement; file=$proof }
    Test-ExtraPrintCancel $target

    $kind = [Windows.Automation.ControlType]::CheckBox
    $draft = Wait-ScanNode $draftLabel $kind -Enabled $true
    Assert-ScanOwner $draft
    $toggle = $draft.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ([string]$toggle.Current.ToggleState -ne 'Off') { throw 'Draft storage should start disabled' }
    $toggle.Toggle()
    Wait-ExtraText 'Черновик настроек сохранён в этом окне на 24 часа.'
    Wait-ExtraText 'При закрытии окна черновик удаляется.'
    if ([string]$toggle.Current.ToggleState -ne 'On' -or (Find-ScanNode 'Есть несохранённые изменения')) {
        throw 'Unsafe to reload a dirty document'
    }
    Write-ScanEvent 'draft-saved-in-window'
    Set-ExtraOption 'Reload'
    Start-Sleep -Milliseconds 2200
    if ((Find-ScanNode 'Другой файл' $button) -and (Find-ScanNode $draftLabel $kind)) {
        Write-ScanEvent 'draft-reload' 'blocked' @{reason='The installed WebView did not reload on F5'}
        return
    }
    Set-ScanRole $mode
    Wait-ExtraText 'Первый документ.pdf'
    Invoke-Scan 'Восстановить черновик'
    $null = Wait-ScanNode 'Обработка страницы 1' $image -Seconds 45
    Invoke-Scan '2'
    $null = Wait-ScanNode $fixed -Seconds 45
    Wait-ExtraText 'Первый документ.pdf · Страница 2 из 2'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' (Join-Path $folder 'Черновик.pdf')
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $recovered = Read-ExtraResult 'recovered'
    if (($recovered.markPixels -join ',') -ne ($proof.markPixels -join ',')) { throw 'Recovered mark changed' }
    Assert-ExtraInputs
    Write-ScanEvent 'draft-reload' 'pass' $recovered
}

function Test-ExtraClosedDraft {
    $null = Wait-ScanNode 'Выбрать файл' $button -Enabled $true
    if ((Find-ScanNode 'Восстановить черновик') -or (Find-ScanNode 'Удалить черновик')) {
        throw 'The closed window retained a private session draft'
    }
    Write-ScanEvent 'draft-expired-on-close'
}

foreach ($mode in @('editor','viewer')) {
    foreach ($scenario in @('batch','marks')) {
        try {
            if ($scenario -eq 'batch') {
                Test-ScanSession $mode -Run { Test-ExtraBatch }
            } else {
                Test-ScanSession $mode -Run { New-ExtraTemplate }
                $original = Read-ExtraResult 'templates'
                Write-ScanEvent 'extra-template-seeded' 'pass' $original
                Test-ScanSession $mode -Restart -Run { Test-ExtraMark }
                $post = Read-ExtraResult 'templates'
                if ($post.attachment -ne $original.attachment -or
                    ($mode -eq 'viewer' -and ($post.digest -ne $original.digest -or $post.history -ne $original.history))) {
                    throw 'Unexpected template attachment or scanner database change'
                }
                Write-ScanEvent 'extra-template-persistence' 'pass' $post
                Test-ScanSession $mode -Restart -Run { Test-ExtraClosedDraft }
            }
            Assert-ExtraInputs
            Write-ScanEvent "extra-closed-$scenario"
        } catch {
            $reason = $_.Exception.Message
            $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
            Write-ScanEvent "extra-session-$scenario" $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
            $errorsByMode += "$mode $scenario $reason"
        }
    }
}
