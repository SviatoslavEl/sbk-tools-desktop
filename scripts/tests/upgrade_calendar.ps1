# Windows PowerShell 5.1. Isolated installed-app check on a disposable GitHub Windows desktop.
param([switch]$PrepareOriginal)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'GitHub-hosted Windows candidate required' }

$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData'
$proof = Join-Path $source 'staff\attachments\qa-proof.txt'
$baseline = 'def16fda08e106cb408a303143c24073f9540c98'
$revision = if ($PrepareOriginal) { $baseline } else { $env:CANDIDATE_COMMIT }
if ($env:CANDIDATE_COMMIT -eq $baseline -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    !(Test-Path -LiteralPath $proof -PathType Leaf) -or
    [IO.File]::ReadAllText($proof) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Fresh calendar workspace and verified synthetic upgrade fixture required'
}
function Assert-CalendarClosed {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Close the previous test session first' }
}
function Read-CalendarFixtureHashes {
    $files = @(Get-ChildItem -LiteralPath $source -File -Recurse -Filter 'data.sqlite3' | Sort-Object FullName)
    if ($files.Count -lt 7) { throw 'Incomplete source dataset' }
    foreach ($file in $files) { $file.FullName + '=' + (Get-FileHash -LiteralPath $file.FullName).Hash }
    (Get-FileHash -LiteralPath $proof).Hash
}
Assert-CalendarClosed
$before = @(Read-CalendarFixtureHashes)
function Set-CalendarProfile([switch]$Create) {
    Assert-CalendarClosed
    if ($Create) {
        if (Test-Path -LiteralPath $testRoot) { throw 'Refusing to overwrite an existing calendar profile' }
        New-Item -ItemType Directory -Path $workspace,$browserFolder -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $source 'staff') -Destination (Join-Path $workspace 'staff') -Recurse
    }
    if (!(Test-Path -LiteralPath $browserFolder -PathType Container) -or
        !(Test-Path -LiteralPath (Join-Path $workspace 'staff\data.sqlite3') -PathType Leaf)) {
        throw 'Missing isolated calendar profile or staff fixture'
    }
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $browserFolder
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbkCalendarFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint type);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out Point p);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, KeyInput[] events, int size);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiState state);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder result, int capacity);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    // x64 INPUT is 40 bytes. KEYBDINPUT starts at offset 8 within its union.
    [StructLayout(LayoutKind.Explicit, Size=40)] struct KeyInput {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(12)] public uint flags;
    }
    public static IntPtr KeyboardOwner(IntPtr window, uint expected) {
        return KeyboardOwner(window,expected,false);
    }
    public static IntPtr KeyboardOwner(IntPtr window, uint expected, bool settling) {
        uint pid;
        GuiState state = new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if (window==IntPtr.Zero || GetForegroundWindow()!=window ||
            GetWindowThreadProcessId(window,out pid)==0 || pid!=expected ||
            !GetGUIThreadInfo(0,ref state) || state.active!=window ||
            (state.focus==IntPtr.Zero ? !settling : state.focus!=window && GetAncestor(state.focus,2)!=window) ||
            state.menu!=IntPtr.Zero || state.move!=IntPtr.Zero || state.capture!=IntPtr.Zero || GetForegroundWindow()!=window)
            throw new InvalidOperationException("BLOCKED calendar keyboard owner changed");
        return state.focus;
    }
    public static string KeyboardClass(IntPtr owner) {
        if (owner==IntPtr.Zero) return "";
        var text = new System.Text.StringBuilder(256);
        return GetClassName(owner,text,text.Capacity)>0 ? text.ToString() : "";
    }
    public static void CheckKeyboard(IntPtr window, uint expected, IntPtr owner) {
        foreach (int k in new int[] { 9,0x10,0x11,0x12,0x20,0x5B,0x5C })
            if (GetAsyncKeyState(k)<0) throw new InvalidOperationException("BLOCKED a key is already down");
        IntPtr live = KeyboardOwner(window,expected);
        if (live!=owner)
            throw new InvalidOperationException("BLOCKED calendar focus moved to another child: "+
                owner+"/"+KeyboardClass(owner)+" -> "+live+"/"+KeyboardClass(live));
    }
    public static uint SendPair(IntPtr window, uint expected, IntPtr owner, ushort key) {
        bool navigation = key==0x23 || key==0x24; // End, Home
        if (IntPtr.Size!=8 || (key!=9 && key!=0x20 && !navigation) || GetAsyncKeyState(key)<0)
            throw new InvalidOperationException("BLOCKED unexpected calendar input");
        uint flags = navigation ? 1u : 0u;
        KeyInput[] pair = { new KeyInput {type=1,key=key,flags=flags}, new KeyInput {type=1,key=key,flags=flags|2u} };
        CheckKeyboard(window,expected,owner);
        // One batch only. Never send a retry or a separate release to a new focus owner.
        return SendInput(2,pair,40);
    }
    [DllImport("user32.dll")] public static extern uint GetDoubleClickTime();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
    // Compare individual pixels only inside the foreground test window. No screenshots.
    public static int Rgb(IntPtr handle, uint pid, int x, int y) {
        if (!OwnsPoint(handle,pid,x,y)) return -1;
        IntPtr dc = GetDC(IntPtr.Zero);
        if (dc == IntPtr.Zero) throw new InvalidOperationException("Screen DC unavailable");
        try {
            uint bgr = GetPixel(dc,x,y);
            if (bgr == 0xffffffff) throw new InvalidOperationException("Calendar pixel unavailable");
            return (int)(((bgr & 255) << 16) | (bgr & 0xff00) | ((bgr >> 16) & 255));
        } finally { ReleaseDC(IntPtr.Zero,dc); }
    }
    // Require a continuous section of the actual #4338ca outline, not the cell border.
    static int RingSide(IntPtr h, uint pid, int x, int y, int dx, int dy) {
        for (int d=1; d<=10; d++) {
            int u=x+d*dx, v=y+d*dy;
            if (Rgb(h,pid,u,v)==0x4338ca && Rgb(h,pid,u+dy*10,v+dx*10)==0x4338ca &&
                Rgb(h,pid,u-dy*10,v-dx*10)==0x4338ca) return 1;
        }
        return 0;
    }
    public static int RingSides(IntPtr h, uint pid, int l, int t, int r, int b) {
        int x=(l+r)/2, y=(t+b)/2;
        return RingSide(h,pid,l,y,-1,0) + RingSide(h,pid,r,y,1,0) +
            RingSide(h,pid,x,t,0,-1) + RingSide(h,pid,x,b,0,1);
    }
    public static bool OwnsPoint(IntPtr handle, uint expected, int x, int y) {
        uint pid;
        return handle != IntPtr.Zero && GetForegroundWindow() == handle &&
            GetWindowThreadProcessId(handle, out pid) != 0 && pid == expected &&
            GetAncestor(WindowFromPhysicalPoint(new Point { x=x, y=y }), 2) == handle;
    }
    public static void Move(IntPtr handle, uint expected, int x, int y) {
        if (!OwnsPoint(handle, expected, x, y) || !SetPhysicalCursorPos(x, y))
            throw new InvalidOperationException("Blocked cursor move outside the test window");
    }
    public static void Click(IntPtr handle, uint expected, int x, int y) {
        Point p;
        Input[] pair = new Input[2];
        pair[0].mouse.flags = 2;
        pair[1].mouse.flags = 4;
        if (!GetPhysicalCursorPos(out p) || p.x != x || p.y != y || !OwnsPoint(handle, expected, x, y))
            throw new InvalidOperationException("Blocked calendar click after cursor or window changed");
        int size = Marshal.SizeOf(typeof(Input));
        uint sent = SendInput(2, pair, size);
        if (sent == 1) SendInput(1, new Input[] { pair[1] }, size);
        if (sent != 2) throw new InvalidOperationException("Incomplete calendar click");
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$combo = [Windows.Automation.ControlType]::ComboBox
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'
$hint = 'Чтобы назначить закупку, дважды щёлкните по дню или выберите его и нажмите Enter.'
$calendarFailures = [Collections.Generic.List[string]]::new()
$spaceVerdicts = @{}
$title = 'Учебный план 3237'
$employee = 'Учебная карточка обновления'
$nameField = 'Название заявки *'
$closePlan = 'Закрыть план подготовки'
$savePlan = 'Сохранить план'
$createPlan = 'Запланировать заявку'
$archivePlan = "Архивировать $title"
$discardPlan = 'Закрыть без сохранения'
$emptyLoad = 'В этом месяце нагрузка ещё не распределена.'
$month = [datetime]::Today.AddDays(1 - [datetime]::Today.Day)
# A weekday in the middle of the month cannot belong to either adjacent month's grid.
$chosen = $month.AddDays(11)
while ($chosen.DayOfWeek -in @('Saturday','Sunday')) { $chosen = $chosen.AddDays(1) }
$iso = $chosen.ToString('yyyy-MM-dd',[Globalization.CultureInfo]::InvariantCulture)
$workdays = 0
for ($date = $month; $date -lt $month.AddMonths(1); $date = $date.AddDays(1)) {
    if ($date.DayOfWeek -notin @('Saturday','Sunday')) { $workdays++ }
}
$expectedLoad = "6 из $($workdays * 8) ч."

function Assert-CalendarWindow {
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $browserFolder) { throw 'Lost isolated calendar window or profile' }
}
function Find-CalendarItem([string]$Label, $Kind = $null) {
    Assert-CalendarWindow
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    return $window.FindFirst($scope, $condition)
}
function Wait-CalendarItem([string]$Label, $Kind = $null, [switch]$Gone, $Enabled = $null) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $item = Find-CalendarItem $Label $Kind
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 9000)
    Write-CalendarState "timeout: $Label"
    throw "Calendar UIA mismatch: $Label (absent=$Gone enabled=$Enabled)"
}
function Invoke-CalendarItem([string]$Label, $Kind = $button) {
    $node = Wait-CalendarItem $Label $Kind -Enabled $true
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) { $pattern.Expand() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) { $pattern.Toggle() }
    else { throw "No UIA action for $Label" }
}
function Read-CalendarText {
    Assert-CalendarWindow
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $cache = $request.Activate()
    try { $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) }
    finally { $cache.Dispose() }
    return (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s+',''
}
function Assert-CalendarText([string]$Expected) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try { if ((Read-CalendarText).Contains(($Expected -replace '\s+',''))) { return } }
        catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw "Missing calendar content: $Expected"
}
function Test-CalendarHint([bool]$Editor) {
    # Report stale hints after independent save, restart and permission checks.
    $content = Read-CalendarText
    $hasHint = $content.Contains(($hint -replace '\s+',''))
    Write-Host "Calendar keyboard hint editor=$Editor exact=$hasHint"
    if ($Editor -and !$hasHint) {
        $calendarFailures.Add('Missing keyboard hint for editor')
    }
    if (!$Editor -and ($content.Contains('назначитьзакупку') -or $content.Contains('Дваждыщёлкнитеподню'))) {
        $calendarFailures.Add('Viewer received instructions for a forbidden assignment')
    }
}
function Write-CalendarState([string]$Phase) {
    # Query only the verified synthetic application's descendants. Do not log field contents.
    try {
        Assert-CalendarWindow
        $front = [SbkCalendarFocus]::GetForegroundWindow() -eq $handle
        $focusQuery = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty, $true)
        $focused = $window.FindAll($scope, $focusQuery)
        $markers = @($editorChip, $viewerChip, (Get-CalendarDay $chosen $true),
            (Get-CalendarDay $chosen $false), 'Календарь пока пуст', $createPlan,
            'Новая заявка в календаре', 'План подготовки заявки', $nameField,
            $closePlan, $savePlan, $discardPlan, 'Загружаем календарь и связанные данные…')
        $present = @($markers | Where-Object { Find-CalendarItem $_ })
        $focusNames = foreach ($node in $focused) {
            $name = $node.Current.Name
            if ($name -match '^День (\d{4}-\d{2}-\d{2})(:|$)') { $name = $Matches[1] }
            elseif ($name -notin ($markers + @('Календарь','Распределение','Загрузка специалистов',
                'Следующий месяц','Предыдущий месяц','Главная','Отмена','Сотрудник','Роль'))) { $name = 'other' }
            "$($node.Current.ControlType.ProgrammaticName)=$name"
        }
        Write-Host "Calendar state $Phase pid=$($app.Id) foreground=$front focus=[$($focusNames -join ', ')] present=[$($present -join ', ')]"
    } catch { Write-Warning "Calendar state unavailable at $Phase ($($_.Exception.GetType().Name))" }
}
function Test-CalendarFocus([string]$Label, $Kind, $Item) {
    # The first HasKeyboardFocus notification can precede WebView2 finishing
    # a tab transition. Require the same live target across independent reads.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        try {
            $current = Find-CalendarItem $Label $Kind
            if ($current -and [Windows.Automation.Automation]::Compare($current,$item) -and
                $current.Current.IsEnabled -and $current.Current.HasKeyboardFocus -and
                [SbkCalendarFocus]::GetForegroundWindow() -eq $handle) {
                $stable++
                if ($stable -eq 3) { break }
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0 }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    Assert-CalendarWindow
    return ($stable -eq 3 -and $Item.Current.IsEnabled -and $Item.Current.HasKeyboardFocus -and
        [SbkCalendarFocus]::GetForegroundWindow() -eq $handle)
}
function Wait-CalendarDirectOwner($Node,[string]$ExpectedId,[IntPtr]$Initial,[string]$Route,[string]$TargetLabel='Распределение') {
    # UIA can expose the new button before WebView2 transfers native keyboard focus.
    # Bracket each UIA read with two HWND checks. Keep the existing 4-second budget.
    if (!$ExpectedId) { throw "BLOCKED missing calendar target runtime ID: $TargetLabel" }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    $changes = 0
    $previous = $Initial
    $previousClass = [SbkCalendarFocus]::KeyboardClass($Initial)
    Write-Host "Calendar focus route=$Route initial hwnd=$previous class=$previousClass runtime=$ExpectedId"
    do {
        # Only the read-only settling loop may observe a temporary null child.
        # A foreign window, popup, menu or move is still a hard failure.
        Assert-CalendarWindow
        $before = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id,$true)
        $beforeClass = [SbkCalendarFocus]::KeyboardClass($before)
        $ready = $false
        try {
            $live = Find-CalendarItem $TargetLabel $button
            $ready = $live -and [Windows.Automation.Automation]::Compare($live,$Node) -and
                ($live.GetRuntimeId() -join '.') -ceq $ExpectedId -and $live.Current.IsKeyboardFocusable -and
                $live.Current.IsEnabled -and $live.Current.HasKeyboardFocus
        } catch [Windows.Automation.ElementNotAvailableException] { $ready = $false }
        $after = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id,$true)
        $afterClass = [SbkCalendarFocus]::KeyboardClass($after)
        $same = $before -ne [IntPtr]::Zero -and $before -eq $after -and $beforeClass -ceq $afterClass -and !!$afterClass
        if (!$same -or $before -ne $previous -or $beforeClass -cne $previousClass) {
            $changes++
            $stable = 0
            Write-Host "Calendar focus route=$Route change=$changes prior=$previous/$previousClass before=$before/$beforeClass after=$after/$afterClass uiaReady=$ready elapsedMs=$($timer.ElapsedMilliseconds)"
        }
        $previous = $after
        $previousClass = $afterClass
        if ($same -and $ready) { $stable++ } else { $stable = 0 }
        # A UIA SetFocus may strand the native focus on Chrome_RenderWidgetHostHWND.
        # The WebView2 widget is the verified keyboard recipient on this runner.
        # Give transient owners the same 4 s to settle, without refocusing or typing.
        if ($stable -ge 3 -and $afterClass -ceq 'Chrome_WidgetWin_1') {
            Assert-CalendarWindow
            Write-Host "Calendar focus route=$Route stable=3 runtime=$ExpectedId hwnd=$after class=$afterClass changes=$changes elapsedMs=$($timer.ElapsedMilliseconds)"
            if (($Node.GetRuntimeId() -join '.') -cne $ExpectedId -or !$Node.Current.IsEnabled -or !$Node.Current.IsKeyboardFocusable -or
                !$Node.Current.HasKeyboardFocus -or [SbkCalendarFocus]::KeyboardClass($after) -cne $afterClass) {
                throw "BLOCKED calendar target changed before dispatch: $TargetLabel"
            }
            [SbkCalendarFocus]::CheckKeyboard($handle,$app.Id,$after)
            return $after
        }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    if ($stable -ge 3 -and $afterClass -cne 'Chrome_WidgetWin_1') {
        # Only a stable, known UIA target in our foreground app can qualify as
        # an unavailable direct-focus diagnostic. Lost ownership remains an error.
        Assert-CalendarWindow
        if (($Node.GetRuntimeId() -join '.') -cne $ExpectedId -or !$Node.Current.IsEnabled -or !$Node.Current.IsKeyboardFocusable -or
            !$Node.Current.HasKeyboardFocus -or [SbkCalendarFocus]::KeyboardClass($after) -cne $afterClass) {
            throw "BLOCKED calendar target changed before classification: $TargetLabel"
        }
        [SbkCalendarFocus]::CheckKeyboard($handle,$app.Id,$after)
        Write-Warning "Calendar direct focus unavailable route=$Route runtime=$ExpectedId hwnd=$after class=$afterClass stable=$stable sent=0"
        return [IntPtr]::Zero
    }
    throw "BLOCKED unstable calendar focus route=$Route runtime=$ExpectedId hwnd=$previous class=$previousClass stable=$stable"
}
function Send-CalendarKey([string]$Label, $Kind, [ValidateSet('Enter','Esc','End','Home','Tab','BackTab','Up','PageUp')][string]$Key, [switch]$AlreadyFocused) {
    $keys = @{ Enter='{ENTER}'; Esc='{ESC}'; End='{END}'; Home='{HOME}'; Tab='{TAB}'; BackTab='+{TAB}'; Up='{UP}'; PageUp='{PGUP}' }
    $item = Wait-CalendarItem $Label $Kind -Enabled $true
    if (!$item.Current.IsKeyboardFocusable) { throw "Not keyboard focusable: $Label" }
    if (!$AlreadyFocused) {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $item.SetFocus()
    }
    if (!(Test-CalendarFocus $Label $Kind $item)) {
        Write-CalendarState "blocked $Key"
        throw "BLOCKED calendar key $Key without stable focus on $Label"
    }
    if ($Kind -eq $button -and $Key -in @('End','Home')) {
        $runtime = $item.GetRuntimeId() -join '.'
        $initial = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id)
        $owner = Wait-CalendarDirectOwner $item $runtime $initial "scroll-$Key" $Label
        if ($owner -eq [IntPtr]::Zero) { throw "BLOCKED calendar $Key has no WebView2 recipient" }
        $vk = if ($Key -eq 'End') { 0x23 } else { 0x24 }
        $sent = [SbkCalendarFocus]::SendPair($handle,$app.Id,$owner,$vk)
        if ($sent -ne 2) { throw "Incomplete calendar navigation $Key sent=$sent" }
    } else {
        [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    }
    Write-Host "Calendar key $Key once, target=$Label stable=3 alreadyFocused=$AlreadyFocused"
    Start-Sleep -Milliseconds 220
}
function Write-CalendarSpaceState([string]$Method,[string]$BeforeId) {
    # No focus, scrolling or additional input. A returned API call does not prove a click.
    try {
        $node = Find-CalendarItem 'Распределение' $button
        $afterId = if ($node) { $node.GetRuntimeId() -join '.' } else { 'missing' }
        $focused = $node -and $node.Current.HasKeyboardFocus
        $enabled = $node -and $node.Current.IsEnabled
        $front = [SbkCalendarFocus]::GetForegroundWindow() -eq $handle
        $native = 'unavailable'
        try {
            $owner = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id)
            $native = "$owner/$([SbkCalendarFocus]::KeyboardClass($owner))"
        } catch { $native = 'owner changed' }
        $archive = Find-CalendarItem $archivePlan $button
        $visibleDay = (Find-CalendarItem (Get-CalendarDay $chosen $true)) -or (Find-CalendarItem (Get-CalendarDay $chosen $false))
        Write-Host "Calendar Space method=$Method pid=$($app.Id) runtimeBefore=$BeforeId runtimeAfter=$afterId foreground=$front focused=$focused enabled=$enabled day=$visibleDay archive=$([bool]$archive) nativeAfter=$native"
    } catch { Write-Warning "Calendar Space method=$Method runtimeBefore=$BeforeId state unavailable ($($_.Exception.GetType().Name))" }
}
function Get-CalendarValue([string]$Label) {
    $field = Wait-CalendarItem $Label $edit
    return $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Set-CalendarValue([string]$Label, [string]$Value) {
    if ($Label -notin @($nameField,'Часы','Комментарий','Примечания')) { throw 'Unexpected calendar field' }
    $null = Wait-CalendarItem $closePlan $button
    $field = Get-CalendarValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only field: $Label" }
    $field.SetValue($Value)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ((Get-CalendarValue $Label).Current.Value -ceq $Value) { return }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "Calendar input did not persist: $Label"
}
function Get-CalendarDay([datetime]$When, [bool]$Editor) {
    $day = 'День ' + $When.ToString('yyyy-MM-dd',[Globalization.CultureInfo]::InvariantCulture)
    if ($Editor) { $day += ': назначить закупку двойным щелчком или Enter' }
    return $day
}
function Open-Calendar([bool]$Editor) {
    $chip = if ($Editor) { $editorChip } else { $viewerChip }
    if (!(Find-CalendarItem $chip)) {
        Invoke-CalendarItem 'Настройки' $null
        if ($Editor) { Invoke-CalendarItem 'Войти в режим редактирования' $null }
        else { Invoke-CalendarItem 'Перейти в режим просмотра' $null }
    }
    $null = Wait-CalendarItem $chip
    Invoke-CalendarItem 'Главная' $null
    $null = Wait-CalendarItem 'Открыть справку: Главная'
    $null = Wait-CalendarItem 'Календарь тендеров'
    $day = Get-CalendarDay $chosen $Editor
    $next = Get-CalendarDay ($chosen.AddMonths(1)) $Editor
    $null = Wait-CalendarItem $day
    # In 3.2.1 the month arrows and the old keyboard hint have different names.
    # Seed the chosen day in the current month. Check navigation on the candidate.
    if ($PrepareOriginal) {
        $null = Wait-CalendarItem $createPlan $button -Enabled $true
        return
    }
    Wait-CalendarItem 'Загружаем календарь и связанные данные…' -Gone
    Invoke-CalendarItem 'Следующий месяц'
    $null = Wait-CalendarItem $next
    Wait-CalendarItem $day -Gone
    Invoke-CalendarItem 'Предыдущий месяц'
    $null = Wait-CalendarItem $day
    Wait-CalendarItem $next -Gone
    Test-CalendarHint $Editor
    if ($Editor) { $null = Wait-CalendarItem $createPlan $button -Enabled $true }
    else { Wait-CalendarItem $createPlan $button -Gone }
    Write-Host "PASS calendar editor=$Editor month forward and back, day label, creation availability, $iso"
}
function Test-EmptyCalendar {
    Invoke-CalendarItem 'Распределение'
    $null = Wait-CalendarItem 'Календарь пока пуст'
    Invoke-CalendarItem 'Загрузка специалистов'
    $null = Wait-CalendarItem $emptyLoad
    Invoke-CalendarItem 'Календарь'
    $null = Wait-CalendarItem (Get-CalendarDay $chosen $true)
    Invoke-CalendarItem $createPlan
    Invoke-CalendarItem $savePlan
    $null = Wait-CalendarItem 'Укажите название заявки.'
    Set-CalendarValue $nameField 'Отменённая заявка'
    Invoke-CalendarItem $savePlan
    $null = Wait-CalendarItem 'Укажите срок подачи.'
    Invoke-CalendarItem $closePlan
    $null = Wait-CalendarItem $discardPlan $button
    Invoke-CalendarItem 'Отмена'
    Wait-CalendarItem $discardPlan $button -Gone
    if ((Get-CalendarValue $nameField).Current.Value -cne 'Отменённая заявка') { throw 'Cancelled close lost draft' }
    Send-CalendarKey $nameField $edit Esc
    Invoke-CalendarItem $discardPlan
    Wait-CalendarItem $closePlan $button -Gone
    Invoke-CalendarItem 'Распределение'
    $null = Wait-CalendarItem 'Календарь пока пуст'
    Invoke-CalendarItem 'Календарь'
    Write-Host 'PASS calendar empty tabs, required title and deadline, cancelled close, Esc and discard'
}
function Test-CalendarPoint($Item, $Point) {
    Assert-CalendarWindow
    $rect = $Item.Current.BoundingRectangle
    if ($Item.Current.IsOffscreen -or !$Item.Current.IsEnabled -or $rect.IsEmpty -or
        $Point.X -le $rect.Left + 6 -or $Point.X -ge $rect.Right - 6 -or
        $Point.Y -le $rect.Top + 6 -or $Point.Y -ge $rect.Bottom - 6 -or
        ![SbkCalendarFocus]::OwnsPoint($handle,$app.Id,$Point.X,$Point.Y)) { return $false }
    $hit = [Windows.Automation.AutomationElement]::FromPoint($Point)
    # WebView2 can expose the text inside a button as a separate hit target.
    if ($hit -and $Item.Current.ControlType -eq $button -and $hit.Current.ControlType -eq [Windows.Automation.ControlType]::Text) {
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    return ($null -ne $hit -and [Windows.Automation.Automation]::Compare($hit,$Item))
}
function Get-CalendarPoint($Item) {
    # Prefer the empty centre. The last column can be clipped by the scroll container.
    $rect = $Item.Current.BoundingRectangle
    if ($rect.IsEmpty) { return }
    foreach ($y in @(0.5,0.75,0.25)) {
        foreach ($x in @(0.5,0.25,0.75)) {
            $point = [Windows.Point]::new([math]::Round($rect.X + $rect.Width * $x),
                [math]::Round($rect.Y + $rect.Height * $y))
            if (Test-CalendarPoint $Item $point) { return $point }
        }
    }
}
function Test-CalendarRing($Item, [string]$Step) {
    Assert-CalendarWindow
    $rect = $Item.Current.BoundingRectangle
    if (!$Item.Current.HasKeyboardFocus -or !(Get-CalendarPoint $Item)) { throw "Invisible focused day at $Step" }
    $sides = [SbkCalendarFocus]::RingSides($handle,$app.Id,$rect.Left,$rect.Top,$rect.Right,$rect.Bottom)
    Write-Host "Calendar focus $Step outline=#4338ca visible sides=$sides bounds=$rect"
    if ($sides -lt 2) { $calendarFailures.Add("Insufficient visible calendar focus at $Step sides=$sides") }
}
function Test-CalendarTab([datetime]$From, [bool]$Editor = $true, [switch]$RoundTrip) {
    $group = [Windows.Automation.ControlType]::Group
    $sourceLabel = Get-CalendarDay $From $Editor
    $to = $From.AddDays(1)
    $targetLabel = Get-CalendarDay $to $Editor
    $route = "editor=$Editor $($From.ToString('yyyy-MM-dd')) $($From.DayOfWeek) -> $($to.ToString('yyyy-MM-dd')) $($to.DayOfWeek)"
    try {
        $item = Wait-CalendarItem $sourceLabel $group -Enabled $true
        $targetDay = Wait-CalendarItem $targetLabel $group -Enabled $true
        $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
        if ($item.FindFirst($scope,$buttons) -or (Find-CalendarItem $closePlan $button)) { throw 'Expected an empty day without a modal' }
        $point = Get-CalendarPoint $item
        if (!$point) {
            $scroll = $null
            if ($item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
                $scroll.ScrollIntoView()
            } else {
                # Reveal a clipped day only. Always require a separate physical click below.
                $item.SetFocus()
            }
            Start-Sleep -Milliseconds 300
            $point = Get-CalendarPoint $item
        }
        if (!$point) { throw 'No verified visible point on the source day' }
        $invoke = $null
        if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
            if (!(Test-CalendarPoint $item $point)) { throw 'Source day moved before Invoke' }
            $invoke.Invoke()
            Start-Sleep -Milliseconds ([int][SbkCalendarFocus]::GetDoubleClickTime() + 100)
            Write-Host "Calendar $route Invoke focus=$($item.Current.HasKeyboardFocus)"
            $point = Get-CalendarPoint $item
        } else { Write-Host "Calendar $route Invoke unavailable for Group" }
        if (!$point -or (Find-CalendarItem $closePlan $button)) { throw 'No safe point before pointer move' }
        if ($RoundTrip) {
            # Park on the next empty day first so this cell starts unhovered.
            $nextPoint = Get-CalendarPoint $targetDay
            if (!$nextPoint) { throw 'No visible adjacent day for the hover control' }
            [SbkCalendarFocus]::Move($handle,$app.Id,$nextPoint.X,$nextPoint.Y)
            Start-Sleep -Milliseconds 200
            if (!(Test-CalendarPoint $item $point)) { throw 'Changed calendar before hover' }
            $plain = [SbkCalendarFocus]::Rgb($handle,$app.Id,$point.X,$point.Y)
        }
        [SbkCalendarFocus]::Move($handle,$app.Id,$point.X,$point.Y)
        Start-Sleep -Milliseconds 200
        if ($item.Current.Name -cne $sourceLabel -or (Find-CalendarItem $closePlan $button) -or
            !(Test-CalendarPoint $item $point)) { throw 'Pointer does not hit the exact calendar day' }
        if ($RoundTrip) {
            $hover = [SbkCalendarFocus]::Rgb($handle,$app.Id,$point.X,$point.Y)
            Write-Host ("Calendar hover editor=$Editor idle=#{0:x6} hover=#{1:x6}" -f $plain,$hover)
            if ($plain -ne 0xffffff -or $hover -ne 0xfbfcff) {
                $calendarFailures.Add("Calendar hover appearance mismatch editor=$Editor")
            }
        }
        [SbkCalendarFocus]::Click($handle,$app.Id,$point.X,$point.Y)
        Start-Sleep -Milliseconds 150
        Write-CalendarState "after single click $route"
        if (Find-CalendarItem $closePlan $button) { throw 'Single click unexpectedly opened a plan' }
        Send-CalendarKey $sourceLabel $group Tab -AlreadyFocused
        if (!(Test-CalendarFocus $targetLabel $group $targetDay)) { throw 'Tab did not reach the next day' }
        Write-Host "PASS calendar single click and one Tab $route"
        if ($RoundTrip) {
            Test-CalendarRing $targetDay "editor=$Editor Tab"
            Send-CalendarKey $targetLabel $group BackTab -AlreadyFocused
            if (!(Test-CalendarFocus $sourceLabel $group $item)) { throw 'Shift+Tab did not return to the same day' }
            Test-CalendarRing $item "editor=$Editor Shift+Tab"
            Write-Host "PASS calendar keyboard return Shift+Tab $route"
        }
        return $true
    } catch {
        Write-CalendarState "failed Tab route $route"
        $failure = "Calendar Tab $route failed: $($_.Exception.Message)"
        $calendarFailures.Add($failure)
        Write-Warning $failure
        return $false
    }
}
function New-CalendarPlan {
    # The previous action switched from distribution to the empty calendar.
    # Prove the keyboard route into this day without invoking a creation button.
    Wait-CalendarItem 'Календарь пока пуст' -Gone
    Wait-CalendarItem $discardPlan $button -Gone
    Wait-CalendarItem $closePlan $button -Gone
    $null = Wait-CalendarItem $editorChip
    $day = Get-CalendarDay $chosen $true
    # Always test a same-week transition and Sunday to Monday separately.
    # Run the route ending on the date of the new plan last, to retain Tab focus for Enter.
    $controlDay = if ($chosen.DayOfWeek -eq [DayOfWeek]::Monday) {
        $chosen.AddDays(-5)  # Wednesday to Thursday
    } else {
        $chosen.AddDays(-([int]$chosen.DayOfWeek))  # Sunday to Monday
    }
    $viaTab = $false
    if (!$PrepareOriginal) {
        $null = Test-CalendarTab $controlDay
        $viaTab = Test-CalendarTab ($chosen.AddDays(-1))
    }
    # Both failures remain fatal at the end. Still check Enter and saving independently.
    Send-CalendarKey $day $null Enter -AlreadyFocused:$viaTab
    Write-CalendarState 'after Enter'
    $null = Wait-CalendarItem 'Новая заявка в календаре'
    $null = Wait-CalendarItem $closePlan $button -Enabled $true
    $null = Wait-CalendarItem $nameField $edit -Enabled $true
    Write-Host "PASS calendar Enter on $iso opened new plan viaTab=$viaTab"
    Set-CalendarValue $nameField $title
    Set-CalendarValue 'Примечания' 'Проверка 3237'
    Invoke-CalendarItem 'Добавить назначение'
    Invoke-CalendarItem $savePlan
    $null = Wait-CalendarItem 'Проверьте сотрудника, даты и часы во всех назначениях.'
    # The copied staff fixture has a placeholder followed by a single employee.
    Send-CalendarKey 'Сотрудник' $combo End
    Send-CalendarKey 'Роль' $combo Home
    Set-CalendarValue 'Часы' '6'
    Set-CalendarValue 'Комментарий' 'Этап 3237'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-CalendarItem $savePlan
    Wait-CalendarItem 'Новая заявка в календаре' -Gone
    $null = Wait-CalendarItem $title
    $null = Wait-CalendarItem $savePlan $button -Enabled $true
    Write-Host "PASS calendar editor Enter, missing staff rejected, selected employee and role, save UIA $($timer.ElapsedMilliseconds) ms"
    Invoke-CalendarItem $closePlan
    Wait-CalendarItem $closePlan $button -Gone
}
function Assert-CalendarSaved {
    if ((Get-CalendarValue $nameField).Current.Value -cne $title -or
        (Get-CalendarValue 'Часы').Current.Value -cne '6' -or
        (Get-CalendarValue 'Комментарий').Current.Value -cne 'Этап 3237' -or
        (Get-CalendarValue 'Примечания').Current.Value -cne 'Проверка 3237') {
        throw 'Reopened calendar plan differs from saved values'
    }
}
function Send-CalendarProbeKey([string]$Label, $Node, [string]$ExpectedId, [IntPtr]$Owner, [string]$Route) {
    $vk = if ($Label -ceq 'Календарь') { 9 } elseif ($Label -ceq 'Распределение') { 0x20 } else { throw 'Unexpected probe target' }
    if ($Route -clike 'Direct-*' -and $vk -eq 0x20) {
        $Owner = Wait-CalendarDirectOwner $Node $ExpectedId $Owner $Route
        if ($Owner -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
    } elseif (!$ExpectedId -or !(Test-CalendarFocus $Label $button $Node)) { throw "BLOCKED unstable focus on $Label" }
    $live = Find-CalendarItem $Label $button
    if (!$live -or ![Windows.Automation.Automation]::Compare($Node,$live) -or
        ($live.GetRuntimeId() -join '.') -cne $ExpectedId -or !$live.Current.IsKeyboardFocusable -or
        !$live.Current.IsEnabled -or !$live.Current.HasKeyboardFocus) { throw "BLOCKED calendar UIA target changed: $Label" }
    if ($vk -eq 0x20 -and [SbkCalendarFocus]::KeyboardClass($Owner) -cne 'Chrome_WidgetWin_1') {
        throw "BLOCKED unexpected native Space recipient route=$Route"
    }
    # Tab always uses one native pair. Vary only the transport of Space.
    if ($vk -eq 0x20 -and $Route -clike '*-SendWait') {
        [SbkCalendarFocus]::CheckKeyboard($handle,$app.Id,$Owner)
        [Windows.Forms.SendKeys]::SendWait(' ')
        Write-Host "Calendar probe route=$Route method=SendWait target=$Label runtime=$ExpectedId focused=True stable=3 key=Space calls=1"
    } else {
        $sent = [SbkCalendarFocus]::SendPair($handle,$app.Id,$Owner,$vk)
        Write-Host "Calendar probe route=$Route method=SendInput target=$Label runtime=$ExpectedId focused=True stable=3 vk=$vk sent=$sent"
        if ($sent -ne 2) { throw "Incomplete calendar keyboard input vk=$vk sent=$sent" }
    }
    if ([SbkCalendarFocus]::KeyboardOwner($handle,$app.Id) -ne $Owner) { throw 'Calendar native focus changed after input' }
    if ($vk -eq 0x20) { return $Owner }
}
function Test-CalendarSpaceRoute([bool]$Editor, [string]$Route) {
    Write-Host "Calendar probe route=$Route editor=$Editor pid=$($app.Id) preparing"
    $day = Get-CalendarDay $chosen $Editor
    $eventLabel = "Подача · $title $employee"
    $null = Wait-CalendarItem $day
    $null = Wait-CalendarItem $eventLabel $button -Enabled $Editor
    if ($Editor) {
        Invoke-CalendarItem $eventLabel
        Assert-CalendarSaved
        Set-CalendarValue 'Комментарий' 'Не сохранять'
        Invoke-CalendarItem $closePlan
        Invoke-CalendarItem $discardPlan
        Wait-CalendarItem $discardPlan $button -Gone
    } else {
        # A viewer can inspect the day after the editor discarded changes, never edit it.
        Wait-CalendarItem $createPlan $button -Gone
        Wait-CalendarItem $savePlan $button -Gone
    }
    Wait-CalendarItem $closePlan $button -Gone
    Wait-CalendarItem $archivePlan $button -Gone
    $null = Wait-CalendarItem $day
    Test-CalendarSpaceTransition $Editor $Route
}
function Test-CalendarSpaceTransition([bool]$Editor,
    [ValidateSet('Tab-SendInput','Tab-SendWait','Direct-SendInput','Direct-SendWait')][string]$Route) {
    $day = Get-CalendarDay $chosen $Editor
    $direct = $Route -clike 'Direct-*'
    $kind = if ($direct) { 'diagnostic' } else { 'required' }
    $key = "$Route editor=$Editor"
    if ($spaceVerdicts.ContainsKey($key)) { throw "Duplicate calendar Space route $key" }
    $spaceVerdicts[$key] = 'INCOMPLETE'
    Write-Host "Calendar Space $kind route=$key pid=$($app.Id)"
    $start = Wait-CalendarItem 'Календарь' $button -Enabled $true
    $target = Wait-CalendarItem 'Распределение' $button -Enabled $true
    $startId = $start.GetRuntimeId() -join '.'
    $targetId = $target.GetRuntimeId() -join '.'
    if (!$startId -or !$targetId -or $startId -ceq $targetId) { throw 'Expected distinct calendar UIA nodes' }
    $phase = 'focus'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $owner = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id)
        if ($direct) {
            # Direct UIA focus is diagnostic only. Never use it to complete a Tab route.
            $scroll = $null
            if ($target.Current.IsOffscreen -and $target.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
                $scroll.ScrollIntoView()
            }
            $target.SetFocus()
        } else {
            # Neither Tab route may focus, invoke or scroll the destination.
            $start.SetFocus()
            if (!(Test-CalendarFocus 'Календарь' $button $start)) { throw 'BLOCKED calendar keyboard route start' }
            $owner = [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id)
            $phase = 'Tab'
            Send-CalendarProbeKey 'Календарь' $start $startId $owner $Route
        }
        $phase = 'Space'
        $owner = Send-CalendarProbeKey 'Распределение' $target $targetId $owner $Route
        if ($owner -isnot [IntPtr]) { throw "Invalid calendar Space result route=$key" }
        if ($owner -eq [IntPtr]::Zero) {
            if (!$direct) { throw "Missing required Space input route=$key" }
            $phase = 'unavailable-before-input'
            $spaceVerdicts[$key] = 'UNAVAILABLE'
            Write-Warning "UNAVAILABLE calendar diagnostic route=$key wrong native recipient, Space not sent"
            return
        }
        $phase = 'content'
        $null = Wait-CalendarItem $archivePlan $button -Enabled $Editor
        $null = Wait-CalendarItem $title $button -Enabled $Editor
        Wait-CalendarItem $day -Gone
        Wait-CalendarItem $closePlan $button -Gone
        $phase = 'post-focus'
        $after = Find-CalendarItem 'Распределение' $button
        if (!$after -or ($after.GetRuntimeId() -join '.') -cne $targetId -or !$after.Current.HasKeyboardFocus -or
            [SbkCalendarFocus]::KeyboardClass($owner) -cne 'Chrome_WidgetWin_1' -or
            [SbkCalendarFocus]::KeyboardOwner($handle,$app.Id) -ne $owner) { throw 'Calendar target changed after Space' }
        $phase = 'complete'
        $spaceVerdicts[$key] = 'PASS'
        Write-Host "PASS calendar $kind route=$key Space once, distribution active, day gone, same runtime=$targetId"
    } catch {
        $spaceVerdicts[$key] = 'FAIL'
        throw
    } finally {
        Write-CalendarSpaceState "probe route=$Route editor=$Editor phase=$phase elapsedMs=$($clock.ElapsedMilliseconds)" $targetId
    }
}
function Test-CalendarPlan([bool]$Editor, [string]$Phase, [switch]$Keyboard) {
    $day = Get-CalendarDay $chosen $Editor
    $null = Wait-CalendarItem $day
    $eventLabel = "Подача · $title $employee"
    $null = Wait-CalendarItem $eventLabel $button -Enabled $Editor
    if ($Keyboard) {
        # The previous Wednesday and Thursday are in the same month and contain no event buttons.
        $wednesday = $chosen.AddDays(-([int]$chosen.DayOfWeek) - 4)
        $null = Test-CalendarTab $wednesday $Editor -RoundTrip
    }
    if ($Editor) {
        Invoke-CalendarItem $eventLabel
        Assert-CalendarSaved
        Set-CalendarValue 'Комментарий' 'Не сохранять'
        Invoke-CalendarItem $closePlan
        Invoke-CalendarItem $discardPlan
        Wait-CalendarItem $closePlan $button -Gone
    } else {
        Send-CalendarKey $day $null Enter
        Wait-CalendarItem $closePlan $button -Gone
        Wait-CalendarItem $savePlan $button -Gone
        Wait-CalendarItem $createPlan $button -Gone
    }
    if ($Keyboard) {
        try {
            $null = Wait-CalendarItem $day
            Wait-CalendarItem $archivePlan $button -Gone
            Test-CalendarSpaceTransition $Editor 'Tab-SendWait'
        } catch {
            $calendarFailures.Add("Required calendar Tab-SendWait failed editor=$Editor $($_.Exception.Message)")
            Write-CalendarState "Tab-SendWait failed editor=$Editor"
            return
        }
    } else { Invoke-CalendarItem 'Распределение' }
    $null = Wait-CalendarItem $title $button -Enabled $Editor
    $null = Wait-CalendarItem $archivePlan $button -Enabled $Editor
    if ($Editor) {
        Invoke-CalendarItem $title
        Assert-CalendarSaved
        Send-CalendarKey $nameField $edit Esc
        Wait-CalendarItem $closePlan $button -Gone
        Invoke-CalendarItem $archivePlan
        $null = Wait-CalendarItem 'Убрать заявку из календаря?'
        $null = Wait-CalendarItem 'В архив' $button -Enabled $true
        Invoke-CalendarItem 'Отмена'
        Wait-CalendarItem 'В архив' $button -Gone
        $null = Wait-CalendarItem $title $button -Enabled $true
    } else {
        Wait-CalendarItem $createPlan $button -Gone
        Wait-CalendarItem 'В архив' $button -Gone
    }
    Invoke-CalendarItem 'Загрузка специалистов'
    $null = Wait-CalendarItem $employee
    Assert-CalendarText $expectedLoad
    Invoke-CalendarItem 'Следующий месяц'
    $null = Wait-CalendarItem $emptyLoad
    Invoke-CalendarItem 'Предыдущий месяц'
    Assert-CalendarText $expectedLoad
    Invoke-CalendarItem 'Календарь'
    $null = Wait-CalendarItem $eventLabel $button -Enabled $Editor
    Write-Host "PASS calendar $Phase editor=$Editor access to event, distribution, archive and workload $expectedLoad"
}

