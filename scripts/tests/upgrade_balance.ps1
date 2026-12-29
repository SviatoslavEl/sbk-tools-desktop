# Windows PowerShell 5.1. Fresh hosted-runner copy of the post-upgrade synthetic database only.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT, [switch]$BeforeFix)
$ErrorActionPreference = 'Stop'
if ($BeforeFix.IsPresent -ne ($Revision -ceq '18b73415e8ac823cbebb74e8dc35218a9f0f15ec')) {
    throw 'Only the pinned test.239 can serve as the negative control'
}
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -cne $env:CANDIDATE_COMMIT) { throw 'Isolated Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$root = Join-Path $base 'BalanceCheck'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Closed app and a fresh balance directory required' }
$sourceHash = (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','WindowsBase')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BalanceWindow {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,int kind);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiState state);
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
            throw new InvalidOperationException("BLOCKED payment keyboard outside the owned window");
        return state.focus;
    }
    // Only the Tab to the report date and eight digits are allowed. Never retry a key.
    public static void Send(IntPtr h,uint child,string value) {
        if(IntPtr.Size!=8 || (value!="tab" && value!="30112026" && value!="11302026" &&
            value!="31122026" && value!="12312026"))
            throw new InvalidOperationException("BLOCKED invalid payment date input");
        foreach(int key in new int[] {1,2,9,0x10,0x11,0x12,0x5B,0x5C})
            if(GetAsyncKeyState(key)<0) throw new InvalidOperationException("BLOCKED modifier or pointer down");
        string keys=value=="tab" ? "\t" : value;
        KeyInput[] events=new KeyInput[keys.Length*2];
        for(int i=0;i<keys.Length;i++) {
            events[2*i]=new KeyInput {type=1,key=keys[i]};
            events[2*i+1]=new KeyInput {type=1,key=keys[i],flags=2};
        }
        KeyboardOwner(h,child);
        if(SendInput((uint)events.Length,events,Marshal.SizeOf(typeof(KeyInput)))!=events.Length)
            throw new InvalidOperationException("Incomplete date input");
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
$combo = [Windows.Automation.ControlType]::ComboBox
$checkbox = [Windows.Automation.ControlType]::CheckBox
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'

function Test-BalanceData([ValidateSet('prepare','verify')][string]$Task) {
    python -I (Join-Path $PSScriptRoot 'upgrade_balance.py') $Task
    if ($LASTEXITCODE -ne 0) { throw "Balance SQLite mismatch at $Task" }
}
function Assert-BalanceOwner($Node = $null) {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $window.Current.NativeWindowHandle -ne $handle.ToInt32() -or
        $env:SBK_TOOLS_WORKSPACE -ne $workspace -or $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) {
        throw 'BLOCKED payment: unexpected child or workspace'
    }
    [BalanceWindow]::Check($handle,$app.Id)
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
function Get-BalanceNodes([string]$Label, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $window.FindAll($scope,$filter)
}
function Wait-BalanceNode([string]$Label, $Kind = $null, [switch]$Enabled) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BalanceOwner
        try {
            $items = @(Get-BalanceNodes $Label $Kind)
            if ($items.Count -and (!$Kind -or $items.Count -eq 1) -and (!$Enabled -or $items[0].Current.IsEnabled)) {
                return $items[0]
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($clock.ElapsedMilliseconds -lt 7500)
    throw "Payment UI timeout: $Label enabled=$Enabled"
}
function Invoke-BalanceNode([string]$Label,$Kind = $null) {
    $node = Wait-BalanceNode $Label $Kind -Enabled
    Assert-BalanceOwner $node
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
function Get-BalanceText {
    $items = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
    return (($items | ForEach-Object { $_.Current.Name }) -join '') -replace '\s',''
}
function Assert-BalanceText([string[]]$Expected) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BalanceOwner
        try {
            $text = Get-BalanceText
            $missing = @($Expected | Where-Object { $text.IndexOf(($_ -replace '\s',''),[StringComparison]::OrdinalIgnoreCase) -lt 0 })
            if (!$missing.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 130
    } while ($clock.ElapsedMilliseconds -lt 5500)
    throw "Missing payment text: $($missing -join ', ')"
}

function Set-BalanceDate([ValidateSet('30.11.2026','31.12.2026')][string]$Date) {
    # The register always exposes all three date filters. A forward Tab from
    # the last export control enters the FIRST segment regardless of locale.
    $selector = Wait-BalanceNode 'Форма Excel' $combo -Enabled
    Assert-BalanceOwner $selector
    $scroll = $null
    if ($selector.Current.IsOffscreen -and $selector.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    $selector.SetFocus()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    # WebView2 publishes accessibility focus before the child handling Tab
    # necessarily settles. Observe the same selection and recipient, once per
    # sample, without moving focus again or repeating any keyboard event.
    $stable = 0
    $prior = [IntPtr]::Zero
    do {
        Assert-BalanceOwner $selector
        $recipient = [BalanceWindow]::KeyboardOwner($handle,$app.Id)
        if ($recipient -ne $prior) { $stable = 0 }
        $prior = $recipient
        if ($selector.Current.HasKeyboardFocus -and !$selector.Current.IsOffscreen -and $selector.Current.IsEnabled) {
            $stable++
            if ($stable -eq 3) { break }
        } else { $stable = 0 }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 2500)
    Assert-BalanceOwner $selector
    if ($stable -ne 3 -or !$selector.Current.HasKeyboardFocus -or $selector.Current.IsOffscreen -or
        !$selector.Current.IsEnabled -or [BalanceWindow]::KeyboardOwner($handle,$app.Id) -ne $recipient) {
        throw 'BLOCKED balance: cannot focus the export selector preceding the date'
    }
    Write-Host "QA_BALANCE_TAB role=$Mode date=$Date stable=$stable owner=$recipient"
    [BalanceWindow]::Send($handle,$app.Id,'tab')

    $spinners = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Spinner)
    $timer.Restart()
    $focused = $null
    do {
        Start-Sleep -Milliseconds 100
        Assert-BalanceOwner
        try {
            $segments = $window.FindAll($scope,$spinners)
            # WebView2 can expose keyboard focus on the segment or the date
            # group. Accept only the labelled first date or its first field.
            if ($segments.Count -eq 9 -and $segments[0].Current.HasKeyboardFocus) {
                $focused = $segments[0]
                $first = $segments[0]
            } else {
                foreach ($dateNode in @(Get-BalanceNodes 'На дату')) {
                    $parts = $dateNode.FindAll($scope,$spinners)
                    # Some providers expose the three named subfields as edits.
                    if (!$parts.Count) {
                        $parts = @($dateNode.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) |
                            Where-Object { $_.Current.Name -match '\b(Month|Day|Year|месяц|день|год)\b' })
                    }
                    if ($parts.Count -ne 3) { continue }
                    if ($parts[0].Current.HasKeyboardFocus) { $focused = $parts[0] }
                    elseif ($dateNode.Current.HasKeyboardFocus) { $focused = $dateNode }
                    if ($focused) { $first = $parts[0]; break }
                }
            }
        } catch [Windows.Automation.ElementNotAvailableException] { $focused = $null }
    } while (!$focused -and $timer.ElapsedMilliseconds -lt 3500)
    if (!$focused) { throw "BLOCKED balance: no focused report date after Tab, segments=$($segments.Count)" }
    Assert-BalanceOwner $focused
    $range = $null
    $maximum = 0
    if ($first.TryGetCurrentPattern([Windows.Automation.RangeValuePattern]::Pattern,[ref]$range)) {
        $maximum = $range.Current.Maximum
    }
    if ($first.Current.Name -match '\b(Month|месяц)\b' -or $maximum -eq 12) { $order = 'MMddyyyy' }
    elseif ($first.Current.Name -match '\b(Day|день)\b' -or ($maximum -ge 28 -and $maximum -le 31)) { $order = 'ddMMyyyy' }
    else { throw "BLOCKED balance: unsupported report date segment max=$maximum" }
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $digits = [datetime]::ParseExact($Date,'dd.MM.yyyy',$culture).ToString($order,$culture)
    Assert-BalanceOwner $focused
    if (!$focused.Current.HasKeyboardFocus -or $focused.Current.IsOffscreen -or !$focused.Current.IsEnabled) {
        throw 'BLOCKED balance: focus left the report date'
    }
    [BalanceWindow]::Send($handle,$app.Id,$digits)
    Write-Host "QA_BALANCE_DATE role=$Mode date=$Date order=$order segments=$($segments.Count)"
}

function Test-BalanceMonth([ValidateSet('30.11.2026','31.12.2026')][string]$Date) {
    $november = $Date -eq '30.11.2026'
    $start = if ($november) { '01.11.2026' } else { '01.12.2026' }
    $paid = if ($november) { '50 000,00 ₽' } else { '60 000,00 ₽' }
    $turnover = if ($november) { '0,00 ₽' } else { '10 000,00 ₽' }
    $checked = if ($november) { 1 } else { 0 }
    $entries = if ($november) { 0 } else { 1 }
    $status = if ($november) { 'Поступления сверены по 30.11.2026' }
              else { 'Сверено по 30.11.2026. Не проверено с 01.12.2026 по 31.12.2026' }

    Invoke-BalanceNode 'Договоры и этапы' $button
    $null = Wait-BalanceNode 'Отметить 00042' $checkbox
    Set-BalanceDate $Date
    if ($BeforeFix) {
        Invoke-BalanceNode 'Сводка' $button
        Invoke-BalanceNode 'Месяц' $button
        Assert-BalanceText @("$start — $Date","Сверено 0 из 1","На сверку")
        Invoke-BalanceNode 'Платежи' $button
        Assert-BalanceText @("Платежи · $entries","С начала учёта по $Date")
        if ($november) { Assert-BalanceText @('Нет поступлений в этом отборе.') }
        else { Assert-BalanceText @('05.12.2026','Платёж № 00512','10 000,00 ₽') }
        Write-Host "NEGATIVE CONTROL test.239 role=$Mode date=$Date opening=50000 reconciledAt=2026-11-30 displayedChecked=0/1 journal=$entries"
        return
    }
    Assert-BalanceText @('График в черновике','100 000,00 ₽',"С начала договора $paid",$status)
    Invoke-BalanceNode 'Сводка' $button
    Invoke-BalanceNode 'Месяц' $button
    Assert-BalanceText @("$start — $Date","Поступления · Сверено $checked из 1",$status,
        'Для расчёта процента оплаты, остатка и просрочки утвердите график')
    # Bind numbers to their actual metric buttons, not a row, tooltip or
    # another amount somewhere in the document (0 is a suffix of 10000).
    $byKind = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    $names = @($window.FindAll($scope,$byKind) | ForEach-Object { $_.Current.Name -replace '[\s·]','' })
    foreach ($metric in @("С начала договоров · $paid","Поступило за период $turnover С учётом возвратов",
            'Остаток к оплате Нет расчёта','Просрочено Нет расчёта','К получению · 30 дней Нет расчёта')) {
        $prefix = $metric -replace '[\s·]',''
        if (@($names | Where-Object { $_.StartsWith($prefix) }).Count -ne 1) {
            throw "Wrong balance metric on $Date, expected $metric"
        }
    }

    Invoke-BalanceNode 'Платежи' $button
    $null = Wait-BalanceNode 'Проверка переноса' $button
    Assert-BalanceText @("Платежи · $entries","С начала учёта по $Date","С начала договоров · $paid",$status)
    if ((Get-BalanceText) -notmatch "Платежи·$entries(?!\d)") { throw 'Unexpected journal entry count' }
    if ($november) {
        Assert-BalanceText @('Нет операций в этом отборе. Входящее сальдо учитывается отдельно.')
        if ((Get-BalanceText).Contains('Платёж№00512')) { throw 'December payment leaked into November' }
    } else {
        Assert-BalanceText @('05.12.2026','Платёж № 00512','00042 · 10 000,00 ₽','QA 00512')
    }
    Invoke-BalanceNode 'Проверка переноса' $button
    $null = Wait-BalanceNode 'Закрыть окно «Проверка переноса»' $button
    Assert-BalanceText @('уже перенесено 1 из 1',"С датой по $Date включительно 50 000,00 ₽",
        'без даты или позже среза 0,00 ₽','Сальдо не входит в обороты.','График в черновике',$status)
    Invoke-BalanceNode '00042 · АО «Пример»' $button
    $null = Wait-BalanceNode 'Поступления' $button
    Assert-BalanceText @('Договор № 00042 · АО «Пример»','Цена в черновике 100 000,00 ₽',
        'Остаток не подтверждён',"На $Date",$status)
    Invoke-BalanceNode 'Поступления' $button
    Assert-BalanceText @('Входящее сальдо на 30.11.2026 · 50 000,00 ₽',
        "По журналу за период $turnover","С начала договора $paid")
    if ($november) { Assert-BalanceText @('На выбранную дату нет детализированных операций.') }
    else { Assert-BalanceText @('05.12.2026 · Платёж № 00512 · 10 000,00 ₽') }
    Invoke-BalanceNode '← К списку' $button
    $null = Wait-BalanceNode 'Проверка переноса' $button
    $null = Wait-BalanceNode $chip
    Write-Host "PASS balance UI role=$Mode date=$Date draft=100000 opening=50000 paid=$paid turnover=$turnover journal=$entries checked=$checked/1"
}
function Test-BalanceRole([ValidateSet('editor','viewer')][string]$Mode) {
    $chip = if ($Mode -eq 'editor') { $editorChip } else { $viewerChip }
    $null = Wait-BalanceNode $chip
    Invoke-BalanceNode 'Контроль оплат'
    Test-BalanceMonth '30.11.2026'
    Test-BalanceMonth '31.12.2026'
    Test-BalanceData verify
}
function Start-BalanceSession {
    $webProcesses = @{}
    $window = $null
    $handle = [IntPtr]::Zero
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if ((Test-Path -LiteralPath $marker) -or (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
        throw 'Expected an unused ready marker and a closed installed application'
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Balance application exited early' }
            Start-Sleep -Milliseconds 160
            $app.Refresh()
            $handle = $app.MainWindowHandle
        } while ((!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 45000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'Balance application did not start' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Invoke-BalanceNode 'О программе'
        Invoke-BalanceNode 'Техническая справка о сборке'
        $info = Wait-BalanceNode 'Информация о сборке' $edit
        Assert-BalanceOwner $info
        $build = $info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        $version = [regex]::Match($build,'Сборка: (\d+\.\d+\.\d+-test\.\d+)').Groups[1].Value
        if (!$build.Contains("Ревизия: $Revision") -or !$build.Contains('Вариант: установочный Windows') -or
            !$version) { throw 'Unexpected balance candidate' }
        Write-Host "PASS balance isolated installed build=$version revision=$Revision"
        Test-BalanceRole editor
        Invoke-BalanceNode 'Настройки'
        Invoke-BalanceNode 'Перейти в режим просмотра'
        Test-BalanceRole viewer
    } catch {
        Write-Warning "Balance UI line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message) $($_.ScriptStackTrace)"
        if ($window -and !$app.HasExited) {
            try {
                Assert-BalanceOwner
                $close = 'Закрыть окно «Проверка переноса»'
                if (@(Get-BalanceNodes $close $button).Count -eq 1) { Invoke-BalanceNode $close $button }
            } catch { Write-Warning 'Balance dialog unavailable during cleanup' }
        }
        throw
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
                !$app.CloseMainWindow() -or !$app.WaitForExit(15000))) {
            throw 'Balance child did not close normally'
        }
        foreach ($webProcess in $webProcesses.Values) { $webProcess.Dispose() }
        $app.Dispose()
    }
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-BalanceData prepare
    try { Start-BalanceSession } finally { Test-BalanceData verify }
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $sourceHash) { throw 'Original upgraded contract database changed' }
}
if ($BeforeFix) {
    Write-Host 'NEGATIVE CONTROL test.239 reproduced in both roles, original SQLite SHA-256 unchanged'
} else {
    Write-Host "PASS installed balance $Revision editor + viewer, November + December, original SQLite SHA-256 unchanged"
}
