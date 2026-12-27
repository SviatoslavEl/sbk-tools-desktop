# Windows PowerShell 5.1. Invoke as a separate step, after upgrade_probe.ps1 has closed the app.
# All writable state belongs to this job's disposable StaffInput workspace and profile.
param([switch]$ExtendedOnly)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') {
    throw 'Only run against a packaged candidate in a GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$copy = Join-Path $base 'StaffInput'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$fixtureTool = Join-Path $PSScriptRoot 'upgrade_staff_copy.py'
if ((Test-Path -LiteralPath $copy) -or !(Test-Path -LiteralPath $program -PathType Leaf)) {
    throw 'A fresh personnel test directory and the installed candidate are required'
}
if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'BLOCKED staff input: Windows PowerShell -STA is required for clipboard operations'
}
$wait = [Diagnostics.Stopwatch]::StartNew()
do {
    $prior = @(Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)
    if (!$prior.Count) { break }
    Start-Sleep -Milliseconds 250
} while ($wait.ElapsedMilliseconds -lt 6000)
if ($prior.Count) {
    throw "BLOCKED staff input: previous candidate still running, pid=$($prior.Id -join ',')"
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StaffInput {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint process);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point pt);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint type);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    public static bool Active(IntPtr handle,uint child) {
        uint pid;
        return GetForegroundWindow()==handle && GetWindowThreadProcessId(handle,out pid)!=0 && pid==child;
    }
    static void Check(IntPtr handle,uint child,Point p) {
        if(!Active(handle,child) || GetAncestor(WindowFromPoint(p),2)!=handle)
            throw new InvalidOperationException("Pointer would leave the test window");
    }
    public static void Drag(IntPtr handle,uint child,int x,int y) {
        Point dest=new Point{ x=x, y=y };
        bool down=false;
        try {
            for(int i=0;i<=40;i+=5) {
                dest.x=x+i;
                Check(handle,child,dest);
                Point current;
                if(!SetCursorPos(dest.x,dest.y) || !GetCursorPos(out current) || current.x!=dest.x || current.y!=dest.y)
                    throw new InvalidOperationException("Cursor position mismatch");
                Check(handle,child,current);
                if(i==0) { mouse_event(2,0,0,0,UIntPtr.Zero); down=true; }
                System.Threading.Thread.Sleep(60);
            }
            Check(handle,child,dest);
        } finally {
            if(down) mouse_event(4,0,0,0,UIntPtr.Zero);
        }
    }
}
'@
function Test-StaffInputData([string]$Stage) {
    $checker = @'
import runpy, os, sys, sqlite3
from pathlib import Path
from contextlib import closing
f=runpy.run_path(sys.argv[1])
stage=sys.argv[2]
assert sys.platform=='win32' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted'
root=Path(os.environ['RUNNER_TEMP']).resolve(strict=True)/'qa-upgrade'
work=root/'StaffInput'
src=root/'ProductData'/'staff'
dst=work/'ProductData'/'staff'
assert Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve()==dst.parent
assert Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve()==work/'BrowserProfile'
assert all((p/key).resolve()==p/key for p in (src,dst) for key in (f['DB'],f['ATTACHMENT']))
with closing(f['read_db'](src)) as initial:
    person,changes=f['check_source'](src,initial)
    if stage=='prepare':
        assert not work.exists()
        dst.mkdir(parents=True,exist_ok=False)
        (dst/f['ATTACHMENT']).parent.mkdir()
        (dst/f['ATTACHMENT']).write_bytes(f['PROOF'])
        with closing(sqlite3.connect(dst/f['DB'])) as writable:
            initial.backup(writable)
    with closing(f['read_db'](dst)) as isolated:
        assert isolated.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
        assert f['records'](isolated)==f['records'](initial)
        assert f['history'](isolated,f['CARD'])==changes
        assert (dst/f['ATTACHMENT']).read_bytes()==f['PROOF']
        assert list((dst/'attachments').rglob('*.*'))==[dst/f['ATTACHMENT']]
        assert not any(p.is_file() for p in (dst.parent/'attachment-staging'/'staff').rglob('*'))
print('PASS staff input',stage,'one synthetic record, history, file, staging and database integrity')
'@
    python -I -c $checker $fixtureTool $Stage
    if ($LASTEXITCODE -ne 0) { throw "Data check failed at $Stage" }
}
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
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

