# Windows PowerShell 5.1, after the corresponding upgrade_probe.ps1 has closed the app.
param([Parameter(Mandatory)][ValidateSet('Original','Update')][string]$Phase)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Isolated installed upgrade job required' }
$revision = if ($Phase -eq 'Original') { 'def16fda08e106cb408a303143c24073f9540c98' } else { $env:CANDIDATE_COMMIT }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$folder = Join-Path $base "ContractsExtra\$Phase"
$fixture = Join-Path $PSScriptRoot 'upgrade_contracts_extra.py'
if ((Test-Path -LiteralPath $folder) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    !(Test-Path -LiteralPath $original -PathType Leaf)) { throw 'Fresh contracts profile and installed app required' }
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ContractInput {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd,out int pid);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window,uint type);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    [DllImport("user32.dll")] public static extern uint GetDoubleClickTime();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    public static bool Active(IntPtr handle,int child) {
        int pid;
        return handle!=IntPtr.Zero && GetForegroundWindow()==handle &&
               GetWindowThreadProcessId(handle,out pid)!=0 && pid==child;
    }
    static void Check(IntPtr handle,int child,Point p) {
        if(!Active(handle,child) || GetAncestor(WindowFromPoint(p),2)!=handle)
            throw new InvalidOperationException("Pointer would leave the verified contract window");
    }
    public static void Move(IntPtr handle,int child,int x,int y) {
        Check(handle,child,new Point{x=x,y=y});
        if(!SetCursorPos(x,y)) throw new InvalidOperationException("Pointer move failed");
    }
    public static void Click(IntPtr handle,int child,int x,int y) {
        Point p;
        if(!GetCursorPos(out p) || p.x!=x || p.y!=y) throw new InvalidOperationException("Pointer moved");
        Check(handle,child,p);
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$check = [Windows.Automation.ControlType]::CheckBox
$title = 'QA0001 ' + [char]0x2014 + ' АО «Пример»'
$history = "История изменений: $title"
$checkboxName = 'Выбрать договор QA0001'
$closeEditor = 'Закрыть карточку договора'
$closeViewer = 'Закрыть просмотр'
$saveLabel = 'Сохранить договор'

function Find-ContractNode([string]$Label, $Kind = $null, $Root = $window) {
    if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost installed contract child' }
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    return $Root.FindFirst($scope,$filter)
}
function Wait-ContractNode([string]$Label, $Kind = $null, [switch]$Gone, [switch]$Enabled) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $item = Find-ContractNode $Label $Kind
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and (!$Enabled -or $item.Current.IsEnabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 80
    } while ($timer.ElapsedMilliseconds -lt 18000)
    throw "Contract UIA mismatch: $Label (absent=$Gone, requireEnabled=$Enabled)"
}
function Invoke-ContractNode([string]$Label, $Kind = $null) {
    $node = Wait-ContractNode $Label $Kind -Enabled
    if (!$node.Current.IsEnabled) { throw "Disabled contract command: $Label" }
    $action = $null
    # WebView2 exposes the build details and the export menu as a disclosure, not a button.
    $buildDetails = $Label -cin @('Техническая справка о сборке','Экспорт (1001)')
    if ($buildDetails -and $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$action)) {
        $action.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$action)) {
        $action.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$action)) {
        $action.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$action)) {
        $action.Select()
    } elseif ($buildDetails -and $node.Current.IsKeyboardFocusable) {
        Assert-ContractFocus $Label $null -Set
        [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    } else { throw "No UIA action: $Label ($($node.Current.ControlType.ProgrammaticName))" }
}
function Get-ContractValue([string]$Label) {
    $node = Wait-ContractNode $Label $edit
    return $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Set-ContractValue([string]$Label, [string]$Value) {
    $field = Get-ContractValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only input: $Label" }
    if ($Label -ceq 'Поиск' -and !$Value) {
        # Reset only the disposable local filter between independent samples.
        # A re-render can interrupt Select All while the accessibility value
        # already reports the right query. Check the value and the UI on each
        # side of the reset. Never submit the form or count a retry as a sample.
        $before = $field.Current.Value
        if ($before -cnotin @('QA0001','QA0500','QA1000')) { throw 'Unexpected search term before reset' }
        Assert-ContractFocus $Label $edit -Set
        Start-Sleep -Milliseconds 180
        Assert-ContractFocus $Label $edit
        [Windows.Forms.SendKeys]::SendWait('^a')
        Start-Sleep -Milliseconds 130
        Assert-ContractFocus $Label $edit
        [Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')
        $clear = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 100
            $live = Get-ContractValue $Label
            if ($live.Current.Value -ceq '') { return }
        } while ($clear.ElapsedMilliseconds -lt 2500)
        if ($live.Current.IsReadOnly -or !$before.StartsWith($live.Current.Value)) { throw 'Unexpected filter content after Backspace' }
        Write-Warning "Contract $case filter reset incomplete after keyboard input, retrying via UIA outside the measured interval"
        $live.SetValue('')
    } else {
        $field.SetValue($Value)
    }
    # ValuePattern.SetValue returns before Chromium updates the accessibility tree.
    $wait = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ((Get-ContractValue $Label).Current.Value -ceq $Value) { return }
        Start-Sleep -Milliseconds 75
    } while ($wait.ElapsedMilliseconds -lt 4000)
    throw "Input did not update: $Label"
}
function Assert-ContractFocus([string]$Label, $Kind, [switch]$Set) {
    $node = Wait-ContractNode $Label $Kind
    if ($Set) {
        if (![ContractInput]::Active($handle,$app.Id)) { throw 'Expected the isolated app in the foreground' }
        $node.SetFocus()
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$node.Current.HasKeyboardFocus -and $timer.ElapsedMilliseconds -lt 2000) { Start-Sleep -Milliseconds 60 }
    if (!$node.Current.IsEnabled -or !$node.Current.HasKeyboardFocus -or ![ContractInput]::Active($handle,$app.Id)) {
        throw "Unexpected keyboard focus: $Label"
    }
}
function Send-ContractKey([string]$Label, [ValidateSet('Tab','BackTab','Enter','Escape')][string]$Key) {
    $keys = @{Tab='{TAB}'; BackTab='+{TAB}'; Enter='{ENTER}'; Escape='{ESC}'}
    Assert-ContractFocus $Label $button
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 120
}
function Test-ContractKeys {
    $close = if ($viewer) { $closeViewer } else { $closeEditor }
    Assert-ContractFocus $open $button -Set
    Send-ContractKey $open Tab
    Send-ContractKey $history BackTab
    Send-ContractKey $open Enter
    $null = Wait-ContractNode $close $button
    if ($viewer) {
        $null = Wait-ContractNode 'Договор QA0001'
        Wait-ContractNode $saveLabel $button -Gone
    } else {
        if ((Get-ContractValue 'Номер *').Current.Value -cne 'QA0001') { throw 'Wrong editor record' }
        $null = Wait-ContractNode $saveLabel $button
    }
    Assert-ContractFocus $close $button -Set
    Send-ContractKey $close Escape
    Wait-ContractNode $close $button -Gone
    Assert-ContractFocus $open $button
    Write-Host "PASS contracts $mode Tab and Shift+Tab between Open and History, Enter opened QA0001, Esc returned focus"
}
function Assert-ContractPointer($Point) {
    if (![ContractInput]::Active($handle,$app.Id)) { throw 'Contract test lost foreground' }
    $hit = [Windows.Automation.AutomationElement]::FromPoint($Point)
    if ($hit.Current.ControlType -ne $check -or $hit.Current.Name -cne $checkboxName -or
        $hit.Current.IsOffscreen -or !$hit.Current.IsEnabled) { throw 'Wrong hover target for QA0001' }
}
function Test-ContractPointer {
    Assert-ContractFocus $checkboxName $check -Set
    $box = Wait-ContractNode $checkboxName $check
    $scroll = $null
    if ($box.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    }
    Start-Sleep -Milliseconds 300
    $rect = $box.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -lt 5 -or $rect.Height -lt 5 -or $box.Current.IsOffscreen) {
        throw 'Contract checkbox outside the visible table'
    }
    $toggle = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ([int]$toggle.Current.ToggleState -ne 0) { throw 'Expected an empty selection' }
    $x = [int]($rect.Left+$rect.Width/2)
    $y = [int]($rect.Top+$rect.Height/2)
    $point = [Windows.Point]::new($x,$y)
    [ContractInput]::Move($handle,$app.Id,$x,$y)
    Start-Sleep -Milliseconds 200
    Assert-ContractPointer $point
    $limit = [int][ContractInput]::GetDoubleClickTime()
    $clock = [Diagnostics.Stopwatch]::StartNew()
    [ContractInput]::Click($handle,$app.Id,$x,$y)
    while ([int]$toggle.Current.ToggleState -ne 1 -and $clock.ElapsedMilliseconds -lt $limit) {
        Start-Sleep -Milliseconds 10
    }
    Assert-ContractPointer $point
    if ([int]$toggle.Current.ToggleState -ne 1 -or $clock.ElapsedMilliseconds -ge $limit) {
        throw 'The first mouse click did not check QA0001 within the system double-click interval'
    }
    [ContractInput]::Click($handle,$app.Id,$x,$y)
    $interval = $clock.ElapsedMilliseconds
    if ($interval -ge $limit) { throw 'Mouse clicks exceeded the double-click interval' }
    Start-Sleep -Milliseconds 400
    $null = Wait-ContractNode 'Экспорт (0)' $button
    if ([int]$toggle.Current.ToggleState -ne 0 -or (Find-ContractNode $closeEditor) -or
        (Find-ContractNode $closeViewer)) { throw 'Double click on contract checkbox opened a card or changed selection' }
    Write-Host "PASS contracts $mode mouse hover and native checkbox double click 0-1-0 intervalMs=$interval limitMs=$limit no card"
}

