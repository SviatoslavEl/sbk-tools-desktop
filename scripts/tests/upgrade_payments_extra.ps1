# Windows PowerShell 5.1. Use fresh hosted-runner profiles only, after the base payment test.
param(
    [ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT,
    [ValidateSet('All','Layout','Recovery','Files','Interactions')][string]$Suite = 'All'
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -cne $env:CANDIDATE_COMMIT) { throw 'Isolated Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
if (!(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Expected a closed application' }
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
$sourceHash = (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','System.Windows.Forms')
& (Join-Path $PSScriptRoot 'upgrade_displays.ps1') -Inspect
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PaymentExtraWindow {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,int kind);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref Point p);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr other,int x,int y,int w,int k,uint flags);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiState state);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder text,int capacity);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count,KeyInput[] inputs,int size);
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public Rect caretRect;
    }
    // INPUT on the hosted Windows x64 runner. The union begins at byte 8.
    [StructLayout(LayoutKind.Explicit,Size=40)] struct KeyInput {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(12)] public uint flags;
    }
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    public static void Check(IntPtr h,uint child) {
        uint pid;
        if(GetForegroundWindow()!=h || GetWindowThreadProcessId(h,out pid)==0 || pid!=child)
            throw new InvalidOperationException("The application no longer owns the foreground");
    }
    public static IntPtr KeyboardOwner(IntPtr h,uint child) {
        Check(h,child);
        GuiState state=new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if(!GetGUIThreadInfo(0,ref state) || state.active!=h || state.focus==IntPtr.Zero ||
            (state.focus!=h && GetAncestor(state.focus,2)!=h) || state.menu!=IntPtr.Zero ||
            state.move!=IntPtr.Zero || state.capture!=IntPtr.Zero)
            throw new InvalidOperationException("BLOCKED payment keyboard outside the owned card");
        Check(h,child);
        return state.focus;
    }
    public static string KeyboardClass(IntPtr owner) {
        var text=new System.Text.StringBuilder(256);
        return GetClassName(owner,text,text.Capacity)>0 ? text.ToString() : "";
    }
    public static void CheckKeyboard(IntPtr h,uint child,IntPtr owner) {
        foreach(int key in new int[] {1,2,9,0x0D,0x10,0x11,0x12,0x20,0x5B,0x5C})
            if(GetAsyncKeyState(key)<0) throw new InvalidOperationException("BLOCKED payment key already down");
        IntPtr live=KeyboardOwner(h,child);
        if(live!=owner || KeyboardClass(live)!="Chrome_WidgetWin_1")
            throw new InvalidOperationException("BLOCKED payment focus moved: expected "+owner+
                "/Chrome_WidgetWin_1, got "+live+"/"+KeyboardClass(live));
    }
    public static uint EnterOnce(IntPtr h,uint child,IntPtr owner) {
        if(IntPtr.Size!=8) throw new InvalidOperationException("BLOCKED payment input requires x64");
        KeyInput[] pair={new KeyInput {type=1,key=13},new KeyInput {type=1,key=13,flags=2}};
        CheckKeyboard(h,child,owner);
        return SendInput(2,pair,Marshal.SizeOf(typeof(KeyInput)));
    }
    public static int[] Frame(IntPtr h,uint child) {
        Check(h,child);
        Point p = new Point();
        Rect r;
        if(!GetClientRect(h,out r) || !ClientToScreen(h,ref p)) throw new InvalidOperationException("Cannot measure client");
        return new int[]{p.x,p.y,r.r-r.l,r.b-r.t};
    }
    public static void Size(IntPtr h,uint child,int w,int k,int left,int top,int width,int height) {
        int[] f=Frame(h,child);
        Rect o;
        if(!GetWindowRect(h,out o)) throw new InvalidOperationException("Cannot measure frame");
        w+=o.r-o.l-f[2]; k+=o.b-o.t-f[3];
        if(w>width || k>height) throw new InvalidOperationException("Requested client will not fit work area");
        if(!SetWindowPos(h,IntPtr.Zero,left+(width-w)/2,top+(height-k)/2,w,k,0x214))
            throw new InvalidOperationException("Cannot size the test window");
    }
    public static void Click(IntPtr h,uint child,int x,int y) {
        int[] f=Frame(h,child);
        Point p=new Point {x=x,y=y};
        if(x<f[0] || y<f[1] || x>=f[0]+f[2] || y>=f[1]+f[3] || GetAncestor(WindowFromPoint(p),2)!=h ||
            !SetCursorPos(x,y)) throw new InvalidOperationException("Target outside the owned client");
        System.Threading.Thread.Sleep(65);
        Check(h,child);
        if (!GetCursorPos(out p) || p.x!=x || p.y!=y || GetAncestor(WindowFromPoint(p),2)!=h)
            throw new InvalidOperationException("Pointer is no longer over the owned client");
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
    }
}
'@

