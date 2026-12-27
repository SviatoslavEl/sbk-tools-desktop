# Windows PowerShell 5.1. Only a separate, disposable GitHub runner profile.
# The original build is a negative control. A missed or ignored Cancel is an error in either phase.
param([ValidateSet('original','update')][string]$Phase = 'update')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run on an isolated GitHub-hosted Windows job'
}
$revision = if ($Phase -eq 'original') { 'def16fda08e106cb408a303143c24073f9540c98' } else { $env:CANDIDATE_COMMIT }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$copy = Join-Path $base "StaffConfirm-$Phase"
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$fixtureTool = Join-Path $PSScriptRoot 'upgrade_staff_copy.py'
if (!$revision -or $revision -notmatch '^[0-9a-f]{40}$' -or (Test-Path -LiteralPath $copy) -or
    !(Test-Path -LiteralPath $program -PathType Leaf)) {
    throw 'Expected a fresh staff confirmation test folder and a packaged build'
}

# -I, read-only source, SQLite backup, and the same synthetic employee and proof in both phases.
function Test-StaffConfirmData([ValidateSet('prepare','verify')][string]$Stage) {
    $fixture = @'
import hashlib, os, runpy, sqlite3, sys
from contextlib import closing
from pathlib import Path
assert sys.platform == 'win32' and __debug__ and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
tool, phase, stage = sys.argv[1:]
assert phase in ('original','update') and stage in ('prepare','verify')
f = runpy.run_path(tool)
root = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade'
work = root / ('StaffConfirm-' + phase)
src, dst = root / 'ProductData' / 'staff', work / 'ProductData' / 'staff'
assert Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve() == dst.parent
assert Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve() == work / 'BrowserProfile'
assert all((p / key).resolve() == p / key for p in (src, dst) for key in (f['DB'], f['ATTACHMENT']))
assert (src / f['ATTACHMENT']).read_bytes() == f['PROOF']
with closing(f['read_db'](src)) as initial:
    rows = f['records'](initial)
    assert set(rows) == {f['CARD']}
    title, item, archived = rows[f['CARD']]
    assert title == item['fullName'] == f['TITLE'] and not archived
    assert item['grade'] == '\u041a\u043e\u043d\u0442\u0440\u043e\u043b\u044c ' + ('1' if phase == 'original' else '2')
    assert len(item['documents']) == 1
    doc = item['documents'][0]
    assert doc['id'] == 'qa-proof' and doc['seriesNumber'] == '001'
    assert doc['sha256'] == hashlib.sha256(f['PROOF']).hexdigest()
    changes = f['history'](initial, f['CARD'])
    if stage == 'prepare':
        assert not work.exists()
        dst.mkdir(parents=True, exist_ok=False)
        (dst / f['ATTACHMENT']).parent.mkdir()
        (dst / f['ATTACHMENT']).write_bytes(f['PROOF'])
        with closing(sqlite3.connect(dst / f['DB'])) as writable:
            initial.backup(writable)
    with closing(f['read_db'](dst)) as isolated:
        assert isolated.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
        assert f['records'](isolated) == rows
        assert f['history'](isolated, f['CARD']) == changes
        assert (dst / f['ATTACHMENT']).read_bytes() == f['PROOF']
print('PASS staff confirm',phase,stage,'one exact payload, matching history, proof bytes and SQLite integrity')
'@
    python -I -c $fixture $fixtureTool $Phase $Stage
    if ($LASTEXITCODE -ne 0) { throw "Synthetic confirmation fixture failed: $Stage" }
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
if (!('StaffConfirmOwner' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class StaffConfirmOwner {
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,int relation);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window,out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder name,int size);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder name,int size);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr control);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr control);
    delegate bool ChildProc(IntPtr window,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,ChildProc visit,IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr count,StringBuilder text,uint flags,uint timeout,out IntPtr result);

    // Directly inspect only visible text/buttons in the already identified modal.
    // UIA can expose the title bar and omit standard controls below it on hosted Windows.
    public sealed class Control {
        public IntPtr Handle;
        public string Role,Name;
        public int Id;
    }
    public static Control[] Inspect(IntPtr owner,int child,string title,IntPtr popup) {
        if(popup==IntPtr.Zero || Find(owner,child,title)!=popup)
            throw new InvalidOperationException("Lost confirmation window before inspection");
        var controls = new System.Collections.Generic.List<Control>();
        EnumChildWindows(popup,delegate(IntPtr hwnd,IntPtr unused) {
            if(!Matches(hwnd,child) || !IsChild(popup,hwnd)) return true;
            var text = new StringBuilder(512);
            if(GetClassName(hwnd,text,text.Capacity)==0) return true;
            string role=text.ToString();
            text.Clear();
            if(role=="Static" || role=="Button") {
                IntPtr count;
                if(SendMessageTimeout(hwnd,13,new IntPtr(text.Capacity),text,2,300,out count)==IntPtr.Zero)
                    text.Clear();
            }
            controls.Add(new Control { Handle=hwnd, Role=role, Id=GetDlgCtrlID(hwnd), Name=text.ToString() });
            return controls.Count<48;
        },IntPtr.Zero);
        if(Find(owner,child,title)!=popup) throw new InvalidOperationException("Lost confirmation window during inspection");
        return controls.ToArray();
    }
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr control);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr control);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr first,IntPtr last,uint flags,uint timeout,out IntPtr result);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct TitleInfo {
        public uint Size;
        public Rect Bar;
        [MarshalAs(UnmanagedType.ByValArray,SizeConst=6)] public uint[] State;
        [MarshalAs(UnmanagedType.ByValArray,SizeConst=6)] public Rect[] Buttons;
    }
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr window,uint message,IntPtr first,ref TitleInfo info,uint flags,uint timeout,out IntPtr result);
    [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);

    // Query only this owned dialog's Close area. Accept coordinates solely when
    // the same dialog reports HTCLOSE. Do not send mouse or keyboard events.
    public static int[] ClosePoint(IntPtr owner,int child,string title,IntPtr popup) {
        if(popup==IntPtr.Zero || Find(owner,child,title)!=popup) return null;
        var info = new TitleInfo { Size=(uint)Marshal.SizeOf(typeof(TitleInfo)), State=new uint[6], Buttons=new Rect[6] };
        IntPtr result;
        if(SendMessageTimeout(popup,0x33F,IntPtr.Zero,ref info,2,500,out result)==IntPtr.Zero ||
           (info.State[5] & 0x18001)!=0) return null;
        Rect r=info.Buttons[5];
        if(r.Right<=r.Left || r.Bottom<=r.Top) return null;
        var point = new Point { X=(r.Left+r.Right)/2, Y=(r.Top+r.Bottom)/2 };
        var param = new IntPtr((point.Y<<16) | (point.X & 0xFFFF));
        if(WindowFromPoint(point)!=popup || Find(owner,child,title)!=popup ||
           SendMessageTimeout(popup,0x84,IntPtr.Zero,param,2,500,out result)==IntPtr.Zero || result.ToInt32()!=20)
            return null;
        return new int[] {point.X,point.Y};
    }
    // A TaskDialog on hosted Windows exposes CCPushButton as a UIA Pane.
    // If it has no InvokePattern, require the exact matching Win32 button
    // under CtrlNotifySink in this popup. Never use an ambiguous dialog ID.
    public static void InvokeButton(IntPtr owner,int child,string title,IntPtr popup,string label) {
        if(label!="OK" && label!="ОК" && label!="Cancel" && label!="Отмена")
            throw new InvalidOperationException("Unexpected native label");
        IntPtr match=IntPtr.Zero;
        foreach(var entry in Inspect(owner,child,title,popup)) {
            if(entry.Role!="Button" || entry.Id!=0 || entry.Name!=label) continue;
            var parent=GetParent(entry.Handle);
            var name=new StringBuilder(128);
            if(!Matches(parent,child) || !IsChild(popup,parent) || GetClassName(parent,name,name.Capacity)==0 ||
               name.ToString()!="CtrlNotifySink") continue;
            if(match!=IntPtr.Zero) throw new InvalidOperationException("Ambiguous native button");
            match=entry.Handle;
        }
        IntPtr result;
        if(!Matches(match,child) || !IsChild(popup,match) || !IsWindowEnabled(match) ||
           Find(owner,child,title)!=popup || SendMessageTimeout(match,0xF5,IntPtr.Zero,IntPtr.Zero,2,2000,out result)==IntPtr.Zero)
            throw new InvalidOperationException("Native confirmation command not available");
    }
    static bool Matches(IntPtr window,int child) {
        int pid;
        return window!=IntPtr.Zero && GetWindowThreadProcessId(window,out pid)!=0 && pid==child && IsWindowVisible(window);
    }
    public static IntPtr Find(IntPtr owner,int child,string title) {
        if(!Matches(owner,child)) throw new InvalidOperationException("Lost test window");
        IntPtr dialog = GetWindow(owner,6); // GW_ENABLEDPOPUP
        if(dialog==owner || dialog==IntPtr.Zero || !IsWindowVisible(dialog)) return IntPtr.Zero;
        if(!Matches(dialog,child) || GetWindow(dialog,4)!=owner)
            throw new InvalidOperationException("BLOCKED: unexpected owner of confirmation");
        var name = new StringBuilder(512);
        if(GetClassName(dialog,name,name.Capacity)==0 || name.ToString()!="#32770")
            throw new InvalidOperationException("BLOCKED: unexpected confirmation class");
        name.Clear();
        if(GetWindowText(dialog,name,name.Capacity)==0 || name.ToString()!=title)
            throw new InvalidOperationException("BLOCKED: unexpected confirmation title");
        return dialog;
    }
}
'@
}
$document = 'Контрольный документ'
$remove = "Удалить документ $document"
$empty = 'Документов пока нет.'
$close = 'Закрыть карточку сотрудника'
$discard = 'Закрыть без сохранения'
$caption = 'СБК Инструменты'
$allowed = @('О программе','Техническая справка о сборке','Кадры','Сертификаты',
    $document,$remove,$close,$discard,'Все файлы')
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
    if ($Label -notin $allowed) { throw "Forbidden staff confirmation test action: $Label" }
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

