# Windows PowerShell 5.1, standalone after installed_update. No network adapter,
# registry, OS permission or shared fixture changes. All app state is disposable.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run under Windows PowerShell STA in a disposable GitHub-hosted job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$root = Join-Path $base 'AboutOffline'
$data = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'Profile'
$tempPath = Join-Path $root 'Temp'
$packages = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TEMP 'candidate') -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or $packages.Count -ne 1 -or
    !($packages[0].Name -match '^SBK-Tools-Fast-Setup-((\d+\.\d+\.\d+)-test\.\d+)-x64\.exe$')) {
    throw 'Expected a closed installed test candidate, one installer and an unused AboutOffline folder'
}
$version = $Matches[1]
$expected = @('СБК Инструменты', "Сборка: $version", "Версия приложения: $($Matches[2])",
    "Ревизия: $env:CANDIDATE_COMMIT", 'Платформа сборки: x86_64-pc-windows-msvc',
    'Вариант: установочный Windows') -join [char]10

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

// An independent clipboard reader in this disposable job. Never empty it or
// change any permissions. The reader always releases it, even if UIA hangs.
public sealed class AboutClipboardReader : IDisposable {
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    readonly ManualResetEvent stop = new ManualResetEvent(false);
    readonly Thread worker;
    volatile bool active;
    bool closed = true;
    public bool Active { get { return active; } }

    public AboutClipboardReader() {
        worker = new Thread(Read) { IsBackground = true };
        worker.Start();
        if (!ready.WaitOne(2000) || !active) {
            Dispose();
            throw new InvalidOperationException("Unable to start the temporary clipboard reader");
        }
    }
    void Read() {
        bool opened = OpenClipboard(IntPtr.Zero);
        try {
            active = opened;
            ready.Set();
            if (opened) stop.WaitOne(2500);
        } finally {
            active = false;
            if (opened) closed = CloseClipboard();
        }
    }
    public void Dispose() {
        stop.Set();
        if (!worker.Join(3500)) throw new InvalidOperationException("Clipboard reader did not finish");
        ready.Dispose();
        stop.Dispose();
        if (!closed) throw new InvalidOperationException("Could not release the clipboard");
    }
}