# No focus, scrolling or input here. Measure the same row of three visible buttons
# in screen coordinates. Reject a clipped button or a different window at the hit point.
function Get-CalendarBarTop {
    $top = $null
    foreach ($label in @('Календарь','Распределение','Загрузка специалистов')) {
        $tab = Find-CalendarItem $label $button
        if (!$tab -or !$tab.Current.IsEnabled -or $tab.Current.IsOffscreen) { return }
        $bounds = $tab.Current.BoundingRectangle
        if ($bounds.IsEmpty -or !$window.Current.BoundingRectangle.Contains($bounds)) { return }
        foreach ($fraction in @(0.25,0.75)) {
            $point = [Windows.Point]::new([math]::Round($bounds.Left + $bounds.Width / 2),
                [math]::Round($bounds.Top + $bounds.Height * $fraction))
            if (!(Test-CalendarPoint $tab $point)) { return }
        }
        if ($null -eq $top) { $top = $bounds.Top }
        elseif ([math]::Abs($bounds.Top - $top) -gt 1) { return }
    }
    return $top
}
function Read-CalendarBarTop {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $previous = $null
    $stable = 0
    do {
        Start-Sleep -Milliseconds 120
        $y = Get-CalendarBarTop
        if ($null -eq $y) { $stable = 0 }
        elseif ($y -eq $previous) { $stable++ }
        else { $stable = 1 }
        if ($stable -eq 3) { return $y }
        $previous = $y
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw 'No stable visible UIA bounds on all three calendar tabs'
}
function Read-CalendarListTop([string]$Tab) {
    # Reach the end of the actual list, then bring the toolbar back into view.
    # This is preparation only. Do not scroll or refocus during a tab measurement.
    $prefix = if ($Tab -eq 'Распределение') { 'QAPlan' } else { 'QAStaff' }
    $content = Read-CalendarText
    foreach ($n in 1..31) {
        if (!$content.Contains(('{0}{1:00}' -f $prefix,$n))) { throw "Missing $prefix row $n" }
    }
    Send-CalendarKey $Tab $button End
    Start-Sleep -Milliseconds 400
    if ($null -ne (Get-CalendarBarTop)) { throw "End did not scroll the 32-row $Tab list" }
    $pages = 0
    while ($null -eq (Get-CalendarBarTop) -and $pages -lt 12) {
        Send-CalendarKey $Tab $button PageUp -AlreadyFocused
        $pages++
    }
    $top = Read-CalendarBarTop
    Write-Host "Calendar rows=32 tab=$Tab End verified, PageUp=$pages beforeY=$top"
    return $top
}
function Test-CalendarToolbar([bool]$Editor, [switch]$EmptyGrid, [switch]$LongList) {
    $stage = 'initial scroll'
    $checkingContent = $false
    $failuresBefore = $calendarFailures.Count
    try {
        $day = Get-CalendarDay $chosen $Editor
        $eventLabel = if ($LongList) { '+ ещё 28' } else { "Подача · $title $employee" }
        $enabled = $LongList -or $Editor
        $null = Wait-CalendarItem $day
        if (!$EmptyGrid) { $null = Wait-CalendarItem $eventLabel $button -Enabled $enabled }
        # Tuesday of the last row is also visible in the narrow runner window.
        $lastDate = $month.AddDays(36 - (([int]$month.DayOfWeek + 6) % 7))
        $lastDay = Get-CalendarDay $lastDate $Editor
        $group = [Windows.Automation.ControlType]::Group
        Send-CalendarKey 'Календарь' $button Home
        Start-Sleep -Milliseconds 400
        if (Get-CalendarPoint (Wait-CalendarItem $lastDay $group)) { throw 'Last week already visible before End' }
        Send-CalendarKey 'Календарь' $button End -AlreadyFocused
        # Observe the scroll without repeating End or moving focus.
        Start-Sleep -Milliseconds 450
        $scrollTime = [Diagnostics.Stopwatch]::StartNew()
        do {
            $lastVisible = Get-CalendarPoint (Wait-CalendarItem $lastDay $group)
            if ($lastVisible) { break }
            Start-Sleep -Milliseconds 150
        } while (!$lastVisible -and $scrollTime.ElapsedMilliseconds -lt 3000)
        if (!$lastVisible) { throw 'End did not expose the last week' }
        # The six-week grid can be taller than the viewport. Back up only until
        # the toolbar is visible. Finish all keyboard navigation before measuring.
        $up = 0
        $upLimit = if ($LongList) { 28 } else { 16 }
        while ($null -eq (Get-CalendarBarTop) -and $up -lt $upLimit) {
            Send-CalendarKey 'Календарь' $button Up -AlreadyFocused
            $up++
        }
        # Leave space above the top quarter hit point, so Invoke cannot
        # auto-scroll a partially hidden button under the fixed header.
        if ($up -gt 0) {
            Send-CalendarKey 'Календарь' $button Up -AlreadyFocused
            $up++
        }
        $stage = 'initial bounds'
        $frame = $window.Current.BoundingRectangle
        $dpi = [SbkCalendarFocus]::GetDpiForWindow($handle)
        if (!$dpi) { throw 'Missing window DPI' }
        $initial = Read-CalendarBarTop
        $previous = $initial
        Write-Host "Calendar toolbar editor=$Editor window=$frame DPI=$dpi End verified, Up=$up initialY=$initial"
        $sequence = @('Распределение','Загрузка специалистов','Календарь')
        if ($EmptyGrid -or $LongList) { $sequence += @('Загрузка специалистов','Распределение','Календарь') }
        $from = 'Календарь'
        foreach ($label in $sequence) {
            $stage = $label
            if ($LongList -and $label -eq 'Календарь') {
                $initial = Read-CalendarListTop $from
                $previous = $initial
            }
            # UIA Invoke only on an already visible button, never SetFocus or ScrollIntoView.
            $current = Get-CalendarBarTop
            if ($null -eq $current -or $current -ne $previous) { throw 'Unstable toolbar before invocation' }
            $checkingContent = $true
            Invoke-CalendarItem $label
            if ($label -eq 'Распределение') {
                if ($EmptyGrid) {
                    $null = Wait-CalendarItem 'Календарь пока пуст'
                    Wait-CalendarItem $archivePlan $button -Gone
                } else {
                    $null = Wait-CalendarItem $title $button -Enabled $Editor
                    $null = Wait-CalendarItem $archivePlan $button -Enabled $Editor
                }
                Wait-CalendarItem $day -Gone
            } elseif ($label -eq 'Загрузка специалистов') {
                Wait-CalendarItem $archivePlan $button -Gone
                if ($EmptyGrid) { $null = Wait-CalendarItem $emptyLoad }
                else {
                    $null = Wait-CalendarItem $employee
                    Assert-CalendarText $expectedLoad
                }
            } else {
                $null = Wait-CalendarItem $day
                if (!$EmptyGrid) { $null = Wait-CalendarItem $eventLabel $button -Enabled $enabled }
                Test-CalendarHint $Editor
            }
            $checkingContent = $false
            $after = Read-CalendarBarTop
            if (!$frame.Equals($window.Current.BoundingRectangle) -or $dpi -ne [SbkCalendarFocus]::GetDpiForWindow($handle)) {
                throw 'Window bounds or DPI changed during the measurement'
            }
            $delta = [math]::Max([math]::Abs($after - $previous),[math]::Abs($after - $initial))
            $measurement = "calendar toolbar editor=$Editor empty=$EmptyGrid long=$LongList from=$from tab=$label initialY=$initial beforeY=$previous afterY=$after maxDeltaPhysicalPx=$delta DPI=$dpi"
            Write-Host $measurement
            if ($delta * 96 -gt $dpi) {
                $calendarFailures.Add("Toolbar moved more than one CSS pixel: $measurement")
                Write-Warning "FAIL $measurement"
            }
            $previous = $after
            $from = $label
        }
        if ($calendarFailures.Count -eq $failuresBefore) {
            if ($EmptyGrid -or $LongList) {
                Write-Host "PASS calendar toolbar editor=$Editor empty=$EmptyGrid long=$LongList six visible transitions, return to $iso"
            } else {
                Write-Host "PASS calendar toolbar editor=$Editor three visible transitions, plan, staff, workload and return to $iso"
            }
        }
    } catch {
        $reason = "calendar toolbar editor=$Editor stage=$stage $($_.Exception.Message)"
        if ($checkingContent) {
            $calendarFailures.Add($reason)
            Write-Warning "FAIL $reason"
        } else {
            $calendarFailures.Add("BLOCKED $reason")
            Write-Warning "BLOCKED $reason"
        }
    }
}

function Test-CalendarSession([bool]$Restart, [switch]$Transfer, [switch]$EmptyGrid, [switch]$LongList,
    [ValidateSet('Tab-SendInput','Direct-SendInput','Direct-SendWait')][string]$SpaceProbe) {
    Assert-CalendarClosed
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $ready = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $ready) { throw 'Unexpected ready marker' }
    $app = Start-Process -FilePath $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited) { throw 'Installed calendar application exited early' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $ready) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 50000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $ready) -or $handle -eq [IntPtr]::Zero) { throw 'Calendar startup failed' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Assert-CalendarWindow
        Invoke-CalendarItem 'О программе' $null
        if (!(Find-CalendarItem 'Информация о сборке' $edit)) { Invoke-CalendarItem 'Техническая справка о сборке' $null }
        $build = Get-CalendarValue 'Информация о сборке'
        if (!$build.Current.IsReadOnly -or !$build.Current.Value.Contains($revision) -or
            !(Get-ChildItem -LiteralPath $browserFolder -Force | Select-Object -First 1) -or
            !(Test-Path -LiteralPath (Join-Path $workspace 'tender-calendar\data.sqlite3') -PathType Leaf)) {
            throw 'Unexpected revision, profile or calendar workspace'
        }
        Write-Host "PASS calendar original=$PrepareOriginal transfer=$Transfer restart=$Restart revision=$revision PID $($app.Id) $program"
        Open-Calendar $true
        if ($SpaceProbe) {
            if ($PrepareOriginal -or $Transfer -or $Restart -or $EmptyGrid -or $LongList -or
                $testRoot -ne (Join-Path $base 'CalendarCheck')) { throw 'Unexpected Space probe profile' }
            Test-CalendarSpaceRoute $true $SpaceProbe
            Open-Calendar $false
            Test-CalendarSpaceRoute $false $SpaceProbe
            return
        }
        if ($EmptyGrid -or $LongList) {
            if ($PrepareOriginal -or $Transfer -or $Restart) { throw 'Unexpected calendar navigation profile' }
            foreach ($editor in @($true,$false)) {
                if (!$editor) { Open-Calendar $false }
                Test-CalendarToolbar $editor -EmptyGrid:$EmptyGrid -LongList:$LongList
                if ($LongList) {
                    Invoke-CalendarItem 'Загрузка специалистов'
                    Assert-CalendarText $expectedLoad
                    Invoke-CalendarItem 'Следующий месяц'
                    $null = Wait-CalendarItem $emptyLoad
                    Invoke-CalendarItem 'Предыдущий месяц'
                    Assert-CalendarText $expectedLoad
                    Invoke-CalendarItem 'Календарь'
                    $null = Wait-CalendarItem '+ ещё 28' $button -Enabled $true
                    Write-Host "PASS calendar 32 assignments, empty next month and return editor=$editor"
                }
            }
            return
        }
        if ($PrepareOriginal) {
            New-CalendarPlan
            Invoke-CalendarItem "Подача · $title $employee"
            Assert-CalendarSaved
            Invoke-CalendarItem $closePlan
            Wait-CalendarItem $closePlan $button -Gone
            Write-Host "PASS calendar 3.2.1 created and reopened the source plan on $iso via UIA"
            return
        }
        if (!$Restart -and !$Transfer) {
            Test-EmptyCalendar
            New-CalendarPlan
        }
        $keyboard = !$Transfer -and !$Restart
        if ($keyboard) {
            Write-Host "Calendar window=$($window.Current.BoundingRectangle) DPI=$([SbkCalendarFocus]::GetDpiForWindow($handle))"
        }
        Test-CalendarPlan $true "transfer=$Transfer restart=$Restart" -Keyboard:$keyboard
        # The pre-restart SQLite snapshot covers the record and history before
        # these navigation checks. Read-CalendarSnapshot verifies them afterwards.
        if ($Restart) { Test-CalendarToolbar $true }
        Open-Calendar $false
        Test-CalendarPlan $false "transfer=$Transfer restart=$Restart" -Keyboard:$keyboard
        if ($Restart) { Test-CalendarToolbar $false }
    } finally {
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) { throw 'Calendar application did not close normally' }
        $app.Dispose()
    }
}

