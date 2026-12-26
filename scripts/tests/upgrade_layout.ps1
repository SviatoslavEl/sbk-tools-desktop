# Windows PowerShell 5.1. Invoke after the editor has returned to the staff list.
# All UIA searches start at this one installed child. Never use desktop input.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(Mandatory)][ValidateSet('original','update')][string]$Phase
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run in a disposable GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$childProcess = Get-Process -Id $Child
$hwnd = $childProcess.MainWindowHandle
if ($hwnd -eq [IntPtr]::Zero -or
    $childProcess.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $base 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $base 'BrowserProfile') -or
    !(Test-Path -LiteralPath (Join-Path $base 'ProductData\staff\attachments\qa-proof.txt') -PathType Leaf)) {
    throw 'Expected the isolated upgrade application, WebView profile and synthetic fixture'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase

# Window placement includes restore bounds even when this application starts maximized.
# Measure the real Win32 client (not the outer rect) in the same physical pixels as UIA.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbkUpgradeWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect {
        public int left,top,right,bottom;
        public int[] Size { get { return new int[]{right-left,bottom-top}; } }
    }
    [StructLayout(LayoutKind.Sequential)] public struct Placement {
        public int length,flags,show;
        public Point minimized,maximized;
        public Rect normal;
    }
    [StructLayout(LayoutKind.Sequential)] struct Monitor {
        public int size;
        public Rect bounds,work;
        public uint flags;
    }
    public sealed class Frame {
        public int[] Screen,Work,Outer,Client;
        public int Dpi,X,Y,ClientX,ClientY,WorkX,WorkY;
        public bool Maximized,Minimized;
    }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] static extern int GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point p);
    [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref Placement p);
    [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref Placement p);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, int flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfoW(IntPtr m, ref Monitor info);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, int flags);
    static void Check(IntPtr h, int child) {
        int owner;
        if (GetWindowThreadProcessId(h, out owner) == 0 || owner != child)
            throw new InvalidOperationException("The child window no longer belongs to the test process");
    }
    public static Placement Save(IntPtr h, int child) {
        Check(h,child);
        var p = new Placement();
        p.length = Marshal.SizeOf(p);
        if (!GetWindowPlacement(h,ref p)) throw new InvalidOperationException("GetWindowPlacement failed");
        return p;
    }
    public static void Restore(IntPtr h, int child, Placement saved) {
        Check(h,child);
        if (!SetWindowPlacement(h, ref saved)) throw new InvalidOperationException("SetWindowPlacement failed");
    }
    public static Frame Read(IntPtr h, int child) {
        Check(h,child);
        Rect outer,client;
        var origin = new Point();
        var m = new Monitor();
        m.size = Marshal.SizeOf(m);
        int dpi = GetDpiForWindow(h);
        if (dpi <= 0 || !GetWindowRect(h,out outer) || !GetClientRect(h,out client) ||
            !ClientToScreen(h,ref origin) || !GetMonitorInfoW(MonitorFromWindow(h,2),ref m))
            throw new InvalidOperationException("Cannot measure the test window and its monitor");
        return new Frame { Dpi=dpi, Screen=m.bounds.Size, Work=m.work.Size, Outer=outer.Size,
            Client=client.Size, X=outer.left, Y=outer.top, ClientX=origin.x, ClientY=origin.y,
            WorkX=m.work.left, WorkY=m.work.top, Minimized=IsIconic(h), Maximized=IsZoomed(h) };
    }
    public static void ResizeClient(IntPtr h, int child, int width, int height) {
        var f = Read(h, child);
        if (f.Minimized || f.Maximized) throw new InvalidOperationException("Expected a normal window");
        int w = width + f.Outer[0] - f.Client[0], k = height + f.Outer[1] - f.Client[1];
        // SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        if (!SetWindowPos(h,IntPtr.Zero,f.WorkX+Math.Max(0,(f.Work[0]-w)/2),
                          f.WorkY+Math.Max(0,(f.Work[1]-k)/2),w,k,0x214))
            throw new InvalidOperationException("Cannot resize the test window");
    }
}
'@