function Assert-ContractSubject([string]$Expected) {
    Invoke-ContractNode $open $button
    $null = Wait-ContractNode $closeEditor $button
    if ((Get-ContractValue 'Номер *').Current.Value -cne 'QA0001' -or
        (Get-ContractValue 'Предмет *').Current.Value -cne $Expected) {
        throw 'Unexpected record or subject after reopen'
    }
    Invoke-ContractNode $closeEditor $button
    Wait-ContractNode $closeEditor $button -Gone
}
function Test-ContractHistory([bool]$Restart) {
    if (!$Restart) {
        Assert-ContractSubject 'Задание 0001'
        Invoke-ContractNode $history $button
        $closeHistory = "Закрыть окно «$history»"
        $null = Wait-ContractNode $closeHistory $button
        $null = Wait-ContractNode 'Начальное задание'
        $null = Wait-ContractNode 'Задание 0001'
        Invoke-ContractNode 'Восстановить это состояние' $button
        $null = Wait-ContractNode 'Вернуть сохранённое состояние?'
        Invoke-ContractNode 'Восстановить' $button
        Wait-ContractNode 'Восстановить' $button -Gone
        Invoke-ContractNode $closeHistory $button
        Wait-ContractNode $closeHistory $button -Gone
        Assert-ContractSubject 'Начальное задание'
        Write-Host 'PASS contract version restored through History, inspected the correct subject after reopen'

        Invoke-ContractNode 'Архивировать QA0001' $button
        $null = Wait-ContractNode 'Переместить договор в архив?'
        Invoke-ContractNode 'Отмена' $button
        Wait-ContractNode 'Переместить договор в архив?' -Gone
        $null = Wait-ContractNode $checkboxName $check
        Invoke-ContractNode 'Архивировать QA0001' $button
        $null = Wait-ContractNode 'Переместить договор в архив?'
        Invoke-ContractNode 'В архив' $button
        Wait-ContractNode 'В архив' $button -Gone
        Wait-ContractNode $checkboxName $check -Gone
        $null = Wait-ContractNode 'Выбрать договор 00042' $check
        Invoke-ContractNode 'Архив'
        $null = Wait-ContractNode "Выбрать $title" $check
        $null = Wait-ContractNode $title
        # A single-row action is immediate, unlike batch restoration.
        Invoke-ContractNode 'Восстановить' $button
        $null = Wait-ContractNode 'В архиве нет записей'
        Invoke-ContractNode 'Реестр договоров'
    }
    $null = Wait-ContractNode $checkboxName $check
    $null = Wait-ContractNode 'Выбрать договор 00042' $check
    Assert-ContractSubject 'Начальное задание'
    Invoke-ContractNode 'Архив'
    $null = Wait-ContractNode 'В архиве нет записей'
    Write-Host "PASS contracts archive restored QA0001, retained prior version and 00042, empty archive restart=$Restart"
}