$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
$combo = [Windows.Automation.ControlType]::ComboBox
$checkbox = [Windows.Automation.ControlType]::CheckBox
$action = 'Уточнить валюту договора'
$history = 'Условия и история'
$back = '← К списку'
$long = 'СБК/ДОГ/' + ('00123456789' * 7)
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'
$discard = 'Закрыть без сохранения'
$issues = [Collections.Generic.List[string]]::new()
function Test-ExtraData([string]$Task) {
    python -I (Join-Path $PSScriptRoot 'upgrade_payments_extra.py') $Task
    if ($LASTEXITCODE -ne 0) { throw "Unexpected payment data at $Task" }
}
function Assert-PaymentOwner($Node = $null) {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $window.Current.NativeWindowHandle -ne $handle.ToInt32() -or
        $env:SBK_TOOLS_WORKSPACE -ne $workspace -or $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) {
        throw 'BLOCKED payment: unexpected child or workspace'
    }
    [PaymentExtraWindow]::Check($handle,$app.Id)
    if (!$Node -or $Node.Current.ProcessId -eq $app.Id) { return }
    # A UIA descendant can be supplied by the isolated WebView2 browser.
    $id = $Node.Current.ProcessId
    if (!$webProcesses.ContainsKey($id)) {
        $control = Get-Process -Id $id -ErrorAction SilentlyContinue
        if (!$control -or $control.ProcessName -ine 'msedgewebview2' -or $control.StartTime -lt $app.StartTime) {
            throw 'BLOCKED payment: unexpected renderer'
        }
        $browserId = $id
        $verified = $false
        for ($depth=0; $depth -lt 4; $depth++) {
            $browser = Get-CimInstance Win32_Process -Filter "ProcessId = $browserId" -Property @('Name','ParentProcessId','CommandLine')
            if (!$browser -or $browser.Name -ine 'msedgewebview2.exe') { break }
            if ($browser.ParentProcessId -eq $app.Id) {
                if ($browser.CommandLine -match '(?:^|\s)--user-data-dir=(?:"([^"]+)"|(\S+))') {
                    $dir = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                    $verified = ([IO.Path]::GetFullPath($dir).TrimEnd('\') + '\').StartsWith(($profilePath+'\'),[StringComparison]::OrdinalIgnoreCase)
                }
                break
            }
            $browserId = [int]$browser.ParentProcessId
        }
        if (!$verified) { throw 'BLOCKED payment: WebView2 profile or ancestry not confirmed' }
        $webProcesses[$id] = $control
    }
    if ($webProcesses[$id].HasExited -or $Node.Current.ProcessId -ne $id) { throw 'BLOCKED payment: renderer changed' }
}
function Get-PaymentNodes([string]$Label, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $window.FindAll($scope,$filter)
}
function Wait-PaymentNode([string]$Label, $Kind = $null, [switch]$Gone, [switch]$Enabled, [int]$Index = 0) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        try {
            $items = @(Get-PaymentNodes $Label $Kind)
            if ($Gone -and !$items.Count) { return }
            if (!$Gone -and $items.Count -gt $Index -and (!$Enabled -or $items[$Index].Current.IsEnabled)) {
                return $items[$Index]
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($clock.ElapsedMilliseconds -lt 7500)
    throw "Payment UI timeout: $Label index=$Index gone=$Gone enabled=$Enabled"
}
function Invoke-PaymentNode([string]$Label,$Kind = $null) {
    $node = Wait-PaymentNode $Label $Kind -Enabled
    Assert-PaymentOwner $node
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif (
        $node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
        # WebView2 exposes the aria-pressed detail tabs as toggle buttons.
        if ($pattern.Current.ToggleState -ne [Windows.Automation.ToggleState]::On) { $pattern.Toggle() }
    }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) { $pattern.Expand() }
    else { throw "No payment UIA action for $Label" }
}
function Get-PaymentText {
    $items = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
    return (($items | ForEach-Object { $_.Current.Name }) -join '') -replace '\s',''
}
function Assert-PaymentText([string[]]$Expected) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        try {
            $text = Get-PaymentText
            $missing = @($Expected | Where-Object { !$text.Contains(($_ -replace '\s','')) })
            if (!$missing.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 130
    } while ($clock.ElapsedMilliseconds -lt 5500)
    throw "Missing payment text: $($missing -join ', ')"
}

# Both edges of the payment heading are flush with the content grid.
# UIA exposes the leftmost tab and rightmost selector even if anonymous
# HTML containers are omitted from its tree. Never substitute client width.
# WebView2 can expose the text inside a table cell only in the enclosing
# document range. Bind each phrase to the visible first row, never the heading
# or an identically labelled cell later in the table.
function Find-ExtraRange($Document,[string]$Label,[double]$X1,[double]$X2,[double]$Y1,[double]$Y2) {
    if (!$Document) { return }
    try {
        $rest = $Document.DocumentRange.Clone()
        for ($i=0; $i -lt 15; $i++) {
            $span = $rest.FindText($Label,$false,$false)
            if (!$span) { return }
            $parts = @($span.GetBoundingRectangles() | Where-Object { !$_.IsEmpty -and $_.Width -gt 0 -and $_.Height -gt 0 })
            if ($parts.Count -and $span.GetText(-1) -ceq $Label -and !@($parts | Where-Object {
                    $_.Left -lt $X1 -or $_.Right -gt $X2 -or $_.Top -lt $Y1 -or $_.Bottom -gt $Y2
                }).Count) {
                return $span
            }
            $rest.MoveEndpointByRange([Windows.Automation.Text.TextPatternRangeEndpoint]::Start,
                $span,[Windows.Automation.Text.TextPatternRangeEndpoint]::End)
        }
    } catch {
        # Keep the five original button checks even on providers that do
        # not expose ranges for static text or support MoveEndpointByRange.
        Write-Warning "BLOCKED payment document range $mode $Label $($_.Exception.Message)"
    }
}
function Get-ExtraWords($Node,$Document,[string]$Label,$Bounds,$Range=$null) {
    $pattern = $null
    try {
        if (!$range) {
            if ($Node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern)) {
                $range = $pattern.DocumentRange
            } elseif ($Document) {
                $range = $Document.RangeFromChild($Node)
            }
        }
        if (!$range) { return }
        foreach ($word in ($Label -split '\s+')) {
            $part = $range.FindText($word,$false,$false)
            if (!$part -or $part.GetText(-1) -cne $word) { continue }
            $boxes = @($part.GetBoundingRectangles() | Where-Object { !$_.IsEmpty -and $_.Width -gt 0 -and $_.Height -gt 0 })
            if (!$boxes.Count) { continue }
            $tops = @($boxes | ForEach-Object { [int]$_.Top } | Sort-Object -Unique)
            $inside = @($boxes | Where-Object {
                $_.Left -lt ($Bounds.Left-1) -or $_.Right -gt ($Bounds.Right+1) -or
                $_.Top -lt ($Bounds.Top-1) -or $_.Bottom -gt ($Bounds.Bottom+1)
            }).Count -eq 0
            Write-Host "QA_PAYMENT_WORD mode=$mode word=$word rectangles=$($boxes -join '|') inside=$inside"
            if (!$inside) { continue }
            if ($tops.Count -gt 1) {
                $issues.Add("Payment $mode split word $word, vertical positions $($tops -join ',')")
                continue
            }
            # A provider returning the entire button for every substring
            # has not established the geometry of the individual words.
            if ($boxes.Count -eq 1 -and $boxes[0].Width -lt ($Bounds.Width-1)) { $word }
        }
    } catch {
        Write-Warning "BLOCKED payment text range $mode $Label $($_.Exception.Message)"
    }
}
function Test-ExtraWidth {
    $width = 1360
    $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    for ($i=0; $i -lt 5; $i++) {
        Assert-PaymentOwner
        [PaymentExtraWindow]::Size($handle,$app.Id,$width,910,$work.Left,$work.Top,$work.Width,$work.Height)
        Start-Sleep -Milliseconds 420
        $frame = [PaymentExtraWindow]::Frame($handle,$app.Id)
        $left = Wait-PaymentNode 'Сводка' $button
        $right = Wait-PaymentNode 'Форма Excel' $combo
        $a = $left.Current.BoundingRectangle
        $b = $right.Current.BoundingRectangle
        if ($a.IsEmpty -or $b.IsEmpty -or $a.Bottom -le $b.Top -or $b.Bottom -le $a.Top) {
            throw 'Cannot establish both edges of the same payment heading'
        }
        $content = [int]($b.Right - $a.Left)
        Write-Host "QA_PAYMENT_GEOMETRY mode=$mode client=$($frame[2])x$($frame[3]) heading=$content first=$a last=$b"
        if ($content -eq 1080) { break }
        $width += (1080 - $content)
        if ($width -lt 1080 -or $width -gt 1800) { break }
    }
    if ($content -ne 1080) { throw "Measured heading width $content instead of 1080" }
    $document = $null
    $documents = $window.FindAll($scope,[Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document))
    foreach ($candidate in $documents) {
        if ($candidate.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$document)) { break }
    }
    $labels = @($action,'Оплачено по карточке','Из карточки','Нет данных','На сверку')
    $measured = 0
    $expected = 0
    $visible = 0
    $entries = @(Get-PaymentNodes $action $button)
    if ($entries.Count -ne 5) { throw 'Five payment actions required' }
    # Bring each command into view before asking for visible text rectangles.
    # On the long-number row also inspect adjacent source, debt and review labels.
    for ($row=0; $row -lt $entries.Count; $row++) {
        $entry = $entries[$row]
        Focus-ExtraNode $entry
        if ($row -eq 0) {
            $top = [Math]::Max([double]$frame[1],$entry.Current.BoundingRectangle.Top - 6)
            $bottom = [Math]::Min([double]($frame[1]+$frame[3]),$entries[1].Current.BoundingRectangle.Top - 5)
            $span = Find-ExtraRange $document $long ($a.Left-1) ($b.Right+1) $top $bottom
            if ($span) {
                $pieces = @($span.GetBoundingRectangles())
                Write-Host "QA_PAYMENT_NUMBER_RANGES mode=$mode exact=True characters=$($long.Length) rectangles=$($pieces -join '|')"
            } else { Write-Warning "BLOCKED payment number range $mode" }
        }
        foreach ($label in $labels) {
            if ($row -gt 0 -and $label -ne $action) { continue }
            $expected += ($label -split '\s+').Count
            $node = $entry
            $phrase = $null
            if ($label -ne $action) {
                $phrase = Find-ExtraRange $document $label ($a.Left-1) ($b.Right+1) $top $bottom
                if (!$phrase) { Write-Warning "BLOCKED payment UIA text $label"; continue }
                $r = [Windows.Rect]::new(($a.Left-1),$top,($content+2),($bottom-$top))
                $boxes = @($phrase.GetBoundingRectangles())
                Write-Host "QA_PAYMENT_RANGE mode=$mode row=1 label=$label fragments=$($boxes -join '|')"
            } else {
                Assert-PaymentOwner $node
                $r = $node.Current.BoundingRectangle
            }
            $inside = !$r.IsEmpty -and !$node.Current.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0 -and
                $r.Left -ge ($a.Left-1) -and $r.Right -le ($b.Right+1) -and
                $r.Top -ge $frame[1] -and $r.Bottom -le ($frame[1]+$frame[3])
            Write-Host "QA_PAYMENT_BOX mode=$mode row=$($row+1) label=$label bounds=$r visible=$inside"
            if (!$inside) { continue }
            $visible++
            $words = @(Get-ExtraWords $node $document $label $r $phrase)
            $measured += $words.Count
        }
    }
    Write-Host "QA_PAYMENT_TEXT mode=$mode heading=1080 visible=$visible/9 measuredWords=$measured/$expected"
    if ($measured -ne $expected -or $visible -ne 9) {
        Write-Warning "BLOCKED payment $mode incomplete word-level UIA geometry, no visual pass assigned"
    } else {
        Write-Host "PASS payment extra $mode UIA 1080px heading, $measured visible intact words"
    }
}