$descendants = [Windows.Automation.TreeScope]::Descendants
function Find-LayoutNode([string]$Label) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    return $layoutRoot.FindFirst($descendants, $filter)
}
function Wait-LayoutNode([string]$Label) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $element = Find-LayoutNode $Label
        if ($element) { return $element }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 7000)
    throw "Missing application control: $Label"
}
function Invoke-LayoutControl([string]$Label) {
    if (!$screens.Contains($Label) -and $Label -notin @('Экспертный режим','Пошаговый расчёт')) {
        throw 'Only navigation and calculator mode changes are allowed'
    }
    $item = Wait-LayoutNode $Label
    if (!$item.Current.IsEnabled) { throw "Disabled application command: $Label" }
    $pattern = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        throw "No UIA action for $Label"
    }
}

function Set-LayoutState([string]$State) {
    $visual = [Windows.Automation.WindowVisualState]$State
    $layoutPattern.SetWindowVisualState($visual)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 130
        $frame = [SbkUpgradeWindow]::Read($hwnd,$Child)
        if ($State -eq 'Minimized' -and $frame.Minimized) { return }
        if ($State -ne 'Minimized' -and !$frame.Minimized -and ($frame.Maximized -eq ($State -eq 'Maximized'))) { return }
    } while ($clock.ElapsedMilliseconds -lt 4000)
    throw "Child window state did not change to $State"
}

function Read-LayoutBox($Node, $Frame) {
    $rect = $Node.Current.BoundingRectangle
    $offscreen = $Node.Current.IsOffscreen
    if ($rect.IsEmpty) {
        return [ordered]@{ x=0; y=0; w=0; h=0; offscreen=$offscreen; visible=$false }
    }
    $x = [int]($rect.X - $Frame.ClientX)
    $y = [int]($rect.Y - $Frame.ClientY)
    $width = [int]$rect.Width
    $height = [int]$rect.Height
    $visible = !$offscreen -and $width -gt 0 -and $height -gt 0 -and
        $x -lt $Frame.Client[0] -and $y -lt $Frame.Client[1] -and
        ($x + $width) -gt 0 -and ($y + $height) -gt 0
    return [ordered]@{ x=$x; y=$y; w=$width; h=$height; offscreen=$offscreen; visible=$visible }
}
function Show-LayoutNode($Node, $Frame) {
    $box = Read-LayoutBox $Node $Frame
    if (!$box.visible) {
        # An ordinary below-the-fold field is not a collapsed field. Only scroll
        # inside this WebView through its provider. No focus, simulated keys or mouse.
        $scroll = $null
        if ($Node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
            $scroll.ScrollIntoView()
            Start-Sleep -Milliseconds 190
            $box = Read-LayoutBox $Node $Frame
        }
    }
    return $box
}
function Wait-LayoutContent([string]$Label, $Frame) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $box = $null
    do {
        try {
            $item = Find-LayoutNode $Label
            if ($item) {
                $box = Show-LayoutNode $item $Frame
                if ($box.visible) { return $box }
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # Selected route was still replacing its loading screen.
        }
        Start-Sleep -Milliseconds 140
    } while ($watch.ElapsedMilliseconds -lt 6500)
    throw "Content not visible: $Label. Last measurement: $($box | ConvertTo-Json -Compress)"
}

