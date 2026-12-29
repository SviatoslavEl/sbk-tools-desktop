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
    'Сохранить PDF','Сохранить ещё одну версию','Другой файл','Восстановить черновик')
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
# Report defects at the end so a failed clean-up assertion cannot hide recovery checks.
$actionFailures = [Collections.Generic.List[string]]::new()
# These installed packages predate automatic focus. Keep all their existing
# manual focus / PDF probes and apply the new assertions to later candidates.
$checkStampAutoFocus = $Revision -notin @(
    'd4c05f01c5d0d8e469e1081cb13751638f031a73',
    '77e4182b110cf25eb80df978ce7d9e18d9bfa367'
)

function Start-ExtraBatchSession {
    # Give the child its own journal directory; never inspect the runner's shared TMP.
    $scratch = Join-Path $testRoot "BatchTemp-$mode"
    New-Item -ItemType Directory -Path $scratch | Out-Null
    $savedEnvironment = @{}
    try {
        foreach ($name in @('TMP','TEMP','TMPDIR')) {
            $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
            [Environment]::SetEnvironmentVariable($name,$scratch,'Process')
        }
        Test-ScanSession $mode -Run { Test-ExtraBatch }
    } finally {
        foreach ($name in $savedEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name,$savedEnvironment[$name],'Process')
        }
    }
}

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
    $pending = Read-ExtraResult 'cancelled'
    if ($pending.partCount -or $pending.pendingJournals) {
        Write-ScanEvent 'batch-pending-at-stop' 'observed' $pending
        Start-Sleep -Milliseconds 1200
        $pending = Read-ExtraResult 'cancelled'
    }
    if ($pending.partCount -or $pending.pendingJournals) {
        Write-ScanEvent 'batch-immediate-cleanup' 'error' $pending
        $actionFailures.Add("$mode batch: $($pending.partCount) part files, $($pending.pendingJournals) journals after cancel")
        # A known temporary file must never be treated as a finished document.
        # Keep checking the first PDF and require strict clean-up on retry.
        $partial = @($pending.first)
    } else {
        $partial = @(Read-ExtraResult 'partial')
        Write-ScanEvent 'batch-immediate-cleanup' 'pass' $pending
    }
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
    Write-ScanEvent 'batch-retry' 'pass' @{ files=$complete; unchangedFirst=$true; noPendingFiles=$true }
    # Three completed files cause the app to show its own chooser, before
    # the system dialog. The only exit used here is the chooser's Cancel.
    try {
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
    } catch {
        $reason = $_.Exception.Message
        $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
        $shown = @()
        for ($i=0; $i -lt $expected.Count; $i++) {
            if (Find-ScanNode $expected[$i] $textKind) { $shown += ($i+1) }
        }
        Write-ScanEvent 'batch-print-choice-cancelled' $status @{ reason=$reason; shown=$shown;
            native=[ScannerFormatFocus]::NativeFocus($handle) }
        $actionFailures.Add("$mode batch chooser: $reason")
        if (Find-ScanNode 'Открыть окно печати' $button) {
            Invoke-Scan 'Отмена'
            Wait-ScanNode 'Открыть окно печати' $button -Gone
        }
    }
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

function Initialize-ExtraPrint {
    # A WinForms modal can be owned by an invisible window and have no
    # Process.MainWindowHandle. Search only threads of the verified child.
    if ('ScannerPrintWindow' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ScannerPrintWindow {
    delegate bool WindowProc(IntPtr w,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumThreadWindows(int thread,WindowProc call,IntPtr data);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr w,out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder s,int n);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder s,int n);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w,int msg,IntPtr first,IntPtr last);

    static bool IsDialog(IntPtr w,int child,bool matchTitle) {
        int pid;
        if(w==IntPtr.Zero || GetWindowThreadProcessId(w,out pid)==0 || pid!=child || !IsWindowVisible(w)) return false;
        var s=new StringBuilder(128);
        if(GetClassName(w,s,s.Capacity)==0 || s.ToString()!="#32770") return false;
        if(!matchTitle) return true;
        s.Clear();
        return GetWindowText(w,s,s.Capacity)>0 && (s.ToString()=="Print" || s.ToString()=="Печать");
    }
    public static IntPtr Find(Process child,bool matchTitle) {
        IntPtr found=IntPtr.Zero;
        int count=0;
        if(child.HasExited) return found;
        foreach(ProcessThread thread in child.Threads) {
            EnumThreadWindows(thread.Id,delegate(IntPtr w,IntPtr data) {
                if(IsDialog(w,child.Id,matchTitle)) { found=w; count++; }
                return true;
            },IntPtr.Zero);
        }
        return count==1 && !child.HasExited && IsDialog(found,child.Id,matchTitle) ? found : IntPtr.Zero;
    }
    public static bool CloseOnly(Process child,IntPtr w) {
        return w!=IntPtr.Zero && Find(child,true)==w && IsDialog(w,child.Id,true) &&
            PostMessage(w,0x0010,IntPtr.Zero,IntPtr.Zero); // WM_CLOSE, never IDOK
    }
}
'@
}