# Check only closed, local SQLite copies. No direct writes, UIA must produce the record.
$verify = @'
import hashlib, json, os, pathlib, sqlite3, sys
root = pathlib.Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve()
base = pathlib.Path(os.environ['RUNNER_TEMP']).resolve() / 'qa-upgrade'
assert root in {base / profile / 'ProductData' for profile in ('CalendarCheck', 'CalendarUpgrade')}
title, employee, iso, role, comment, notes = sys.argv[1:]
def reader(module):
    db = root / module / 'data.sqlite3'
    assert db.is_file()
    conn = sqlite3.connect(db.as_uri()+'?mode=ro', uri=True)
    assert conn.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
    return conn
with reader('staff') as db:
    [(staff,)] = db.execute('select id from records where title=? and archived=0', (employee,)).fetchall()
with reader('tender-calendar') as db:
    [record] = db.execute('select id,title,payload,archived,created_at,updated_at from records').fetchall()
    assert record[1] == title and not record[3]
    payload = json.loads(record[2])
    assert payload['procurementTitle'] == title and payload['notes'] == notes
    assert {payload[k] for k in ('preparationStart','internalDeadline','submissionDeadline')} == {iso}
    [assignment] = payload['assignments']
    assert assignment['staffId'] == staff and assignment['role'] == role
    assert assignment['startDate'] == assignment['endDate'] == iso
    assert assignment['plannedHours'] == 6 and assignment['comment'] == comment
    history = db.execute('select * from history order by id').fetchall()
    assert history
    print(hashlib.sha256(repr((record,history)).encode()).hexdigest())