function Focus-ExtraNode($Node) {
    Assert-PaymentOwner $Node
    $scroll = $null
    if ($Node.Current.IsOffscreen -and $Node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 180
    }
    $Node.SetFocus()
    for ($i=0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 90
        if ($Node.Current.HasKeyboardFocus -and !$Node.Current.IsOffscreen -and $Node.Current.IsEnabled) { return }
    }
    throw "Payment focus not acquired $($Node.Current.Name)"
}
function Wait-ExtraStageFocus($Node,[string]$Runtime,[IntPtr]$ExpectedOwner = [IntPtr]::Zero,[string]$MarkNumber = '') {
    # WebView2 can expose UIA HasKeyboardFocus before its keyboard widget owns
    # native input. Only observe here, including when moving by Shift+Tab.
    Assert-PaymentOwner $Node
    $label = $Node.Current.Name
    $kind = $button
    if ($MarkNumber) {
        if (!$Runtime -or @($long,'01005','01001') -cnotcontains $MarkNumber -or $label -cne "Отметить $MarkNumber") {
            throw 'BLOCKED payment unexpected row checkbox'
        }
        $kind = $checkbox
    } elseif (!$Runtime -or $label -notin @($action,$history,'Поступления','Документы','График','Этапы')) {
        throw 'BLOCKED payment unexpected keyboard target'
    }
    $last = [IntPtr]::Zero
    $stable = 0
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $before = [PaymentExtraWindow]::KeyboardOwner($handle,$app.Id)
        $beforeClass = [PaymentExtraWindow]::KeyboardClass($before)
        $live = @(Get-PaymentNodes $label $kind | Where-Object { ($_.GetRuntimeId() -join '.') -ceq $Runtime })
        $ready = $live.Count -eq 1 -and [Windows.Automation.Automation]::Compare($Node,$live[0]) -and
            $live[0].Current.IsEnabled -and !$live[0].Current.IsOffscreen -and
            $live[0].Current.IsKeyboardFocusable -and $live[0].Current.HasKeyboardFocus
        $after = [PaymentExtraWindow]::KeyboardOwner($handle,$app.Id)
        $class = [PaymentExtraWindow]::KeyboardClass($after)
        if ($ExpectedOwner -ne [IntPtr]::Zero -and ($before -ne $ExpectedOwner -or $after -ne $ExpectedOwner)) {
            throw "BLOCKED payment keyboard changed at $label expected=$ExpectedOwner before=$before/$beforeClass after=$after/$class"
        }
        if ($last -ne $before -or $before -ne $after) {
            Write-Host "QA_PAYMENT_OWNER mode=$mode target=$label before=$before/$beforeClass after=$after/$class focused=$ready"
            $stable = 0
        }
        $last = $after
        if ($ready -and $before -eq $after -and $beforeClass -ceq $class -and $class -ceq 'Chrome_WidgetWin_1') {
            $stable++
            if ($stable -eq 3) {
                Assert-PaymentOwner $Node
                [PaymentExtraWindow]::CheckKeyboard($handle,$app.Id,$after)
                Write-Host "QA_PAYMENT_OWNER mode=$mode target=$label runtime=$Runtime stable=3 native=$after/$class"
                return $after
            }
        } else { $stable = 0 }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "BLOCKED payment keyboard target=$label runtime=$Runtime native=$last/$class focused=$ready stable=$stable"
}
function Send-ExtraKey($Node,[string]$Key,[switch]$AlreadyFocused,
    [IntPtr]$ExpectedOwner = [IntPtr]::Zero,[string]$ExpectedId = '') {
    $allowed = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Esc='{ESC}'; Down='{DOWN}'; Home='{HOME}'; U='u'; S='s'; D='d' }
    if (!$allowed.ContainsKey($Key)) { throw "Unexpected payment key $Key" }
    if (!$AlreadyFocused) { Focus-ExtraNode $Node }
    if ($Key -eq 'Enter' -and !$AlreadyFocused -and $Node.Current.Name -in @($action,'Этапы')) {
        $ExpectedId = $Node.GetRuntimeId() -join '.'
        $ExpectedOwner = Wait-ExtraStageFocus $Node $ExpectedId
    }
    Assert-PaymentOwner $Node
    if (!$Node.Current.HasKeyboardFocus -or !$Node.Current.IsEnabled -or $Node.Current.IsOffscreen) {
        throw "BLOCKED payment key $Key on $($Node.Current.Name)"
    }
    $trackTab = $ExpectedOwner -ne [IntPtr]::Zero -and $Node.Current.Name -cne $action
    if ($ExpectedOwner -ne [IntPtr]::Zero) {
        if (!$ExpectedId -or ($Node.GetRuntimeId() -join '.') -cne $ExpectedId) { throw 'BLOCKED payment target changed' }
        [PaymentExtraWindow]::CheckKeyboard($handle,$app.Id,$ExpectedOwner)
    }
    [Windows.Forms.SendKeys]::SendWait($allowed[$Key])
    Start-Sleep -Milliseconds 135
    # Opening the card removes the register button. Only its tabs must keep
    # the same native keyboard owner across the action.
    if ($trackTab) { [PaymentExtraWindow]::CheckKeyboard($handle,$app.Id,$ExpectedOwner) }
}
function Click-ExtraNode($Node) {
    if ($Node.Current.Name -notin @($action,$history,$back,'Цена','Указать валюту','Документы','График','Этапы','Расчёт','Поступления')) {
        throw "Unexpected pointer target $($Node.Current.Name)"
    }
    Focus-ExtraNode $Node
    $rect = $Node.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Height -lt 6 -or $rect.Width -lt 6) { throw "Zero-sized payment control $($Node.Current.Name)" }
    $x = [int]($rect.X + $rect.Width/2)
    $y = [int]($rect.Y + $rect.Height/2)
    Assert-PaymentOwner $Node
    if (!$Node.Current.IsEnabled -or !$Node.Current.HasKeyboardFocus -or $Node.Current.IsOffscreen -or
        !$Node.Current.BoundingRectangle.Contains($x,$y)) { throw 'BLOCKED payment pointer: control moved' }
    [PaymentExtraWindow]::Click($handle,$app.Id,$x,$y)
    Start-Sleep -Milliseconds 160
}
function Test-ExtraPanel([string]$Name,[string]$Marker) {
    Assert-PaymentText @($Marker)
    $tab = Wait-PaymentNode $Name $button -Enabled
    $toggle = $tab.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ($toggle.Current.ToggleState -ne [Windows.Automation.ToggleState]::On) { throw "Inactive payment panel $Name" }
}
function Write-ExtraStageState([string]$Step,[int]$Index) {
    # Inspect before display restoration. Only emit fixed tab labels and flags.
    try {
        Assert-PaymentOwner
        $active = @()
        $focus = 'none'
        $dialog = $false
        $filter = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
        foreach ($node in $window.FindAll($scope,$filter)) {
            $label = $node.Current.Name
            if ($label -like 'Закрыть окно «*') { $dialog = $true }
            if ($label -notin @('Этапы','График','Документы','Поступления',$history,'Расчёт')) { continue }
            if ($node.Current.HasKeyboardFocus) { $focus = $label }
            $toggle = $null
            if ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$toggle) -and
                $toggle.Current.ToggleState -eq [Windows.Automation.ToggleState]::On) { $active += $label }
        }
        Write-Host "QA_PAYMENT_STAGES step=$Step mode=$mode index=$Index row=$($Index+1) active=[$($active -join ',')] tabFocus=[$focus] dialogCloseButton=$dialog"
    } catch {
        Write-Warning "Payment stages state unavailable step=$Step mode=$mode index=$Index ($($_.Exception.GetType().Name))"
    }
}
function Get-ExtraTime {
    $textFilter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Text)
    foreach ($item in $window.FindAll($scope,$textFilter)) {
        if ($item.Current.Name -match '^Данные на (\d{1,2}:\d\d:\d\d)') { return $Matches[1] }
    }
    return ''
}
function Test-ExtraRefresh {
    # Observe the actual application timer, without dispatching a synthetic refresh.
    $started = [Diagnostics.Stopwatch]::StartNew()
    $start = ''
    $cycles = 0
    $tab = Wait-PaymentNode $history $button -Enabled
    Focus-ExtraNode $tab
    $before = $tab.Current.BoundingRectangle
    do {
        $now = Get-ExtraTime
        if (!$start -and $now) { $start = $now }
        if ($now -and $now -ne $start) { break }
        Send-ExtraKey $tab Tab -AlreadyFocused
        $next = Wait-PaymentNode 'Расчёт' $button -Enabled
        Send-ExtraKey $next BackTab -AlreadyFocused
        $cycles++
        Start-Sleep -Milliseconds 500
    } while ($started.Elapsed.TotalSeconds -lt 42)
    if (!$start -or !$now -or $start -eq $now) { throw "Scheduled payment refresh not seen: start=$start latest=$now" }
    $after = $tab.Current.BoundingRectangle
    if ([Math]::Abs($before.Top-$after.Top) -gt 1 -or [Math]::Abs($before.Left-$after.Left) -gt 1) {
        throw "Tab moved over payment refresh, $before to $after"
    }
    Test-ExtraPanel $history 'Исходная карточка'
    Send-ExtraKey $tab Tab -AlreadyFocused
    Send-ExtraKey (Wait-PaymentNode 'Расчёт' $button) Enter -AlreadyFocused
    Test-ExtraPanel 'Расчёт' 'Как рассчитаны показатели'
    Send-ExtraKey (Wait-PaymentNode 'Расчёт' $button) BackTab -AlreadyFocused
    Send-ExtraKey $tab Space -AlreadyFocused
    Test-ExtraPanel $history 'Исходная карточка'
    Write-Host "PASS payment extra $mode refresh $start to $now, $cycles Tab/back-Tab pairs, stable tab $before and Enter/Space"
}
function Test-ExtraCurrency {
    Click-ExtraNode (Wait-PaymentNode 'Указать валюту' $button -Enabled)
    $null = Wait-PaymentNode 'Утвердить' $button
    $field = Wait-PaymentNode 'Валюта' $edit -Enabled
    $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($value.Current.Value -ne '' -or $value.Current.IsReadOnly) { throw 'Payment currency was not blank and editable' }
    Focus-ExtraNode $field
    foreach ($letter in @('U','S','D')) { Send-ExtraKey $field $letter -AlreadyFocused }
    if ($value.Current.Value -cne 'USD') { throw "Payment currency input lost: $($value.Current.Value)" }
    # The modal hides the background timestamp from UIA. Check elapsed time
    # here, and record timer evidence separately on the exposed detail view.
    Start-Sleep -Seconds 32
    Assert-PaymentOwner $field
    if ($value.Current.Value -cne 'USD' -or !$field.Current.HasKeyboardFocus) { throw 'Payment currency draft or focus lost' }
    Send-ExtraKey $field Esc -AlreadyFocused
    $null = Wait-PaymentNode $discard $button
    Invoke-PaymentNode 'Закрыть окно «Закрыть без сохранения?»' $button
    Wait-PaymentNode $discard $button -Gone
    if ($value.Current.Value -cne 'USD') { throw 'Payment currency draft was dropped when returning to edit' }
    Send-ExtraKey $field Esc
    Invoke-PaymentNode $discard $button
    Wait-PaymentNode 'Утвердить' $button -Gone
    Test-ExtraPanel $history 'Исходная карточка'
    Assert-PaymentText @('валюта не указана','127450,75')
    Test-ExtraData verify
    Write-Host 'PASS payment extra editor blank currency, U/S/D keys and focus after 32s, Escape keep + discard, SQLite unchanged'
}
function Get-ExtraOrder {
    $kind = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$checkbox)
    return @($window.FindAll($scope,$kind) | ForEach-Object {
        if ($_.Current.Name -match '^Отметить (СБК/ДОГ/.*|0100\d)$') { $Matches[1] }
    }) -join '|'
}
function Test-ExtraOrder {
    $actual = Get-ExtraOrder
    $expected = "$long|01002|01005|01004|01001"
    if ($actual -cne $expected -or @(Get-PaymentNodes $action $button).Count -ne 5) {
        throw "Payment filter, sort or contract order mismatch: $actual"
    }
}
function Test-ExtraMark([string]$Number,[bool]$Set) {
    $label = "Отметить $Number"
    $box = Wait-PaymentNode $label $checkbox -Enabled
    $runtime = $box.GetRuntimeId() -join '.'
    $check = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    $before = $check.Current.ToggleState
    $expected = if ($Set) { [Windows.Automation.ToggleState]::On } else { [Windows.Automation.ToggleState]::Off }
    if ($before -eq $expected -or $before -eq [Windows.Automation.ToggleState]::Indeterminate) {
        throw "Unexpected previous selection mode=$mode row=$Number before=$before expected=$expected"
    }
    Focus-ExtraNode $box
    $owner = Wait-ExtraStageFocus $box $runtime -MarkNumber $Number
    if ($check.Current.ToggleState -ne $before) { throw "Payment selection changed before Space mode=$mode row=$Number" }
    Send-ExtraKey $box Space -AlreadyFocused -ExpectedOwner $owner -ExpectedId $runtime
    # Only observe the original checkbox after Space. UIA can lag the renderer.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner $box
        $live = @(Get-PaymentNodes $label $checkbox)
        if ($live.Count -ne 1 -or ![Windows.Automation.Automation]::Compare($box,$live[0]) -or
            ($live[0].GetRuntimeId() -join '.') -cne $runtime) {
            throw "Payment checkbox changed after Space mode=$mode row=$Number runtime=$runtime matches=$($live.Count)"
        }
        $actual = $check.Current.ToggleState
        if ($actual -eq $expected) { return }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "Payment selection mismatch after one Space mode=$mode row=$Number before=$before expected=$expected actual=$actual runtime=$runtime native=$owner focused=$($box.Current.HasKeyboardFocus) elapsed=$($timer.ElapsedMilliseconds)ms"
}
function Test-ExtraRow([int]$Index,[string]$Number,[string]$Amount,[string]$Paid) {
    Test-ExtraOrder
    Test-ExtraMark $Number $true
    $entry = Wait-PaymentNode $action $button -Enabled -Index $Index
    if ($Index -eq 2) { Send-ExtraKey $entry Enter } else { Click-ExtraNode $entry }
    $null = Wait-PaymentNode $history $button -Enabled
    Assert-PaymentText @("Договор № $Number · АО «Пример»","По карточке $Amount · валюта не указана","По карточке $Paid","не сверено")
    if ($mode -eq 'editor') {
        $null = Wait-PaymentNode 'Указать валюту' $button -Enabled
    } else {
        Assert-PaymentText @('Валюту можно указать в режиме редактора.')
        foreach ($label in @('Указать валюту','Внести оплату','Утвердить')) {
            if (@(Get-PaymentNodes $label $button).Count) { throw "Unexpected viewer command $label" }
        }
    }
    Test-ExtraPanel 'Этапы' 'Срок работ'
    Click-ExtraNode (Wait-PaymentNode $history $button -Enabled)
    Test-ExtraPanel $history 'Исходная карточка'
    Assert-PaymentText @("Частично оплачено · $Paid")
    if ($Index -eq 0) {
        Test-ExtraRefresh
        if ($mode -eq 'editor') { Test-ExtraCurrency }
        Click-ExtraNode (Wait-PaymentNode 'График' $button)
        Test-ExtraPanel 'График' 'Остаток по графику не подтверждён'
        Send-ExtraKey (Wait-PaymentNode 'График' $button) Tab -AlreadyFocused
        Send-ExtraKey (Wait-PaymentNode 'Документы' $button) Enter -AlreadyFocused
        Test-ExtraPanel 'Документы' 'Оснований пока нет.'
        Click-ExtraNode (Wait-PaymentNode 'Поступления' $button)
        Test-ExtraPanel 'Поступления' "В исходной карточке указано $Paid"
        Click-ExtraNode (Wait-PaymentNode $history $button)
        Test-ExtraPanel $history 'Исходная карточка'
        Write-Host "PASS payment extra $mode all six panels including adjacent controls"
    }
    try {
        Send-ExtraKey (Wait-PaymentNode 'Этапы' $button) Enter
        Test-ExtraPanel 'Этапы' 'Срок работ'
    } catch {
        Write-ExtraStageState 'history-to-stages-SendWait' $Index
        throw
    }
    Assert-PaymentText @("Договор № $Number")
    Click-ExtraNode (Wait-PaymentNode $back $button)
    $null = Wait-PaymentNode $action $button -Index 4
    Test-ExtraOrder
    Test-ExtraMark $Number $false
    Write-Host "PASS payment extra $mode row $($Index+1) $Number price=$Amount paid=$Paid, filter + sort + mark retained after return"
}