function Test-ExtraPrintCancel {
    # Last, independent profile. Only a verified, freshly produced PDF on
    # local virtual printers. No simulated keystrokes or positive button action.
    Add-Type -AssemblyName System.Drawing
    $printers = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters)
    if (!$printers.Count -or @($printers | Where-Object { $_ -notin @('Microsoft Print to PDF','Microsoft XPS Document Writer') }).Count) {
        throw 'BLOCKED no exclusively local virtual printer setup'
    }
    Initialize-ExtraPrint
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    $pdf = Join-Path $folder 'Проверка отмены.pdf'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $pdf
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $proof = Read-ExtraResult 'print'
    if ($scenario -ne 'print' -or $app.HasExited -or $app.Path -ne $binary -or
        (Get-CimInstance Win32_PrintJob)) { throw 'BLOCKED unexpected print test data' }
    $null = Wait-ScanNode $Pdf $textKind
    $beforePrint = (Get-FileHash -LiteralPath $Pdf -Algorithm SHA256).Hash
    if ($beforePrint -ne $proof.sha256) { throw 'Unexpected PDF before print dialog' }
    $executable = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $started = Get-Date
    $diag = @{ processSeen=$false; childVerified=$false; mainHwnd=$false; visibleDialog=$false;
               exactDialog=$false; busy=$false; idle=$false; outcome='none'; closed=$false }
    $responses = @{
        'Не удалось прочитать PDF для печати. Проверьте сохранённый файл.'='invalid-pdf'
        'Принтеры не найдены. Проверьте настройки печати в Windows.'='no-printer'
        'Ошибка при передаче документа принтеру. Проверьте очередь печати.'='failed'
        'Не удалось открыть системное окно печати. Откройте PDF и выберите печать в программе просмотра.'='unavailable'
        'Печать отменена или не завершена.'='cancelled'
        'Задание передано системе печати.'='submitted'
    }
    Invoke-Scan 'Печать'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
    do {
        Start-Sleep -Milliseconds 180
        if ($app.HasExited) { throw 'Scanner exited during print dialog' }
        if (Find-ScanNode 'Окно печати…' $button) { $diag.busy = $true }
        $owned = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id) AND Name = 'powershell.exe'")
        if ($owned.Count) { $diag.processSeen = $true }
        $children = @($owned |
            Where-Object { $_.ExecutablePath -eq $executable -and $_.CreationDate -ge $started.AddSeconds(-1) -and
                $_.CommandLine -and $_.CommandLine.Contains('SBK_PRINT_PDF') -and $_.CommandLine.Contains('System.Windows.Forms.PrintDialog') })
        if ($children.Count -gt 1 -or $app.HasExited) { throw 'BLOCKED ambiguous print process' }
        if ($children.Count -ne 1) {
            if ($clock.ElapsedMilliseconds -gt 1200 -and (Find-ScanNode 'Печать' $button)) {
                $diag.idle = $true
                foreach ($name in $responses.Keys) {
                    if (Find-ScanNode $name) { $diag.outcome = $responses[$name]; break }
                }
                if ($diag.outcome -ne 'none' -or $clock.ElapsedMilliseconds -gt 6000) { break }
            }
            continue
        }
        $child = Get-Process -Id $children[0].ProcessId -ErrorAction SilentlyContinue
        if (!$child -or $child.HasExited -or $child.Path -ne $executable -or $child.StartTime -lt $started.AddSeconds(-1)) { continue }
        $diag.childVerified = $true
        if ($child.MainWindowHandle -ne [IntPtr]::Zero) { $diag.mainHwnd = $true }
        if ([ScannerPrintWindow]::Find($child,$false) -ne [IntPtr]::Zero) { $diag.visibleDialog = $true }
        $hwnd = [ScannerPrintWindow]::Find($child,$true)
        if ($hwnd -eq [IntPtr]::Zero) { continue }
        $diag.exactDialog = $true
        $child.Refresh()
        if ($child.HasExited -or $app.HasExited -or $child.Path -ne $executable -or
            ![ScannerPrintWindow]::CloseOnly($child,$hwnd)) {
            throw 'BLOCKED print window changed'
        }
        if (!$child.WaitForExit(12000)) { throw 'Print dialog child did not exit after cancellation' }
        $diag.closed = $true
        break
    } while ($clock.Elapsed.TotalSeconds -lt 20)
    if (!$diag.closed) {
        if ($diag.outcome -in @('submitted','invalid-pdf','failed')) { throw "Print action failed: $($diag.outcome)" }
        throw "BLOCKED no verified Windows print dialog to close, app status $($diag.outcome)"
    }
    $null = Wait-ScanNode 'Печать отменена или не завершена.'
    $diag.outcome = 'cancelled'
    if ((Get-CimInstance Win32_PrintJob) -or
        (Get-FileHash -LiteralPath $Pdf -Algorithm SHA256).Hash -ne $beforePrint) {
        throw 'Unexpected print job or changed PDF'
    }
    Assert-ExtraInputs
    Write-ScanEvent 'print-dialog' 'pass' @{ cancelled=$true; emptyQueue=$true; unchanged=$true; sha256=$proof.sha256 }
    } finally {
        Write-ScanEvent 'print-diagnostics' 'observed' $diag
    }
}