'@
function Read-CalendarSnapshot {
    Assert-CalendarClosed
    $digest = python -I -c $verify $title $employee $iso 'Руководитель заявки' 'Этап 3237' 'Проверка 3237'
    if ($LASTEXITCODE -ne 0 -or $digest -notmatch '^[a-f0-9]{64}$') { throw 'Stored calendar verification failed' }
    return $digest
}
function Test-CalendarTransfer {
    # Never seed this workspace with the candidate. A missing original must stay a failure.
    $testRoot = Join-Path $base 'CalendarUpgrade'
    $workspace = Join-Path $testRoot 'ProductData'
    $browserFolder = Join-Path $testRoot 'BrowserProfile'
    $marker = Join-Path $testRoot 'original.txt'
    $title = 'Учебный план 3210'
    $archivePlan = "Архивировать $title"
    $binary = (Get-FileHash -LiteralPath $program).Hash
    Set-CalendarProfile -Create:$PrepareOriginal
    if ($PrepareOriginal) {
        Test-CalendarSession $false -Transfer
        $digest = Read-CalendarSnapshot
        $identity = [string[]]@($baseline,$env:CANDIDATE_COMMIT,$binary,$iso,$digest)
        [IO.File]::WriteAllLines($marker,$identity)
        if (([IO.File]::ReadAllLines($marker) -join '|') -cne ($identity -join '|')) { throw 'Calendar baseline marker mismatch' }
        Write-Host "PASS calendar original $baseline plan, three deadlines $iso, one employee, 6 hours and history verified, snapshot=$digest"
        return
    }
    if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or
        !(Get-ChildItem -LiteralPath $browserFolder -Force | Select-Object -First 1)) {
        throw 'Missing verified original calendar data or WebView2 profile'
    }
    $identity = [IO.File]::ReadAllLines($marker)
    if ($identity.Count -ne 5 -or $identity[0] -ne $baseline -or $identity[1] -ne $revision -or
        $identity[2] -notmatch '^[a-f0-9]{64}$' -or $identity[2] -eq $binary -or $identity[3] -ne $iso -or
        $identity[4] -notmatch '^[a-f0-9]{64}$' -or (Read-CalendarSnapshot) -cne $identity[4]) {
        throw 'Calendar original identity, executable replacement or pre-launch data mismatch'
    }
    Write-Host "PASS calendar update replaced the executable, original data intact before candidate launch $iso"
    Test-CalendarSession $false -Transfer
    if ((Read-CalendarSnapshot) -cne $identity[4]) { throw 'Calendar upgrade changed plan or history' }
    Write-Host "PASS calendar transfer 3.2.1 $baseline -> $revision editor and viewer, same ID, payload, times and full history snapshot=$($identity[4])"
}