function Test-ExtraStageEnter([int]$Index,[string]$Number,[switch]$ViaBackTab) {
    # Each route gets a separate visit after all original SendWait cases.
    # Neither route retries a key or rescues a failed transition.
    $route = if ($ViaBackTab) { 'history-to-stages-ShiftTab-SendInput' } else { 'history-to-stages-SendInput' }
    Write-Host "QA_PAYMENT_STAGES step=$route mode=$mode row=$($Index+1) start"
    Test-ExtraOrder
    Click-ExtraNode (Wait-PaymentNode $action $button -Enabled -Index $Index)
    Test-ExtraPanel 'Этапы' 'Срок работ'
    Assert-PaymentText @("Договор № $Number · АО «Пример»")
    $prior = Wait-PaymentNode $history $button -Enabled
    $priorId = $prior.GetRuntimeId() -join '.'
    Click-ExtraNode $prior
    Test-ExtraPanel $history 'Исходная карточка'
    try {
        $target = Wait-PaymentNode 'Этапы' $button -Enabled
        $targetId = $target.GetRuntimeId() -join '.'
        if ($ViaBackTab) {
            # No SetFocus, scrolling or invocation after clicking History.
            $owner = Wait-ExtraStageFocus $prior $priorId
            $step = 0
            foreach ($label in @('Поступления','Документы','График','Этапы')) {
                $next = Wait-PaymentNode $label $button -Enabled
                $nextId = $next.GetRuntimeId() -join '.'
                if (!$nextId -or $nextId -ceq $priorId) { throw 'BLOCKED payment ambiguous tab identity' }
                Send-ExtraKey $prior BackTab -AlreadyFocused -ExpectedOwner $owner -ExpectedId $priorId
                $null = Wait-ExtraStageFocus $next $nextId $owner
                $step++
                Write-Host "QA_PAYMENT_STAGES step=$route mode=$mode row=$($Index+1) ShiftTab=$step target=$label runtime=$nextId"
                $prior = $next
                $priorId = $nextId
            }
            if ($step -ne 4 -or $priorId -cne $targetId) { throw 'Payment Shift+Tab missed the original stages button' }
            Test-ExtraPanel $history 'Исходная карточка'
        } else {
            Focus-ExtraNode $target
            $owner = Wait-ExtraStageFocus $target $targetId
        }
        $live = @(Get-PaymentNodes 'Этапы' $button)
        Assert-PaymentOwner $target
        if ($live.Count -ne 1 -or ![Windows.Automation.Automation]::Compare($target,$live[0]) -or
            ($live[0].GetRuntimeId() -join '.') -cne $targetId -or
            $target.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne [Windows.Automation.ToggleState]::Off -or
            !$target.Current.HasKeyboardFocus -or $target.Current.IsOffscreen -or !$target.Current.IsEnabled) {
            throw 'BLOCKED payment Enter: expected one focused inactive stages tab'
        }
        $sent = [PaymentExtraWindow]::EnterOnce($handle,$app.Id,$owner)
        Write-Host "QA_PAYMENT_STAGES step=$route mode=$mode index=$Index row=$($Index+1) focused=True runtime=$targetId native=$owner sent=$sent"
        if ($sent -ne 2) { throw "Incomplete payment VK_RETURN pair: $sent" }
        Test-ExtraPanel 'Этапы' 'Срок работ'
        Assert-PaymentText @("Договор № $Number · АО «Пример»")
        Assert-PaymentOwner $target
        $null = Wait-ExtraStageFocus $target $targetId $owner
        if (!$target.Current.HasKeyboardFocus -or [PaymentExtraWindow]::KeyboardOwner($handle,$app.Id) -ne $owner) {
            throw 'Payment stages lost focus after VK_RETURN'
        }
    } catch {
        Write-ExtraStageState $route $Index
        throw
    }
    Click-ExtraNode (Wait-PaymentNode $back $button)
    $null = Wait-PaymentNode $action $button -Index 4
    Test-ExtraOrder
    Write-Host "PASS payment extra $mode independent VK_RETURN, events=2, stages active, focus retained, row=$($Index+1) route=$route"
}