function Test-StampAutoFocus([ValidateSet('png','seed-png','edit','repeat-edit','switch')][string]$Point,
                             [ValidateSet('editor','viewer')][string]$Role,
                             [string]$Method = 'picker') {
    if (!$checkStampAutoFocus) { return }
    # Never call SetFocus, scroll, or send input here. Get-StampFocus compares
    # UIA FocusedElement with the live stamp in the verified scanner window.
    $probe = @{ role=$Role; profile=$mode; method=$Method; samples=0; stableSamples=0;
                first=$null; last=$null; elapsedMs=0 }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $status = 'pass'
    try {
        $null = Wait-ScanNode $activeMark -Enabled $true -Seconds 10
        $ready = $timer.ElapsedMilliseconds
        do {
            try {
                $sample = Get-StampFocus
                if (!$probe.samples) { $probe.first = $sample }
                $probe.last = $sample
                $probe.samples++
                if ($sample.target -eq 'stamp' -and $sample.stamp -and !$sample.page) {
                    $probe.stableSamples++
                } else { $probe.stableSamples = 0 }
            } catch [Windows.Automation.ElementNotAvailableException] {
                $probe.stableSamples = 0
            }
            if ($probe.stableSamples -ge 3) { break }
            Start-Sleep -Milliseconds 200
        } while (($timer.ElapsedMilliseconds - $ready) -lt 4000)
        $probe.elapsedMs = $timer.ElapsedMilliseconds
        $chip = if ($Role -eq 'editor') { 'Режим редактора. Открыть настройки доступа' }
                else { 'Режим просмотра. Открыть настройки доступа' }
        $roleNode = Wait-ScanNode $chip -Seconds 3
        Assert-ScanOwner $roleNode
        if ($probe.stableSamples -lt 3) {
            throw 'The editable stamp did not receive stable keyboard focus'
        }
    } catch {
        $probe.reason = $_.Exception.Message
        if (!$probe.elapsedMs) { $probe.elapsedMs = $timer.ElapsedMilliseconds }
        $status = if ($probe.reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
        # A failed automatic transition must not mask manual focus, motion,
        # persisted geometry or the next role. Fail after all diagnostics.
        $actionFailures.Add("$Role auto-focus $Point ($mode/$Method) $($probe.reason)")
    }
    Write-ScanEvent "extra-auto-focus-$Point" $status $probe
}

function Assert-StampPosition([string]$Step,$Expected,[switch]$Defer) {
    # Assert-MarkBox allows 1.5% for PDF rasterisation. Here a 1% reset
    # would be the regression itself, so compare UIA pixels on the same page.
    for ($i=0; $i -lt 3; $i++) {
        Start-Sleep -Milliseconds 150
        $actual = Get-MarkBox
        foreach ($field in @('x','y','width','height','pageWidth','pageHeight')) {
            if ($Expected.$field -ne $actual.$field) {
                Write-ScanEvent $Step 'error' @{ expected=$Expected; actual=$actual; field=$field }
                if ($Defer) {
                    $actionFailures.Add("$mode unexpected stamp $field after $Step")
                    return
                }
                throw "Unexpected stamp $field after $Step"
            }
        }
    }
    Write-ScanEvent $Step 'pass' @{ expected=$Expected; actual=$actual; stableSamples=3 }
}

function Invoke-StampSwitch([ValidateSet('Cancel','OK')][string]$Decision) {
    $caption = 'СБК Инструменты'
    $question = 'У текущего факсимиле есть несохранённые настройки. Отменить их и перейти к другому факсимиле?'
    Initialize-ScannerPointer
    $permitted = ($scenario -eq 'marks-png' -and $mode -eq 'viewer') -or
        ($scenario -eq 'marks-png-motion' -and $mode -in @('editor','viewer') -and $Decision -eq 'OK')
    if (!$permitted -or $app.HasExited -or
        $app.Path -ne $binary -or [ScannerPointer]::Dialogs($app,$handle)) {
        throw 'BLOCKED unexpected scanner session or pre-existing modal'
    }
    Invoke-Scan 'Изменить'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $timer.ElapsedMilliseconds -gt 6500) {
            throw "BLOCKED $Decision requires the owned stamp prompt, full question and both buttons"
        }
        Start-Sleep -Milliseconds 120
        $popup = [UpgradeDialogOwner]::Find($handle,$app.Id,$caption)
        if ($popup -eq [IntPtr]::Zero) { continue }
        $dialog = [Windows.Automation.AutomationElement]::FromHandle($popup)
        if ($dialog.Current.ProcessId -ne $app.Id -or $dialog.Current.NativeWindowHandle -ne $popup.ToInt32() -or
            !$dialog.Current.IsEnabled -or [ScannerPointer]::Dialogs($app,$handle) -ne 1) {
            throw 'BLOCKED ambiguous scanner confirmation'
        }
        $visible = @($dialog.FindAll($descendants,[Windows.Automation.Condition]::TrueCondition) |
            Where-Object { $_.Current.ProcessId -eq $app.Id -and !$_.Current.IsOffscreen })
        $message = @($visible | Where-Object { ($_.Current.Name -replace '\s+',' ').Trim() -ceq $question })
        # Windows TaskDialog can expose CCPushButton as a Pane. Never choose
        # by numeric ID alone: the title-bar Close button can also have ID 2.
        $choices = @($visible | Where-Object { $_.Current.IsEnabled -and
            ($_.Current.ControlType -eq $button -or $_.Current.ClassName -ceq 'CCPushButton') })
        $ok = @($choices | Where-Object { $_.Current.AutomationId -cin @('CommandButton_1','1') -and
            $_.Current.Name.Replace('&','').Trim() -cin @('OK','ОК') })
        $cancel = @($choices | Where-Object { $_.Current.AutomationId -cin @('CommandButton_2','2') -and
            $_.Current.Name.Replace('&','').Trim() -cin @('Cancel','Отмена') })
        if ($message.Count -and $ok.Count -eq 1 -and $cancel.Count -eq 1) { break }
    } while ($true)
    $command = if ($Decision -eq 'OK') { $ok[0] } else { $cancel[0] }
    $rect = $command.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -lt 12 -or $rect.Height -lt 10) { throw 'BLOCKED invisible dialog button' }
    $point = [Windows.Point]::new([int]($rect.Left+$rect.Width/2),[int]($rect.Top+$rect.Height/2))
    [ScannerPointer]::Move($popup,$app.Id,$point.X,$point.Y)
    $hit = [Windows.Automation.AutomationElement]::FromPoint($point)
    for ($i=0; $hit -and $i -lt 4 -and ![Windows.Automation.Automation]::Compare($command,$hit); $i++) {
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    if (!$hit -or ![Windows.Automation.Automation]::Compare($command,$hit) -or $app.HasExited -or
        [UpgradeDialogOwner]::Find($handle,$app.Id,$caption) -ne $popup -or
        ($message[0].Current.Name -replace '\s+',' ').Trim() -cne $question -or
        !$command.Current.IsEnabled -or $command.Current.ProcessId -ne $app.Id) {
        throw 'BLOCKED scanner confirmation or button changed'
    }
    $evidence = @{ decision=$Decision; question=$question; pid=$app.Id; owner=$handle.ToInt64();
        popup=$popup.ToInt64(); ok=$ok[0].Current.AutomationId; cancel=$cancel[0].Current.AutomationId;
        okLabel=$ok[0].Current.Name; cancelLabel=$cancel[0].Current.Name }
    [ScannerPointer]::Click($popup,$app.Id,$point.X,$point.Y)
    $timer.Restart()
    while ([ScannerPointer]::Dialogs($app,$handle) -or [ScannerFormatFocus]::GetForegroundWindow() -ne $handle) {
        if ($timer.ElapsedMilliseconds -gt 5000) { throw 'Scanner confirmation did not return to the document' }
        Start-Sleep -Milliseconds 120
    }
    Write-ScanEvent "extra-switch-dialog-$Decision" 'observed' $evidence
}