function Test-CalculatorFields([string]$Mode, $Frame) {
    $filter = [Windows.Automation.OrCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::ComboBox))
    $controls = $layoutRoot.FindAll($descendants, $filter)
    $found = @{}
    $names = @()
    foreach ($control in $controls) {
        $label = $control.Current.Name.Trim()
        $isCombo = $control.Current.ControlType -eq [Windows.Automation.ControlType]::ComboBox
        $names += $label
        if (!$isCombo -and $label -match '^Название расчёта') { $found.name = $control }
        if (!$isCombo -and $label -match '^Себестоимость(?:\s|₽|$)') { $found.cost = $control }
        if ($isCombo -and $label -match '^(Цель|Формат цены)') { $found.type = $control }
        if (!$isCombo -and $label -match '^(Значение|Предлагаемая цена)') { $found.amount = $control }
    }
    # Snapshot all four before scrolling any one of them. Never resize again to
    # recover a failed measurement. A resize could hide a Chromium regression.
    $summary = [ordered]@{ phase=$Phase; revision=$Revision; profile=$layoutProfile; mode=$Mode; client=$Frame.Client; dpi=$Frame.Dpi }
    $values = @{}
    $problems = @()
    $fields = @('name','cost','type','amount')
    foreach ($key in $fields) {
        if (!$found.ContainsKey($key)) { $problems += "$key missing"; continue }
        $summary[$key] = [ordered]@{ before=(Read-LayoutBox $found[$key] $Frame) }
    }
    foreach ($key in $fields) {
        if (!$found.ContainsKey($key)) { continue }
        $field = $found[$key]
        $box = Show-LayoutNode $field $Frame
        $summary[$key].measured = $box
        if (!$field.Current.IsEnabled) { $problems += "$key disabled" }
        if ($box.w -le 0 -or $box.h -le 0) { $problems += "$key collapsed" }
        elseif (!$box.visible) { $problems += "$key outside visible area after UIA scroll" }
        if ($key -ne 'type') {
            $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
            $values[$key] = $value.Current.Value
        }
    }
    if ($problems.Count) {
        $summary.problems = $problems
        $summary.availableLabels = $names
    }
    Write-Host ('QA_WINDOW_CALCULATOR ' + (ConvertTo-Json -InputObject $summary -Depth 6 -Compress))
    if ($problems.Count) { throw "$Mode calculator: $($problems -join ', ')" }
    return $values
}
function Test-CalculatorSwitch($Frame) {
    $problems = @()
    $initial = $null
    foreach ($mode in @('before','expert','guided')) {
        try {
            if ($mode -eq 'expert') {
                Invoke-LayoutControl 'Экспертный режим'
                $null = Wait-LayoutNode 'Графики расчёта'
                if (Find-LayoutNode '1. Задача') { throw 'Expert mode still exposes the step navigator' }
            } else {
                if ($mode -eq 'guided') { Invoke-LayoutControl 'Пошаговый расчёт' }
                $null = Wait-LayoutNode '1. Задача'
                if (Find-LayoutNode 'Графики расчёта') { throw 'Guided step 1 still exposes expert charts' }
            }
            Start-Sleep -Milliseconds 220
            $values = Test-CalculatorFields $mode $Frame
            if ($mode -eq 'before') { $initial = $values }
            elseif ($initial) {
                foreach ($key in @('name','cost','amount')) {
                    if ($values[$key] -cne $initial[$key]) { throw "Unexpected value change in $key" }
                }
            }
        } catch {
            $problems += "$mode mode: $($_.Exception.Message)"
        }
    }
    if ($problems.Count) { throw ($problems -join ' | ') }
}