function Write-ContractTime([string]$Action, [long]$Elapsed, [string]$Sample='') {
    Write-Host ('QA_CONTRACT_TIME ' + (ConvertTo-Json -Compress -InputObject @{
        revision=$revision; phase=$Phase; mode=$mode; rows=1001; action=$Action; sample=$Sample
        milliseconds=$Elapsed; dpi=[ContractInput]::GetDpiForWindow($handle)
        width=[int]$window.Current.BoundingRectangle.Width; height=[int]$window.Current.BoundingRectangle.Height
    }))
}
function Test-ContractBenchmark {
    # Measure until the asserted UI transition, including UIA latency on both builds.
    $watch = [Diagnostics.Stopwatch]::StartNew()
    Invoke-ContractNode 'Реестр договоров'
    $null = Wait-ContractNode $checkboxName $check
    Write-ContractTime 'registry-open' $watch.ElapsedMilliseconds
    $null = Wait-ContractNode 'Выбрать договор QA1000' $check
    $null = Wait-ContractNode 'Выбрать договор 00042' $check
    foreach ($number in 'QA0001','QA0500','QA1000') {
        $field = Get-ContractValue 'Поиск'
        if ($field.Current.Value) { throw 'Expected an empty search before measurement' }
        $watch.Restart()
        $field.SetValue($number)
        Wait-ContractNode 'Выбрать договор 00042' $check -Gone
        $null = Wait-ContractNode "Выбрать договор $number" $check
        $elapsed = $watch.ElapsedMilliseconds
        if ((Get-ContractValue 'Поиск').Current.Value -cne $number) { throw 'Search did not retain the requested number' }
        Write-ContractTime 'search' $elapsed $number
        Set-ContractValue 'Поиск' ''
        $null = Wait-ContractNode 'Выбрать договор 00042' $check
    }
    Set-ContractValue 'Поиск' 'QA0001'
    Wait-ContractNode 'Выбрать договор 00042' $check -Gone
    if ($viewer) {
        Wait-ContractNode 'Добавить договор' $button -Gone
        Invoke-ContractNode $open $button
        $null = Wait-ContractNode 'Договор QA0001'
        Wait-ContractNode $saveLabel $button -Gone
        Invoke-ContractNode $closeViewer $button
        Wait-ContractNode $closeViewer $button -Gone
        Write-Host 'PASS contracts benchmark viewer opened the filtered result without a Save command'
        return
    }
    Invoke-ContractNode $open $button
    if ((Get-ContractValue 'Номер *').Current.Value -cne 'QA0001' -or
        (Get-ContractValue 'Предмет *').Current.Value -cne 'Задание 0001') { throw 'Wrong benchmark contract' }
    $saved = 'Проверка сохранения QA0001'
    Set-ContractValue 'Предмет *' $saved
    $watch.Restart()
    Invoke-ContractNode $saveLabel $button
    Wait-ContractNode $closeEditor $button -Gone
    $null = Wait-ContractNode $open $button
    $elapsed = $watch.ElapsedMilliseconds
    Assert-ContractSubject $saved
    Write-ContractTime 'save' $elapsed 'QA0001'
    Set-ContractValue 'Поиск' ''
    $null = Wait-ContractNode 'Выбрать договор 00042' $check
    Invoke-ContractNode 'Выбрать все найденные договоры' $check
    Invoke-ContractNode 'Экспорт (1001)' $button
    $null = Wait-ContractNode 'Таблица CSV' $button
    $out = Join-Path $folder 'Out\registry.csv'
    $watch.Restart()
    Invoke-ContractNode 'Таблица CSV' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Экспорт договоров' -Action Save -Path $out
    do {
        $result = Get-Item -LiteralPath $out -ErrorAction SilentlyContinue
        if ($result -and $result.Length -gt 0) { break }
        if ($watch.ElapsedMilliseconds -gt 45000) { throw 'No CSV from the large contract registry' }
        Start-Sleep -Milliseconds 80
    } while ($true)
    Write-ContractTime 'csv-including-picker' $watch.ElapsedMilliseconds '1001'
    $closeExport = 'Закрыть окно «Экспорт договоров»'
    Invoke-ContractNode $closeExport $button
    Wait-ContractNode $closeExport $button -Gone
    $null = Wait-ContractNode 'Экспорт (1001)' $button
}

