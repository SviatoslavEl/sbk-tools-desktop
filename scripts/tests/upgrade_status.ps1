# Windows PowerShell 5.1, standalone after installed_update. The original
# upgrade fixture is read-only. All writes stay in StatusCheck on the runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run in a disposable GitHub-hosted Windows job under Windows PowerShell STA'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData'
$proof = Join-Path $source 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'StatusCheck'
$workspace = Join-Path $testRoot 'ProductData'
$browser = Join-Path $testRoot 'BrowserProfile'
$packages = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TEMP 'candidate') -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ($packages.Count -ne 1 -or !($packages[0].Name -match '^SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe$')) {
    throw 'Expected an installed candidate and a single test installer'
}
$version = $Matches[1]
if ((Test-Path -LiteralPath $testRoot) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    [IO.File]::ReadAllText($proof) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Expected the closed installed application, upgrade fixture and unused StatusCheck path'
}
# No lock, session or browser state is inherited. Normalize the legacy test
# document path only in the copy so the native attachment checker can see it.
$checkData = @'
import hashlib, json, os, sqlite3, sys
from contextlib import closing
from datetime import datetime, timezone, date
from pathlib import Path

action = sys.argv[1]
base = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade'
source = base / 'ProductData'
case = base / 'StatusCheck'
target = case / 'ProductData'
assert source.resolve(strict=True) == source and target.resolve() == target
assert Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve() == target
assert Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve() == case / 'BrowserProfile'
modules = ['settings','staff','contract-experience','procurement','scanner','calculator','tender-calendar','commercial-proposals']
key = 'quality-decisions-v1'
staff_id = '00000000-0000-4000-8000-000000000075'
relative = 'attachments/staff/' + staff_id + '/qa-proof.txt'
attached = target / relative
original = source / 'staff/attachments/qa-proof.txt'
assert original.resolve(strict=True) == original and attached.resolve() == attached
proof = original.read_bytes()
sha = lambda data: hashlib.sha256(data).hexdigest()
encode = lambda data: json.dumps(data,ensure_ascii=False,separators=(',',':'))
issue = encode(['staff',staff_id,'disclosure',''])
baseline = case / 'baseline.json'
def connect(path,write=False):
    assert path.resolve(strict=True) == path
    if write:
        assert path in (target/'settings/data.sqlite3',target/'staff/data.sqlite3')
    return closing(sqlite3.connect(path.as_uri()+('?mode=rw' if write else '?mode=ro'),uri=True,timeout=6))

def inventory():
    files = {'proof': sha(proof)}
    rows = {}
    for module in modules:
        path = source / module / 'data.sqlite3'
        assert path.resolve(strict=True) == path
        files[module] = sha(path.read_bytes())
        with connect(target / module / 'data.sqlite3') as db:
            assert db.execute('pragma user_version').fetchone() == (3,)
            assert db.execute('pragma integrity_check').fetchall() == [('ok',)]
            for table in ('records','history','drafts'):
                query = 'select * from ' + table
                exclude = module == 'settings' and table == 'drafts'
                if exclude: query += ' where key != ?'
                data = db.execute(query+' order by rowid',(key,) if exclude else ()).fetchall()
                rows[module+'/'+table] = sha(repr(data).encode())
    return {'original':files,'copy':rows}

if action == 'prepare':
    assert not case.exists()
    case.mkdir()
    (case / 'BrowserProfile').mkdir()
    for module in modules:
        folder = target / module
        folder.mkdir(parents=True)
        with connect(source/module/'data.sqlite3') as src, closing(sqlite3.connect(folder/'data.sqlite3')) as dst:
            src.backup(dst)
    with connect(target/'staff/data.sqlite3',True) as db:
        raw = db.execute('select payload from records where id=? and archived=0',(staff_id,)).fetchone()[0]
        card = json.loads(raw)
        assert card['grade'] == sys.argv[2] and card['disclosureAllowed'] is False
        assert len(card['documents']) == 1
        doc = card['documents'][0]
        assert doc['relativePath'] == 'staff/attachments/qa-proof.txt'
        assert doc['sha256'] == sha(proof) and doc['sizeBytes'] == len(proof)
        doc['relativePath'] = relative
        db.execute('update records set payload=? where id=?',(encode(card),staff_id))
        db.commit()
    attached.parent.mkdir(parents=True)
    assert not attached.exists()
    baseline.write_text(encode(inventory()),encoding='utf-8')
else:
    assert inventory() == json.loads(baseline.read_text(encoding='utf-8')), 'Card, history, unrelated draft or source changed'