# The help command identifies the host route only. Require a second, visible
# element in the selected module, including the empty archive state.
$screens = [ordered]@{
    'Главная'='Открыть сводку'
    'ИИ-помощник'='Настроить подключение'
    'Закупки'='Добавить закупку'
    'Калькулятор'='Экспертный режим'
    'Коммерческие предложения'='Шаблоны КП'
    'Сканер документов'='Обработка документа'
    'Контрагенты'='Внешние'
    'Реестр договоров'='Добавить договор'
    'Контроль оплат'='Договоры и этапы'
    'Центр состояния'='Проверить сейчас'
    'Архив'='В архиве нет записей'
    'Настройки'='Рабочая папка'
    'О программе'='Скопировать информацию о сборке'
    'Кадры'='Добавить человека'
}
function Test-LayoutRoute([string]$Label, $Expected) {
    $frame = [SbkUpgradeWindow]::Read($hwnd,$Child)
    $record = [ordered]@{
        phase=$Phase; revision=$Revision; route=$Label; mode='editor'; profile=$layoutProfile
        dpi=$frame.Dpi; percent=[Math]::Round($frame.Dpi * 100 / 96, 2)
        screen=$frame.Screen; work=$frame.Work; outer=$frame.Outer; client=$frame.Client
        clientDip=@([Math]::Round($frame.Client[0]*96/$frame.Dpi,2), [Math]::Round($frame.Client[1]*96/$frame.Dpi,2))
        maximized=$frame.Maximized; marker=$screens[$Label]; status='error'
    }
    try {
        Invoke-LayoutControl $Label
        $null = Wait-LayoutNode "Открыть справку: $Label"
        Start-Sleep -Milliseconds 120
        $record.box = Wait-LayoutContent $screens[$Label] $frame
        if ($Label -eq 'Калькулятор') { Test-CalculatorSwitch $frame }
        $after = [SbkUpgradeWindow]::Read($hwnd,$Child)
        if ($after.Minimized -or $after.Maximized -ne $Expected.Maximized -or
            $after.Dpi -ne $Expected.Dpi -or $after.Client[0] -ne $Expected.Client[0] -or
            $after.Client[1] -ne $Expected.Client[1]) { throw 'Window changed dimensions during UI check' }
        $record.status = 'pass'
    } catch {
        $record.reason = $_.Exception.Message
        $failures.Add("$layoutProfile / $Label / $($record.reason)")
    }
    Write-Host ('QA_WINDOW_LAYOUT ' + (ConvertTo-Json -InputObject $record -Depth 5 -Compress))
}