function Test-ExtraRole([string]$Mode) {
    $chip = if ($Mode -eq 'editor') { $editorChip } else { $viewerChip }
    $null = Wait-PaymentNode $chip
    Invoke-PaymentNode 'Контроль оплат'
    Invoke-PaymentNode 'Договоры и этапы' $button
    $null = Wait-PaymentNode $action $button
    Invoke-PaymentNode 'Сбросить' $button
    $null = Wait-PaymentNode $action $button -Index 6
    $manager = Wait-PaymentNode 'Ответственный' $combo -Enabled
    Send-ExtraKey $manager Home
    Send-ExtraKey $manager Down -AlreadyFocused
    $null = Wait-PaymentNode 'Отметить 01005' $checkbox
    Wait-PaymentNode 'Отметить 01006' $checkbox -Gone
    if ((Get-ExtraOrder) -cne "$long|01002|01005|01004|01001") {
        Click-ExtraNode (Wait-PaymentNode 'Цена' $button -Enabled)
    }
    Test-ExtraOrder
    Assert-PaymentText @('Оплачено по карточке','127450,75','428,16','15000,00','1000000,00','На сверку','Нет данных')
    try { Test-ExtraWidth }
    catch {
        if ($_.Exception.Message -like 'BLOCKED payment*') { throw }
        Assert-PaymentOwner
        Write-Warning "BLOCKED payment geometry $Mode line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
    }
    Test-ExtraRow 0 $long '1000000,00' '127450,75'
    Test-ExtraRow 2 '01005' '300000,00' '428,16'
    Test-ExtraRow 4 '01001' '100000,00' '15000,00'
    Test-ExtraStageEnter 2 '01005' -ViaBackTab
    Test-ExtraStageEnter 2 '01005'
    Test-ExtraData verify
    Write-Host "PASS payment extra $mode first, middle and last without currency"
}
function Wait-ExtraDisplay($Expected) {
    for ($i=0; $i -lt 48; $i++) {
        Start-Sleep -Milliseconds 150
        if ([SbkUpgradeDisplay]::Current().key -eq $Expected.key) { return }
    }
    throw "Payment display did not reach $($Expected.key)"
}
function Test-ExtraDisplay {
    Assert-PaymentOwner
    if ([SbkUpgradeDisplay]::Count() -ne 1 -or [PaymentExtraWindow]::GetDpiForWindow($handle) -ne 96) {
        throw 'BLOCKED payment: expected one hosted virtual screen and 100% DPI'
    }
    $originalMode = [SbkUpgradeDisplay]::Current()
    $full = [SbkUpgradeDisplay]::All() | Where-Object {
        $_.resolution -eq '1920x1080' -and $_.bits -eq $originalMode.bits -and $_.flags -eq $originalMode.flags
    } | Sort-Object -Property @{ Expression={ [Math]::Abs($_.hz - $originalMode.hz) } } | Select-Object -First 1
    if (!$full -or [SbkUpgradeDisplay]::Change($full,$true) -ne 0 -or
        [SbkUpgradeDisplay]::Change($originalMode,$true) -ne 0) { throw 'BLOCKED payment: display or rollback unsupported' }
    $switch = $originalMode.key -ne $full.key
    try {
        if ($switch -and [SbkUpgradeDisplay]::Change($full,$false) -ne 0) { throw 'Display switch failed' }
        Wait-ExtraDisplay $full
        Start-Sleep -Milliseconds 550
        Assert-PaymentOwner
        Write-Host "QA_PAYMENT_SCREEN before=$($originalMode.key) active=$($full.key)"
        $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        [PaymentExtraWindow]::Size($handle,$app.Id,1360,910,$work.Left,$work.Top,$work.Width,$work.Height)
        Start-Sleep -Milliseconds 320
        Test-ExtraRole editor
        Invoke-PaymentNode 'Настройки'
        Invoke-PaymentNode 'Перейти в режим просмотра'
        $null = Wait-PaymentNode $viewerChip
        Test-ExtraRole viewer
    } finally {
        if ($switch) {
            for ($attempt=0; $attempt -lt 2; $attempt++) {
                try {
                    $restore = [SbkUpgradeDisplay]::Change($originalMode,$false)
                    Wait-ExtraDisplay $originalMode
                    break
                } catch {
                    Write-Warning "Payment display restore code=$restore attempt=$attempt"
                    if ($attempt -eq 1) { throw }
                }
            }
        }
        Wait-ExtraDisplay $originalMode
        Write-Host "PASS payment extra restored display $($originalMode.key)"
    }
}