function Test-ViewerPngFocus {
    # A separate viewer workspace is required: New-ExtraTemplate always uses
    # editor permissions when preparing the reference, even for viewer tests.
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    Test-StampAutoFocus 'png' 'viewer'
    $disabled = Wait-ScanNode 'Сохранить готовый пресет' $button -Enabled $false
    Assert-ScanOwner $disabled
    $first = Get-MarkBox
    Invoke-Scan 'Зафиксировать'
    $fixed = 'Изменить зафиксированное факсимиле Метка QA.png'
    $null = Wait-ScanNode $fixed
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    # Treat a second PNG exactly like the first. UIA SetFocus on this
    # button can change the native owner between the picker and Shift+Left.
    Test-StampAutoFocus 'png' 'viewer' 'before-cancel'
    $currentStamp = Wait-ScanNode $activeMark -Enabled $true
    $motion = Move-ScannerStampLeft $currentStamp 'png'
    if (!$motion.afterFocus.stamp -or $motion.afterFocus.page -or $motion.afterFocus.target -ne 'stamp') {
        throw 'Second PNG lost keyboard focus after Shift+Left'
    }
    $second = $motion.adjusted
    if ([math]::Abs($second.x - $first.x) * $first.pageWidth -lt 3) {
        throw 'The two test stamps must have distinguishable positions'
    }
    Write-ScanEvent 'extra-switch-positions' 'observed' @{ saved=$first; unsaved=$second }
    Invoke-StampSwitch 'Cancel'
    $null = Wait-ScanNode 'Зафиксировать' $button -Enabled $true
    $null = Wait-ScanNode $fixed
    Assert-StampPosition 'extra-switch-cancelled' $second
    Invoke-StampSwitch 'OK'
    Test-StampAutoFocus 'switch' 'viewer' 'OK'
    $null = Wait-ScanNode 'Сохранить изменения' $button -Enabled $true
    Assert-StampPosition 'extra-switch-accepted' $first
    Invoke-Scan 'Сохранить изменения'
    $null = Wait-ScanNode $fixed
    Wait-ExtraText 'Зафиксировано факсимиле: 1'
    $target = Join-Path $folder 'Фокус-PNG.pdf'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $target
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $null = Wait-ScanNode $target $textKind
    $checker = @'
import json, runpy, sys
from pathlib import Path
from pypdf import PdfReader
target = Path(sys.argv[2])
raster = runpy.run_path(str(Path(sys.argv[1]).with_name("upgrade_scanner.py")))["raster"]
for page in PdfReader(target).pages:
    raster(page).close()
print(json.dumps(runpy.run_path(sys.argv[1])["inspect_mark"](target)))
'@
    $result = $checker | python -I -B - (Join-Path $PSScriptRoot 'upgrade_scanner_extra.py') $target
    if ($LASTEXITCODE -ne 0 -or !$result) { throw 'Independent verification of the confirmed stamp failed' }
    $pdf = $result | ConvertFrom-Json
    Assert-MarkBox $first $pdf.box
    # One rounded UIA pixel and two pixels on the independent 720px raster.
    # Being closer to the first mark alone would also accept a step to the right.
    if ([math]::Abs($pdf.box.x - $first.x) -gt (1.0 / $first.pageWidth + 2.0 / 720) -or
        [math]::Abs($pdf.box.y - $first.y) -gt (1.0 / $first.pageHeight + 2.0 / 720) -or
        [math]::Abs($pdf.box.x - $first.x) -ge [math]::Abs($pdf.box.x - $second.x)) {
        throw 'Final PDF does not distinguish the original position from the discarded stamp'
    }
    Write-ScanEvent 'extra-switch-pdf' 'pass' $pdf
}

