# Windows PowerShell 5.1. Run after installed_update against a fresh synthetic copy.
param([switch]$InputOnly)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Isolated Windows candidate required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData\commercial-proposals\data.sqlite3'
$root = Join-Path $base 'ProposalCheck'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
$helper = Join-Path $PSScriptRoot 'upgrade_proposal_ui.py'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Closed app and a fresh proposal copy required' }
$sourceHash = (Get-FileHash -LiteralPath $source).Hash
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','WindowsBase','System.Windows.Forms')
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ProposalFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint kind);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out Point p);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
    static void Check(IntPtr h, uint owner, int x, int y) {
        uint pid;
        if (h == IntPtr.Zero || GetForegroundWindow() != h || GetWindowThreadProcessId(h, out pid) == 0 ||
            owner != pid || GetAncestor(WindowFromPhysicalPoint(new Point { x=x, y=y }), 2) != h)
            throw new InvalidOperationException("Pointer outside the foreground proposal test window");
    }
    public static void Move(IntPtr h, uint owner, int x, int y) {
        Check(h,owner,x,y);
        if (!SetPhysicalCursorPos(x,y)) throw new InvalidOperationException("No desktop pointer");
    }
    public static void DoubleClick(IntPtr h, uint owner, int x, int y) {
        Point p;
        Check(h,owner,x,y);
        if (!GetPhysicalCursorPos(out p) || p.x != x || p.y != y)
            throw new InvalidOperationException("Pointer moved before double click");
        // Two primary-button strokes in one ordered Windows input batch, no UIA Invoke.
        Input[] events = new Input[4];
        events[0].mouse.flags = events[2].mouse.flags = 2;
        events[1].mouse.flags = events[3].mouse.flags = 4;
        int size = Marshal.SizeOf(typeof(Input));
        uint sent = SendInput(4, events, size);
        if (sent % 2 == 1) SendInput(1, new Input[] { events[1] }, size);
        if (sent != 4) throw new InvalidOperationException("Incomplete native double click");
    }
    public static int Pixel(IntPtr h, uint owner, int x, int y) {
        Check(h,owner,x,y);
        IntPtr dc = GetDC(IntPtr.Zero);
        if (dc == IntPtr.Zero) throw new InvalidOperationException("No screen DC");
        try {
            uint bgr = GetPixel(dc,x,y);
            if (bgr == 0xffffffff) throw new InvalidOperationException("Proposal pixel unavailable");
            return (int)(((bgr & 255) << 16) | (bgr & 0xff00) | ((bgr >> 16) & 255));
        } finally { ReleaseDC(IntPtr.Zero,dc); }
    }
}
'@
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$subject = 'Предмет предложения *'
$number = 'Номер КП *'
$issuer = 'Исполнитель: Полное наименование'
$customer = 'Заказчик: Полное наименование'
$quantity = 'Позиция 1: Количество'
$price = 'Позиция 1: Цена за единицу, ₽'
$save = 'Сохранить КП'
$first = 'Поставка деталей'
$changed = 'Поставка датчиков'
$pointerTitle = 'Поставка датчиков и кабеля'
$draft = 'Отменённая правка'
$row = 'Открыть КП QA-7731 · редакция 1'
$archive = 'Архивировать КП QA-7731 · редакция 1'
$discardLabel = 'Заменить без сохранения'
$failures = [Collections.Generic.List[string]]::new()