$open = 'Редактировать сотрудника Учебная карточка обновления'
$view = 'Открыть сотрудника Учебная карточка обновления'
$close = 'Закрыть карточку сотрудника'
$discard = 'Закрыть без сохранения'
$question = 'Закрыть окно «Закрыть без сохранения?»'
$checkbox = [Windows.Automation.ControlType]::CheckBox
$grip = 'Ширина столбца «ФИО»'
$keys = @{SelectAll='^a';Paste='^v';Digits='96512';Search='^k';Tab='{TAB}';BackTab='+{TAB}';Enter='{ENTER}';Space=' ';Esc='{ESC}';Erase='{BACKSPACE}';Right='{RIGHT}';ShiftRight='+{RIGHT}';Left='{LEFT}'}

function Assert-StaffInputWindow {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or ![StaffInput]::Active($handle,$app.Id)) {
        throw 'BLOCKED staff input: the isolated application no longer owns the foreground'
    }
}
function Assert-StaffFocus([string]$Label, $Kind = $null) {
    $node = Get-StaffTestNode $Label $Kind
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!$node.Current.HasKeyboardFocus -and $clock.ElapsedMilliseconds -lt 1500) {
        Start-Sleep -Milliseconds 80
    }
    if (!$node.Current.HasKeyboardFocus -or !$node.Current.IsEnabled) {
        throw "Expected keyboard focus on $Label"
    }
    Assert-StaffInputWindow
}
function Focus-StaffInput([string]$Label, $Kind = $null) {
    $node = Get-StaffTestNode $Label $Kind
    Assert-StaffInputWindow
    $node.SetFocus()
    Start-Sleep -Milliseconds 180
    Assert-StaffFocus $Label $Kind
}
function Send-StaffInput([string]$Label, [string]$Key, $Kind = $null) {
    if (!$keys.ContainsKey($Key)) { throw 'Unexpected key' }
    Assert-StaffFocus $Label $Kind
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 250
}
function Assert-StaffField([string]$Label, [string]$Expected) {
    if ((Get-StaffTestValue $Label).Current.Value -cne $Expected) {
        throw "Unexpected value of $Label"
    }
}
function Test-StaffCardInput {
    Focus-StaffInput $open $button
    Send-StaffInput $open Enter $button
    Assert-StaffField 'Грейд' 'Контроль 2'
    Focus-StaffInput 'Грейд' $edit
    Send-StaffInput 'Грейд' Tab $edit
    Send-StaffInput 'Основная специализация' BackTab $edit
    Send-StaffInput 'Грейд' SelectAll $edit
    Send-StaffInput 'Грейд' Digits $edit
    Assert-StaffField 'Грейд' $keys.Digits
    Write-Host 'PASS staff input editor Enter opened seeded card, Tab and Shift+Tab between two fields, typed replacement'
    $value = 'Ведущий «Контроль» № 551, отдел 3 / ' + ('СБК проверка ' * 35) + 'конец'
    $old = [Windows.Forms.Clipboard]::GetDataObject()
    try {
        Send-StaffInput 'Грейд' SelectAll $edit
        [Windows.Forms.Clipboard]::SetText($value)
        Send-StaffInput 'Грейд' Paste $edit
        Assert-StaffField 'Грейд' $value
    } finally {
        if ([Windows.Forms.Clipboard]::GetText() -ceq $value) {
            if ($old) { [Windows.Forms.Clipboard]::SetDataObject($old,$true) }
            else { [Windows.Forms.Clipboard]::Clear() }
        }
    }
    Write-Host "PASS staff input editor paste preserved Cyrillic, spaces, quotes and $($value.Length) characters"
    Send-StaffInput 'Грейд' Esc $edit
    $null = Get-StaffTestNode $question $button
    Focus-StaffInput $discard $button
    Send-StaffInput $discard Tab $button
    Send-StaffInput $question BackTab $button
    Send-StaffInput $discard Esc $button
    Get-StaffTestNode $question $button -Gone
    Assert-StaffFocus 'Грейд' $edit
    Assert-StaffField 'Грейд' $value
    Write-Host 'PASS staff input editor dirty Esc confirmation, focus trapped both directions, Esc kept draft and restored field focus'
    Send-StaffInput 'Грейд' Esc $edit
    $null = Get-StaffTestNode $question $button
    Focus-StaffInput $discard $button
    Send-StaffInput $discard Enter $button
    Get-StaffTestNode $close $button -Gone
    Invoke-StaffTestNode $open $button
    Assert-StaffField 'Грейд' 'Контроль 2'
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Write-Host 'PASS staff input editor repeat Esc and explicit Enter discard restored original grade on reopen'
}
function Test-StaffRosterKeys([string]$Mode) {
    $row = if ($Mode -eq 'viewer') { $view } else { $open }
    $check = 'Выбрать сотрудника Учебная карточка обновления'
    $search = 'Поиск'
    Focus-StaffInput $search $edit
    Send-StaffInput $search Digits $edit
    Assert-StaffField $search $keys.Digits
    $null = Get-StaffTestNode 'Ничего не найдено'
    Get-StaffTestNode $row $button -Gone
    Send-StaffInput $search SelectAll $edit
    Send-StaffInput $search Erase $edit
    Assert-StaffField $search ''
    $null = Get-StaffTestNode $row $button
    Write-Host "PASS staff input $Mode search typed no results and Backspace restored seeded record"
    Focus-StaffInput $check $checkbox
    foreach ($selected in @(1,0)) {
        Send-StaffInput $check Space $checkbox
        $null = Get-StaffTestNode "Экспорт ($selected)" $button
        $node = Get-StaffTestNode $check $checkbox
        $toggle = $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if ([int]$toggle.Current.ToggleState -ne $selected) { throw 'Selection state and counter differ' }
    }
    Write-Host "PASS staff input $Mode Space select and deselect, checkbox and both export counts"
    Send-StaffInput $check Search $checkbox
    Send-StaffInput 'Что найти?' Esc $edit
    Get-StaffTestNode 'Закрыть окно «Поиск по рабочей папке»' $button -Gone
    Assert-StaffFocus $check $checkbox
    Write-Host "PASS staff input $Mode Ctrl+K autofocus and Esc returned focus to staff checkbox"
}
function Test-StaffPickerInput([string]$Mode) {
    $pick = 'Подбор под закупку'
    $title = 'Название закупки'
    $skills = 'Навыки, специализация и требования'
    $reset = 'Сбросить всё'
    Focus-StaffInput $pick $button
    Send-StaffInput $pick Enter $button
    Focus-StaffInput $title $edit
    Send-StaffInput $title Digits $edit
    Send-StaffInput $title Tab $edit
    Send-StaffInput $skills Digits $edit
    Send-StaffInput $skills Tab $edit
    Assert-StaffField $title $keys.Digits
    Assert-StaffField $skills $keys.Digits
    Send-StaffInput $reset Enter $button
    Assert-StaffField $title ''
    Assert-StaffField $skills ''
    Write-Host "PASS staff input $Mode keyboard picker, two typed fields, Tab and reset by Enter"
    Send-StaffInput $reset Esc $button
    Get-StaffTestNode 'Закрыть окно «Подбор кадров под закупку»' $button -Gone
    Assert-StaffFocus $pick $button
    Write-Host "PASS staff input $Mode Esc closed picker and restored the opener focus"
}
function Get-StaffExtent {
    $left = (Get-StaffTestNode 'Выбрать все найденные кадровые карточки' $checkbox).Current.BoundingRectangle
    $right = (Get-StaffTestNode $grip).Current.BoundingRectangle
    if ($left.IsEmpty -or $right.IsEmpty -or $left.Width -le 0 -or $right.Width -le 0 -or $right.X -le $left.X) {
        throw 'BLOCKED staff input: header rectangle unavailable'
    }
    return [Math]::Round($right.X + $right.Width / 2 - $left.X - $left.Width / 2)
}
function Assert-StaffExtent([double]$Expected) {
    $actual = Get-StaffExtent
    if ([Math]::Abs($actual - $Expected) -gt 2) { throw "Column boundary $actual expected $Expected pixels" }
}
function Test-StaffResizeMouse {
    Get-StaffTestNode 'Сбросить ширину' $button -Gone
    Focus-StaffInput $grip
    $script:initialSize = Get-StaffExtent
    $node = Get-StaffTestNode $grip
    $rect = $node.Current.BoundingRectangle
    $x = [int]($rect.X + $rect.Width / 2)
    $y = [int]($rect.Y + $rect.Height / 2)
    if ($node.Current.IsOffscreen -or !$rect.Contains([double]$x,[double]$y)) {
        throw 'BLOCKED staff input: column separator not visible'
    }
    Assert-StaffFocus $grip
    [StaffInput]::Drag($handle,$app.Id,$x,$y)
    $null = Get-StaffTestNode 'Сбросить ширину' $button
    Start-Sleep -Milliseconds 320
    Assert-StaffExtent ($script:initialSize + 40)
    $script:draggedSize = Get-StaffExtent
    Write-Host "PASS staff input mouse drag column boundary $script:initialSize to $script:draggedSize px"
}
function Test-StaffResizeKeys {
    Focus-StaffInput $grip
    if ($script:draggedSize) {
        $null = Get-StaffTestNode 'Сбросить ширину' $button
        Assert-StaffExtent $script:draggedSize
        Write-Host "PASS staff input column boundary retained $script:draggedSize px across application restart"
    }
    $before = Get-StaffExtent
    $scale = [StaffInput]::GetDpiForWindow($handle) / 96.0
    if ($scale -le 0) { throw 'No test window DPI' }
    Send-StaffInput $grip Right
    Assert-StaffExtent ($before + 8*$scale)
    Send-StaffInput $grip ShiftRight
    Assert-StaffExtent ($before + 40*$scale)
    Send-StaffInput $grip Left
    Assert-StaffExtent ($before + 32*$scale)
    Send-StaffInput $grip Enter
    Get-StaffTestNode 'Сбросить ширину' $button -Gone
    if ($script:initialSize) { Assert-StaffExtent $script:initialSize }
    Write-Host "PASS staff input column keyboard steps +8 +32 -8 and Enter reset, scale=$scale"
}
function Assert-StaffStaging([string]$ExpectedHash = '') {
    $path = Join-Path $env:SBK_TOOLS_WORKSPACE 'attachment-staging\staff'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        $files = @()
        if (Test-Path -LiteralPath $path) {
            $files = @(Get-ChildItem -LiteralPath $path -File -Recurse)
        }
        if (!$ExpectedHash -and !$files.Count) { return }
        if ($ExpectedHash -and $files.Count -eq 1 -and $files[0].Extension -eq '.png') {
            if ((Get-FileHash -LiteralPath $files[0].FullName -Algorithm SHA256).Hash -cne $ExpectedHash) {
                throw 'Staged personnel attachment does not match chosen file'
            }
            return
        }
        Start-Sleep -Milliseconds 180
    } while ($watch.ElapsedMilliseconds -lt 6000)
    throw "Unexpected staging contents: $($files.Count) file(s)"
}
function Test-StaffAttachment {
    $dir = $copy
    $name = 'Проба 01.png'
    while ($dir.Length -lt 208) { $dir = Join-Path $dir 'Проверка пути 01' }
    $file = Join-Path $dir $name
    if ($file.Length -gt 245 -or !$file.StartsWith($copy + '\',[StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unexpected attachment path'
    }
    $null = [IO.Directory]::CreateDirectory($dir)
    $bytes = [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
    [IO.File]::WriteAllBytes($file,$bytes)
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    $caption = 'Выберите подтверждающий документ'
    $doc = 'Контрольный документ'
    Invoke-StaffTestNode 'Сертификаты'
    Invoke-StaffTestNode $doc $button
    Invoke-StaffTestNode 'Заменить файл' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $caption -Action Cancel
    Start-Sleep -Milliseconds 400
    Assert-StaffStaging
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode 'qa-proof.txt'
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Get-StaffTestNode $discard $button -Gone
    Write-Host 'PASS staff input cancel attachment dialog, original filename, no staging, clean close'
    Invoke-StaffTestNode $doc $button
    Invoke-StaffTestNode 'Заменить файл' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $caption -Action Open -Path $file
    Assert-StaffStaging $hash
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode $name
    Get-StaffTestNode 'qa-proof.txt' -Gone
    Write-Host "PASS staff input replacement PNG path length=$($file.Length), Cyrillic spaces, filename, staged SHA256 matched"
    Invoke-StaffTestNode $close $button
    Invoke-StaffTestNode $discard $button
    Get-StaffTestNode $close $button -Gone
    Assert-StaffStaging
    Invoke-StaffTestNode $doc $button
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode 'qa-proof.txt'
    Get-StaffTestNode $name -Gone
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Write-Host 'PASS staff input discarded replacement, empty staging, original attachment on reopen'
}
function Find-StaffNamedButton([string]$Label) {
    $filter = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button))
    if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Child process is gone' }
    return $window.FindFirst($scope, $filter)
}
function Clear-StaffDraft {
    if (Find-StaffNamedButton $close) {
        Invoke-StaffTestNode $close $button
        Start-Sleep -Milliseconds 350
    }
    if (Find-StaffNamedButton $discard) {
        $null = Get-StaffTestNode $question $button
        Invoke-StaffTestNode $discard $button
        Get-StaffTestNode $discard $button -Gone
    }
    Get-StaffTestNode $close $button -Gone
}
function Test-StaffRejectedAttachment([switch]$Empty) {
    $name = if ($Empty) { 'Пустой.png' } else { 'Проверка типа.txt' }
    $path = Join-Path $copy $name
    if ($Empty) { [IO.File]::WriteAllBytes($path,[byte[]]@()) }
    else { [IO.File]::WriteAllText($path,'Synthetic text only') }
    Invoke-StaffTestNode 'Сертификаты'
    Invoke-StaffTestNode 'Контрольный документ' $button
    Invoke-StaffTestNode 'Заменить файл' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Выберите подтверждающий документ' -Action Open -Path $path
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $textFilter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text)
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost child process' }
        $labels = $window.FindAll($scope,$textFilter) | ForEach-Object { $_.Current.Name }
        $message = $labels -join ' '
        if ($message.Contains('Не удалось прикрепить файл') -or $message.Contains($name)) { break }
        Start-Sleep -Milliseconds 160
    } while ($watch.ElapsedMilliseconds -lt 6000)
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode 'Все сохранённые файлы'
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$name)
    if ($window.FindFirst($scope,$filter)) {
        $stage = Join-Path $env:SBK_TOOLS_WORKSPACE 'attachment-staging\staff'
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        $matchesFile = @(Get-ChildItem -LiteralPath $stage -File -Recurse | Where-Object {
            (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash -ceq $hash
        })
        if ($matchesFile.Count -eq 1) {
            throw "FAIL staff input file outside picker restrictions accepted into draft: $name, matching staged SHA256"
        }
        throw "Unexpected replacement filename in draft: $name"
    }
    if (!$message.Contains('Не удалось прикрепить файл') -or
        ($Empty -and !$message.Contains('Размер вложения должен быть больше нуля'))) {
        throw "No explicit error for rejected $name"
    }
    $null = Get-StaffTestNode 'qa-proof.txt'
    Assert-StaffStaging
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $discard $button -Gone
    Get-StaffTestNode $close $button -Gone
    Write-Host "PASS staff input rejected $name with warning, previous file retained and no staged content"
}
function Use-StaffInputMode([string]$Mode) {
    Invoke-StaffTestNode 'Настройки'
    if ($Mode -eq 'viewer') {
        Invoke-StaffTestNode 'Перейти в режим просмотра'
        $null = Get-StaffTestNode 'Войти в режим редактирования'
        $row = $view
    } else {
        Invoke-StaffTestNode 'Войти в режим редактирования'
        $null = Get-StaffTestNode 'Перейти в режим просмотра'
        $row = $open
    }
    Invoke-StaffTestNode 'Кадры'
    $null = Get-StaffTestNode $row $button
}
function Start-StaffInputTest([string]$Scenario) {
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
        $null = Get-StaffTestNode $open $button
        Start-Sleep -Milliseconds 350
        Write-Host "Staff input scenario=$Scenario pid=$($app.Id) verified revision=$env:CANDIDATE_COMMIT"
        switch ($Scenario) {
            'Mouse' { Test-StaffResizeMouse }
            'Restart' { Test-StaffResizeKeys }
            'Card' { Test-StaffCardInput }
            'Attachment' { Test-StaffAttachment }
            'Empty' { Test-StaffRejectedAttachment -Empty }
            'Type' { Test-StaffRejectedAttachment }
            'List' { Test-StaffRosterKeys 'editor' }
            'ViewerList' {
                Use-StaffInputMode 'viewer'
                try { Test-StaffRosterKeys 'viewer' }
                finally { Use-StaffInputMode 'editor' }
            }
            'ContrastEditor' { Test-StaffContrast 'editor' }
            'ContrastViewer' { Test-StaffContrast 'viewer' }
            'Recovery' { Test-StaffRecovery }
            'RecoveryRestart' { Test-StaffRecoveryRestart }
            'Upload' { Test-StaffUpload }
            'UploadRestart' { Test-StaffUploadRestart }
            'UploadDate' { Test-StaffClearExpiry }
            'UploadDateRestart' { Test-StaffClearExpiryRestart }
            'Picker' {
                Test-StaffPickerInput 'editor'
                Use-StaffInputMode 'viewer'
                Test-StaffPickerInput 'viewer'
                Use-StaffInputMode 'editor'
            }
            default { throw 'Unexpected scenario' }
        }
    } catch {
        $issue = "$Scenario at $($_.ScriptStackTrace): $($_.Exception.Message)"
        Write-Warning $issue
        $failures.Add($issue)
        if ($Scenario -in @('Card','Attachment','Empty','Type','ContrastEditor','Recovery','RecoveryRestart','Upload','UploadRestart','UploadDate','UploadDateRestart') -and
            !$app.HasExited -and $window -and
            $window.Current.IsEnabled -and $window.Current.ProcessId -eq $app.Id) {
            if ($Scenario -eq 'Recovery' -and (Find-StaffNamedButton 'Закрыть окно «Связь и диагностика»')) {
                Hide-StaffDiagnostics
            }
            Clear-StaffDraft
        }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
            !$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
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
    Test-StaffInputData 'prepare'
    $failures = [Collections.Generic.List[string]]::new()
    . (Join-Path $PSScriptRoot 'upgrade_staff_recovery.ps1')
    $scenarios = @('ContrastEditor','ContrastViewer')
    if (!$ExtendedOnly) {
        $scenarios = @('Mouse','Restart','Card','List','ViewerList','Picker','Attachment','Empty','Type') + $scenarios
    }
    foreach ($scenario in $scenarios) {
        Start-StaffInputTest $scenario
        Test-StaffInputData $scenario
    }
    Start-StaffRecoveryPair 'Upload'
    Start-StaffRecoveryPair 'Recovery'
    if ($failures.Count) { throw ($failures -join ' | ') }
    Write-Host "PASS staff input requested scenarios and data checks extendedOnly=$ExtendedOnly revision=$env:CANDIDATE_COMMIT"
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
}
