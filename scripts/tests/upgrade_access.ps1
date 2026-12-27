# Windows PowerShell 5.1, standalone after installed_update. The only restore target
# is the fresh AccessCheck copy. Do not copy any access, browser or session files.
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_TEMP -notmatch '^[A-Za-z]:\\' -or
    $Revision -cne $env:CANDIDATE_COMMIT -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run under Windows PowerShell STA in a disposable Windows upgrade job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData'
$case = Join-Path $base 'AccessCheck'
$workspace = Join-Path $case 'ProductData'
$browser = Join-Path $case 'BrowserProfile'
$directory = Join-Path $workspace 'backups'
$fixture = Join-Path $PSScriptRoot 'upgrade_access.py'
$packages = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TEMP 'candidate') -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ((Test-Path -LiteralPath $case) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or $packages.Count -ne 1 -or
    !($packages[0].Name -match '^SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe$')) {
    throw 'Expected a closed candidate, one installer and an unused AccessCheck directory'
}
$version = $Matches[1]
foreach ($path in @($env:RUNNER_TEMP,$base,$source,(Join-Path $base 'App'),$program)) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Redirected application or upgrade fixture'
    }
}
function Get-AccessSourceHashes {
    $paths = @(Get-ChildItem -LiteralPath $source -Directory | ForEach-Object {
        Get-ChildItem -LiteralPath $_.FullName -Filter data.sqlite3 -File
    } | Sort-Object FullName)
    if ($paths.Count -ne 8) { throw 'Eight source databases required' }
    $all = @($paths.FullName) + @((Join-Path $source 'staff\attachments\qa-proof.txt'))
    return ((Get-FileHash -LiteralPath $all -Algorithm SHA256).Hash -join ',')
}
function Test-AccessFiles([ValidateSet('prepare','created','verified','viewer','change','ready','restored','restart')][string]$Stage) {
    if ($Stage -in @('prepare','change') -and (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
        throw 'Refusing to prepare or change a running fixture'
    }
    & python -I -B $fixture $Stage $Revision | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Access fixture mismatch at $Stage" }
}

. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AccessTestInput {
    [StructLayout(LayoutKind.Sequential)] struct Point {public int x,y;}
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint level);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Point p);
    [DllImport("user32.dll")] static extern bool SetPhysicalCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out Point p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    public static void Click(IntPtr handle,int x,int y) {
        Point p = new Point { x=x,y=y };
        if (GetForegroundWindow()!=handle || GetAsyncKeyState(1)<0 ||
            GetAncestor(WindowFromPhysicalPoint(p),2)!=handle || !SetPhysicalCursorPos(x,y) ||
            !GetPhysicalCursorPos(out p) || p.x!=x || p.y!=y ||
            GetAncestor(WindowFromPhysicalPoint(p),2)!=handle || GetForegroundWindow()!=handle)
            throw new InvalidOperationException("BLOCKED: unexpected foreground or pointer location");
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$editor = 'Режим редактора. Открыть настройки доступа'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$create = 'Создать резервную копию'
$restore = 'Восстановить из файла…'
$picker = 'Выберите резервную копию'
$idle = @('Проверяем список копий','Загружаем общую политику','Создаём резервную копию',
    'Проверяем целостность резервной копии','Восстанавливаем данные','Прошло времени')
function Assert-AccessWindow {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $browser -or $env:CANDIDATE_COMMIT -cne $Revision) {
        throw 'Lost isolated access test window or profile'
    }
}
function Wait-AccessItem([string]$Label,$Kind=$button,$Enabled=$true,[switch]$Gone,[switch]$Focus) {
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    if ($Focus) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty,$true))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AccessWindow
        try {
            $found = $window.FindAll($scope,$condition)
            if ($Gone -and $found.Count -eq 0) { return }
            if (!$Gone -and $found.Count -eq 1 -and $found[0].Current.IsEnabled -eq $Enabled) { return $found[0] }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 15000)
    throw "Access UIA expected one '$Label' enabled=$Enabled absent=$Gone"
}
function Assert-AccessText([string[]]$Present,[string[]]$Absent=@()) {
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AccessWindow
        try {
            $cache = $request.Activate()
            try { $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) }
            finally { $cache.Dispose() }
            $text = (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s+',''
            $miss = @($Present | Where-Object { !$text.Contains(($_ -replace '\s+','')) })
            $extra = @($Absent | Where-Object { $text.Contains(($_ -replace '\s+','')) })
            if (!$miss.Count -and !$extra.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 150
    } while ($clock.ElapsedMilliseconds -lt 20000)
    throw "Access UIA missing '$miss', unexpected '$extra'"
}
function Invoke-AccessButton([string]$Label) {
    if ($Label -cnotin @('О программе','Настройки','Рабочая папка','Резервные копии','Закрепить',
        'Перейти в режим просмотра','Войти в режим редактирования',$restore)) { throw 'Unexpected access command' }
    $item = Wait-AccessItem $Label
    $pattern = $null
    Assert-AccessWindow
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) { $pattern.Toggle() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    else { throw "No UIA command $Label" }
}
function Send-AccessKey([string]$Label,[ValidateSet('Enter','Tab','BackTab','Space','Esc')][string]$Key,
        $Kind=$button,[switch]$AlreadyFocused) {
    $keys = @{ Enter='{ENTER}'; Tab='{TAB}'; BackTab='+{TAB}'; Space=' '; Esc='{ESC}' }
    $item = Wait-AccessItem $Label $Kind -Focus
    if (!$AlreadyFocused) {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $item.SetFocus()
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        Start-Sleep -Milliseconds 80
        Assert-AccessWindow
        if ($item.Current.HasKeyboardFocus -and $item.Current.IsEnabled -and
            [AccessTestInput]::GetForegroundWindow() -eq $handle) { $stable++ } else { $stable = 0 }
    } while ($stable -lt 3 -and $clock.ElapsedMilliseconds -lt 4000)
    if ($stable -ne 3) { throw "BLOCKED $Key without stable focus on $Label" }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 180
}
function Open-AccessBackups {
    # The only physical click is on this non-destructive navigation tab.
    $item = Wait-AccessItem 'Резервные копии'
    $item.SetFocus()
    Start-Sleep -Milliseconds 240
    $box = $item.Current.BoundingRectangle
    if ($box.IsEmpty -or $item.Current.IsOffscreen) { throw 'Backup tab not visible' }
    $x = [int]($box.Left + $box.Width / 2)
    $y = [int]($box.Top + $box.Height / 2)
    $hit = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($x,$y))
    for ($i=0; $i -lt 4 -and $hit -and ![Windows.Automation.Automation]::Compare($hit,$item); $i++) {
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    Assert-AccessWindow
    if (!$hit -or ![Windows.Automation.Automation]::Compare($hit,$item) -or !$item.Current.BoundingRectangle.Equals($box)) {
        throw 'BLOCKED pointer outside the backup tab'
    }
    [AccessTestInput]::Click($handle,$x,$y)
    Assert-AccessText @('Резервное копирование') $idle
}
function Test-AccessCreation {
    Assert-AccessText @('Резервных копий пока нет в рабочей папке','Целостность существующих копий в этом сеансе не проверялась.') $idle
    Send-AccessKey $create Tab
    Send-AccessKey 'Проверить файл' BackTab -AlreadyFocused
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Send-AccessKey $create Enter -AlreadyFocused
    Assert-AccessText @('Резервная копия создана:','Последняя копия:') $idle
    $elapsed = $clock.ElapsedMilliseconds
    Test-AccessFiles created
    $name = (Get-Content -LiteralPath (Join-Path $case 'manual.json') -Raw | ConvertFrom-Json).name
    Assert-AccessText @("Резервная копия создана: $name",$name) $idle
    Write-Host "PASS access editor mouse tab, Tab, Shift-Tab, Enter, one archive, 8 databases and attachment, elapsed including UIA=$elapsed ms"
    $clock.Restart()
    Send-AccessKey 'Проверить' Space
    Assert-AccessText @("Проверена в этом сеансе: $name",'Копия проверена: 8 разделов, 9 файлов',
        'Повреждений не обнаружено.') ($idle + @('Резервная копия создана:','Ошибка проверки:','Ошибка комплектности'))
    $elapsed = $clock.ElapsedMilliseconds
    Test-AccessFiles verified
    $null = Wait-AccessItem $create
    $null = Wait-AccessItem 'Удалить'
    Invoke-AccessButton 'Закрепить'
    $null = Wait-AccessItem 'Открепить'
    $null = Wait-AccessItem 'Удалить' $button $false
    Assert-AccessText @("★ $name") $idle
    Write-Host "PASS access editor Space, manual receipt advanced, pin disables deletion, elapsed including UIA=$elapsed ms"
    Invoke-AccessButton 'Рабочая папка'
    Assert-AccessText @('Общая рабочая папка',$workspace)
    Invoke-AccessButton 'Перейти в режим просмотра'
    $null = Wait-AccessItem $viewer
    $null = Wait-AccessItem 'Войти в режим редактирования'
    Open-AccessBackups
    foreach ($label in @($create,$restore,'Очистить старые копии','Сохранить общую политику','Открепить','Удалить')) {
        $null = Wait-AccessItem $label $button $false
    }
    $null = Wait-AccessItem 'Проверить файл'
    Send-AccessKey 'Проверить' Enter
    Assert-AccessText @("Проверена в этом сеансе: $name",'В режиме просмотра результат не записывается в общий журнал.',
        'Копия проверена: 8 разделов, 9 файлов','Повреждений не обнаружено.') ($idle + @('Ошибка проверки:','Ошибка комплектности'))
    Test-AccessFiles viewer
    Write-Host 'PASS access viewer verification did not rewrite receipt, six mutation controls disabled'
    Invoke-AccessButton 'Рабочая папка'
    Invoke-AccessButton 'Войти в режим редактирования'
    $null = Wait-AccessItem $editor
    $null = Wait-AccessItem 'Перейти в режим просмотра'
    Write-Host 'PASS access explicit editor re-entry, no password in fixture'
}
function Test-AccessRecovery {
    $manual = Get-Content -LiteralPath (Join-Path $case 'manual.json') -Raw | ConvertFrom-Json
    $name = $manual.name
    if ($name -cnotmatch '^sbk-tools-all-\d{8}-\d{6}-[a-f0-9]{32}\.sbkbackup$') { throw 'Unexpected manual backup name' }
    $path = Join-Path $directory $name
    $confirm = 'Восстановить данные'
    Assert-AccessText @("★ $name",'Целостность существующих копий в этом сеансе не проверялась.') $idle
    $null = Wait-AccessItem 'Открепить'
    $null = Wait-AccessItem 'Удалить' $button $false
    foreach ($cancel in @($true,$false)) {
        Test-AccessFiles ready
        $null = Wait-AccessItem $editor
        Invoke-AccessButton $restore
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $picker -Action Open -Path $path
        Assert-AccessText @('Заменить данные?', "После проверки файла «$name»",
            'будет создана страховочная копия всех текущих данных без шифрования')
        $null = Wait-AccessItem $confirm
        if ($cancel) {
            Send-AccessKey 'Отмена' Esc
            Wait-AccessItem $confirm -Gone
            $null = Wait-AccessItem $restore
            Test-AccessFiles ready
            Write-Host 'PASS access Esc preserved all eight edited databases and second attachment, no safety archive or restore log'
            continue
        }
        # The only restore invocation. Repeat the path and archive checks after
        # the modal has opened, bind it to the application verified on this start.
        Test-AccessFiles ready
        if ((Get-AccessSourceHashes) -cne $hashes -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $manual.hash) {
            throw 'Unexpected change before isolated restore'
        }
        Assert-AccessText @("После проверки файла «$name»")
        $apply = Wait-AccessItem $confirm
        $pattern = $apply.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
        Assert-AccessWindow
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $pattern.Invoke()
        Wait-AccessItem $confirm -Gone
        $log = Join-Path $workspace 'logs\backup-restore.log'
        while (!(Select-String -LiteralPath $log -SimpleMatch 'restore completed; safety backup:' -Quiet)) {
            if ($app.HasExited -or $clock.ElapsedMilliseconds -gt 30000) { throw 'No completed restore after confirmation' }
            Start-Sleep -Milliseconds 150
        }
        $elapsed = $clock.ElapsedMilliseconds
        # The app reloads the WebView 350 ms after accepting the archive.
        Start-Sleep -Milliseconds 1000
        $null = Wait-AccessItem $editor
        Test-AccessFiles restored
        Write-Host "PASS access confirmed restore, all 8 original databases, safety archive holds all eight later drafts and both attachments, elapsed including UIA=$elapsed ms"
    }
}
function Start-AccessSession([ValidateSet('create','restore','restart')][string]$Phase) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Unexpected second process' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited -or $timer.Elapsed.TotalSeconds -gt 60) { throw "Access $Phase failed to start" }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero)
        $handle = $app.MainWindowHandle
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $null = Wait-AccessItem $editor
        Invoke-AccessButton 'О программе'
        Send-AccessKey 'Техническая справка о сборке' Enter $null
        $field = Wait-AccessItem 'Информация о сборке' ([Windows.Automation.ControlType]::Edit)
        $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current
        $lines = $value.Value -split '\r?\n'
        if (!$value.IsReadOnly -or "Сборка: $version" -cnotin $lines -or
            "Ревизия: $Revision" -cnotin $lines -or 'Вариант: установочный Windows' -cnotin $lines) {
            throw 'Unexpected installed version or revision'
        }
        Invoke-AccessButton 'Настройки'
        Assert-AccessText @('Общая рабочая папка',$workspace)
        Write-Host "PASS access $Phase isolated candidate $version $Revision"
        Open-AccessBackups
        switch ($Phase) {
            'create' { Test-AccessCreation }
            'restore' { Test-AccessRecovery }
            'restart' {
                $name = (Get-Content -LiteralPath (Join-Path $case 'manual.json') -Raw | ConvertFrom-Json).name
                $safety = (Get-Content -LiteralPath (Join-Path $case 'safety.json') -Raw | ConvertFrom-Json).name
                Assert-AccessText @('2 копии',"★ $name",$safety,'Целостность существующих копий в этом сеансе не проверялась.') $idle
                Test-AccessFiles restart
                Write-Host 'PASS access restart shows two backups, pin retained, no stale result from prior session'
            }
        }
    } finally {
        try {
            if ($app.HasExited -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000)) {
                throw 'Private access test did not close normally'
            }
        } finally { $app.Dispose() }
    }
}
$hashes = Get-AccessSourceHashes
$saved = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN','TEMP','TMP')) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $browser
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-AccessFiles prepare
    $env:TEMP = $env:TMP = Join-Path $case 'Temp'
    Start-AccessSession create
    Test-AccessFiles change
    Start-AccessSession restore
    Start-AccessSession restart
    Test-AccessFiles restart
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
    if ((Get-AccessSourceHashes) -cne $hashes) { throw 'Original upgrade fixture changed' }
    Write-Host 'PASS access eight original SQLite files and the original attachment are unchanged'
}