function Assert-StampMotionPdf($Movement,[string]$Reference,[string]$Target,[string]$ReferenceHash) {
    $checker = @'
import json, runpy, sys
from pathlib import Path
verify = runpy.run_path(sys.argv[1])["stamp_motion"]
print(json.dumps(verify(Path(sys.argv[2]), Path(sys.argv[3]))))
'@
    $result = $checker | python -I -B - (Join-Path $PSScriptRoot 'upgrade_scanner.py') $Reference $Target
    if ($LASTEXITCODE -ne 0 -or !$result) { throw 'Independent stamp movement verification failed' }
    $pdf = $result | ConvertFrom-Json
    $point = $Movement.method
    $detail = @{ input=$Movement; file=$pdf }
    Write-ScanEvent "extra-motion-raster-$point" 'observed' $detail
    if ($pdf.reference.sha256 -ne $ReferenceHash -or !$pdf.singleMove) {
        throw "Changed reference or wrong PDF displacement after $point (delta=$($pdf.deltaX))"
    }
    foreach ($pair in @(@{ ui=$Movement.initial; saved=$pdf.reference },@{ ui=$Movement.adjusted; saved=$pdf.moved })) {
        $ui = $pair.ui
        $saved = $pair.saved
        Assert-MarkBox $ui $saved.box
        # A visual 1.5% similarity test would let a full missed step through.
        # Allow one rounded pixel in each coordinate system.
        if ([math]::Abs($ui.x - $saved.box.x) -gt (1.0 / $ui.pageWidth + 1.0 / $saved.pageWidth) -or
            [math]::Abs($ui.y - $saved.box.y) -gt (1.0 / $ui.pageHeight + 1.0 / $saved.pageHeight)) {
            throw "PDF stamp coordinates do not match the preview after $point"
        }
    }
    if ($Movement.stableSamples -lt 3 -or $Movement.events -ne 4 -or
        $Movement.movedBy -lt [math]::Floor($Movement.expectedPx) -or
        $Movement.movedBy -gt [math]::Ceiling($Movement.expectedPx) -or
        !$Movement.afterFocus.stamp -or $Movement.afterFocus.page -or $Movement.afterFocus.target -ne 'stamp') {
        throw "Expected one leftward 1% step with keyboard focus retained after $point"
    }
    Write-ScanEvent "extra-confirmed-motion-$point" 'pass' $detail
}