# The checked UI-created plan and its history remain read-only. Add 31 synthetic
# pairs only to fresh SQLite backups in a third, disposable profile.
$listFixture = @'
from contextlib import closing
from pathlib import Path
import hashlib, json, os, sqlite3, sys, uuid

phase, title, staff, day = sys.argv[1:]
base = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade'
source = base / 'CalendarCheck' / 'ProductData'
target = base / 'CalendarLists' / 'ProductData'
if (not __debug__ or phase not in ('prepare', 'verify') or
        Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve() != target or
        Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve() != target.parent / 'BrowserProfile'):
    raise RuntimeError('Unexpected calendar profile')
proof = Path('staff/attachments/qa-proof.txt')
marker = 'Свидетельство № 001. Учебный набор'.encode()
assert (source / proof).read_bytes() == marker
assert (target / proof).read_bytes() == marker
people = {i: str(uuid.uuid4()) for i in range(1, 32)}
digest = hashlib.sha256()
for module, expected in [('staff', staff), ('tender-calendar', title)]:
    src = source / module / 'data.sqlite3'
    dst = target / module / 'data.sqlite3'
    assert src.resolve(strict=True) == src and dst.resolve() == dst
    with closing(sqlite3.connect(src.as_uri() + '?mode=ro', uri=True)) as original:
        [sample] = original.execute('SELECT title,payload,created_at,updated_at FROM records WHERE archived=0').fetchall()
        assert sample[0] == expected
        data = json.loads(sample[1])
        if module == 'tender-calendar':
            assert data['submissionDeadline'] == day and len(data['assignments']) == 1
        if phase == 'prepare':
            dst.parent.mkdir(exist_ok=True)
            # Only the staff DB in this brand new profile was copied by Set-CalendarProfile.
            if module == 'tender-calendar':
                dst.touch(exist_ok=False)
            else:
                assert dst.is_file() and not dst.samefile(src)
            with closing(sqlite3.connect(dst)) as db, db:
                original.backup(db)
                for i, person in people.items():
                    if module == 'staff':
                        key, label = person, f'QA Staff {i:02d}'
                        row = dict(data, fullName=label, documents=[])
                    else:
                        key, label = str(uuid.uuid4()), f'QA Plan {i:02d}'
                        assignment = dict(data['assignments'][0], id=str(uuid.uuid4()), staffId=person)
                        row = dict(data, procurementTitle=label, assignments=[assignment])
                    db.execute('INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES(?,?,?,0,?,?)',
                               (key, label, json.dumps(row, ensure_ascii=False), *sample[2:]))
        with closing(sqlite3.connect(dst.as_uri() + '?mode=ro', uri=True)) as db:
            assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
            assert db.execute('SELECT count(*) FROM records WHERE archived=0').fetchone() == (32,)
            history = db.execute('SELECT * FROM history ORDER BY id').fetchall()
            assert history == original.execute('SELECT * FROM history ORDER BY id').fetchall()
            records = db.execute('SELECT * FROM records ORDER BY id').fetchall()
            digest.update(repr((records, history)).encode())