public static class AboutDesktop {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint kind);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
    static void Check(IntPtr window, int x, int y) {
        if (GetForegroundWindow()!=window || GetAncestor(WindowFromPoint(new Point { x=x, y=y }),2)!=window)
            throw new InvalidOperationException("Pointer would leave the About test window");
    }
    public static void Move(IntPtr window, int x, int y) {
        Check(window,x,y);
        if (!SetCursorPos(x,y)) throw new InvalidOperationException("Cannot move the pointer");
    }
    public static uint ColorAt(IntPtr window, int x, int y) {
        Check(window,x,y);
        IntPtr dc=GetDC(IntPtr.Zero);
        try {
            uint pixel=GetPixel(dc,x,y);
            if(pixel==0xffffffff) throw new InvalidOperationException("Button pixel unavailable");
            return pixel;
        } finally { ReleaseDC(IntPtr.Zero,dc); }
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
$title = 'Техническая справка о сборке'
$info = 'Информация о сборке'
$copy = 'Скопировать информацию о сборке'
$done = 'Информация о сборке скопирована.'
$denial = 'Не удалось скопировать автоматически. Скопируйте выделенную справку с помощью Ctrl+C или ⌘C на Mac.'
$editor = 'Режим редактора. Открыть настройки доступа'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$offline = 'Связь приостановлена. Открыть настройки доступа'
$close = 'Закрыть окно «Связь и диагностика»'

function Assert-AboutWindow {
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $data -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) { throw 'Unexpected About app, window or profile' }
}
function Find-AboutItem([string]$Label, $Kind = $null, [switch]$Gone, [switch]$Focus, [int]$Seconds = 8) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AboutWindow
        try {
            $item = $window.FindFirst($scope, $query)
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and $item.Current.IsEnabled -and (!$Focus -or $item.Current.HasKeyboardFocus)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 100
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    throw "About UIA mismatch: $Label (absent=$Gone, focus=$Focus)"
}
function Invoke-AboutItem([string]$Label, $Kind = $null) {
    $item = Find-AboutItem $Label $Kind
    $pattern = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
    else { throw "No action on $Label" }
}
function Send-AboutKey([string]$Label, [string]$Keys, $Kind = $null, [switch]$Secret) {
    $item = Find-AboutItem $Label $Kind -Focus
    if ([AboutDesktop]::GetForegroundWindow() -ne $handle -or !$item.Current.HasKeyboardFocus -or
        ($Secret -and !$item.Current.IsPassword)) { throw "No verified input focus on $Label" }
    [Windows.Forms.SendKeys]::SendWait($Keys)
    Start-Sleep -Milliseconds 160
}
function Set-AboutFocus([string]$Label, $Kind = $null) {
    $item = Find-AboutItem $Label $Kind
    $item.SetFocus()
    $null = Find-AboutItem $Label $Kind -Focus
}
function Assert-AboutValue {
    $field = Find-AboutItem $info $edit
    $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current
    if (!$value.IsReadOnly -or ($value.Value -replace '\r\n', [char]10) -cne $expected) {
        throw 'Expected the six public read-only build lines including architecture, installer version and full revision'
    }
}
function Assert-AboutClipboard {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AboutWindow
        if (([Windows.Forms.Clipboard]::GetText() -replace '\r\n', [char]10) -ceq $expected) { return }
        Start-Sleep -Milliseconds 100
    } while ($clock.Elapsed.TotalSeconds -lt 4)
    throw 'System clipboard does not match the six expected lines'
}
function Test-AboutCopy([string]$Mode) {
    Find-AboutItem $info $edit -Gone
    Set-AboutFocus $title
    Send-AboutKey $title '{ENTER}'
    Assert-AboutValue
    Send-AboutKey $title '{TAB}'
    Send-AboutKey $info '+{TAB}' $edit
    Send-AboutKey $title ' '
    Find-AboutItem $info $edit -Gone
    Send-AboutKey $title '+{TAB}'
    [Windows.Forms.Clipboard]::SetText([guid]::NewGuid().ToString())
    Send-AboutKey $copy '{ENTER}' $button
    $null = Find-AboutItem $done
    Assert-AboutClipboard
    Write-Host "PASS about $Mode $version $env:CANDIDATE_COMMIT read-only field, focus, exact six lines and fresh clipboard"
}
function Test-AboutHover([string]$Mode) {
    $node = Find-AboutItem $copy $button
    $box = $node.Current.BoundingRectangle
    if ($node.Current.IsOffscreen -or $box.Width -lt 40 -or $box.Height -lt 12) { throw 'Copy button not visible' }
    $x = [int]($box.Left + 6)
    $y = [int]($box.Top + $box.Height/2)
    [AboutDesktop]::Move($handle,($x-16),$y)
    Start-Sleep -Milliseconds 300
    $before = [AboutDesktop]::ColorAt($handle,$x,$y)
    [AboutDesktop]::Move($handle,([int]($box.Left+$box.Width/2)),$y)
    Start-Sleep -Milliseconds 300
    $over = [AboutDesktop]::ColorAt($handle,$x,$y)
    [AboutDesktop]::Move($handle,($x-16),$y)
    Start-Sleep -Milliseconds 300
    if ($before -eq $over -or $before -ne [AboutDesktop]::ColorAt($handle,$x,$y)) { throw 'Unexpected hover transition' }
    Write-Host "PASS about $Mode copy button hover changed and restored its background"
}
function Test-AboutFallback([string]$Mode) {
    # Mount a fresh component to exclude the previous copy's success notice.
    Invoke-AboutItem 'Главная'
    Find-AboutItem $copy $button -Gone
    Invoke-AboutItem 'О программе'
    Set-AboutFocus $copy $button
    Find-AboutItem $done -Gone
    Find-AboutItem $denial -Gone
    Find-AboutItem $info $edit -Gone
    $sentinel = [guid]::NewGuid().ToString()
    [Windows.Forms.Clipboard]::SetText($sentinel)
    if ([Windows.Forms.Clipboard]::GetText() -cne $sentinel) { throw 'Clipboard control value missing' }
    $before = [AboutDesktop]::GetClipboardSequenceNumber()
    if (!$before) { throw 'Clipboard sequence number unavailable' }
    $ok = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$done)
    $failed = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$denial)
    $seen = ''
    $duringLock = $false
    $reader = [AboutClipboardReader]::new()
    try {
        Send-AboutKey $copy '{ENTER}' $button
        # Keep the reader open for the entire bounded interval. A JS promise
        # can resolve before the browser process attempts the native write.
        do {
            Assert-AboutWindow
            if (!$seen) {
                if ($window.FindFirst($scope,$failed)) { $seen = 'denied' }
                elseif ($window.FindFirst($scope,$ok)) { $seen = 'success' }
                if ($seen) { $duringLock = $reader.Active }
            }
            Start-Sleep -Milliseconds 80
        } while ($reader.Active)
    } finally { $reader.Dispose() }
    # Allow a queued native write to finish, then check the *real* clipboard
    # and its sequence number. Never log the contents or the random value.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AboutWindow
        if ($window.FindFirst($scope,$failed)) { $seen = 'denied' }
        elseif ($window.FindFirst($scope,$ok)) { $seen = 'success' }
        $actual = [Windows.Forms.Clipboard]::GetText() -replace '\r\n', [char]10
        if ($seen -and ($actual -ceq $expected -or $clock.ElapsedMilliseconds -ge 2500)) { break }
        Start-Sleep -Milliseconds 100
    } while ($clock.Elapsed.TotalSeconds -lt 7)
    $after = [AboutDesktop]::GetClipboardSequenceNumber()
    Write-Host "CHECK about $Mode result=$seen duringLock=$duringLock sequenceChanged=$($before -ne $after) controlIntact=$($actual -ceq $sentinel) exactSummary=$($actual -ceq $expected)"
    if (!$seen -or !$after) { throw 'No copy result or clipboard sequence' }
    if ($seen -eq 'success' -and $actual -ceq $expected -and $before -ne $after) {
        Write-Warning "BLOCKED about $Mode clipboard write succeeded after the temporary reader closed"
        return
    }
    if ($actual -cne $sentinel -or $after -ne $before) { throw 'Unexpected clipboard change during contention' }
    if ($seen -eq 'success') {
        # Verify the mismatch remains present, then test normal copying again.
        $null = Find-AboutItem $done
        Find-AboutItem $denial -Gone
        if ([Windows.Forms.Clipboard]::GetText() -cne $sentinel -or
            [AboutDesktop]::GetClipboardSequenceNumber() -ne $before) { throw 'Clipboard changed during confirmation' }
        $message = "FAIL about $Mode false copy confirmation: fresh success notice, unchanged clipboard sequence and control text"
        $copyFailures.Add($message)
        Write-Warning $message
        Invoke-AboutItem 'Главная'
        Find-AboutItem $copy $button -Gone
        Invoke-AboutItem 'О программе'
        Find-AboutItem $done -Gone
    } else {
        $null = Find-AboutItem $denial
        Find-AboutItem $done -Gone
        Assert-AboutValue
        # No Ctrl+A or SetFocus. The app must have selected its entire summary.
        Send-AboutKey $info '^c' $edit
        Assert-AboutClipboard
        Write-Host "PASS about $Mode denied write, guidance, focused selection and exact manual Ctrl+C"
    }
    [Windows.Forms.Clipboard]::SetText($sentinel)
    Set-AboutFocus $copy $button
    Send-AboutKey $copy '{ENTER}' $button
    $null = Find-AboutItem $done
    Find-AboutItem $denial -Gone
    Assert-AboutClipboard
    Write-Host "PASS about $Mode fresh clipboard write after the reader closed"
}
function Set-AboutTestOwner {
    Invoke-AboutItem 'Настройки'
    $null = Find-AboutItem $data
    $null = Find-AboutItem $editor $button
    if (!(Get-ChildItem -LiteralPath $profilePath -Force | Select-Object -First 1) -or
        !(Get-ChildItem -LiteralPath $data -File -Recurse -Filter data.sqlite3 | Select-Object -First 1)) {
        throw 'Fresh WebView2 profile and temporary database were not initialized'
    }
    Invoke-AboutItem 'Администрирование сетевой папки' $button
    foreach ($label in @('Новый пароль владельца','Повторите пароль владельца')) {
        Set-AboutFocus $label $edit
        Send-AboutKey $label $testPassword $edit -Secret
    }
    $field = Find-AboutItem 'Подтверждение: введите НАЗНАЧИТЬ ВЛАДЕЛЬЦА' $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('НАЗНАЧИТЬ ВЛАДЕЛЬЦА')
    $null = Find-AboutItem $data
    Invoke-AboutItem 'Настроить владельца' $button
    $null = Find-AboutItem 'Пароль владельца для отключения' $edit -Seconds 20
    Write-Host 'PASS about disposable owner created through the private empty workspace UI'
}
function Test-AboutOffline([string]$Mode) {
    Invoke-AboutItem 'Связь и диагностика' $button
    $label = 'Пароль владельца для отключения'
    Set-AboutFocus $label $edit
    Send-AboutKey $label $testPassword $edit -Secret
    Invoke-AboutItem 'Отключить связь на этом компьютере' $button
    $null = Find-AboutItem 'Отключено на этом компьютере' -Seconds 45
    Invoke-AboutItem $close $button
    Find-AboutItem $close $button -Gone
    $null = Find-AboutItem $offline $button
    Invoke-AboutItem 'Главная'
    Find-AboutItem $copy $button -Gone
    Invoke-AboutItem 'О программе'
    Test-AboutCopy "paused-from-$Mode"
    $null = Find-AboutItem $offline $button
    Invoke-AboutItem 'Связь и диагностика' $button
    Invoke-AboutItem 'Подключить в режиме просмотра' $button
    $null = Find-AboutItem 'Подключено' -Seconds 30
    Invoke-AboutItem $close $button
    Find-AboutItem $close $button -Gone
    $null = Find-AboutItem $viewer $button
    Find-AboutItem $editor $button -Gone
    Write-Host "PASS about $Mode confirmed application-only pause, reopened locally, reconnected as viewer"
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN','TEMP','TMP')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
New-Item -ItemType Directory -Path $root | Out-Null
New-Item -ItemType Directory -Path $data,$profilePath,$tempPath | Out-Null
$copyFailures = [Collections.Generic.List[string]]::new()
$testPassword = [guid]::NewGuid().ToString('N')
$app = $null
try {
    $env:SBK_TOOLS_WORKSPACE = $data
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    $env:TEMP = $env:TMP = $tempPath
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $tempPath "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $program -PassThru
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $clock.Elapsed.TotalSeconds -gt 60) { throw 'Private candidate failed to start' }
        Start-Sleep -Milliseconds 160
        $app.Refresh()
    } while (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero)
    $handle = $app.MainWindowHandle
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    Assert-AboutWindow
    foreach ($mode in @('editor','viewer')) {
        $chip = if ($mode -eq 'editor') { $editor } else { $viewer }
        $null = Find-AboutItem $chip $button
        Invoke-AboutItem 'О программе'
        Test-AboutCopy $mode
        Test-AboutHover $mode
        Test-AboutFallback $mode
        if ($mode -eq 'editor') {
            Set-AboutTestOwner
            Invoke-AboutItem 'О программе'
        }
        $null = Find-AboutItem $chip $button
        Test-AboutOffline $mode
    }
    if ($copyFailures.Count) { throw ($copyFailures -join " | ") }
} finally {
    $testPassword = $null
    try {
        if ($app -and !$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'The About test app did not close normally'
        }
    } finally {
        if ($app) { $app.Dispose() }
        foreach ($key in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
        }
    }
}
