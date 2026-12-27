# Windows PowerShell 5.1. Isolated installed-app check on a disposable GitHub Windows desktop.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'GitHub-hosted Windows candidate required' }

$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData'
$proof = Join-Path $source 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'CalendarCheck'
$workspace = Join-Path $testRoot 'ProductData'
$browserFolder = Join-Path $testRoot 'BrowserProfile'
if ((Test-Path -LiteralPath $testRoot) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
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
$env:SBK_TOOLS_WORKSPACE = $workspace
$env:WEBVIEW2_USER_DATA_FOLDER = $browserFolder
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
New-Item -ItemType Directory -Path $workspace,$browserFolder -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $source 'staff') -Destination (Join-Path $workspace 'staff') -Recurse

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
    [DllImport("user32.dll")] public static extern uint GetDoubleClickTime();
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
function Send-CalendarKey([string]$Label, $Kind, [ValidateSet('Enter','Esc','End','Home','Tab')][string]$Key, [switch]$AlreadyFocused) {
    $keys = @{ Enter='{ENTER}'; Esc='{ESC}'; End='{END}'; Home='{HOME}'; Tab='{TAB}' }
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
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Write-Host "Calendar key $Key once, target=$Label stable=3 alreadyFocused=$AlreadyFocused"
    Start-Sleep -Milliseconds 220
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
function Test-CalendarTab([datetime]$From) {
    $group = [Windows.Automation.ControlType]::Group
    $sourceLabel = Get-CalendarDay $From $true
    $to = $From.AddDays(1)
    $targetLabel = Get-CalendarDay $to $true
    $route = "$($From.ToString('yyyy-MM-dd')) $($From.DayOfWeek) -> $($to.ToString('yyyy-MM-dd')) $($to.DayOfWeek)"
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
        [SbkCalendarFocus]::Move($handle,$app.Id,$point.X,$point.Y)
        Start-Sleep -Milliseconds 120
        if ($item.Current.Name -cne $sourceLabel -or (Find-CalendarItem $closePlan $button) -or
            !(Test-CalendarPoint $item $point)) { throw 'Pointer does not hit the exact calendar day' }
        [SbkCalendarFocus]::Click($handle,$app.Id,$point.X,$point.Y)
        Start-Sleep -Milliseconds 150
        Write-CalendarState "after single click $route"
        if (Find-CalendarItem $closePlan $button) { throw 'Single click unexpectedly opened a plan' }
        Send-CalendarKey $sourceLabel $group Tab -AlreadyFocused
        if (!(Test-CalendarFocus $targetLabel $group $targetDay)) { throw 'Tab did not reach the next day' }
        Write-Host "PASS calendar single click and one Tab $route"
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
    $null = Test-CalendarTab $controlDay
    $viaTab = Test-CalendarTab ($chosen.AddDays(-1))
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
function Test-CalendarPlan([bool]$Editor, [string]$Phase) {
    $day = Get-CalendarDay $chosen $Editor
    $null = Wait-CalendarItem $day
    $eventLabel = "Подача · $title $employee"
    $null = Wait-CalendarItem $eventLabel $button -Enabled $Editor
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
    Invoke-CalendarItem 'Распределение'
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

function Test-CalendarSession([bool]$Restart) {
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
        if (!$build.Current.IsReadOnly -or !$build.Current.Value.Contains($env:CANDIDATE_COMMIT) -or
            !(Get-ChildItem -LiteralPath $browserFolder -Force | Select-Object -First 1) -or
            !(Test-Path -LiteralPath (Join-Path $workspace 'tender-calendar\data.sqlite3') -PathType Leaf)) {
            throw 'Unexpected candidate, profile or calendar workspace'
        }
        Write-Host "PASS calendar restart=$Restart candidate $env:CANDIDATE_COMMIT PID $($app.Id) $program"
        Open-Calendar $true
        if (!$Restart) {
            Test-EmptyCalendar
            New-CalendarPlan
        }
        Test-CalendarPlan $true "restart=$Restart"
        Open-Calendar $false
        Test-CalendarPlan $false "restart=$Restart"
    } finally {
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) { throw 'Calendar application did not close normally' }
        $app.Dispose()
    }
}

# Check only closed, local SQLite copies. No direct writes, UIA must produce the record.
$verify = @'
import hashlib, json, os, pathlib, sqlite3, sys
root = pathlib.Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve()
assert root == pathlib.Path(os.environ['RUNNER_TEMP']).resolve() / 'qa-upgrade' / 'CalendarCheck' / 'ProductData'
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
try {
    Test-CalendarSession $false
    $first = Read-CalendarSnapshot
    Write-Host "PASS calendar SQLite one plan, three deadlines $iso, one employee, 6 hours, draft discarded and archive cancelled"
    Test-CalendarSession $true
    if ((Read-CalendarSnapshot) -cne $first) { throw 'Plan or history changed after restart, cancellation or viewer actions' }
    Write-Host 'PASS calendar after restart id, data, timestamps, history unchanged, SQLite integrity ok'
    if ($calendarFailures.Count) { throw ($calendarFailures -join ', ') }
    Write-Host 'PASS calendar creation hint shown only to editors'
} finally {
    if ((@(Read-CalendarFixtureHashes) -join '|') -cne ($before -join '|')) { throw 'Original fixture altered' }
    Write-Host 'PASS calendar original synthetic databases and attachment unchanged'
}