function Test-PngMotion([switch]$Reference) {
    # Each role starts with its own untouched PDF. The next launch compares
    # two consecutive saved versions to the immediately preceding one.
    $baseline = Join-Path $folder 'PNG-исходное.pdf'
    $added = Join-Path $folder 'PNG-добавлено.pdf'
    $switched = Join-Path $folder 'PNG-переход.pdf'
    $fixed = 'Изменить зафиксированное факсимиле Метка QA.png'
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    if ($Reference) {
        $null = Wait-ScanNode $activeMark -Enabled $true
        Invoke-Scan 'Зафиксировать'
        $null = Wait-ScanNode $fixed
        Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $baseline
        $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
        $null = Wait-ScanNode $baseline $textKind
        return
    }
    $priorHash = (Get-FileHash -LiteralPath $baseline -Algorithm SHA256).Hash
    Test-StampAutoFocus 'png' $mode 'motion'
    $node = Wait-ScanNode $activeMark -Enabled $true
    $first = Move-ScannerStampLeft $node 'png'
    Invoke-Scan 'Зафиксировать'
    $null = Wait-ScanNode $fixed
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $added
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $null = Wait-ScanNode $added $textKind
    Assert-StampMotionPdf $first $baseline $added $priorHash
    Assert-ExtraInputs

    # A new, unmodified PNG starts one step to the right of the saved
    # stamp. Switching back must restore that saved position before input.
    $priorHash = (Get-FileHash -LiteralPath $added -Algorithm SHA256).Hash
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    Test-StampAutoFocus 'png' $mode 'second-picker'
    $discarded = Get-MarkBox
    if (($discarded.x - $first.adjusted.x) * $discarded.pageWidth -lt 2) {
        throw 'Second PNG cannot be distinguished from the saved stamp'
    }
    Invoke-StampSwitch 'OK'
    Test-StampAutoFocus 'switch' $mode 'motion'
    $null = Wait-ScanNode 'Сохранить изменения' $button -Enabled $true
    $node = Wait-ScanNode $activeMark -Enabled $true
    $next = Move-ScannerStampLeft $node 'switch'
    Invoke-Scan 'Сохранить изменения'
    $null = Wait-ScanNode $fixed
    Wait-ExtraText 'Зафиксировано факсимиле: 1'
    Invoke-ScanDialog 'Сохранить ещё одну версию' $saveTitle 'Save' $switched
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $null = Wait-ScanNode $switched $textKind
    Assert-StampMotionPdf $next $added $switched $priorHash
}

function New-ExtraTemplate {
    # The viewer's empty test profile is first seeded as an editor in a
    # separate launch, and only the synthetic rectangle is eligible.
    if ($mode -eq 'viewer') { Set-ScanRole 'editor' }
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $mark
    if ($mode -eq 'viewer') { Test-StampAutoFocus 'seed-png' 'editor' }
    else { Test-StampAutoFocus 'png' 'editor' }
    Invoke-Scan 'Печать · 40 мм'
    Invoke-Scan 'Сохранить готовый пресет'
    Wait-ExtraText 'Пресет «Метка QA» сохранён.'
    Invoke-Scan 'Зафиксировать'
    $null = Wait-ScanNode 'Изменить зафиксированное факсимиле Метка QA.png'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' (Join-Path $folder 'Образец.pdf')
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    Write-ScanEvent 'prepared-synthetic-template' 'pass' @{ role='editor'; seededFor=$mode }
}