# Reuse the primary payment verifier on two *new* child folders. The parent
# PaymentCheck folder is also the allowed destination of the file-dialog helper.
function Test-InteractionData([ValidateSet('prepare','unchanged','write','partial','xlsx')][string]$Step,[string]$Book='') {
    $checker = @'
import json, os, re, runpy, sys, time
from pathlib import Path
assert __debug__ and sys.platform == 'win32' and os.environ.get('GITHUB_ACTIONS') == 'true'
assert os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted' and os.environ.get('RUNNER_OS') == 'Windows'
assert re.fullmatch('[a-f0-9]{40}',os.environ['CANDIDATE_COMMIT'])
program, case, step = sys.argv[1:4]
assert case in ('Files','Recovery')
base = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade'
parent = base / 'PaymentCheck'
root = parent / ('Extra' + case)
workspace = root / 'ProductData'
profile = root / 'BrowserProfile'
qa = runpy.run_path(program)
original = base / 'ProductData' / qa['MODULE_DB']
target = workspace / qa['MODULE_DB']
marker = base / 'ProductData/staff/attachments/qa-proof.txt'
assert all(p.resolve()==p for p in (target,original,profile,marker))
assert Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve()==workspace
assert Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve()==profile
assert marker.read_text(encoding='utf-8')=='\u0421\u0432\u0438\u0434\u0435\u0442\u0435\u043b\u044c\u0441\u0442\u0432\u043e \u2116 001. \u0423\u0447\u0435\u0431\u043d\u044b\u0439 \u043d\u0430\u0431\u043e\u0440'
if step=='prepare':
    parent.mkdir(exist_ok=True)
    qa['prepare'](root, original, target)
index = int(step in ('write','partial'))
deadline=time.monotonic()+6
while True:
    state = qa['read'](target)
    if step!='write' or state['ledger']['revision'] or time.monotonic()>deadline: break
    time.sleep(.14)
qa['verify'](root,state,index)
saved = root / (qa['PHASES'][index]+'.json')
if step in ('prepare','write'):
    with saved.open('x',encoding='utf-8') as out: json.dump(state,out)
else:
    assert state==json.loads(saved.read_text(encoding='utf-8'))
if step=='xlsx':
    book=Path(sys.argv[4])
    assert book.resolve()==book and book.is_relative_to(root) and book.suffix=='.xlsx'
    assert qa['check_xlsx'](book,0)==11
    print('PASS payment ExtraFiles XLSX plan 11 sheets, 00042, work 70%, accepted 40%, paid 0%, left 100000, path chars',len(str(book)))
print('PASS payment Extra'+case,'SQLite',step,'receipts',len(state['ledger']['operations']),'history',len(state['history']),'audits',len(state['ledger']['audit']))
'@
    $checker | python -I -B '-' (Join-Path $PSScriptRoot 'upgrade_payments.py') $Case $Step $Book
    if ($LASTEXITCODE -ne 0) { throw "Database or file mismatch $Case $Step" }
}
function Wait-InteractionState([string]$Label,$Kind=$button,[bool]$Enabled=$true,[int]$Seconds=15) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        try {
            $found = @(Get-PaymentNodes $Label $Kind)
            if ($found.Count -eq 1 -and $found[0].Current.IsEnabled -eq $Enabled) { return $found[0] }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 140
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timeout for payment control $Label enabled=$Enabled count=$($found.Count)"
}
function Show-InteractionCard {
    Invoke-PaymentNode 'Реестр договоров'
    Invoke-PaymentNode 'Этапы и оплаты по договору 00042' $button
    $null = Wait-PaymentNode $history $button
    Assert-PaymentText @('Выполнено70%','Принято40%','Оплачено0%','Осталосьпоцене100000,00₽')
}
function Set-InteractionField([string]$Label,[string]$Text) {
    if ($Label -notin @('Подтверждение: введите НАЗНАЧИТЬ ВЛАДЕЛЬЦА','Сумма, RUB','Номер документа','Основание подтверждения')) {
        throw 'Unexpected interaction field'
    }
    $item = Wait-InteractionState $Label $edit
    Assert-PaymentOwner $item
    $item.SetFocus()
    $value = $item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($value.Current.IsReadOnly -or $item.Current.IsPassword) { throw "Unexpected payment input type $Label" }
    $value.SetValue($Text)
    Start-Sleep -Milliseconds 170
}
function Set-InteractionOwner([ValidateSet('Новый пароль владельца','Повторите пароль владельца','Пароль владельца для отключения')][string]$Label) {
    if ($Case -ne 'Recovery' -or $workspace -cne (Join-Path $base 'PaymentCheck\ExtraRecovery\ProductData') -or
        $profilePath -cne (Join-Path $base 'PaymentCheck\ExtraRecovery\BrowserProfile') -or $temporarySecret -cnotmatch '^[a-f0-9]{32}$') {
        throw 'Expected a separate payment owner and test profile'
    }
    $field = Wait-InteractionState $Label $edit
    Focus-ExtraNode $field
    Assert-PaymentOwner $field
    if (!$field.Current.HasKeyboardFocus -or !$field.Current.IsEnabled -or !$field.Current.IsPassword) {
        throw 'No verified masked field on isolated child'
    }
    [Windows.Forms.SendKeys]::SendWait($temporarySecret)
    Start-Sleep -Milliseconds 200
}
function Get-InteractionDiagnosticsCommand {
    # The application toolbar and the dialog header share this accessible name.
    # Walk from the payment close button to the nearest common ancestor of
    # the two header controls; do not broaden the search to the document.
    $label = 'Связь и диагностика'
    $filter = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$label),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button))
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $anchor = Wait-InteractionState 'Закрыть окно «Внести оплату»'
        Assert-PaymentOwner $anchor
        $parent = $anchor
        try {
            for ($depth=1; $depth -le 6; $depth++) {
                $parent = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($parent)
                if (!$parent -or $parent.Current.ControlType -eq [Windows.Automation.ControlType]::Document -or
                    $parent.Current.NativeWindowHandle -eq $handle.ToInt32()) { break }
                $found = @($parent.FindAll($scope,$filter) | Where-Object {
                    $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and !$_.Current.BoundingRectangle.IsEmpty
                })
                if ($found.Count -eq 1) {
                    Assert-PaymentOwner $found[0]
                    Write-Host "QA_PAYMENT_DIAGNOSTICS near payment close, depth=$depth bounds=$($found[0].Current.BoundingRectangle)"
                    return $found[0]
                }
                if ($found.Count -gt 1 -or $parent.Current.Name -ceq 'Внести оплату') { break }
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 140
    } while ($clock.Elapsed.TotalSeconds -lt 6)
    throw 'BLOCKED payment: could not isolate the diagnostics button in the payment dialog'
}
function Show-InteractionDiagnostics([switch]$Close) {
    $dismiss = 'Закрыть окно «Связь и диагностика»'
    if ($Close) {
        Invoke-PaymentNode $dismiss $button
        Wait-PaymentNode $dismiss $button -Gone
        $null = Wait-PaymentNode 'Закрыть окно «Внести оплату»' $button
    } else {
        Wait-PaymentNode $dismiss $button -Gone
        $command = Get-InteractionDiagnosticsCommand
        $invoke = $command.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
        Assert-PaymentOwner $command
        $invoke.Invoke()
        $null = Wait-PaymentNode $dismiss $button -Enabled
    }
}
function Assert-InteractionDraft([ValidateSet('editor','viewer','regained')][string]$State) {
    $enabled = $State -ne 'viewer'
    $null = Wait-InteractionState 'Записать платёж' $button $enabled
    $fields = @{'Сумма, RUB'='15000'; 'Номер документа'='001'; 'Основание подтверждения'='QA 001'; 'Сумма части'='15000'}
    foreach ($label in $fields.Keys) {
        $field = Wait-InteractionState $label $edit $enabled
        $actual = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if ($label -like 'Сумма*') { $actual = $actual -replace '\s','' -replace '[,.]00$','' }
        if ($actual -cne $fields[$label]) { throw "Changed $label in $State" }
    }
    if (!$enabled) { Assert-PaymentText @('Редактирование недоступно. Данные не записаны.') }
    Test-InteractionData unchanged
    Write-Host "PASS payment ExtraRecovery $State draft=001 RUB=15000 allocated=15000 enabled=$enabled"
}