with connect(target/'staff/data.sqlite3') as db:
    stamp = db.execute('select updated_at from records where id=?',(staff_id,)).fetchone()[0]
version = encode([stamp,[]])
other = {issue:dict(kind='rejected',reason='QA-OTHER-189',at='2025-01-02',version=version)}
if action == 'attach':
    with attached.open('xb') as f: f.write(proof)
if action != 'prepare': assert attached.read_bytes() == proof
if action == 'concurrent':
    # Simulate another version only in this test copy while the form is open.
    # An unexpected existing decision aborts the insert, never replace it.
    with connect(target/'settings/data.sqlite3',True) as db:
        db.execute('insert into drafts(key,payload,updated_at) values(?,?,?)',
                   (key,encode(other),datetime.now(timezone.utc).isoformat()))
        db.commit()
with connect(target/'settings/data.sqlite3') as db:
    result = db.execute('select payload,updated_at from drafts where key=?',(key,)).fetchone()
    marker = db.execute('select payload from drafts where key=?',('qa-upgrade-marker',)).fetchone()
    assert json.loads(marker[0]) == {'size':125}
    if action in ('prepare','attach'):
        assert result is None
    elif action in ('concurrent','blocked'):
        assert json.loads(result[0]) == other
    else:
        saved = json.loads(result[0])
        assert set(saved) == {issue} and saved[issue]['kind'] == 'confirmed'
        assert saved[issue]['version'] == version and 'reason' not in saved[issue]
        date.fromisoformat(saved[issue]['at'])
        receipt = case/'confirmed.sha256'
        if action == 'saved': receipt.write_text(sha(repr(result).encode()),encoding='ascii')
        assert receipt.read_text(encoding='ascii') == sha(repr(result).encode())