# The runner's actual monitor, taskbar and DPI determine which distinct normal
# placements fit. Never change its display settings or emulate monitor resolution.
$failures = [Collections.Generic.List[string]]::new()
$previousDpi = [SbkUpgradeWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($previousDpi -eq [IntPtr]::Zero) { throw 'Per-monitor DPI measurement unavailable' }
try {
    $layoutRoot = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($layoutRoot.Current.ProcessId -ne $Child) { throw 'Wrong root process' }
    $layoutPattern = $layoutRoot.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    $saved = [SbkUpgradeWindow]::Save($hwnd,$Child)
    $start = [SbkUpgradeWindow]::Read($hwnd,$Child)
    $null = Wait-LayoutNode 'Редактировать сотрудника Учебная карточка обновления'
    try {
        if ($start.Maximized -or $start.Minimized) { Set-LayoutState 'Normal' }
        $normal = [SbkUpgradeWindow]::Read($hwnd,$Child)
        $dpi = $normal.Dpi
        $frameWidth = $normal.Outer[0] - $normal.Client[0]
        $frameHeight = $normal.Outer[1] - $normal.Client[1]
        $minW = [int][Math]::Round(900 * $dpi / 96)
        $minH = [int][Math]::Round(600 * $dpi / 96)
        $maxW = [Math]::Max($minW, $normal.Work[0] - $frameWidth)
        $maxH = [Math]::Max($minH, $normal.Work[1] - $frameHeight)
        $halfW = [Math]::Max($minW,[int][Math]::Floor($normal.Work[0] / 2) - $frameWidth)
        $normalW = [Math]::Min($maxW,[int][Math]::Round(1360 * $dpi / 96))
        $normalH = [Math]::Min($maxH,[int][Math]::Round(860 * $dpi / 96))
        $sizes = [ordered]@{
            minimum = @($minW, $minH)
            tall = @($minW, $maxH)
            wide = @($maxW, $minH)
            half = @($halfW, $maxH)
            regular = @($normalW, $normalH)
            maximized = $null
        }
        $seen = @{}
        foreach ($layoutProfile in $sizes.Keys) {
            $size = $sizes[$layoutProfile]
            if ($layoutProfile -eq 'maximized') {
                Set-LayoutState 'Maximized'
            } else {
                $dimensions = $size -join 'x'
                if ($seen.ContainsKey($dimensions)) {
                    Write-Host "SKIP $Phase layout $layoutProfile equals $($seen[$dimensions]) at $dimensions on this monitor"
                    continue
                }
                $seen[$dimensions] = $layoutProfile
                [SbkUpgradeWindow]::ResizeClient($hwnd, $Child, $size[0], $size[1])
            }
            Start-Sleep -Milliseconds 320
            $actual = [SbkUpgradeWindow]::Read($hwnd,$Child)
            if ($actual.Minimized -or $actual.Dpi -ne $dpi -or
                $actual.Client[0] -le 0 -or $actual.Client[1] -le 0 -or
                ($layoutProfile -eq 'maximized') -ne $actual.Maximized) { throw "Invalid state in $layoutProfile" }
            if ($size -and ([Math]::Abs($actual.Client[0] - $size[0]) -gt 2 -or
                            [Math]::Abs($actual.Client[1] - $size[1]) -gt 2)) {
                throw "Resize mismatch for $layoutProfile, expected $dimensions client pixels, got $($actual.Client -join 'x')"
            }
            foreach ($route in $screens.Keys) { Test-LayoutRoute $route $actual }
            if ($layoutProfile -eq 'minimum') {
                Set-LayoutState 'Minimized'
                Set-LayoutState 'Normal'
                $resumed = [SbkUpgradeWindow]::Read($hwnd,$Child)
                if ($resumed.Client[0] -ne $actual.Client[0] -or $resumed.Client[1] -ne $actual.Client[1]) {
                    throw 'Client dimensions changed after minimize/restore'
                }
                $null = Wait-LayoutContent 'Добавить человека' $resumed
                $null = Wait-LayoutNode 'Редактировать сотрудника Учебная карточка обновления'
                Write-Host "PASS $Phase child minimized and restored, staff list still visible"
            }
        }
    } finally {
        # Restore the native position and state even if returning to staff fails.
        try {
            if (!(Find-LayoutNode 'Открыть справку: Кадры')) { Invoke-LayoutControl 'Кадры' }
            $null = Wait-LayoutNode 'Редактировать сотрудника Учебная карточка обновления'
        } finally {
            [SbkUpgradeWindow]::Restore($hwnd,$Child,$saved)
            Start-Sleep -Milliseconds 420
            $restored = [SbkUpgradeWindow]::Read($hwnd,$Child)
            if ($restored.Maximized -ne $start.Maximized -or $restored.Minimized -ne $start.Minimized -or
                $restored.Dpi -ne $start.Dpi -or $restored.X -ne $start.X -or $restored.Y -ne $start.Y -or
                $restored.Client[0] -ne $start.Client[0] -or $restored.Client[1] -ne $start.Client[1]) {
                throw "Failed to restore original placement ($($start.X),$($start.Y) $($start.Client -join 'x')) -> ($($restored.X),$($restored.Y) $($restored.Client -join 'x'))"
            }
            Write-Host "PASS $Phase original application window restored at $($restored.Client -join 'x') client pixels"
        }
    }
} finally {
    $null = [SbkUpgradeWindow]::SetThreadDpiAwarenessContext($previousDpi)
}
if ($failures.Count) {
    foreach ($issue in $failures) { Write-Warning "$Phase layout error: $issue" }
    # Record the published build's defects without preventing the upgrade itself.
    if ($Phase -eq 'update') { throw "$($failures.Count) installed layout checks failed" }
}
Write-Host "LAYOUT $Phase measured $($seen.Count + 1) window profiles x $($screens.Count) routes, $($failures.Count) errors"