function Test-InteractionViewerEnter {
    Assert-InteractionDraft viewer
    $post = Wait-InteractionState 'Записать платёж' $button $false
    $pattern = $null
    if ($post.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
        Assert-PaymentOwner $post
        if ($post.Current.IsEnabled) { throw 'Viewer save became enabled' }
        try {
            $pattern.Invoke()
            Write-Host 'QA_PAYMENT_VIEWER disabled invocation returned, checking form and database'
        } catch {
            if ($_.Exception.GetBaseException() -isnot [Windows.Automation.ElementNotEnabledException]) { throw }
            Write-Host 'PASS payment ExtraRecovery viewer UIA refused disabled save'
        }
    }
    # Disabled inputs cannot be focused. Only press Enter on the owned
    # dialog section (tabindex=-1), never its Close, Cancel or diagnostic button.
    $dialog = @(Get-PaymentNodes 'Внести оплату' | Where-Object {
        $_.Current.ControlType -in @([Windows.Automation.ControlType]::Window,
            [Windows.Automation.ControlType]::Pane,[Windows.Automation.ControlType]::Group) -and
        $_.FindFirst($scope,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty,'Записать платёж'))
    })
    $sent = $false
    if ($dialog.Count -eq 1) {
        $target = $dialog[0]
        Assert-PaymentOwner $target
        try { $target.SetFocus() }
        catch { Write-Warning 'Viewer dialog container cannot receive keyboard focus' }
        Start-Sleep -Milliseconds 180
        if ($target.Current.HasKeyboardFocus -and $target.Current.IsEnabled -and !$target.Current.IsOffscreen) {
            Send-ExtraKey $target Enter -AlreadyFocused
            $sent = $true
        }
    }
    Start-Sleep -Milliseconds 450
    Assert-InteractionDraft viewer
    if ($sent) {
        Write-Host 'PASS payment ExtraRecovery viewer Enter on focused payment dialog, disabled inputs, retained 001 and 15000, zero writes'
    } else {
        Write-Warning "BLOCKED payment ExtraRecovery viewer Enter: disabled fields and no uniquely focused payment dialog, matches=$($dialog.Count)"
    }
}
function Test-InteractionRecovery {
    $temporarySecret = [guid]::NewGuid().ToString('N')
    try {
        Invoke-PaymentNode 'Настройки'
        $null = Wait-PaymentNode $workspace
        $null = Wait-PaymentNode $editorChip $button
        Invoke-PaymentNode 'Администрирование сетевой папки' $button
        Set-InteractionOwner 'Новый пароль владельца'
        Set-InteractionOwner 'Повторите пароль владельца'
        Set-InteractionField 'Подтверждение: введите НАЗНАЧИТЬ ВЛАДЕЛЬЦА' 'НАЗНАЧИТЬ ВЛАДЕЛЬЦА'
        $null = Wait-PaymentNode $workspace
        Invoke-PaymentNode 'Настроить владельца' $button
        $null = Wait-InteractionState 'Пароль владельца для отключения' $edit $true 25
        Write-Host 'PASS payment ExtraRecovery temporary owner set in isolated workspace'
        Show-InteractionCard
        Invoke-PaymentNode 'Внести оплату' $button
        $null = Wait-InteractionState 'Записать платёж'
        Set-InteractionField 'Сумма, RUB' '15000'
        Set-InteractionField 'Номер документа' '001'
        Set-InteractionField 'Основание подтверждения' 'QA 001'
        Assert-PaymentText @('Распределено·15000,00₽','Осталось100000,00₽→85000,00₽')
        Assert-InteractionDraft editor

        Show-InteractionDiagnostics
        Set-InteractionOwner 'Пароль владельца для отключения'
        Invoke-PaymentNode 'Отключить связь на этом компьютере' $button
        $null = Wait-InteractionState 'Подключить в режиме просмотра' $button $true 45
        $null = Wait-PaymentNode 'Отключено на этом компьютере'
        Show-InteractionDiagnostics -Close
        if (@(Get-PaymentNodes 'Записать платёж' $button | Where-Object { $_.Current.IsEnabled }).Count) {
            throw 'Payment write exposed during pause'
        }
        Test-InteractionData unchanged
        Write-Host 'PASS payment ExtraRecovery paused, original form still open, no active save or database changes'

        Show-InteractionDiagnostics
        Invoke-PaymentNode 'Подключить в режиме просмотра' $button
        $null = Wait-InteractionState 'Войти в обычный режим редактора' $button $true 35
        $null = Wait-PaymentNode 'Подключение восстановлено в режиме просмотра. Для редактирования потребуется отдельный обычный вход.'
        Show-InteractionDiagnostics -Close
        Test-InteractionViewerEnter

        Show-InteractionDiagnostics
        Invoke-PaymentNode 'Вернуться к редактированию' $button
        Invoke-PaymentNode 'Войти в обычный режим редактора' $button
        $null = Wait-PaymentNode 'Режим редактора активен'
        Show-InteractionDiagnostics -Close
        Assert-InteractionDraft regained
        Send-ExtraKey (Wait-InteractionState 'Номер документа' $edit) Enter
        Wait-PaymentNode 'Записать платёж' $button -Gone
        Assert-PaymentText @('Оплачено15%','Осталосьпоцене85000,00₽')
        Test-InteractionData write
        Start-Sleep -Milliseconds 500
        Test-InteractionData partial
        Write-Host 'PASS payment ExtraRecovery editor Enter in document field, one payment 001, 15000, due 25000 and 85000'
    } finally { $temporarySecret = $null }
}