function Test-OfferData([string]$Stage, [string]$File) {
    if ($File) { python -I $helper $Stage $File } else { python -I $helper $Stage }
    if ($LASTEXITCODE) { throw "Proposal readback failed at $Stage" }
}
function Assert-OfferChild {
    if ($app.HasExited -or $app.Path -ne $binary -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) { throw 'Unexpected proposal child or profile' }
}
function Wait-Offer([string]$Label, $Kind = $null, $Enabled = $null, [switch]$Gone, [int]$Limit = 8000) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query, [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-OfferChild
        try {
            $item = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $query)
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt $Limit)
    $calls = (Get-PSCallStack | Select-Object -First 5 | ForEach-Object { "$($_.Command) line $($_.ScriptLineNumber)" }) -join ' > '
    throw "Proposal UIA timeout for $Label (absent=$Gone enabled=$Enabled) $calls"
}
function Invoke-Offer([string]$Label, $Kind = $button) {
    $item = Wait-Offer $Label $Kind $true
    $action = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$action)) { $action.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$action)) { $action.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) { $action.Expand() }
    else { throw "No accessible command for $Label" }
}
function Test-OfferField([string]$Label, [string]$Value, [bool]$Enabled = $true, [switch]$Write) {
    $item = Wait-Offer $Label $edit $Enabled
    $field = $item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($Write) {
        if (!$Enabled -or $field.Current.IsReadOnly) { throw "Read-only proposal field $Label" }
        $field.SetValue($Value)
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $item = Wait-Offer $Label $edit $Enabled
        if ($item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -ceq $Value) { return }
        Start-Sleep -Milliseconds 80
    } while ($clock.ElapsedMilliseconds -lt 2500)
    throw "Proposal field mismatch: $Label"
}
function Select-OfferMode([bool]$Editor) {
    $command = if ($Editor) { 'Войти в режим редактирования' } else { 'Перейти в режим просмотра' }
    $chip = if ($Editor) { 'Режим редактора. Открыть настройки доступа' } else { 'Режим просмотра. Открыть настройки доступа' }
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$chip)
    if (!$window.FindFirst([Windows.Automation.TreeScope]::Descendants,$query)) {
        Invoke-Offer 'Настройки' $null
        Invoke-Offer $command $null
    }
    $null = Wait-Offer $chip
    Invoke-Offer 'Коммерческие предложения' $null
}
function Assert-OfferTotal {
    # WebView2 can expose the label and amount in separate text nodes.
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text)
    $cache = [Windows.Automation.CacheRequest]::new()
    $cache.Add([Windows.Automation.AutomationElement]::NameProperty)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-OfferChild
        $active = $cache.Activate()
        try { $nodes = $window.FindAll([Windows.Automation.TreeScope]::Descendants, $filter) }
        finally { $active.Dispose() }
        $text = ($nodes | ForEach-Object { $_.Cached.Name }) -join ''
        if (($text -replace '\s+','').Contains('Итого:225,02₽')) { return }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw 'Missing UIA total 225.02'
}
function Open-Offer([string]$Title, [bool]$Editor) {
    $null = Wait-Offer $row $button $true
    if ($Editor) { $null = Wait-Offer $archive $button $true } else { Wait-Offer $archive $button -Gone }
    Invoke-Offer $row
    $null = Wait-Offer 'К списку' $button $true
    Test-OfferField $number 'QA-7731' $Editor
    Test-OfferField $subject $Title $Editor
    Test-OfferField $issuer 'Учебный исполнитель' $Editor
    Test-OfferField $customer 'Заказчик Орион' $Editor
    Assert-OfferTotal
    if ($Title -ne $draft) { $null = Wait-Offer $save $button $false }
}
function Close-Offer([switch]$Discard) {
    Invoke-Offer 'К списку'
    if ($Discard) {
        Invoke-Offer $discardLabel
        Wait-Offer $discardLabel $button -Gone
    }
    $null = Wait-Offer $row $button $true
}
function Save-Offer([switch]$Repeat) {
    $item = Wait-Offer $save $button $true
    $invoke = $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $invoke.Invoke()
    if ($Repeat) {
        $delay = $clock.ElapsedMilliseconds
        try { $invoke.Invoke() } catch {
            $why = $_.Exception.GetBaseException()
            if ($why -isnot [Windows.Automation.ElementNotAvailableException] -and
                $why -isnot [Windows.Automation.ElementNotEnabledException]) { throw }
            Write-Host "Proposal duplicate request rejected by UIA: $($why.GetType().Name)"
        }
        Write-Host "Proposal second UIA invoke after $delay ms"
    }
    $null = Wait-Offer 'Все изменения сохранены в общей базе'
    $null = Wait-Offer $save $button $false
    Close-Offer
}
function Test-OfferChanges {
    $null = Wait-Offer 'Коммерческих предложений пока нет'
    Invoke-Offer 'Новое КП'
    Test-OfferField $number 'QA-7731' -Write
    Test-OfferField $subject $first -Write
    Test-OfferField $issuer 'Учебный исполнитель' -Write
    Test-OfferField $customer 'Заказчик Орион' -Write
    Invoke-Offer 'Далее'
    Test-OfferField 'Позиция 1: Наименование' 'Сервисный выезд' -Write
    Test-OfferField $quantity '2,5' -Write
    Test-OfferField $price '100,01' -Write
    Test-OfferField 'Позиция 1: Скидка, %' '10' -Write
    Assert-OfferTotal
    Invoke-Offer 'Далее'
    Test-OfferField 'Условия выполнения / поставки' 'За 14 дней' -Write
    Test-OfferField 'Условия оплаты' 'После приёмки' -Write
    Invoke-Offer 'Внутренняя заметка' $null
    Test-OfferField 'Не входит в экспорт' 'QA_PRIVATE_726' -Write
    Save-Offer
    Test-OfferData created
    Test-OfferField 'Поиск КП' 'Нет такого КП' -Write
    $null = Wait-Offer 'КП по этому запросу не найдены'
    Wait-Offer $row $button -Gone
    Invoke-Offer 'Сбросить поиск'
    Open-Offer $first $true
    Test-OfferField $subject $draft -Write
    $null = Wait-Offer 'Черновик сохранён отдельно'
    Invoke-Offer 'К списку'
    $null = Wait-Offer $discardLabel $button
    Invoke-Offer 'Отмена'
    Wait-Offer $discardLabel $button -Gone
    Test-OfferField $subject $draft
    Test-OfferData dirty
    Close-Offer -Discard
    Test-OfferData discarded
    Open-Offer $first $true
    Write-Host 'PASS proposal UI create, price after discount, filter reset, cancel retained draft, discard restored the original'
    Test-OfferField $subject $changed -Write
    Save-Offer -Repeat
    Test-OfferData saved
    Write-Host 'PASS proposal UI repeated save, exactly one edit and original in history'
}

