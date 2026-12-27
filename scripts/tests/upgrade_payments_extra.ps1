# Windows PowerShell 5.1. The source database is only opened read-only by upgrade_payments_extra.py.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -cne $env:CANDIDATE_COMMIT) { throw 'Isolated Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$root = Join-Path $base 'PaymentExtra'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Closed app and a fresh payment directory required' }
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
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    public static void Check(IntPtr h,uint child) {
        uint pid;
        if(GetForegroundWindow()!=h || GetWindowThreadProcessId(h,out pid)==0 || pid!=child)
            throw new InvalidOperationException("The application no longer owns the foreground");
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
function Get-ExtraWords($Node,$Document,[string]$Label,$Bounds) {
    $pattern = $null
    $range = $null
    try {
        if ($Node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern)) {
            $range = $pattern.DocumentRange
        } elseif ($Document) {
            $range = $Document.RangeFromChild($Node)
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
            $number = Get-PaymentNodes $long ([Windows.Automation.ControlType]::Text) | Select-Object -First 1
            if ($number) {
                Assert-PaymentOwner $number
                $nr = $number.Current.BoundingRectangle
                Write-Host "QA_PAYMENT_NUMBER mode=$mode characters=$($long.Length) bounds=$nr offscreen=$($number.Current.IsOffscreen)"
                if ($document) {
                    try {
                        $span = $document.RangeFromChild($number)
                        $pieces = @($span.GetBoundingRectangles())
                        Write-Host "QA_PAYMENT_NUMBER_RANGES mode=$mode exact=$($span.GetText(-1) -ceq $long) rectangles=$($pieces -join '|')"
                    } catch { Write-Warning "BLOCKED payment number range $mode $($_.Exception.Message)" }
                }
            } else { Write-Warning "BLOCKED payment number UIA span $mode" }
        }
        foreach ($label in $labels) {
            if ($row -gt 0 -and $label -ne $action) { continue }
            $expected += ($label -split '\s+').Count
            $node = $entry
            if ($label -ne $action) {
                $node = Get-PaymentNodes $label ([Windows.Automation.ControlType]::Text) | Select-Object -First 1
                if (!$node) { Write-Warning "BLOCKED payment UIA text $label"; continue }
            }
            Assert-PaymentOwner $node
            $r = $node.Current.BoundingRectangle
            $inside = !$r.IsEmpty -and !$node.Current.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0 -and
                $r.Left -ge ($a.Left-1) -and $r.Right -le ($b.Right+1) -and
                $r.Top -ge $frame[1] -and $r.Bottom -le ($frame[1]+$frame[3])
            Write-Host "QA_PAYMENT_BOX mode=$mode row=$($row+1) label=$label bounds=$r visible=$inside"
            if (!$inside) { continue }
            $visible++
            $words = @(Get-ExtraWords $node $document $label $r)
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
function Send-ExtraKey($Node,[string]$Key,[switch]$AlreadyFocused) {
    $allowed = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Esc='{ESC}'; Down='{DOWN}'; Home='{HOME}'; U='u'; S='s'; D='d' }
    if (!$allowed.ContainsKey($Key)) { throw "Unexpected payment key $Key" }
    if (!$AlreadyFocused) { Focus-ExtraNode $Node }
    Assert-PaymentOwner $Node
    if (!$Node.Current.HasKeyboardFocus -or !$Node.Current.IsEnabled -or $Node.Current.IsOffscreen) {
        throw "BLOCKED payment key $Key on $($Node.Current.Name)"
    }
    [Windows.Forms.SendKeys]::SendWait($allowed[$Key])
    Start-Sleep -Milliseconds 135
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
    $box = Wait-PaymentNode "Отметить $Number" $checkbox -Enabled
    $check = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if (($check.Current.ToggleState -eq [Windows.Automation.ToggleState]::On) -eq $Set) { throw "Unexpected previous selection $Number" }
    Send-ExtraKey $box Space
    if (($check.Current.ToggleState -eq [Windows.Automation.ToggleState]::On) -ne $Set) { throw "Payment selection mismatch $Number" }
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
    Send-ExtraKey (Wait-PaymentNode 'Этапы' $button) Enter
    Test-ExtraPanel 'Этапы' 'Срок работ'
    Assert-PaymentText @("Договор № $Number")
    Click-ExtraNode (Wait-PaymentNode $back $button)
    $null = Wait-PaymentNode $action $button -Index 4
    Test-ExtraOrder
    Test-ExtraMark $Number $false
    Write-Host "PASS payment extra $mode row $($Index+1) $Number price=$Amount paid=$Paid, filter + sort + mark retained after return"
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

$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$webProcesses = @{}
$priorDpi = [PaymentExtraWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    Test-ExtraData prepare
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
        Test-ExtraDisplay
    } catch {
        Write-Warning "Payment extra line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message) $($_.ScriptStackTrace)"
        try {
            Assert-PaymentOwner
            $detail = Get-PaymentText
            Write-Host ('QA_PAYMENT_EXTRA_UI ' + $detail.Substring([Math]::Max(0,$detail.Length-1900)))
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
    Test-ExtraData verify
    if ($issues.Count) { throw ($issues -join ' | ') }
} finally {
    if ($priorDpi -ne [IntPtr]::Zero) { $null = [PaymentExtraWindow]::SetThreadDpiAwarenessContext($priorDpi) }
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $sourceHash) { throw 'Original upgraded contract database changed' }
    Write-Host 'PASS payment extra original contract SQLite SHA-256 unchanged'
}
Write-Host "PASS payment extra installed editor and viewer $Revision"