function Invoke-InteractionPicker([string]$Label,[string]$Title,[string]$Task,[string]$Path) {
    Invoke-PaymentNode $Label $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action $Task -Path $Path
    Start-Sleep -Milliseconds 250
    $null = Wait-InteractionState $Label $button $true 20
}
function Test-InteractionExport([string]$Mode) {
    $book = Join-Path $exchange "Расчёт оплаты с этапами $Mode.xlsx"
    $title = 'Сохранить отчёт по оплатам'
    $before = @(Get-ChildItem -LiteralPath $exchange -File).Count
    Invoke-InteractionPicker 'В Excel' $title Cancel
    if (Test-Path -LiteralPath $book) { throw 'Report created after cancellation' }
    if ($before -ne @(Get-ChildItem -LiteralPath $exchange -File).Count) { throw 'Output folder changed after cancellation' }
    Test-InteractionData unchanged
    Invoke-InteractionPicker 'В Excel' $title Save $book
    if (!(Test-Path -LiteralPath $book -PathType Leaf)) { throw "Missing $Mode payment report after Save" }
    Test-InteractionData xlsx $book
    Write-Host "PASS payment ExtraFiles $Mode cancel Save, retry XLSX pathChars=$($book.Length), workbook and SQLite verified"
}
function Test-InteractionImport([string]$Mode) {
    $title = 'Выписка или сводные суммы'
    $close = 'Закрыть окно «Импорт поступлений»'
    $csv = Join-Path $exchange "Учебная выписка $Mode.csv"
    $sample = @'
Дата;Сумма;ID договора;Номер документа;Валюта
20.12.2026;12345,67;11111111-1111-4111-8111-111111111111;00017;RUB
31.02.2026;120,00;11111111-1111-4111-8111-111111111111;00018;RUB
'@
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($sample)
    $stream = [IO.File]::Open($csv,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $stream.Write($bytes,0,$bytes.Length) } finally { $stream.Dispose() }
    $hash = (Get-FileHash -LiteralPath $csv -Algorithm SHA256).Hash
    Invoke-PaymentNode $back $button
    Invoke-PaymentNode 'Платежи' $button
    Invoke-PaymentNode 'Импорт XLSX / CSV' $button
    $null = Wait-PaymentNode $close $button
    Invoke-InteractionPicker 'Выбрать файл' $title Cancel
    Assert-PaymentText @('Для сопоставления нужны дата, сумма')
    $null = Wait-InteractionState 'Записать операции (0)' $button $false
    Test-InteractionData unchanged
    Write-Host "PASS payment ExtraFiles $Mode cancel CSV selection, empty dialog, zero operations"

    # Lock only the bytes of this synthetic regular file. The owned picker
    # can still select it, but the application read must fail on Windows.
    $stream = [IO.File]::Open($csv,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::ReadWrite)
    try {
        $stream.Lock(0,$stream.Length)
        try {
            Invoke-InteractionPicker 'Выбрать файл' $title Open $csv
            Assert-PaymentText @('Ошибка чтения CSV.')
            $null = Wait-InteractionState 'Записать операции (0)' $button $false
            Test-InteractionData unchanged
            Write-Host "PASS payment ExtraFiles $Mode locked CSV read reported, no operation enabled, no writes"
        } finally { $stream.Unlock(0,$stream.Length) }
    } finally { $stream.Dispose() }

    Invoke-PaymentNode 'Выбрать файл' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Open -Path $csv
    $null = Wait-InteractionState 'Другой файл'
    Assert-PaymentText @([IO.Path]::GetFileName($csv),'Сопоставлено','Нужна корректная дата.','12345,67','00042')
    if ((Get-PaymentText).Contains('ОшибкачтенияCSV.')) { throw 'Import retained an old error after retry' }
    $null = Wait-InteractionState 'Записать операции (1)' $button ($Mode -eq 'editor')
    Invoke-PaymentNode $close $button
    Wait-PaymentNode $close $button -Gone
    if ((Get-FileHash -LiteralPath $csv -Algorithm SHA256).Hash -ne $hash) { throw 'Input CSV changed' }
    Test-InteractionData unchanged
    Write-Host "PASS payment ExtraFiles $Mode retry same CSV pathChars=$($csv.Length), 00042=12345.67, invalid date rejected, access and source SHA256 verified"
}
function Test-InteractionFiles {
    $prefix = Join-Path $root 'Договоры и поступления '
    if ($prefix.Length -gt 198) { throw 'Unexpected path length for isolated file exchange' }
    $exchange = $prefix + ('АБВГД0123456789' * 14).Substring(0,198-$prefix.Length)
    if ($exchange.Length -ne 198 -or (Test-Path -LiteralPath $exchange)) {
        throw 'Expected a fresh long path for the file exchange'
    }
    $null = [IO.Directory]::CreateDirectory($exchange)
    foreach ($role in @('editor','viewer')) {
        if ($role -eq 'viewer') {
            Invoke-PaymentNode 'Настройки'
            Invoke-PaymentNode 'Перейти в режим просмотра'
            $null = Wait-PaymentNode $viewerChip
        }
        Show-InteractionCard
        Test-InteractionExport $role
        Test-InteractionImport $role
    }
}

function Start-PaymentExtraSession([ValidateSet('Layout','Recovery','Files')][string]$Case) {
    $root = if ($Case -eq 'Layout') { Join-Path $base 'PaymentExtra' } else { Join-Path $base "PaymentCheck\Extra$Case" }
    if ((Test-Path -LiteralPath $root) -or (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
        throw "Expected a new $Case directory and no running application"
    }
    $workspace = Join-Path $root 'ProductData'
    $profilePath = Join-Path $root 'BrowserProfile'
    $webProcesses = @{}
    $window = $null
    $handle = [IntPtr]::Zero
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    if ($Case -eq 'Layout') { Test-ExtraData prepare } else { Test-InteractionData prepare }
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Payment extra app exited early' }
            Start-Sleep -Milliseconds 160
            $app.Refresh()
            $handle = $app.MainWindowHandle
        } while ((!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 45000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'Payment extra session did not start' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Invoke-PaymentNode 'О программе'
        Invoke-PaymentNode 'Техническая справка о сборке'
        $info = Wait-PaymentNode 'Информация о сборке' $edit
        if (!$info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value.Contains($Revision)) {
            throw 'Unexpected payment build'
        }
        $null = Wait-PaymentNode $editorChip
        Write-Host "PASS payment extra isolated $Revision editor pid=$($app.Id)"
        switch ($Case) {
            'Layout' { Test-ExtraDisplay }
            'Files' { Test-InteractionFiles }
            'Recovery' { Test-InteractionRecovery }
        }
    } catch {
        Write-Warning "Payment extra line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message) $($_.ScriptStackTrace)"
        try {
            Assert-PaymentOwner
            $detail = if ($Case -eq 'Recovery') { 'Private owner and payment fields omitted' } else { Get-PaymentText }
            Write-Host ('QA_PAYMENT_EXTRA_UI ' + $detail.Substring([Math]::Max(0,$detail.Length-1900)))
            foreach ($close in @('Закрыть окно «Связь и диагностика»','Закрыть окно «Импорт поступлений»','Закрыть окно «Внести оплату»')) {
                if (@(Get-PaymentNodes $close $button).Count -eq 1) {
                    Invoke-PaymentNode $close $button
                    Start-Sleep -Milliseconds 300
                }
            }
            if (@(Get-PaymentNodes 'Утвердить' $button).Count -and !(Get-PaymentNodes $discard $button)) {
                Invoke-PaymentNode 'Отмена' $button
                Start-Sleep -Milliseconds 300
            }
            if (@(Get-PaymentNodes $discard $button).Count) { Invoke-PaymentNode $discard $button }
        } catch { Write-Warning "Payment extra diagnostics failed: $($_.Exception.Message)" }
        throw
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
                !$app.CloseMainWindow() -or !$app.WaitForExit(15000))) {
            throw 'Payment extra child did not close normally'
        }
        foreach ($webProcess in $webProcesses.Values) { $webProcess.Dispose() }
        $app.Dispose()
    }
    if ($Case -eq 'Layout') { Test-ExtraData verify }
    elseif ($Case -eq 'Recovery') { Test-InteractionData partial }
    else { Test-InteractionData unchanged }
    Write-Host "PASS payment extra $Case closed and verified $Revision"
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$priorDpi = [PaymentExtraWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
try {
    $cases = switch ($Suite) {
        'All' { 'Layout'; 'Recovery'; 'Files' }
        'Interactions' { 'Recovery'; 'Files' }
        default { $Suite }
    }
    foreach ($caseName in $cases) {
        try {
            Start-PaymentExtraSession $caseName
        } catch {
            if ((Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
                $_.Exception.Message -like 'BLOCKED payment*' -or
                $_.Exception.Message -like '*restore*') { throw }
            $issues.Add("$caseName $($_.Exception.Message)")
            Write-Warning "Payment $caseName failed: $($_.Exception.Message)"
        }
    }
    if ($issues.Count) { throw ($issues -join ' | ') }
} finally {
    if ($priorDpi -ne [IntPtr]::Zero) { $null = [PaymentExtraWindow]::SetThreadDpiAwarenessContext($priorDpi) }
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $sourceHash) { throw 'Original upgraded contract database changed' }
    Write-Host 'PASS payment extra original contract SQLite SHA-256 unchanged'
}
Write-Host "PASS payment extra installed suite=$Suite $Revision"