function Test-OfferRestart {
    Select-OfferMode $false
    Open-Offer $changed $false
    Invoke-Offer 'Далее'
    Test-OfferField $quantity '2,5' $false
    Test-OfferField $price '100,01' $false
    $null = Wait-Offer 'Добавить позицию' $button $false
    Close-Offer
    Invoke-Offer 'Новое локальное КП'
    Test-OfferField $subject 'Только в просмотре' -Write
    Wait-Offer $save $button -Gone
    Close-Offer -Discard
    Test-OfferData viewer
    Select-OfferMode $true
    Open-Offer $changed $true
    Write-Host 'PASS proposal UI restart: viewer read saved fields, local discard made no writes, editor reread same record'
    Test-OfferField $subject $draft -Write
    $null = Wait-Offer 'Черновик сохранён отдельно'
    Select-OfferMode $false
    Test-OfferField $subject $draft $false
    $null = Wait-Offer $save $button $false
    Test-OfferData session-draft
    Select-OfferMode $true
    $null = Wait-Offer 'Локальная копия · не сохраняется в общую базу'
    Test-OfferField $subject $draft
    Wait-Offer $save $button -Gone
    Close-Offer -Discard
    Test-OfferData session-draft
    Open-Offer $draft $true
    Close-Offer -Discard
    Open-Offer $changed $true
    Test-OfferData restart
    Write-Host 'PASS proposal UI editor exit disabled open draft, local session protected shared draft, reopen and explicit discard'
}
function Send-OfferKey([string]$Label, $Kind, [string]$Key, [switch]$Focus) {
    $item = Wait-Offer $Label $Kind $true
    if ($Focus) { $item.SetFocus(); Start-Sleep -Milliseconds 180 }
    Assert-OfferChild
    if (!$item.Current.HasKeyboardFocus -or [ProposalFocus]::GetForegroundWindow() -ne $handle) {
        throw "BLOCKED proposal keyboard: no focus on $Label"
    }
    [Windows.Forms.SendKeys]::SendWait($Key)
    Start-Sleep -Milliseconds 180
}
function Test-OfferKeys {
    Send-OfferKey 'Далее' $button '{ENTER}' -Focus
    Send-OfferKey $quantity $edit '{TAB}' -Focus
    Send-OfferKey $price $edit '+{TAB}'
    Send-OfferKey $quantity $edit '{UP}'
    Test-OfferField $quantity '3,5'
    Send-OfferKey $quantity $edit '{DOWN}'
    Test-OfferField $quantity '2,5'
    Send-OfferKey 'Назад' $button ' ' -Focus
    Test-OfferField $subject $changed
    $null = Wait-Offer $save $button $false
    Write-Host 'PASS proposal UI editor Enter, Tab, Shift-Tab, arrows changed and restored quantity, Space returned to parties'
}
function Assert-OfferPoint($Item, $Point) {
    Assert-OfferChild
    $hit = [Windows.Automation.AutomationElement]::FromPoint($Point)
    # WebView2 may return an inner text node or the arrow inside a button.
    for ($i=0; $hit -and $i -lt 7; $i++) {
        if ([Windows.Automation.Automation]::Compare($hit,$Item)) { return }
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    throw "Point misses proposal control $($Item.Current.Name) bounds=$($Item.Current.BoundingRectangle)"
}
function Get-OfferPoint($Item) {
    $scroll = $null
    if ($Item.Current.IsEnabled) { $Item.SetFocus() }
    if ($Item.Current.IsOffscreen -and $Item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    Start-Sleep -Milliseconds 250
    $rect = $Item.Current.BoundingRectangle
    if ($Item.Current.IsOffscreen -or $rect.IsEmpty -or $rect.Width -lt 25 -or $rect.Height -lt 12) {
        throw "Proposal target not visible: $($Item.Current.Name) bounds=$rect"
    }
    $p = [Windows.Point]::new([int]($rect.Left+$rect.Width/2),[int]($rect.Top+$rect.Height/2))
    Assert-OfferPoint $Item $p
    return $p
}
function Invoke-OfferDoubleClick([string]$Label, $Kind, [bool]$Enabled) {
    $item = Wait-Offer $Label $Kind $Enabled
    $p = Get-OfferPoint $item
    [ProposalFocus]::Move($handle,$app.Id,$p.X,$p.Y)
    Start-Sleep -Milliseconds 200
    Assert-OfferPoint $item $p
    if ($item.Current.IsEnabled -ne $Enabled) { throw "Proposal control changed before click: $Label" }
    [ProposalFocus]::DoubleClick($handle,$app.Id,$p.X,$p.Y)
    Start-Sleep -Milliseconds 300
    Write-Host "Proposal SendInput 4/4 target=$Label enabled=$Enabled"
}
function Test-OfferHover([string]$Mode, [string]$Label, [bool]$Enabled = $true) {
    $item = Wait-Offer $Label $button $Enabled
    $p = Get-OfferPoint $item
    $box = $item.Current.BoundingRectangle
    $x = [int]($box.Left + 6)
    $outside = [int]($box.Left - 5)
    $rgb = foreach ($px in @($outside,$p.X,$outside)) {
        [ProposalFocus]::Move($handle,$app.Id,$px,$p.Y)
        Start-Sleep -Milliseconds 180
        Assert-OfferPoint $item $p
        if (!$item.Current.BoundingRectangle.Equals($box)) { throw "Moving hover target $Label" }
        [ProposalFocus]::Pixel($handle,$app.Id,$x,$p.Y)
    }
    $colors = ($rgb | ForEach-Object { '#{0:x6}' -f $_ }) -join '/'
    $expected = if ($Label -eq 'Далее') { '#4c41d6/#392fb5/#4c41d6' } else { '#ffffff/#f4f5ff/#ffffff' }
    if (($Enabled -and $colors -ne $expected) -or (!$Enabled -and ($rgb[0] -ne $rgb[1] -or $rgb[1] -ne $rgb[2]))) {
        throw "Proposal $Mode hover mismatch $Label enabled=$Enabled $colors"
    }
    Write-Host "PASS proposal hover $Mode $Label enabled=$Enabled $colors"
}
function Test-OfferRing([string]$Label,$Kind) {
    $item = Wait-Offer $Label $Kind $true
    $box = $item.Current.BoundingRectangle
    if (!$item.Current.HasKeyboardFocus -or $item.Current.IsOffscreen -or $box.IsEmpty) {
        throw "Proposal keyboard focus missing on $Label"
    }
    $cx = [int]($box.Left+$box.Width/2)
    $cy = [int]($box.Top+$box.Height/2)
    # Look for a continuous section of the focus outline outside the control.
    $sides = 0
    foreach ($side in @('Left','Right','Top','Bottom')) {
        $horizontal = $side -in @('Top','Bottom')
        $sign = if ($side -in @('Left','Top')) { -1 } else { 1 }
        for ($d=1; $d -le 6; $d++) {
            $pos = [int]$box.$side + $sign*$d
            $match = $true
            foreach ($offset in @(0,-6,6)) {
                if ($horizontal) { $x=$cx+$offset; $y=$pos } else { $x=$pos; $y=$cy+$offset }
                if ([ProposalFocus]::Pixel($handle,$app.Id,$x,$y) -ne 0x4338ca) { $match=$false; break }
            }
            if ($match) { $sides++; break }
        }
    }
    if ($sides -lt 2) { throw "Proposal focus outline missing on $Label sides=$sides bounds=$box" }
    Write-Host "PASS proposal keyboard focus $Label sides=$sides outline=#4338ca"
}
function Test-OfferMenuKeys([bool]$Editor) {
    $copy = if ($Editor) { 'Создать копию' } else { 'Локальная копия' }
    Send-OfferKey 'Ещё' $null '{ENTER}' -Focus
    $null = Wait-Offer $copy $button $true
    Send-OfferKey $copy $button '{ESC}' -Focus
    Wait-Offer $copy $button -Gone
    $menu = Wait-Offer 'Ещё' $null $true
    if (!$menu.Current.HasKeyboardFocus) { throw 'Esc failed to restore proposal menu focus' }
    Write-Host "PASS proposal menu editor=$Editor Enter, Esc and focus returned"
}
function Test-OfferAppearance([scriptblock]$Check) {
    # Keep input, SQLite and history checks running even on a visual regression.
    # All failures are collected and still fail the test at the end.
    try { & $Check } catch {
        $failures.Add("Appearance $Check line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)")
        Write-Warning ($failures[$failures.Count-1])
    }
}
function Test-OfferViewerInput {
    Select-OfferMode $false
    Open-Offer $changed $false
    Test-OfferAppearance { Test-OfferMenuKeys $false }
    Test-OfferAppearance { Test-OfferHover viewer 'К списку' }
    Test-OfferAppearance { Test-OfferHover viewer 'Далее' }
    Send-OfferKey 'Далее' $button '{ENTER}' -Focus
    Test-OfferField $quantity '2,5' $false
    Invoke-OfferDoubleClick $quantity $edit $false
    foreach ($key in @('{UP}','{DOWN}')) {
        Assert-OfferChild
        if ([ProposalFocus]::GetForegroundWindow() -ne $handle) { throw 'Lost proposal viewer window' }
        [Windows.Forms.SendKeys]::SendWait($key)
        Start-Sleep -Milliseconds 180
        Test-OfferField $quantity '2,5' $false
    }
    (Wait-Offer 'Далее' $button $true).SetFocus()
    Start-Sleep -Milliseconds 200
    Test-OfferAppearance { Test-OfferHover viewer $save $false }
    Invoke-OfferDoubleClick $save $button $false
    Test-OfferData viewer
    Write-Host 'PASS proposal viewer disabled quantity, arrows and double click on disabled save, original history intact'
    # Both the status selector and Save must be skipped when tabbing in the viewer.
    $null = Wait-Offer 'Статус КП' $null $false
    Send-OfferKey 'Назад' $button '{TAB}' -Focus
    Test-OfferAppearance { Test-OfferRing 'Далее' $button }
    Send-OfferKey 'Далее' $button '+{TAB}'
    Test-OfferAppearance { Test-OfferRing 'Назад' $button }
    Send-OfferKey 'Назад' $button ' '
    Test-OfferField $subject $changed $false
    Assert-OfferTotal
    Close-Offer
    Test-OfferData viewer
    Write-Host 'PASS proposal viewer Enter, Tab, Shift-Tab skipped disabled controls, Space returned to parties'
}
function Test-OfferEditorInput {
    Select-OfferMode $true
    Open-Offer $changed $true
    Test-OfferAppearance { Test-OfferMenuKeys $true }
    Test-OfferAppearance { Test-OfferHover editor 'К списку' }
    Test-OfferAppearance { Test-OfferHover editor 'Далее' }
    Send-OfferKey 'Далее' $button '{ENTER}' -Focus
    Send-OfferKey $quantity $edit '{TAB}' -Focus
    Test-OfferAppearance { Test-OfferRing $price $edit }
    Send-OfferKey $price $edit '+{TAB}'
    Test-OfferAppearance { Test-OfferRing $quantity $edit }
    Send-OfferKey 'Назад' $button ' ' -Focus
    Test-OfferField $subject $changed
    Test-OfferField $subject $pointerTitle -Write
    $null = Wait-Offer 'Черновик сохранён отдельно'
    Test-OfferAppearance { Test-OfferHover editor $save }
    Invoke-OfferDoubleClick $save $button $true
    $null = Wait-Offer 'Все изменения сохранены в общей базе'
    $null = Wait-Offer $save $button $false
    Close-Offer
    Test-OfferData mouse
    Open-Offer $pointerTitle $true
    Close-Offer
    Write-Host 'PASS proposal editor native double click saved exactly one edit, both old snapshots and reopened card verified'
}
function Assert-OfferOutput([string]$Path) {
    # The button becomes enabled after both success and failure. Require the exact
    # requested file and preserve the child UI's error before the next action.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-OfferChild
        $result = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
        if ($result -and !$result.PSIsContainer -and $result.Length -gt 0) { return }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 2400)
    $scope = [Windows.Automation.TreeScope]::Descendants
    $region = $window.FindFirst($scope, [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, 'Подготовка коммерческих предложений'))
    if (!$region) { $region = $window }
    $textFilter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text)
    $messages = @($region.FindAll($scope,$textFilter) | ForEach-Object { $_.Current.Name } |
        Where-Object { $_ -match '(?i)ошиб|не удалось|не смог|недоступ|не найден|не создан|не прош|прерван|отмен|движ|конвер|обраб|неподдерж|файл|офисн|модул|превыш|подготов|компонент|выгруз|папк|путь|доступ|error|failed|denied|exception|office|worker|PDF' })
    $files = @(Get-ChildItem -LiteralPath ([IO.Path]::GetDirectoryName($Path)) -File -Force |
        ForEach-Object { "$($_.Extension)=$($_.Length)" })
    throw "Missing or empty requested output. Folder: $($files -join ', '). Proposal UI: $($messages -join ' | ')"
}
function Test-OfferExport([string]$Mode) {
    $folder = Join-Path $root "Exports\$Mode\Проверка длинного пути с пробелами\Контрольные документы для учебной организации\Выгрузка коммерческого предложения"
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    $title = 'Сохранить коммерческое предложение'
    foreach ($extension in @('docx','pdf')) {
        $path = Join-Path $folder "Сервисный выезд QA-7731.$extension"
        $label = 'Скачать ' + $extension.ToUpperInvariant()
        try {
            Invoke-Offer $label
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Cancel
            $null = Wait-Offer $label $button $true
            if (Test-Path -LiteralPath $path) { throw 'Output despite cancellation' }
            Invoke-Offer $label
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Save -Path $path
            $null = Wait-Offer $label $button $true -Limit 35000
            Assert-OfferOutput $path
            Test-OfferData export $path
            Write-Host "PASS proposal UI $Mode $extension native cancellation and save, path length $($path.Length)"
        } catch {
            $failures.Add("$Mode $extension line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)")
            Write-Warning ($failures[$failures.Count-1])
            if (!$window.Current.IsEnabled) { throw }
        }
    }
}
function Test-OfferSession([bool]$Restart, [string]$Pointer = '') {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Proposal app exited during startup' }
            Start-Sleep -Milliseconds 130
            $app.Refresh()
            $handle = $app.MainWindowHandle
        } while ((!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) -and $clock.ElapsedMilliseconds -lt 40000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'No ready proposal window' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Invoke-Offer 'О программе' $null
        $null = Wait-Offer 'Техническая справка о сборке'
        $info = 'Информация о сборке'
        $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $info)
        if (!$window.FindFirst([Windows.Automation.TreeScope]::Descendants, $query)) {
            Invoke-Offer 'Техническая справка о сборке' $null
        }
        $about = Wait-Offer $info $edit
        if (!$about.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value.Contains($env:CANDIDATE_COMMIT)) {
            throw 'Unexpected proposal UI revision'
        }
        Write-Host "PASS proposal UI installed $env:CANDIDATE_COMMIT restart=$Restart pointer=$Pointer"
        if ($Pointer -eq 'viewer') { Test-OfferViewerInput; return }
        if ($Pointer -eq 'editor') { Test-OfferEditorInput; return }
        $null = Wait-Offer 'Режим редактора. Открыть настройки доступа'
        if (!$Restart) {
            Invoke-Offer 'Коммерческие предложения' $null
            Test-OfferChanges
            return
        }
        Test-OfferRestart
        try { Test-OfferKeys } catch {
            $failures.Add("Keys line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)")
            Write-Warning ($failures[$failures.Count-1])
        }
        # Keep native dialogs last, so the record and restart checks stand independently.
        Invoke-Offer 'К списку'
        $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $discardLabel)
        Start-Sleep -Milliseconds 300
        if ($window.FindFirst([Windows.Automation.TreeScope]::Descendants, $query)) { Invoke-Offer $discardLabel }
        $null = Wait-Offer $row $button $true
        if ($InputOnly) { return }
        foreach ($mode in @('editor','viewer')) {
            if ($mode -eq 'viewer') { Select-OfferMode $false }
            Open-Offer $changed ($mode -eq 'editor')
            foreach ($target in @($quantity, 'Условия оплаты', 'Добавить логотип', 'Скачать DOCX')) {
                Invoke-Offer 'Далее'
                $null = Wait-Offer $target
            }
            Test-OfferExport $mode
            Close-Offer
        }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Proposal child did not close normally'
        }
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
    Test-OfferData prepare
    Test-OfferSession $false
    Test-OfferSession $true
    if ($InputOnly) { Test-OfferData restart } else { Test-OfferData final }
    if (!$InputOnly -and ($failures.Count -or $env:SBK_QA_PROPOSAL_PATHS -eq '1')) {
        try { Test-OfferData probe } catch { $failures.Add($_.Exception.Message) }
    }
    # Keep both input passes independent and after export. Only the final editor
    # pass may add a new revision to the isolated card.
    foreach ($role in @('viewer','editor')) {
        try {
            Test-OfferSession $true -Pointer $role
            if ($role -eq 'editor') { Test-OfferData mouse } else { Test-OfferData viewer }
        } catch {
            $failures.Add("Pointer $role line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)")
            Write-Warning ($failures[$failures.Count-1])
        }
    }
    if ($failures.Count) { throw ($failures -join ' | ') }
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ($sourceHash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'Original proposal fixture changed' }
    Write-Host 'PASS proposal UI original fixture SHA256 unchanged'
}