print(digest.hexdigest())
'@
function Read-CalendarListSnapshot([string]$Phase) {
    Assert-CalendarClosed
    $digest = python -I -c $listFixture $Phase $title $employee $iso
    if ($LASTEXITCODE -ne 0 -or $digest -notmatch '^[a-f0-9]{64}$') { throw "Calendar list fixture failed: $Phase" }
    return $digest
}
function Test-CalendarNavigation([switch]$LongList) {
    $profile = if ($LongList) { 'CalendarLists' } else { 'CalendarEmpty' }
    $testRoot = Join-Path $base $profile
    $workspace = Join-Path $testRoot 'ProductData'
    $browserFolder = Join-Path $testRoot 'BrowserProfile'
    Set-CalendarProfile -Create
    if ($LongList) {
        $digest = Read-CalendarListSnapshot 'prepare'
        Test-CalendarSession $false -LongList
        if ((Read-CalendarListSnapshot 'verify') -cne $digest) { throw 'Calendar list records or history changed' }
        Write-Host "PASS 32 calendar plans and 32 staff, unchanged data and history snapshot=$digest"
    } else {
        Test-CalendarSession $false -EmptyGrid
    }
}
try {
    if ($PrepareOriginal) {
        Test-CalendarTransfer
        return
    }
    try { Test-CalendarTransfer }
    catch {
        $calendarFailures.Add("Calendar transfer failed: $($_.Exception.Message)")
        Write-Warning "FAIL calendar transfer: $($_.Exception.Message) at $($_.InvocationInfo.ScriptLineNumber). Continuing independent clean checks."
    }
    $testRoot = Join-Path $base 'CalendarCheck'
    $workspace = Join-Path $testRoot 'ProductData'
    $browserFolder = Join-Path $testRoot 'BrowserProfile'
    Set-CalendarProfile -Create
    Test-CalendarSession $false
    $first = Read-CalendarSnapshot
    Write-Host "PASS calendar SQLite one plan, three deadlines $iso, one employee, 6 hours and original values intact"
    Test-CalendarSession $true
    if ((Read-CalendarSnapshot) -cne $first) { throw 'Plan or history changed after restart, cancellation or viewer actions' }
    Write-Host 'PASS calendar after restart id, data, timestamps, history unchanged, SQLite integrity ok'
    try {
        Test-CalendarNavigation
        Test-CalendarNavigation -LongList
    } finally { Set-CalendarProfile }
    if ((Read-CalendarSnapshot) -cne $first) { throw 'Navigation checks altered the verified plan or history' }
    # Each unique route starts a new process from the verified state. No retries,
    # fallback click, or substitution of a probe result for the original verdict.
    foreach ($route in @('Tab-SendInput','Direct-SendInput','Direct-SendWait')) {
        if ((Read-CalendarSnapshot) -cne $first) { throw "Unexpected calendar state before $route" }
        try { Test-CalendarSession $false -SpaceProbe $route }
        catch {
            $calendarFailures.Add("Calendar probe $route failed: $($_.Exception.Message)")
            Write-Warning "FAIL calendar probe $route at $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
        }
        if ((Read-CalendarSnapshot) -cne $first) { throw "Calendar probe $route changed the plan or history" }
        Write-Host "Calendar probe route=$route data, timestamps and history unchanged snapshot=$first"
    }
    foreach ($route in @('Tab-SendWait','Tab-SendInput','Direct-SendWait','Direct-SendInput')) {
        $required = $route -clike 'Tab-*'
        foreach ($editor in @($true,$false)) {
            $key = "$route editor=$editor"
            $verdict = if ($spaceVerdicts.ContainsKey($key)) { $spaceVerdicts[$key] } else { 'MISSING' }
            Write-Host "Calendar Space verdict route=$key required=$required result=$verdict"
            if ($verdict -cne 'PASS' -and ($required -or $verdict -cne 'UNAVAILABLE')) {
                $calendarFailures.Add("Calendar Space $key result=$verdict")
            }
        }
    }
    if ($calendarFailures.Count) { throw ($calendarFailures -join ', ') }
    Write-Host 'PASS calendar creation hint shown only to editors'
} finally {
    if ((@(Read-CalendarFixtureHashes) -join '|') -cne ($before -join '|')) { throw 'Original fixture altered' }
    Write-Host 'PASS calendar original synthetic databases and attachment unchanged'
}