function Find-StaffConfirmNode([string]$Label) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost child process' }
    return $window.FindFirst($scope, $filter)
}
function Assert-StaffConfirmDocument {
    $null = Get-StaffTestNode 'Сертификаты, удостоверения и допуски'
    if ((Get-StaffTestValue 'Название').Current.Value -cne $document -or
        (Get-StaffTestValue 'Серия / номер').Current.Value -cne '001' -or
        (Get-StaffTestValue 'Кем выдан').Current.Value -cne 'Демо') {
        throw 'Wrong employee certificate'
    }
    $null = Get-StaffTestNode 'Заменить файл' $button
    $null = Get-StaffTestNode $remove $button
    Get-StaffTestNode $empty -Gone
}
function Test-StaffConfirmRemoved {
    return ((Find-StaffConfirmNode $empty) -and !(Find-StaffConfirmNode $remove) -and !(Find-StaffConfirmNode 'Заменить файл'))
}
function Close-StaffConfirmCard {
    Invoke-StaffTestNode $close $button
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (Find-StaffConfirmNode $discard) {
            $null = Get-StaffTestNode 'Закрыть без сохранения?'
            Invoke-StaffTestNode $discard $button
            Get-StaffTestNode $discard $button -Gone
            Get-StaffTestNode $close $button -Gone
            return $true
        }
        if (!(Find-StaffConfirmNode $close)) { return $false }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw 'Failed to close unsaved staff card'
}
function Find-StaffConfirmClose($NativeDialog) {
    $titles = @($NativeDialog.FindAll($scope, [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::TitleBar)))
    if ($titles.Count -eq 1 -and $titles[0].Current.ProcessId -eq $app.Id) {
        $buttons = @($titles[0].FindAll($scope,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$button)) | Where-Object {
            $_.Current.ProcessId -eq $app.Id -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
            ($_.Current.AutomationId -eq 'Close' -or $_.Current.Name -in @('Close','Закрыть'))
        })
        if ($buttons.Count -eq 1) { return $buttons[0] }
        if ($buttons.Count -gt 1) { return $null }
    }
    # In some builds the task dialog exposes only its client area as descendants.
    # Require a matching hit-test on its own title bar and an actual UIA Close.
    $position = [StaffConfirmOwner]::ClosePoint($handle,$app.Id,$caption,$popup)
    if (!$position) { return $null }
    $point = [Windows.Point]::new($position[0],$position[1])
    $entry = [Windows.Automation.AutomationElement]::FromPoint($point)
    if ($entry.Current.ProcessId -eq $app.Id -and $entry.Current.ControlType -eq $button -and
        $entry.Current.IsEnabled -and !$entry.Current.IsOffscreen -and $entry.Current.BoundingRectangle.Contains($point) -and
        ($entry.Current.AutomationId -eq 'Close' -or $entry.Current.Name -in @('Close','Закрыть')) -and
        [StaffConfirmOwner]::Find($handle,$app.Id,$caption) -eq $popup) { return $entry }
}
function Write-StaffConfirmControls($Nodes,$Controls) {
    if ($app.HasExited -or [StaffConfirmOwner]::Find($handle,$app.Id,$caption) -ne $popup) {
        throw 'BLOCKED: lost confirmation before diagnostics'
    }
    foreach ($item in ($Nodes | Select-Object -First 48)) {
        $info = $item.Current
        if ($info.ProcessId -ne $app.Id) { continue }
        $label = ($info.Name -replace '\s+',' ').Trim()
        Write-Host "Staff confirm UIA role=$($info.ControlType.ProgrammaticName) id=[$($info.AutomationId)] class=[$($info.ClassName)] enabled=$($info.IsEnabled) offscreen=$($info.IsOffscreen) name=[$label]"
    }
    foreach ($control in $Controls) {
        $label = ($control.Name -replace '\s+',' ').Trim()
        Write-Host "Staff confirm HWND role=$($control.Role) id=[$($control.Id)] name=[$label]"
    }
}
function Find-StaffConfirmCommand($Nodes,$Controls,[int]$Id,[string[]]$Names) {
    # Never match by ID alone. The caption Close control may also have an ID of 2.
    $result = @($Nodes | Where-Object {
        $_.Current.ProcessId -eq $app.Id -and
        ($_.Current.ControlType -eq $button -or
            ($_.Current.ControlType -eq [Windows.Automation.ControlType]::Pane -and
             $_.Current.ClassName -ceq 'CCPushButton' -and $_.Current.AutomationId -ceq "CommandButton_$Id")) -and
        $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
        (([string]$_.Current.Name).Replace('&','').Trim() -in $Names)
    })
    if ($result.Count -gt 0) { return $result }
    $nativeControls = @($Controls | Where-Object {
        $_.Role -eq 'Button' -and $_.Id -eq $Id -and ($_.Name.Replace('&','').Trim() -in $Names)
    })
    if ($nativeControls.Count -eq 1) {
        $entry = [Windows.Automation.AutomationElement]::FromHandle($nativeControls[0].Handle)
        if ($entry.Current.ProcessId -eq $app.Id -and $entry.Current.ControlType -eq $button -and
            $entry.Current.IsEnabled -and !$entry.Current.IsOffscreen -and
            (([string]$entry.Current.Name).Replace('&','').Trim() -in $Names)) { return $entry }
    }
}
function Invoke-StaffConfirmDialog([ValidateSet('Cancel','Close','OK')][string]$Decision) {
    Assert-StaffConfirmDocument
    if ([StaffConfirmOwner]::Find($handle,$app.Id,$caption) -ne [IntPtr]::Zero) {
        throw 'Unexpected open popup before removal'
    }
    Invoke-StaffTestNode $remove $button
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited) { throw 'Application exited during confirmation' }
        $popup = [StaffConfirmOwner]::Find($handle,$app.Id,$caption)
        if ($popup -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 90
    } while ($timer.ElapsedMilliseconds -lt 6500)
    if ($popup -eq [IntPtr]::Zero) {
        Write-Warning "FAIL staff confirm $Phase NO_DIALOG: no owned native confirmation appeared"
        if (Test-StaffConfirmRemoved) {
            Write-Warning "FAIL staff confirm $Phase UNCONFIRMED_REMOVAL: document vanished before any response"
            throw 'NO_DIALOG and UNCONFIRMED_REMOVAL'
        }
        Assert-StaffConfirmDocument
        throw 'NO_DIALOG: certificate remained present'
    }
    $expected = "Удалить запись «$document» из карточки? Файл будет удалён при очистке непривязанных вложений после сохранения."
    $timer.Restart()
    do {
        $native = [Windows.Automation.AutomationElement]::FromHandle($popup)
        if ($app.HasExited -or [StaffConfirmOwner]::Find($handle,$app.Id,$caption) -ne $popup -or
            $native.Current.ProcessId -ne $app.Id) { throw 'BLOCKED: lost native confirmation owner' }
        $nodes = $native.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
        $controls = [StaffConfirmOwner]::Inspect($handle,$app.Id,$caption,$popup)
        $lines = @($nodes | Where-Object {
            $_.Current.ProcessId -eq $app.Id -and !$_.Current.IsOffscreen -and $_.Current.ControlType -ne $button
        } | ForEach-Object { ($_.Current.Name -replace '\s+',' ').Trim() })
        $lines += @($controls | Where-Object { $_.Role -eq 'Static' } | ForEach-Object { ($_.Name -replace '\s+',' ').Trim() })
        $accept = @(Find-StaffConfirmCommand $nodes $controls 1 @('OK','ОК'))
        $cancel = @(Find-StaffConfirmCommand $nodes $controls 2 @('Cancel','Отмена'))
        if ($lines -ccontains $expected -and $accept.Count -eq 1 -and $cancel.Count -eq 1 -and
            ![Windows.Automation.Automation]::Compare($accept[0],$cancel[0])) { break }
        if ($timer.ElapsedMilliseconds -gt 5500) {
            Write-Host "Staff confirm $Phase $Decision exactMessage=$($lines -ccontains $expected) OK=$($accept.Count) Cancel=$($cancel.Count) expected=[$expected]"
            Write-StaffConfirmControls $nodes $controls
            throw 'BLOCKED: exact removal message and OK/Cancel controls required'
        }
        Start-Sleep -Milliseconds 100
    } while ($true)
    Write-Host "Staff confirm $Phase $Decision exact full message, OK id=[$($accept[0].Current.AutomationId)] name=[$($accept[0].Current.Name)], Cancel id=[$($cancel[0].Current.AutomationId)] name=[$($cancel[0].Current.Name)]"
    $skipClose = $false
    $invoke = $null
    if ($Decision -eq 'Close') {
        $command = Find-StaffConfirmClose $native
        if (!$command -or [Windows.Automation.Automation]::Compare($command,$cancel[0]) -or
            [Windows.Automation.Automation]::Compare($command,$accept[0]) -or
            !$command.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
            Write-StaffConfirmControls $nodes $controls
            Write-Warning 'BLOCKED staff confirm Close: no unique caption Close with InvokePattern. Cancelling for cleanup only.'
            $script:captionBlocked = $true
            $skipClose = $true
            $command = $cancel[0]
            $invoke = $null
        }
    } elseif ($Decision -eq 'Cancel') { $command = $cancel[0] } else { $command = $accept[0] }
    if ($app.HasExited -or [StaffConfirmOwner]::Find($handle,$app.Id,$caption) -ne $popup -or
        $command.Current.ProcessId -ne $app.Id -or !$command.Current.IsEnabled -or $command.Current.IsOffscreen) {
        throw 'BLOCKED: native command is not in this active confirmation'
    }
    if ($invoke -or $command.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
        $invoke.Invoke()
    } elseif ($command.Current.ClassName -ceq 'CCPushButton' -and
        $command.Current.AutomationId -in @('CommandButton_1','CommandButton_2')) {
        [StaffConfirmOwner]::InvokeButton($handle,$app.Id,$caption,$popup,$command.Current.Name)
    } else {
        throw 'BLOCKED: no exact confirmation action available'
    }
    $timer.Restart()
    while ([StaffConfirmOwner]::Find($handle,$app.Id,$caption) -ne [IntPtr]::Zero) {
        if ($timer.ElapsedMilliseconds -gt 5500) { throw 'Confirmation remained open after invocation' }
        Start-Sleep -Milliseconds 100
    }
    if ($skipClose) {
        Start-Sleep -Milliseconds 600
        Assert-StaffConfirmDocument
        return
    }
    Write-Host "PASS staff confirm $Phase $Decision exact owned #32770, matching certificate message, native OK/Cancel"
    if ($Decision -ne 'OK') {
        # Allow the WebView2 promise continuation and any delayed render to complete.
        Start-Sleep -Milliseconds 600
        if (Test-StaffConfirmRemoved) {
            throw "$($Decision.ToUpperInvariant())_IGNORED: certificate removed despite explicit refusal"
        }
        Assert-StaffConfirmDocument
        Write-Host "PASS staff confirm $Phase $Decision retained certificate 001, issuer and attachment"
    } else {
        $null = Get-StaffTestNode $empty
        Get-StaffTestNode $remove $button -Gone
        Get-StaffTestNode 'Название' $edit -Gone
        if (!(Test-StaffConfirmRemoved)) { throw 'OK did not remove the certificate from this draft' }
        Write-Host "PASS staff confirm $Phase OK removed certificate 001 only in draft"
    }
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
        if (!(Get-StaffTestValue 'Информация о сборке').Current.Value.Contains($revision)) {
            throw 'Unexpected installed revision'
        }
        Write-Host "PASS staff confirm $Phase installed UI revision $revision"
        Invoke-StaffTestNode 'Кадры'
        $null = Get-StaffTestNode 'Редактировать сотрудника Учебная карточка обновления' $button
        Invoke-StaffTestNode 'Сертификаты'
        $null = Get-StaffTestNode 'Есть файл · 1'
        Invoke-StaffTestNode $document $button
        try {
            Invoke-StaffConfirmDialog 'Cancel'
            Invoke-StaffConfirmDialog 'Close'
            Invoke-StaffConfirmDialog 'OK'
            if (!(Close-StaffConfirmCard)) { throw 'No unsaved changes prompt after confirmed removal' }
            $null = Get-StaffTestNode 'Есть файл · 1'
            Invoke-StaffTestNode $document $button
            Assert-StaffConfirmDocument
            Invoke-StaffTestNode 'Все файлы' $button
            $null = Get-StaffTestNode 'Все сохранённые файлы'
            $null = Get-StaffTestNode 'qa-proof.txt'
            if (Close-StaffConfirmCard) { throw 'Reopened document unexpectedly marked dirty' }
            $null = Get-StaffTestNode $document $button
            Write-Host "PASS staff confirm $Phase discarded changes and reopened certificate 001 with qa-proof.txt"
        } finally {
            if (!$app.HasExited -and $window.Current.IsEnabled -and (Find-StaffConfirmNode $close)) {
                $discarded = Close-StaffConfirmCard
                Write-Host "staff confirm $Phase cleanup, discarded draft=$discarded"
            }
        }
    } catch {
        Write-Warning "$($_.Exception.Message) $($_.ScriptStackTrace)"
        throw
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
            !$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Isolated confirmation test did not close normally'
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
    Test-StaffConfirmData 'prepare'
    try {
        Test-StaffTestApp
    } finally {
        Test-StaffConfirmData 'verify'
    }
    if ($script:captionBlocked) { throw 'BLOCKED: native caption Close not exposed. See separate Cancel, OK, discard and database checks.' }
    Write-Host "PASS staff confirm $Phase native Cancel, caption Close, OK and discard, no persisted changes revision=$revision"
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
}