print('PASS status SQLite',action,'8 original hashes and integrity checks, unchanged records, histories, unrelated drafts and proof')
'@
function Test-StatusData([ValidateSet('prepare','attach','concurrent','blocked','saved','restart','viewer')][string]$Action) {
    & python -I -c $checkData $Action 'Контроль 2' | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Status fixture mismatch at $Action" }
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
public static class SbkStatusWindow {
    [StructLayout(LayoutKind.Sequential)] struct Position { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] struct CursorInfo {
        public int size, flags; public IntPtr cursor; public Position point;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Position point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint level);
    [DllImport("user32.dll")] static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out Position p);
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr LoadCursor(IntPtr h, IntPtr id);
    [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc,int x,int y,IntPtr icon,
        int width,int height,uint frame,IntPtr brush,uint flags);
    static void Check(IntPtr window,int x,int y) {
        if (GetForegroundWindow()!=window ||
            GetAncestor(WindowFromPhysicalPoint(new Position { x=x,y=y }),2)!=window)
            throw new InvalidOperationException("BLOCKED status point outside foreground test window");
    }
    // A browser can own a copy of the same cursor. Compare rendered masks on
    // black and white, never rely on HCURSOR identity across processes.
    static string Shape(IntPtr cursor) {
        if (cursor==IntPtr.Zero) return "";
        using (var image=new Bitmap(64,32)) {
            using (var graphics=Graphics.FromImage(image)) {
                graphics.Clear(Color.White);
                graphics.FillRectangle(Brushes.Black,0,0,32,32);
                IntPtr dc=graphics.GetHdc();
                try {
                    for (int x=0;x<=32;x+=32)
                        if (!DrawIconEx(dc,x,0,cursor,32,32,0,IntPtr.Zero,3)) return "";
                } finally { graphics.ReleaseHdc(dc); }
            }
            var rgb=new byte[64*32*3];
            int i=0;
            for (int y=0;y<32;y++) for (int x=0;x<64;x++) {
                Color p=image.GetPixel(x,y);
                rgb[i++]=p.R; rgb[i++]=p.G; rgb[i++]=p.B;
            }
            using (var sha=SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(rgb)).Replace("-","");
        }
    }
    public static string NativeShape(int id) { return Shape(LoadCursor(IntPtr.Zero,(IntPtr)id)); }
    public sealed class Sample {
        public string Mask, Details;
        public bool Visible;
    }
    public static Sample Move(IntPtr window,int x,int y) {
        Check(window,x,y);
        if (!SetPhysicalCursorPos(x,y)) throw new InvalidOperationException("Cannot move status cursor");
        Thread.Sleep(260);
        Check(window,x,y);
        Position point;
        if (!GetPhysicalCursorPos(out point) || point.x!=x || point.y!=y)
            throw new InvalidOperationException("Status cursor left expected physical point "+x+","+y);
        var info=new CursorInfo();
        info.size=Marshal.SizeOf(info);
        bool read=GetCursorInfo(ref info);
        string rendered=read ? Shape(info.cursor) : "";
        return new Sample {
            Mask=rendered, Visible=read && (info.flags&1)!=0,
            Details=String.Format("physical={0},{1} info={2},{3} flags={4} read={5} rawIDC_HAND={6} mask={7}",
                x,y,info.point.x,info.point.y,info.flags,read,
                info.cursor!=IntPtr.Zero && info.cursor==LoadCursor(IntPtr.Zero,(IntPtr)32649),
                rendered.Length>0 ? rendered.Substring(0,12) : "unavailable")
        };
    }
    public sealed class Frame {
        public int Width, Height;
        public Color[] Pixels;
    }
    // Only the leading part of the focusable summary, without the focus ring.
    // No screen images or cursor bitmaps are stored on disk.
    public static Frame Capture(IntPtr window,int left,int top,int width,int height) {
        if (width<48 || width>220 || height<9 || height>64)
            throw new InvalidOperationException("Unexpected status summary dimensions");
        foreach (int x in new int[]{left,left+width/2,left+width-1})
            foreach (int y in new int[]{top,top+height-1}) Check(window,x,y);
        var result=new Frame { Width=width,Height=height,Pixels=new Color[width*height] };
        using (var image=new Bitmap(width,height)) {
            using (var graphics=Graphics.FromImage(image))
                graphics.CopyFromScreen(left,top,0,0,image.Size,CopyPixelOperation.SourceCopy);
            for (int y=0;y<height;y++) for (int x=0;x<width;x++)
                result.Pixels[y*width+x]=image.GetPixel(x,y);
        }
        Check(window,left,top);
        return result;
    }
    static string Hex(Color p) { return "#"+(p.ToArgb()&0xffffff).ToString("X6"); }
    public static string Underline(Frame before,Frame over,Frame after) {
        int row=-1,run=0,ink=0,restored=0,example=0;
        for (int y=0;y<before.Height;y++) {
            int length=0,count=0;
            for (int x=0;x<before.Width;x++) {
                int i=y*before.Width+x;
                Color a=before.Pixels[i],b=over.Pixels[i],c=after.Pixels[i];
                if (a.ToArgb()==c.ToArgb()) restored++;
                // CSS summary:hover adds an underline in the existing violet
                // foreground, not a new fill. Allow for text antialiasing.
                if (a.R-b.R>20 && a.G-b.G>20 && b.B>b.R+12 && b.B>b.G+12 &&
                    a.ToArgb()==c.ToArgb()) {
                    length++;
                    count++;
                    if (length>run) { run=length; row=y; example=i; }
                } else length=0;
            }
            ink=Math.Max(ink,count);
        }
        string report=String.Format("region={0}x{1} row={2} contiguous={3} ink={4} restored={5}/{6} sample={7}>{8}>{9}",
            before.Width,before.Height,row,run,ink,restored,before.Pixels.Length,
            Hex(before.Pixels[example]),Hex(over.Pixels[example]),Hex(after.Pixels[example]));
        if (run<6 || ink<12 || restored!=before.Pixels.Length)
            throw new InvalidOperationException("No reversible status underline: "+report);
        return report;
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$combo = [Windows.Automation.ControlType]::ComboBox
$editor = 'Режим редактора. Открыть настройки доступа'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$failures = [Collections.Generic.List[string]]::new()
function Assert-StatusWindow {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $browser) { throw 'Lost isolated status window or profile' }
}
function Wait-StatusItem([string]$Label,$Kind=$null,$Enabled=$null,[switch]$Gone,[switch]$Focusable) {
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    if ($Focusable) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty,$true))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            Assert-StatusWindow
            $item = $window.FindFirst($scope,$condition)
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 10000)
    throw "Status UIA mismatch: $Label (absent=$Gone enabled=$Enabled)"
}
function Invoke-StatusAction([string]$Label,$Kind=$button) {
    if ($Label -notin @('Настройки','Центр состояния','О программе','Перейти в режим просмотра',
        'Проверить данные','Обновить проверку','Сбросить фильтры','Принять решение','Сохранить решение',
        'Применить ввод к свежей версии')) { throw 'Unexpected status action' }
    $node = Wait-StatusItem $Label $Kind $true
    $pattern = $null
    Assert-StatusWindow
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    else { throw "Status UIA missing action $Label" }
}
function Read-StatusText {
    Assert-StatusWindow
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $cache = $request.Activate()
    try { $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) }
    finally { $cache.Dispose() }
    return (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s+',''
}
function Assert-StatusText([string[]]$Present,[string[]]$Absent=@()) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $text = Read-StatusText
            $miss = @($Present | Where-Object { !$text.Contains(($_ -replace '\s+','')) })
            $extra = @($Absent | Where-Object { $text.Contains(($_ -replace '\s+','')) })
            if (!$miss.Count -and !$extra.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 130
    } while ($timer.ElapsedMilliseconds -lt 9000)
    throw "Status text mismatch: missing $miss unexpected $extra"
}
function Send-StatusKey([string]$Label,[ValidateSet('Enter','Space','Tab','BackTab','Home','End','Down','Up')][string]$Key,
        $Kind=$null,[switch]$AlreadyFocused) {
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Home='{HOME}'; End='{END}'; Down='{DOWN}'; Up='{UP}' }
    $item = Wait-StatusItem $Label $Kind $true -Focusable
    if (!$item.Current.IsKeyboardFocusable) { throw "Not keyboard focusable: $Label" }
    if (!$AlreadyFocused) {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $item.SetFocus()
    }
    # WebView2 can replace the focused node during navigation. Verify the
    # actual live target without setting focus on an expected Tab destination.
    $expected = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        Start-Sleep -Milliseconds 90
        Assert-StatusWindow
        try {
            $active = $item
            if (!$active -or !$active.Current.HasKeyboardFocus) { $active = $window.FindFirst($scope,$expected) }
            if ($active -and $active.Current.Name -ceq $Label -and (!$Kind -or $active.Current.ControlType -eq $Kind) -and
                $active.Current.HasKeyboardFocus -and $active.Current.IsEnabled -and
                [SbkStatusWindow]::GetForegroundWindow() -eq $handle) {
                $stable++
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0; $item = $null }
    } while ($stable -lt 3 -and $timer.ElapsedMilliseconds -lt 4000)
    if ($stable -lt 3) { throw "BLOCKED $Key without stable focus on $Label" }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 240
}
function Get-StatusBounds($Item,[string]$Label) {
    $scroll = $null
    if ($Item.Current.IsOffscreen -and $Item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 200
    }
    $box = $Item.Current.BoundingRectangle
    if ($box.IsEmpty -or $Item.Current.IsOffscreen) { throw "BLOCKED hover on invisible label $Label" }
    return $box
}
function Get-StatusCursorControls([string]$Mode) {
    # Use a known enabled WebView2 button and the empty flex gap immediately
    # to its left. No click. Record both native reference shapes separately.
    $label = 'Проверить сейчас'
    $item = Wait-StatusItem $label $button $true
    $box = Get-StatusBounds $item $label
    $x = [int]($box.Left + $box.Width / 2)
    $edge = [int]($box.Left - 4)
    $y = [int]($box.Top + $box.Height / 2)
    $hand = [SbkStatusWindow]::NativeShape(32649)
    $arrow = [SbkStatusWindow]::NativeShape(32512)
    Assert-StatusWindow
    $gap = [SbkStatusWindow]::Move($handle,$edge,$y)
    $positive = [SbkStatusWindow]::Move($handle,$x,$y)
    $back = [SbkStatusWindow]::Move($handle,$edge,$y)
    Assert-StatusWindow
    Write-Host "Status $Mode cursor gap $($gap.Details), button $($positive.Details), return $($back.Details)"
    $knownHand = $hand -and $positive.Mask -ceq $hand
    $knownArrow = $arrow -and $gap.Mask -ceq $arrow
    if (!$gap.Mask -or !$positive.Mask -or !$back.Mask -or $gap.Mask -ceq $positive.Mask -or
        $gap.Mask -cne $back.Mask -or !$positive.Visible -or !$gap.Visible -or !$back.Visible) {
        Write-Warning "BLOCKED status $Mode cursor shape: no distinct stable visible button and gap controls. Native hand=$knownHand arrow=$knownArrow"
        return $null
    }
    if ($positive.Mask -ceq $arrow -or $gap.Mask -ceq $hand) { throw "Wrong cursor on $Mode status control points" }
    Write-Host "PASS status $Mode positive button and negative gap cursor controls, native hand=$knownHand arrow=$knownArrow"
    return @{ Button=$positive.Mask; Gap=$gap.Mask; NativeHand=$knownHand }
}
function Test-StatusHover([string]$Label,[string]$Mode,$Controls) {
    $item = Wait-StatusItem $Label -Focusable
    $box = Get-StatusBounds $item $Label
    # The UIA bounds can span the whole grid column. Target the first
    # text line, 36 physical pixels in, and use the panel padding as a
    # negative control. Stay strictly inside the foreground test window.
    $left = [int][Math]::Ceiling($box.Left)
    $top = [int][Math]::Ceiling($box.Top)
    $width = [Math]::Min(220,([int][Math]::Floor($box.Right)-$left))
    $height = [Math]::Min(64,([int][Math]::Floor($box.Bottom)-$top))
    if ($width -lt 48 -or $height -lt 9) { throw "Invalid status label bounds $box" }
    $x = $left+36
    $y = $top+[Math]::Min(10,[int]($height/2))
    $edge = $left-7
    Assert-StatusWindow
    $outside = [SbkStatusWindow]::Move($handle,$edge,$y)
    $before = [SbkStatusWindow]::Capture($handle,$left,$top,$width,$height)
    $inside = [SbkStatusWindow]::Move($handle,$x,$y)
    $over = [SbkStatusWindow]::Capture($handle,$left,$top,$width,$height)
    $back = [SbkStatusWindow]::Move($handle,$edge,$y)
    $after = [SbkStatusWindow]::Capture($handle,$left,$top,$width,$height)
    Assert-StatusWindow
    Write-Host "Status $Mode $Label bounds=$box outside $($outside.Details), target $($inside.Details), return $($back.Details)"
    if (!$item.Current.BoundingRectangle.Equals($box)) { throw "Status label moved during hover $Label" }
    $pixels = [SbkStatusWindow]::Underline($before,$over,$after)
    Write-Host "PASS status $Mode reversible underline $Label $pixels"
    if (!$Controls) {
        Write-Warning "BLOCKED status $Mode cursor shape for $Label (controls unavailable)"
    } elseif (!$inside.Visible -or !$outside.Visible -or !$back.Visible -or !$inside.Mask -or !$outside.Mask -or !$back.Mask) {
        throw "Status $Mode cursor observation missing after valid controls: $Label"
    } elseif ($inside.Mask -cne $Controls.Button -or $outside.Mask -cne $Controls.Gap -or $back.Mask -cne $Controls.Gap) {
        throw "Status $Mode unexpected cursor shape: $Label"
    } else {
        Write-Host "PASS status $Mode cursor matches button, returns to gap $Label nativeHand=$($Controls.NativeHand)"
    }
}
function Assert-ViewerSessionDisclosure([bool]$Expanded) {
    # This fixture has no password and no competing editor. Its details
    # contain an access message instead of an owner's start time. Testing
    # adjacency of headings across the whole UIA tree can match unrelated
    # or repeated names, even when the real disclosure is open.
    $label = 'Сведения о сеансе'
    $expected = if ($Expanded) { 'Expanded' } else { 'Collapsed' }
    $message = 'Только просмотр и экспорт. Редактирование в этом экземпляре не включено.' -replace '\s+',''
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    $diagnostic = 'UIA nodes unavailable'
    do {
        try {
            $item = Wait-StatusItem $label -Focusable
            $pattern = $null
            $state = 'Unavailable'
            if ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
                $state = $pattern.Current.ExpandCollapseState.ToString()
            }
            $text = Read-StatusText
            $section = [regex]::Match($text,'Редактированиебазы(?<body>.*?)Копийненайдено')
            $body = $section.Groups['body'].Value
            $ready = $section.Success -and $body.Contains('Редакторсвободен') -and
                $body.Contains('Включитьрежимредактораможновнастройках.') -and $body.Contains('Сведенияосеансе')
            $visible = $body.Contains($message)
            $focused = $item.Current.HasKeyboardFocus -and [SbkStatusWindow]::GetForegroundWindow() -eq $handle
            $diagnostic = "state=$state ready=$ready message=$visible focused=$focused"
            if ($ready -and $focused -and !$body.Contains('Сеансс') -and $visible -eq $Expanded -and
                ($state -eq 'Unavailable' -or $state -eq $expected)) {
                $stable++
                if ($stable -eq 2) {
                    Write-Host "PASS status viewer session $expected $diagnostic"
                    return
                }
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0 }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 9000)
    throw "Viewer session mismatch, expected $expected with corresponding access message: $diagnostic"
}
function Assert-StatusDisclosure([string]$Label,[string]$Statement,[bool]$Expanded,[string]$Mode) {
    if ($Mode -eq 'viewer' -and $Label -eq 'Сведения о сеансе') {
        Assert-ViewerSessionDisclosure $Expanded
        return
    }
    $expected = if ($Expanded) { 'Expanded' } else { 'Collapsed' }
    $checks = @($Statement)
    if ($Label -eq 'Попытки и сроки хранения') {
        $checks += @('Последняя попытка ·','незакреплённых копий за','Настройки меняет редактор.')
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    $diagnostic = 'UIA nodes unavailable'
    do {
        try {
            $item = Wait-StatusItem $Label $null $true -Focusable
            $pattern = $null
            $state = 'Unavailable'
            if ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
                $state = $pattern.Current.ExpandCollapseState.ToString()
            }
            $text = Read-StatusText
            $focused = $item.Current.HasKeyboardFocus -and [SbkStatusWindow]::GetForegroundWindow() -eq $handle
            $seen = @($checks | Where-Object { $text.Contains(($_ -replace '\s+','')) }).Count
            $contentOK = if ($Expanded) { $seen -eq $checks.Count } else { $seen -eq 0 }
            $policyError = $text.Contains('Политикунеудалосьпрочитать.')
            $diagnostic = "state=$state focused=$focused details=$seen/$($checks.Count) policyError=$policyError"
            if ($focused -and $state -eq $expected -and $contentOK -and !$policyError -and
                $text.Contains(($Label -replace '\s+',''))) {
                $stable++
                if ($stable -eq 2) {
                    Write-Host "PASS status $Mode disclosure $Label $diagnostic"
                    return
                }
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0 }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 9000)
    throw "Status $Mode disclosure '$Label' expected $expected, $diagnostic"
}
function Test-StatusDetails([string]$Mode) {
    $details = [ordered]@{
        'Путь и проверка доступа'='Ответ папки:'
        'Сведения о сеансе'='Сеанс с '
        'Файл, состав и ограничения проверки'='В архив не входят внешние файлы'
        'Попытки и сроки хранения'='В рабочей папке хранится до'
        'О журнале операций'='Журнал находится только в памяти этого экземпляра'
    }
    $controls = $null
    try { $controls = Get-StatusCursorControls $Mode }
    catch {
        $failures.Add($_.Exception.Message)
        Write-Warning $_.Exception.Message
    }
    Send-StatusKey 'Путь и проверка доступа' Tab
    Send-StatusKey 'Сведения о сеансе' BackTab -AlreadyFocused
    # Keep a continuous keyboard route. In particular the report button
    # sits between the archive and retention headings. Let WebView2 move
    # the real focus and scroll, without SetFocus or mouse moves between
    # disclosures. Each toggle is sent once, with no UIA expansion fallback.
    $previous = $null
    foreach ($label in $details.Keys) {
        if ($previous) { Send-StatusKey $previous Tab -AlreadyFocused }
        if ($label -eq 'Попытки и сроки хранения') {
            Send-StatusKey 'Проверить данные' Tab $button -AlreadyFocused
        }
        $statement = $details[$label]
        Assert-StatusDisclosure $label $statement $false $Mode
        Send-StatusKey $label Enter -AlreadyFocused
        Assert-StatusDisclosure $label $statement $true $Mode
        if ($label -eq 'Путь и проверка доступа') { Assert-StatusText @($workspace,'Чтение проверяется без записи') }
        Send-StatusKey $label Space -AlreadyFocused
        Assert-StatusDisclosure $label $statement $false $Mode
        Write-Host "PASS status $Mode Enter, Space, stable focus, expanded and collapsed: $label"
        $previous = $label
    }
    Write-Host "PASS status $Mode Tab and Shift+Tab between first and second disclosures"
    Write-Host "PASS status $Mode continuous Tab through five disclosures and report button"
    foreach ($label in $details.Keys) {
        try {
            Test-StatusHover $label $Mode $controls
        } catch {
            $failures.Add($_.Exception.Message)
            Write-Warning $_.Exception.Message
        }
    }
}
function Open-StatusPage([string]$Mode) {
    $chip = if ($Mode -eq 'viewer') { $viewer } else { $editor }
    $null = Wait-StatusItem $chip $button
    Invoke-StatusAction 'Центр состояния'
    $null = Wait-StatusItem 'Открыть справку: Центр состояния'
    Assert-StatusText @('Доступна для чтения','Попытки и сроки хранения','Копий не найдено')
    if ($Mode -ne 'restart') {
        try { Test-StatusDetails $Mode }
        catch {
            $failures.Add($_.Exception.Message)
            Write-Warning $_.Exception.Message
        }
    }
    $null = Wait-StatusItem $chip $button
    Invoke-StatusAction 'Проверить данные'
    $null = Wait-StatusItem 'Обновить проверку' $button $true
    Assert-StatusText @('карточек 4','Путей к файлам','1. Проверены наличие и размер.')
    $summary = [regex]::Match((Read-StatusText),'требуютрешения(\d+)из(\d+)')
    if (!$summary.Success) { throw 'Missing status totals' }
    $total = [int]$summary.Groups[2].Value
    $pending = [int]$summary.Groups[1].Value
    $expectedPending = if ($Mode -eq 'editor') { $total } else { $total-1 }
    if ($total -lt 3 -or $pending -ne $expectedPending) {
        throw "Unexpected initial status $Mode pending=$pending total=$total"
    }
    Write-Host "PASS status $Mode 4 cards, 1 attachment, pending=$pending total=$total"
    return $total
}
function Select-StatusStaff {
    Send-StatusKey 'Раздел' Down $combo
    Send-StatusKey 'Раздел' Down $combo -AlreadyFocused
}
function Test-StatusConflict {
    $count = Open-StatusPage 'editor'
    $after = $count-1
    Select-StatusStaff
    Send-StatusKey 'Важность' Down $combo
    Assert-StatusText @("Найдено 1 из $count",'Кадры · Вложение','Файл отсутствует или недоступен','Контрольный документ')
    Test-StatusData attach
    Invoke-StatusAction 'Обновить проверку'
    Assert-StatusText @("Найдено 0 из $after",'Замечаний с такими фильтрами нет') @('Кадры · Вложение')
    $null = Wait-StatusItem 'Обновить проверку' $button $true
    Invoke-StatusAction 'Сбросить фильтры'
    Assert-StatusText @("Найдено $after из $after")
    Write-Host "PASS status editor missing proof, staff and severity filters, attachment, new scan $count -> $after, empty selection and reset"
    Select-StatusStaff
    Send-StatusKey 'Важность' End $combo
    Send-StatusKey 'Важность' Up $combo -AlreadyFocused
    Assert-StatusText @("Найдено 2 из $after",'Кадры · Раскрытие','Нет разрешения на передачу данных.','Кадры · Сертификат')
    Invoke-StatusAction 'Принять решение'
    Assert-StatusText @('Учебная карточка обновления · Раскрытие')
    $null = Wait-StatusItem 'Сохранить решение' $button $true
    $null = Wait-StatusItem $editor $button
    Assert-StatusWindow
    Test-StatusData concurrent
    Invoke-StatusAction 'Сохранить решение'
    Assert-StatusText @('Решение не записано. Ваш ввод сохранён ниже.','Текущее решение · Отклонено · QA-OTHER-189')
    $null = Wait-StatusItem 'Сохранить решение' $button $false
    Test-StatusData blocked
    Write-Host 'PASS status conflict retained previous decision, save disabled, open form preserved'
    Invoke-StatusAction 'Применить ввод к свежей версии'
    Invoke-StatusAction 'Сохранить решение'
    Assert-StatusText @('Решение сохранено для проверенной версии.','Подтверждено ·') @('QA-OTHER-189')
    $null = Wait-StatusItem 'Изменить решение' $button $true
    Test-StatusData saved
    Write-Host 'PASS status explicit rebase, confirmed disclosure only'
    return $after
}
function Test-StatusReadback([string]$Mode,[int]$Expected) {
    $found = Open-StatusPage $Mode
    if ($found -ne $Expected) { throw "Status findings changed in $Mode, $found instead of $Expected" }
    # A previous visit may have retained a filter. Start at the first
    # option and check the pending count before selecting confirmed items.
    Send-StatusKey 'Решения' Home $combo
    Assert-StatusText @("Найдено $($Expected-1) из $Expected") @('Кадры · Раскрытие')
    Send-StatusKey 'Решения' Down $combo
    Assert-StatusText @("Найдено 1 из $Expected",'Кадры · Раскрытие','Подтверждено ·','Учебная карточка обновления') @('QA-OTHER-189','Кадры · Вложение','Кадры · Сертификат')
    $null = Wait-StatusItem 'Открыть карточку' $button $true
    if ($Mode -eq 'viewer') {
        Assert-StatusText @('Режим просмотра. Для сохранения решения нужен редактор.')
        foreach ($label in @('Принять решение','Изменить решение','Сохранить решение','Применить ввод к свежей версии')) {
            Wait-StatusItem $label $button -Gone
        }
    } else {
        $null = Wait-StatusItem 'Изменить решение' $button $true
    }
    Test-StatusData $Mode
    Write-Host "PASS status $Mode confirmed decision filter, exactly one disclosure, expected rights"
}
function Assert-StatusBuild {
    $label = 'Техническая справка о сборке'
    $edit = [Windows.Automation.ControlType]::Edit
    $query = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,'Информация о сборке'),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$edit))
    Invoke-StatusAction 'О программе'
    $null = Wait-StatusItem 'Открыть справку: О программе'
    $null = Wait-StatusItem 'Скопировать информацию о сборке' $button $true
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $method = 'already open'
    $closed = 0
    $state = 'Unavailable'
    do {
        Assert-StatusWindow
        try {
            $fields = $window.FindAll($scope,$query)
            if ($fields.Count -gt 1) { throw 'Ambiguous status build identity' }
            if ($fields.Count -eq 1) {
                $field = $fields[0]
                $pattern = $null
                if ($field.Current.IsEnabled -and $field.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) {
                    $value = $pattern.Current
                    if ($value.Value) {
                        $lines = $value.Value -split '\r?\n'
                        if (!$value.IsReadOnly -or "Сборка: $version" -cnotin $lines -or
                            "Ревизия: $env:CANDIDATE_COMMIT" -cnotin $lines -or
                            'Вариант: установочный Windows' -cnotin $lines) {
                            throw 'Unexpected installed status candidate version or revision'
                        }
                        Write-Host "PASS status read-only installed build identity via $method"
                        return
                    }
                }
            } else {
                $summary = Wait-StatusItem $label $null $true -Focusable
                $expand = $null
                $state = 'Unavailable'
                if ($summary.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand)) {
                    $state = $expand.Current.ExpandCollapseState.ToString()
                }
                # Never toggle an open summary while its Edit node is still
                # being published. Only the read-only build gate can use UIA
                # Expand. The status keyboard tests still send each key once.
                if ($state -eq 'Expanded') { $closed = 0 }
                else { $closed++ }
                if ($closed -ge 3 -and $method -eq 'already open') {
                    if ($state -in @('Collapsed','PartiallyExpanded')) {
                        $expand.Expand()
                        $method = 'UIA Expand'
                    } elseif ($state -in @('Unavailable','LeafNode')) {
                        $method = 'focused Enter'
                        Send-StatusKey $label Enter
                    }
                    $closed = 0
                }
            }
        } catch [Windows.Automation.ElementNotAvailableException] { $closed = 0 }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 15000)
    throw "Status build field unavailable, disclosure=$state method=$method restart=$Restart"
}
function Start-StatusSession([switch]$Restart) {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited -or $timer.Elapsed.TotalSeconds -gt 60) { throw 'Isolated status candidate failed to start' }
            Start-Sleep -Milliseconds 160
            $app.Refresh()
        } while (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero)
        $handle = $app.MainWindowHandle
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $null = Wait-StatusItem $editor $button
        Assert-StatusBuild
        Invoke-StatusAction 'Настройки'
        Assert-StatusText @('Общая рабочая папка',$workspace)
        Write-Host "PASS status isolated profile, installed $version $env:CANDIDATE_COMMIT restart=$Restart"
        if ($Restart) {
            Test-StatusReadback 'restart' $remaining
            Invoke-StatusAction 'Настройки'
            Invoke-StatusAction 'Перейти в режим просмотра'
            $null = Wait-StatusItem 'Войти в режим редактирования'
            Test-StatusReadback 'viewer' $remaining
        } else {
            return (Test-StatusConflict)
        }
    } finally {
        try {
            if ($app.HasExited -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000)) {
                throw 'Status test window failed to close normally'
            }
        } finally { $app.Dispose() }
    }
}
function Get-StatusSourceHashes {
    $files = @(Get-ChildItem -LiteralPath $source -Directory | ForEach-Object {
        Get-ChildItem -LiteralPath $_.FullName -Filter data.sqlite3 -File
    } | Sort-Object FullName)
    if ($files.Count -ne 8) { throw 'Expected exactly 8 source databases' }
    $paths = @($files.FullName) + @($proof)
    return ((Get-FileHash -LiteralPath $paths -Algorithm SHA256).Hash -join ',')
}
$hashes = Get-StatusSourceHashes
$savedEnv = @{}
foreach ($name in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $browser
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-StatusData prepare
    [int]$remaining = Start-StatusSession
    Start-StatusSession -Restart
    Test-StatusData viewer
    if ($failures.Count) { throw ('Status details failures: ' + ($failures -join ', ')) }
} finally {
    foreach ($name in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($name,$savedEnv[$name],'Process') }
    if ((Get-StatusSourceHashes) -cne $hashes) { throw 'Original upgrade fixture changed' }
    Write-Host 'PASS status original 8 SQLite files and synthetic proof unchanged'
}