function Move-StampFromPage([ValidateSet('tab','click')][string]$Method) {
    $canvas = Wait-ScanNode 'Полотно документа' -Enabled $true
    Assert-ScanOwner $canvas
    $node = Wait-ScanNode $activeMark -Enabled $true
    Assert-ScanOwner $node
    $initial = Get-MarkBox
    if ($checkStampAutoFocus) {
        # UIA SetFocus on the canvas can redirect keys to the rendering child.
        # Leave the app-selected stamp with exactly one native Shift+Tab instead.
        $before = Get-StampFocus
        if (!$before.stamp -or $before.page -or $before.target -ne 'stamp') {
            throw 'BLOCKED scanner: expected the application to focus the active stamp'
        }
        $sent = [ScannerFormatFocus]::BackTab($handle,$app.Id)
        if ($sent -ne 4) { throw "Incomplete scanner Shift+Tab input: $sent of 4" }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 100
            $current = Get-StampFocus
        } while ((!$current.page -or $current.stamp -or $current.target -ne 'page') -and $timer.ElapsedMilliseconds -lt 3500)
        Write-ScanEvent "extra-shift-tab-$Method" 'observed' @{ from=$before; to=$current; events=$sent }
        if (!$current.page -or $current.stamp -or $current.target -ne 'page') {
            throw 'Native Shift+Tab did not move focus from the active stamp to the page'
        }
    } else {
        # Older builds without automatic focus have a separate manual probe.
        $canvas.SetFocus()
        Start-Sleep -Milliseconds 350
    }
    if ($Method -eq 'click') {
        Initialize-ScannerPointer
        $point = Get-ScannerPoint $node -NoFocus
    }
    $pageFocus = Get-StampFocus
    if (!$pageFocus.page -or $pageFocus.target -ne 'page') {
        Write-ScanEvent "extra-focus-$Method" 'blocked' $pageFocus
        throw 'BLOCKED failed to focus scanner page before the native action'
    }
    if ($Method -eq 'tab') {
        [ScannerFormatFocus]::Tab($handle,$app.Id)
    } else {
        [ScannerPointer]::Click($handle,$app.Id,$point.X,$point.Y)
    }
    Start-Sleep -Milliseconds 450
    $afterFocus = Get-StampFocus
    $after = Get-MarkBox
    Write-ScanEvent "extra-focus-$Method" 'observed' @{ initial=$initial; after=$after; from=$pageFocus; to=$afterFocus }
    if ($initial.x -ne $after.x -or $initial.y -ne $after.y -or $initial.width -ne $after.width -or
        $initial.pageWidth -ne $after.pageWidth -or $initial.pageHeight -ne $after.pageHeight) {
        throw "Unexpected stamp movement before Shift+Left via $Method"
    }
    # Do not call SetFocus on the stamp. The key must reach the native target.
    return (Move-ScannerStampLeft $node $Method)
}

