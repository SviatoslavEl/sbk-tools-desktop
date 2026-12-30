# Windows PowerShell -STA. This script owns a fresh local workspace on a disposable CI VM.
# Any change in the foreground owner, parent HWND or keyboard target stops native input.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run under Windows PowerShell -STA on a disposable GitHub-hosted desktop'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$fixture = Join-Path $PSScriptRoot 'upgrade_dashboard_input.py'
$separateSchedules = $env:QA_SEPARATE_SCHEDULES -ceq 'true'
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','WindowsBase','System.Windows.Forms')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DashboardInput {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public Rect caretRect;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiState state);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,int kind);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern uint GetDoubleClickTime();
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
    public static IntPtr KeyboardOwner(IntPtr h,uint child) {
        Check(h,child);
        GuiState state=new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if(!GetGUIThreadInfo(0,ref state) || state.active!=h || state.focus==IntPtr.Zero ||
            (state.focus!=h && GetAncestor(state.focus,2)!=h) || state.menu!=IntPtr.Zero ||
            state.move!=IntPtr.Zero || state.capture!=IntPtr.Zero)
            throw new InvalidOperationException("BLOCKED dashboard keyboard outside the owned window");
        return state.focus;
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
    public static void Click(IntPtr h,uint child,int x,int y,bool twice) {
        int[] f=Frame(h,child);
        Point p=new Point {x=x,y=y};
        if(x<f[0] || y<f[1] || x>=f[0]+f[2] || y>=f[1]+f[3] || GetAncestor(WindowFromPoint(p),2)!=h ||
            !SetCursorPos(x,y)) throw new InvalidOperationException("Target outside the owned client");
        System.Threading.Thread.Sleep(65);
        var timer=System.Diagnostics.Stopwatch.StartNew();
        for(int i=0;i<(twice?2:1);i++) {
            if(i==1) System.Threading.Thread.Sleep(55);
            Check(h,child);
            if(!GetCursorPos(out p) || p.x!=x || p.y!=y || GetAncestor(WindowFromPoint(p),2)!=h ||
                (i==1 && timer.ElapsedMilliseconds>=GetDoubleClickTime()))
                throw new InvalidOperationException("Target moved or double-click period expired");
            mouse_event(2,0,0,0,UIntPtr.Zero);
            mouse_event(4,0,0,0,UIntPtr.Zero);
        }
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$combo = [Windows.Automation.ControlType]::ComboBox
$currency = 'Валюта показателей'
$storage = 'Хранилище и резервные копии'
$backupOne = 'Состояние резервных копий'
$backupTwo = 'Управление резервными копиями'
$configure = 'Настроить главную'
$group = 'Карточки блока «Контроль оплат»'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$editor = 'Режим редактора. Открыть настройки доступа'
$summary = 'Открыть сводку'
$today = [datetime]::Today
$lateDays = ($today - [datetime]::new(2026,12,15)).Days
$remaining = ([datetime]::new(2027,1,16) - $today).Days
if ($lateDays -lt 1) { throw 'Expected an overdue synthetic payment' }
$monthPaid = $today.Year -eq 2026 -and $today.Month -eq 12
$turnoverTitle = if ($monthPaid) { 'Поступило за месяц · 15 000,00 ₽' } else { 'Поступило за месяц · 0,00 ₽' }
$overdueTitle = 'Просрочено · 25 000,00 ₽'
$upcomingTitle = 'К получению за 30 дней · 0,00 ₽'
$noEstimate = 'К получению за 30 дней · Нет расчёта'
$dialogBody = [ordered]@{}
$dialogBody[$configure] = @($group,'По умолчанию','Отмена','Сохранить')
if ($monthPaid) { $dialogBody[$turnoverTitle] = @('00042 · АО «Пример» 10.12.2026 · Факт · поступление 15 000,00 ₽') }
else { $dialogBody[$turnoverTitle] = @('За месяц нет подтверждённых операций.') }
$dialogBody[$overdueTitle] = @("00042 · АО «Пример» 15.12.2026 · Расчёт · $lateDays дн. 25 000,00 ₽")
$dialogBody[$upcomingTitle] = @('Нет операций по этому показателю.')
$empty = if ($remaining -eq 0) { 'В ближайшие 7 дней 0' } else { 'Сегодня 0' }
$all = if ($remaining -le 7) { 'Все 4' } else { 'Все 2' }
$dash = [char]0x2014
$tasks = @("Уточнить оплату 25 000,00 ₽, просрочка $lateDays дн. $dash 00042 · АО «Пример»",
           "Уточнить оплату 40 000,00 USD, просрочка $lateDays дн. $dash 00043 · АО «Пример»")
function Assert-DashboardOwner([switch]$WaitForFocus) {
    # Allow activation after resizing or opening a dialog to settle. Never bring a
    # window to the front, repeat a key or retry the final check before dispatch.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
            $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $root 'ProductData') -or
            $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $root 'BrowserProfile')) { throw 'Unexpected dashboard child or workspace' }
        if (!$WaitForFocus -or [DashboardInput]::GetForegroundWindow() -eq $handle -or $clock.ElapsedMilliseconds -ge 900) { break }
        Start-Sleep -Milliseconds 60
    } while ($true)
    [DashboardInput]::Check($handle,$app.Id)
}
function Find-DashboardInput([string]$Name,$Kind=$null) {
    $label = $Name -replace '(?<=\d) (?=\d{3},|₽|USD)',[char]0x00a0
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $item = $window.FindFirst($scope,$filter)
    if ($item -or $Name -notmatch '₽|USD') { return $item }
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    foreach ($candidate in $window.FindAll($scope,$buttons)) {
        if (($candidate.Current.Name -replace '\s+','') -ceq ($Name -replace '\s+','')) { return $candidate }
    }
}
function Wait-DashboardInput([string]$Name,$Kind=$null,[switch]$Gone,[switch]$Focused) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $item = Find-DashboardInput $Name $Kind
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and (!$Focused -or $item.Current.HasKeyboardFocus)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($clock.ElapsedMilliseconds -lt 6500)
    $focus = $window.FindFirst($scope,[Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
    throw "Dashboard mismatch: $Name (gone=$Gone focus=$Focused), current focus $($focus.Current.Name)"
}
function Assert-OneCommand([string]$Name,[bool]$Enabled=$true) {
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    $matchesFound = @($window.FindAll($scope,$buttons) | Where-Object {
        ($_.Current.Name -replace '\s+','') -ceq ($Name -replace '\s+','')
    })
    if ($matchesFound.Count -ne 1 -or $matchesFound[0].Current.IsEnabled -ne $Enabled) {
        throw "Expected one dashboard command: $Name enabled=$Enabled count=$($matchesFound.Count)"
    }
}
function Invoke-DashboardNavigation([string]$Name) {
    if ($Name -notin @('О программе','Техническая справка о сборке','Главная')) { throw 'Invalid navigation' }
    $item = Wait-DashboardInput $Name
    Assert-DashboardOwner
    $action = $null
    if ($Name -eq 'Техническая справка о сборке' -and
        $item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$action)) { $action.Expand() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$action)) { $action.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$action)) { $action.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$action)) { $action.Toggle() }
    else { throw "Cannot navigate to $Name" }
}
function Focus-DashboardInput([string]$Name,$Kind=$null) {
    $item = Wait-DashboardInput $Name $Kind
    Assert-DashboardOwner -WaitForFocus
    if (!$item.Current.IsEnabled) { throw "Disabled keyboard target: $Name" }
    if (!$item.Current.HasKeyboardFocus) { $item.SetFocus() }
    $runtime = $item.GetRuntimeId() -join '.'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $prior = [IntPtr]::Zero
    $stable = 0
    do {
        Assert-DashboardOwner -WaitForFocus
        $recipient = [DashboardInput]::KeyboardOwner($handle,$app.Id)
        if ($recipient -ne $prior) { $stable = 0 }
        $prior = $recipient
        if ($item.Current.HasKeyboardFocus -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen -and
            ($item.GetRuntimeId() -join '.') -ceq $runtime) {
            $stable++
            if ($stable -eq 3) { return }
        } else { $stable = 0 }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "BLOCKED dashboard focus before command: $Name owner=$prior stable=$stable"
}
function Send-DashboardKey([string]$Name,[string]$Key) {
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Down='{DOWN}'; Up='{UP}'; Esc='{ESC}' }
    if (!$keys.ContainsKey($Key)) { throw "Unexpected key: $Key" }
    $item = Wait-DashboardInput $Name -Focused
    Assert-DashboardOwner
    if (!$item.Current.HasKeyboardFocus -or !$item.Current.IsEnabled) { throw "Lost focus on $Name before $Key" }
    $null = [DashboardInput]::KeyboardOwner($handle,$app.Id)
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 130
}
function Click-DashboardInput([string]$Name,[switch]$Twice) {
    if ($Name -notin @($storage,$empty,$configure,$viewer,$editor)) { throw "Unexpected pointer target: $Name" }
    $item = Wait-DashboardInput $Name
    Assert-DashboardOwner -WaitForFocus
    $scroll = $null
    if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 210
    }
    if ($item.Current.IsOffscreen) {
        Focus-DashboardInput $Name
        Start-Sleep -Milliseconds 160
    }
    $bounds = $item.Current.BoundingRectangle
    if ($item.Current.IsOffscreen -or !$item.Current.IsEnabled -or $bounds.IsEmpty) { throw "Unreachable pointer target: $Name" }
    Assert-DashboardOwner
    [DashboardInput]::Click($handle,$app.Id,[int]($bounds.Left+$bounds.Width/2),[int]($bounds.Top+$bounds.Height/2),[bool]$Twice)
    Start-Sleep -Milliseconds 170
}
function Assert-DashboardCurrency([bool]$Usd) {
    $expected = if ($Usd) { $dollars } else { $rubles }
    $other = if ($Usd) { $rubles } else { $dollars }
    foreach ($label in $expected) {
        $null = Wait-DashboardInput $label $button
        Assert-OneCommand $label ($label -cne $noEstimate)
    }
    # The disabled forecast has one identical name for both currencies.
    foreach ($label in $other) {
        if ($label -cne $noEstimate) { Wait-DashboardInput $label $button -Gone }
    }
    if ($partialSchedule) {
        Wait-DashboardInput $upcomingTitle $button -Gone
        Wait-DashboardInput 'К получению за 30 дней · 0,00 USD' $button -Gone
        $null = Wait-DashboardInput 'Проверьте график и сроки'
        Assert-DashboardForecastHint
    } else {
        Wait-DashboardInput $noEstimate $button -Gone
        Wait-DashboardInput 'Проверьте график и сроки' -Gone
    }
}
function Assert-DashboardForecastHint {
    # A button's aria-label can hide its caption as a separate UIA node.
    # In that case require the same caption in the WebView document text.
    $hint = 'Проверьте график, распределение и сроки'
    if (Find-DashboardInput $hint) { return }
    $documents = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document)
    foreach ($doc in $window.FindAll($scope,$documents)) {
        $pattern = $null
        if ($doc.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern) -and
            ($pattern.DocumentRange.GetText(-1) -replace '\s+',' ').Contains($hint)) { return }
    }
    throw "Missing disabled dashboard forecast explanation: $hint"
}
function Enter-DashboardInput([string]$Chip) {
    Invoke-DashboardNavigation 'Главная'
    $null = Wait-DashboardInput 'Открыть справку: Главная'
    $null = Wait-DashboardInput $Chip
    $null = Wait-DashboardInput $currency $combo
    Assert-DashboardCurrency $false
    Start-Sleep -Milliseconds 180
}
function Switch-DashboardRole([string]$From,[string]$To) {
    $command = if ($To -eq $viewer) { 'Перейти в режим просмотра' } else { 'Войти в режим редактирования' }
    $inverse = if ($To -eq $viewer) { 'Войти в режим редактирования' } else { 'Перейти в режим просмотра' }
    Click-DashboardInput $From
    $null = Wait-DashboardInput 'Открыть справку: Настройки'
    Focus-DashboardInput $command $button
    Send-DashboardKey $command Enter
    $null = Wait-DashboardInput $To
    $null = Wait-DashboardInput $inverse $button
    Wait-DashboardInput $From -Gone
    Wait-DashboardInput $command $button -Gone
    Enter-DashboardInput $To
    Write-Host "PASS dashboard input $mode switched from $From to $To, inverse command and dashboard confirmed"
}
function Assert-StorageState([bool]$Open) {
    foreach ($label in @($backupOne,$backupTwo)) {
        if ($Open) {
            $null = Wait-DashboardInput $label $button
            Assert-OneCommand $label
        } else { Wait-DashboardInput $label $button -Gone }
    }
}
function Test-StorageInput {
    Assert-StorageState $false
    Click-DashboardInput $storage
    Assert-StorageState $true
    Send-DashboardKey $storage Tab
    Send-DashboardKey $backupOne Tab
    Send-DashboardKey $backupTwo BackTab
    Send-DashboardKey $backupOne BackTab
    Send-DashboardKey $storage Enter
    Assert-StorageState $false
    Send-DashboardKey $storage Space
    Assert-StorageState $true
    Send-DashboardKey $storage Enter
    Assert-StorageState $false
    Send-DashboardKey $storage Space
    Assert-StorageState $true
    Click-DashboardInput $storage
    Assert-StorageState $false
    $null = Wait-DashboardInput $chip
    Write-Host "PASS dashboard input $mode storage pointer open, Tab and Shift-Tab through two unique links, Enter and Space twice, pointer close"
}
function Test-DashboardQueueInput {
    foreach ($task in $tasks) {
        $null = Wait-DashboardInput $task $button
        Assert-OneCommand $task
    }
    Wait-DashboardInput $noItems -Gone
    Click-DashboardInput $empty -Twice
    $null = Wait-DashboardInput $noItems
    foreach ($task in $tasks) { Wait-DashboardInput $task $button -Gone }
    $null = Wait-DashboardInput $empty -Focused
    # Navigate back from the clicked filter, retaining native focus throughout.
    # On the deadline both contracts are due today and the empty filter is Week.
    if ($remaining -eq 0) {
        Send-DashboardKey $empty BackTab
        Send-DashboardKey 'Сегодня 2' BackTab
    } else {
        Send-DashboardKey $empty BackTab
    }
    $lateFilter = if ($remaining -lt 0) { 'Просрочено 4' } else { 'Просрочено 2' }
    Send-DashboardKey $lateFilter BackTab
    Send-DashboardKey $all Enter
    Wait-DashboardInput $noItems -Gone
    foreach ($task in $tasks) {
        $null = Wait-DashboardInput $task $button
        Assert-OneCommand $task
    }
    Write-Host "PASS dashboard input $mode double click on $empty, empty state, Enter on $all, both individual tasks returned once"
}
function Test-DashboardArrows([ValidateSet('maximized','minimum')][string]$ProfileName) {
    $frame = [DashboardInput]::Frame($handle,$app.Id)
    $header = @($chip,$configure,$currency,$summary)
    # Check that the selector is already visible. Never scroll to the cards
    # or focus an individual metric to help it fit into the viewport.
    $null = Get-InputBoxes $header
    Focus-DashboardInput $currency $combo
    Send-DashboardKey $currency Down
    Assert-DashboardCurrency $true
    $usdBoxes = Get-InputBoxes ($header + $dollars)
    $after = [DashboardInput]::Frame($handle,$app.Id)
    if (($after -join ',') -ne ($frame -join ',') -or [DashboardInput]::GetDpiForWindow($handle) -ne $dpi) {
        throw 'Dashboard bounds or DPI changed during the USD layout check'
    }
    $layout = [ordered]@{
        revision=$env:CANDIDATE_COMMIT; mode=$mode; profile=$ProfileName; dpi=$dpi; schedule=$schedule
        client=@($frame[2],$frame[3]); controls=$usdBoxes
    }
    Write-Host ('QA_DASHBOARD_INPUT_USD ' + (ConvertTo-Json -InputObject $layout -Depth 5 -Compress))
    Send-DashboardKey $currency Up
    Assert-DashboardCurrency $false
    Send-DashboardKey $currency Tab
    Send-DashboardKey $summary BackTab
    $null = Wait-DashboardInput $currency $combo -Focused
    Write-Host "PASS dashboard input $mode $ProfileName schedule=$schedule Down USD [$($dollars -join '; ')], Up RUB [$($rubles -join '; ')], Tab and Shift-Tab returned focus"
}
function Get-InputBoxes([string[]]$Labels) {
    $client = [DashboardInput]::Frame($handle,$app.Id)
    $positions = [ordered]@{}
    foreach ($label in $Labels) {
        $item = Wait-DashboardInput $label
        $rect = $item.Current.BoundingRectangle
        $enabled = $label -cne $noEstimate
        if ($item.Current.IsEnabled -ne $enabled -or $item.Current.IsOffscreen -or $rect.IsEmpty) {
            throw "Unexpected dashboard element visibility or availability: $label expectedEnabled=$enabled"
        }
        $x = [int]($rect.X-$client[0]); $y = [int]($rect.Y-$client[1])
        $w = [int]$rect.Width; $h = [int]$rect.Height
        if ($w -le 0 -or $h -le 0 -or $x -lt 0 -or $y -lt 0 -or $x+$w -gt $client[2] -or $y+$h -gt $client[3]) {
            throw "Control outside dashboard client: $label ($x,$y,$w,$h)"
        }
        foreach ($other in $positions.Keys) {
            $p = $positions[$other]
            if ($x -lt $p[0]+$p[2] -and $x+$w -gt $p[0] -and $y -lt $p[1]+$p[3] -and $y+$h -gt $p[1]) {
                throw "Dashboard controls overlap: $label and $other"
            }
        }
        $positions[$label] = @($x,$y,$w,$h)
    }
    return $positions
}
function Test-DashboardPopups([string]$ProfileName) {
    $client = [DashboardInput]::Frame($handle,$app.Id)
    $result = [ordered]@{
        revision=$env:CANDIDATE_COMMIT; mode=$mode; profile=$ProfileName; dpi=$dpi; status='error'; schedule=$schedule
        screen=@($screen.Bounds.Width,$screen.Bounds.Height); work=@($work.Width,$work.Height)
        client=@($client[2],$client[3]); dialogs=[ordered]@{}
    }
    try {
        $result.controls = Get-InputBoxes @($chip,$configure,$currency,$summary,$turnover,$overdue,$upcoming)
        if ($partialSchedule) {
            Assert-OneCommand $noEstimate $false
            Assert-DashboardForecastHint
            $result.disabled = $noEstimate
        }
        foreach ($title in $triggers.Keys) {
            $trigger = $triggers[$title]
            $close = "Закрыть окно «$title»"
            Wait-DashboardInput $close -Gone
            if ($trigger -eq $configure) { Click-DashboardInput $trigger }
            else {
                Focus-DashboardInput $trigger $button
                if ($title -eq $overdueTitle) { Send-DashboardKey $trigger Space } else { Send-DashboardKey $trigger Enter }
            }
            $null = Wait-DashboardInput $close $button
            Assert-OneCommand $close
            Start-Sleep -Milliseconds 100
            $positions = Get-InputBoxes (@($close) + $dialogBody[$title])
            Focus-DashboardInput $close $button
            if ($title -eq $configure) {
                Send-DashboardKey $close BackTab
                Send-DashboardKey 'Сохранить' Tab
                Send-DashboardKey $close Tab
                Send-DashboardKey $group Enter
                foreach ($choice in @('Поступило за месяц','Просрочено','К получению за 30 дней')) {
                    $box = Wait-DashboardInput $choice ([Windows.Automation.ControlType]::CheckBox)
                    $state = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
                    if ($state.Current.ToggleState -ne [Windows.Automation.ToggleState]::On) { throw "Missing choice: $choice" }
                }
                Send-DashboardKey $group Space
                foreach ($choice in @('Поступило за месяц','Просрочено','К получению за 30 дней')) {
                    Wait-DashboardInput $choice ([Windows.Automation.ControlType]::CheckBox) -Gone
                }
                Send-DashboardKey $group BackTab
            }
            Send-DashboardKey $close Esc
            Wait-DashboardInput $close $button -Gone
            $null = Wait-DashboardInput $trigger -Focused
            $null = Wait-DashboardInput $chip
            $result.dialogs[$title] = $positions
        }
        $expectedCount = if ($partialSchedule) { 3 } else { 4 }
        if ($result.dialogs.Count -ne $expectedCount) { throw "Expected $expectedCount dashboard dialogs for $schedule" }
        $after = [DashboardInput]::Frame($handle,$app.Id)
        if (($after -join ',') -ne ($client -join ',') -or [DashboardInput]::GetDpiForWindow($handle) -ne $dpi) {
            throw 'Unexpected change to dashboard bounds or DPI'
        }
        $result.status = 'pass'
    } catch {
        $result.reason = $_.Exception.Message
        throw
    } finally { Write-Host ('QA_DASHBOARD_INPUT_LAYOUT ' + (ConvertTo-Json -InputObject $result -Depth 6 -Compress)) }
    Write-Host "PASS dashboard input $mode $ProfileName schedule=$schedule dialogs=$expectedCount, Tab wrap both ways, Enter, Space, no duplicates, Esc returned focus"
}
function Set-DashboardFrame([string]$ProfileName,[int]$Width=0,[int]$Height=0) {
    Assert-DashboardOwner -WaitForFocus
    $pattern = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    if ($ProfileName -eq 'maximized') {
        $pattern.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)
    } else {
        if ($pattern.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Normal) {
            $pattern.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
            Start-Sleep -Milliseconds 320
            Assert-DashboardOwner -WaitForFocus
        }
        [DashboardInput]::Size($handle,$app.Id,$Width,$Height,$work.Left,$work.Top,$work.Width,$work.Height)
    }
    Start-Sleep -Milliseconds 340
    Assert-DashboardOwner -WaitForFocus
    $current = [DashboardInput]::Frame($handle,$app.Id)
    if ($ProfileName -eq 'maximized') {
        if ($pattern.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Maximized) {
            throw 'Could not maximize dashboard'
        }
    } elseif ($current[2] -ne $Width -or $current[3] -ne $Height) { throw "Did not reach client $Width x $Height" }
}
function Reset-DashboardPage {
    foreach ($title in $dialogBody.Keys) {
        $close = "Закрыть окно «$title»"
        $item = Find-DashboardInput $close $button
        if ($item) {
            Assert-DashboardOwner
            $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            Wait-DashboardInput $close $button -Gone
        }
    }
    Invoke-DashboardNavigation 'О программе'
    $null = Wait-DashboardInput 'Техническая справка о сборке'
    Enter-DashboardInput $chip
}
function Test-InputPart([string]$Part,[scriptblock]$Run) {
    try { & $Run }
    catch {
        $message = "dashboard input $mode $schedule $Part $($_.Exception.Message) $($_.ScriptStackTrace)"
        $failures.Add($message)
        Write-Warning $message
        Reset-DashboardPage
    }
}
function Test-DashboardInput {
    Invoke-DashboardNavigation 'О программе'
    Invoke-DashboardNavigation 'Техническая справка о сборке'
    $details = Wait-DashboardInput 'Информация о сборке' ([Windows.Automation.ControlType]::Edit)
    $info = $details.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if (!$info.Current.IsReadOnly -or !$info.Current.Value.Contains($env:CANDIDATE_COMMIT)) { throw 'Incorrect installed revision' }
    Write-Host "PASS dashboard input installed revision $env:CANDIDATE_COMMIT"
    $null = Wait-DashboardInput $editor
    $screen = [Windows.Forms.Screen]::FromHandle($handle)
    $work = $screen.WorkingArea
    $dpi = [DashboardInput]::GetDpiForWindow($handle)
    if (!$dpi) { throw 'Unable to read display DPI' }
    $width = [int](800*$dpi/96); $height = [int](400*$dpi/96)
    Set-DashboardFrame 'maximized'
    Enter-DashboardInput $editor
    foreach ($mode in @('editor','viewer')) {
        $chip = if ($mode -eq 'editor') { $editor } else { $viewer }
        $nextChip = if ($mode -eq 'editor') { $viewer } else { $editor }
        $null = Wait-DashboardInput $chip
        Test-InputPart 'currency-maximized' { Test-DashboardArrows 'maximized' }
        Test-InputPart 'queue' { Test-DashboardQueueInput }
        Test-InputPart 'storage' { Test-StorageInput }
        Reset-DashboardPage
        Test-InputPart 'maximized' { Test-DashboardPopups 'maximized' }
        Test-InputPart 'minimum' {
            Set-DashboardFrame 'minimum' $width $height
            Test-InputPart 'currency-minimum' { Test-DashboardArrows 'minimum' }
            Test-DashboardPopups 'minimum'
        }
        Set-DashboardFrame 'maximized'
        Reset-DashboardPage
        Switch-DashboardRole $chip $nextChip
    }
}
function Start-DashboardInput([switch]$Dated) {
    $folder = if ($Dated) { 'DashboardInputDated' } else { 'DashboardInput' }
    $root = Join-Path $base $folder
    if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
        (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
        throw "A closed candidate and an unused $folder folder are required"
    }
    $partialSchedule = $separateSchedules -and !$Dated
    $noItems = if ($partialSchedule) { 'По доступным данным задач на этот срок нет.' } else { 'В этой группе нет задач.' }
    $schedule = if ($Dated) { 'dated' } elseif ($partialSchedule) { 'partial' } else { 'legacy' }
    $fixtureArgs = @()
    if ($Dated) {
        # Keep the second due date outside both the 30-day and 7-day windows.
        $fixtureArgs = @($today.AddDays(45).ToString('yyyy-MM-dd',[Globalization.CultureInfo]::InvariantCulture))
    }
    $turnover = $turnoverTitle
    $overdue = $overdueTitle
    $upcoming = $upcomingTitle
    $dollars = @('Поступило за месяц · 0,00 USD','Просрочено · 40 000,00 USD','К получению за 30 дней · 0,00 USD')
    if ($partialSchedule) {
        $turnover += ' · по журналу'
        $overdue += ' · по известным срокам'
        $upcoming = $noEstimate
        $dollars[0] += ' · по журналу'
        $dollars[1] += ' · по известным срокам'
        $dollars[2] = $noEstimate
    }
    $rubles = @($turnover,$overdue,$upcoming)
    # Exact dialog titles omit the qualifiers used by the trigger buttons.
    $triggers = [ordered]@{}
    $triggers[$configure] = $configure
    $triggers[$turnoverTitle] = $turnover
    $triggers[$overdueTitle] = $overdue
    if (!$partialSchedule) { $triggers[$upcomingTitle] = $upcoming }
    $env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'BrowserProfile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    python -I $fixture prepare @fixtureArgs
    if ($LASTEXITCODE -ne 0) { throw 'Dashboard copy not ready' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $binary -PassThru
    try {
        $start = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited) { throw 'Unexpected application exit' }
            $app.Refresh()
            if ((Test-Path -LiteralPath $marker) -and $app.MainWindowHandle -ne [IntPtr]::Zero) { break }
            Start-Sleep -Milliseconds 140
        } while ($start.Elapsed.TotalSeconds -lt 50)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'Dashboard startup timeout' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Assert-DashboardOwner -WaitForFocus
        Test-DashboardInput
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Test application did not close normally'
        }
        $app.Dispose()
        python -I $fixture verify @fixtureArgs
        if ($LASTEXITCODE -ne 0) { throw 'Dashboard data mismatch' }
    }
}
$failures = [Collections.Generic.List[string]]::new()
$old = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $old[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$oldDpi = [DashboardInput]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($oldDpi -eq [IntPtr]::Zero) { throw 'Cannot establish physical pixel coordinates' }
try {
    Start-DashboardInput
    if ($separateSchedules) { Start-DashboardInput -Dated }
} finally {
    $null = [DashboardInput]::SetThreadDpiAwarenessContext($oldDpi)
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key],'Process') }
}
if ($failures.Count) { throw ($failures -join ' | ') }
Write-Host "PASS dashboard input complete editor and viewer $env:CANDIDATE_COMMIT"