function Test-ContractSession([string]$Case, [switch]$Restart) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Another installed test is still running' }
    $viewer = $Case.EndsWith('Viewer')
    $mode = if ($viewer) { 'viewer' } else { 'editor' }
    $open = if ($Phase -eq 'Original' -and !$viewer) { 'Редактировать договор QA0001' } else { 'Открыть договор QA0001' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $verified = $false
    $done = $false
    $handle = [IntPtr]::Zero
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        $childId = $app.Id
        $started = $app.StartTime
        $null = $app.Handle
        do {
            if ($app.HasExited) { throw 'Contract test child exited during startup' }
            Start-Sleep -Milliseconds 120
            $app.Refresh()
            $handle = $app.MainWindowHandle
            if ((Test-Path -LiteralPath $marker) -and $handle -ne [IntPtr]::Zero) { break }
        } while ($clock.ElapsedMilliseconds -lt 50000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $binary) {
            throw 'Unexpected contract executable or missing readiness marker'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Wrong root process' }
        Invoke-ContractNode 'О программе'
        Invoke-ContractNode 'Техническая справка о сборке'
        if (!(Get-ContractValue 'Информация о сборке').Current.Value.Contains($revision) -or
            !(Get-ChildItem -LiteralPath $env:WEBVIEW2_USER_DATA_FOLDER -Force | Select-Object -First 1)) {
            throw 'Unexpected installed revision or missing disposable browser profile'
        }
        $verified = $true
        $screen = [Windows.Forms.Screen]::FromHandle($handle).Bounds
        $dpi = [ContractInput]::GetDpiForWindow($handle)
        $size = $window.Current.BoundingRectangle
        Write-Host "Contract $Case revision=$revision pid=$childId mode=$mode restart=$Restart screen=$($screen.Width)x$($screen.Height) dpi=$dpi window=$($size.Width)x$($size.Height)"
        Invoke-ContractNode 'Настройки'
        $null = Wait-ContractNode 'Перейти в режим просмотра'
        if ($viewer) {
            Invoke-ContractNode 'Перейти в режим просмотра'
            $null = Wait-ContractNode 'Войти в режим редактирования'
        }
        if ($Case.StartsWith('Bench')) {
            Test-ContractBenchmark
        } else {
            Invoke-ContractNode 'Реестр договоров'
            $null = Wait-ContractNode $open $button
            if ($Case -eq 'History') {
                Test-ContractHistory $Restart.IsPresent
            } else {
                $problems = @()
                try { Test-ContractPointer } catch { $problems += "pointer: $($_.Exception.Message)"; Write-Warning $_.ScriptStackTrace }
                try { Test-ContractKeys } catch { $problems += "keyboard: $($_.Exception.Message)"; Write-Warning $_.ScriptStackTrace }
                if ($problems.Count) { throw ($problems -join ' | ') }
            }
        }
        $done = $true
    } finally {
        try {
            $app.Refresh()
            if ($app.HasExited -or $app.Path -ne $binary -or $handle -eq [IntPtr]::Zero -or
                $app.MainWindowHandle -ne $handle -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000) -or
                $app.ExitCode -ne 0) { throw 'Failed normal shutdown of the installed contract test' }
            Write-Host "PASS contracts $Case child pid=$childId exited normally"
        } catch {
            $failure = $_.Exception.Message
            Write-Warning $failure
            try {
                if ($verified -and !$app.HasExited -and $app.Id -eq $childId -and $app.StartTime -eq $started -and
                    $app.Path -eq $binary -and $env:SBK_TOOLS_WORKSPACE -ceq (Join-Path $folder "$Case\ProductData") -and
                    $env:WEBVIEW2_USER_DATA_FOLDER -ceq (Join-Path $folder "$Case\BrowserProfile")) {
                    $app.Kill()
                    if (!$app.WaitForExit(10000)) { throw 'Isolated child process did not terminate' }
                    Write-Warning "Closed only the failed contract test child pid=$childId"
                }
            } catch { Write-Warning $_.Exception.Message }
            if ($done) { throw $failure }
        } finally { $app.Dispose() }
    }
}

$before = (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$issues = @()
try {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    $cases = @('BenchEditor','BenchViewer')
    if ($Phase -eq 'Update') { $cases += @('KeysEditor','KeysViewer','History') }
    foreach ($case in $cases) {
        $env:SBK_TOOLS_WORKSPACE = Join-Path $folder "$case\ProductData"
        $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $folder "$case\BrowserProfile"
        try {
            python -I -X utf8 $fixture $Phase $case prepare
            if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare the contract fixture' }
            Test-ContractSession $case
            if ($case -eq 'History') { Test-ContractSession $case -Restart }
            python -I -X utf8 $fixture $Phase $case verify
            if ($LASTEXITCODE -ne 0) { throw 'Failed contract data verification' }
            Write-Host "QA_CONTRACT_EXTRA revision=$revision phase=$Phase case=$case verified"
        } catch {
            $issues += "$case $($_.Exception.Message)"
            Write-Warning "Contract $case failed: $($_.Exception.Message) $($_.ScriptStackTrace)"
        }
        if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $before) {
            throw 'Source DB changed during isolated contract checks'
        }
    }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
}
if ($issues.Count) { throw ($issues -join ' | ') }
Write-Host "PASS contracts $Phase complete, original SQLite checksum unchanged"