function Test-ExtraMark([ValidateSet('direct','tab','click')][string]$Method = 'direct') {
    if ($checkStampAutoFocus) {
        $referencePdf = Join-Path $folder 'Образец.pdf'
        $referenceDigest = (Get-FileHash -LiteralPath $referencePdf -Algorithm SHA256).Hash
    }
    Open-ExtraDocument 'Выбрать файл' $inputs[0] @(1,2)
    Select-ExtraTemplate
    Invoke-Scan 'Зафиксировать'
    $fixed = 'Изменить зафиксированное факсимиле Метка QA.png'
    $null = Wait-ScanNode $fixed
    Invoke-Scan 'Изменить'
    Test-StampAutoFocus 'edit' $mode $Method
    $null = Wait-ScanNode 'Сохранить изменения' $button -Enabled $true
    $movement = if ($Method -ne 'direct') {
        Move-StampFromPage $Method
    } elseif ($checkStampAutoFocus) {
        # The app must keep focus through the first keyboard operation.
        # Neither SetFocus nor ScrollIntoView is permitted on this path.
        $node = Wait-ScanNode $activeMark -Enabled $true
        Assert-ScanOwner $node
        Move-ScannerStampLeft $node $Method
    } else {
        Set-ExtraOption 'Move'
    }
    if ($checkStampAutoFocus -and $Method -eq 'direct' -and $movement.stableSamples -ge 3) {
        # Re-select the same row before committing the new geometry. Move
        # focus to its button first so an ignored invocation cannot pass.
        $edit = Wait-ScanNode 'Изменить' $button -Enabled $true
        Assert-ScanOwner $edit
        $edit.SetFocus()
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (!$edit.Current.HasKeyboardFocus -and $timer.ElapsedMilliseconds -lt 3000) {
            Start-Sleep -Milliseconds 120
        }
        if (!$edit.Current.HasKeyboardFocus) { throw 'BLOCKED could not focus the saved stamp command' }
        Invoke-Scan 'Изменить'
        Test-StampAutoFocus 'repeat-edit' $mode $Method
        $null = Wait-ScanNode 'Сохранить изменения' $button -Enabled $true
        Assert-StampPosition 'extra-repeat-edit' $movement.adjusted -Defer
    }
    Invoke-Scan 'Сохранить изменения'
    $null = Wait-ScanNode $fixed
    Wait-ExtraText 'Зафиксировано факсимиле: 1'
    $names = @{ direct='Метка.pdf'; tab='Фокус-Tab.pdf'; click='Фокус-Мышь.pdf' }
    $target = Join-Path $folder $names[$Method]
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $target
    $null = Wait-ScanNode 'Настройки сохранены в PDF' -Seconds 90
    $proof = Read-ExtraResult "probe-$Method"
    Write-ScanEvent "extra-motion-pdf-$Method" 'observed' @{ input=$movement; file=$proof; preset=$original.preset }
    Assert-MarkBox $original.preset $proof.referenceBox -Preset
    Assert-MarkBox $movement.initial $proof.referenceBox
    Assert-MarkBox $movement.adjusted $proof.box
    Assert-ExtraInputs
    if ($movement.stableSamples -lt 3 -or !$proof.singleMove -or !$movement.focus.stamp -or
        $movement.focus.target -ne 'stamp') {
        throw "Stamp input via $Method failed. Focus=$($movement.focus.target), UI=$($movement.movedBy)px, PDF delta=$($proof.deltaX)"
    }
    if ($checkStampAutoFocus -and ($movement.focus.page -or !$movement.afterFocus.stamp -or
        $movement.afterFocus.page -or $movement.afterFocus.target -ne 'stamp')) {
        throw "Stamp lost focus after Shift+Left via $Method"
    }
    if ($checkStampAutoFocus) {
        Assert-StampMotionPdf $movement $referencePdf $target $referenceDigest
    }
    if ($Method -ne 'direct') { return }
    $proof = Read-ExtraResult 'marked'
    Write-ScanEvent 'selected-moved-and-saved' 'pass' @{ movedBy=$movement.movedBy; file=$proof }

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
        $actionFailures.Add("BLOCKED $mode draft: WebView did not reload on F5")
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
    foreach ($field in @('x','y','width','height')) {
        if ($recovered.box.$field -ne $proof.box.$field) { throw "Recovered stamp changed $field" }
    }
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
    $original = $null
    foreach ($scenario in @('batch','marks')) {
        if ($MarksOnly -and $scenario -eq 'batch') { continue }
        try {
            if ($scenario -eq 'batch') {
                Start-ExtraBatchSession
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
    # Reopen the original preset for each probe, with distinct output PDFs.
    # Preserve the opt-in -MarksOnly diagnostics for pre-fix packages.
    if ($original -and ($checkStampAutoFocus -or $MarksOnly)) {
        $scenario = 'marks'
        foreach ($focusMethod in @('tab','click')) {
            try {
                Test-ScanSession $mode -Restart -Run { Test-ExtraMark $focusMethod }
                $post = Read-ExtraResult 'templates'
                if ($post.attachment -ne $original.attachment -or
                    ($mode -eq 'viewer' -and ($post.digest -ne $original.digest -or $post.history -ne $original.history))) {
                    throw 'Scanner template or viewer database changed after the focus probe'
                }
                Assert-ExtraInputs
                Write-ScanEvent "extra-closed-$focusMethod" 'pass' $post
            } catch {
                $reason = $_.Exception.Message
                $status = if ($reason -match 'BLOCKED') { 'blocked' } else { 'error' }
                Write-ScanEvent "extra-closed-$focusMethod" $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
                $errorsByMode += "$mode $focusMethod $reason"
            }
        }
    }
}

# The Windows dialog is a separate capability on hosted images. A blocked
# dialog must not abort the draft checks or the other role's batch recovery.
$scenario = 'print'
foreach ($mode in @('editor','viewer')) {
    if ($MarksOnly) { continue }
    try {
        Test-ScanSession $mode -Run {
            try {
                Test-ExtraPrintCancel
            } catch {
                $reason = $_.Exception.Message
                $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
                Write-ScanEvent 'print-dialog' $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
                $actionFailures.Add("$mode print: $reason")
            }
        }
        Assert-ExtraInputs
    } catch {
        $reason = $_.Exception.Message
        $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
        Write-ScanEvent 'print-session' $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
        $actionFailures.Add("$mode print session: $reason")
    }
}
# Leave the second PNG and its native confirmation until after the other
# diagnostics. An unrecognised prompt must never be dismissed speculatively.
if ($checkStampAutoFocus) {
    $mode = 'viewer'
    $scenario = 'marks-png'
    try {
        Test-ScanSession $mode -Run { Test-ViewerPngFocus }
        Assert-ExtraInputs
        Write-ScanEvent 'extra-closed-marks-png'
    } catch {
        $reason = $_.Exception.Message
        $status = if ($reason -match 'BLOCKED') { 'blocked' } else { 'error' }
        Write-ScanEvent 'extra-session-marks-png' $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
        $actionFailures.Add("viewer marks-png $reason")
    }
    $scenario = 'marks-png-motion'
    foreach ($mode in @('editor','viewer')) {
        try {
            Test-ScanSession $mode -Run { Test-PngMotion -Reference }
            Assert-ExtraInputs
            Test-ScanSession $mode -Restart -Run { Test-PngMotion }
            Assert-ExtraInputs
            Write-ScanEvent 'extra-closed-marks-png-motion'
        } catch {
            $reason = $_.Exception.Message
            $status = if ($reason -match 'BLOCKED') { 'blocked' } else { 'error' }
            Write-ScanEvent 'extra-session-marks-png-motion' $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
            $actionFailures.Add("$mode marks-png-motion $reason")
        }
    }
}
$errorsByMode += @($actionFailures)
