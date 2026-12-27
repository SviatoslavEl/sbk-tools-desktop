# Windows PowerShell 5.1 -STA. Run once after upgrade_probe.ps1 -Phase Update.
# All UI input is bound to the verified process, foreground HWND and UIA target.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_TEMP -notmatch '^[A-Za-z]:\\' -or
    $env:CANDIDATE_COMMIT -cnotmatch '^[0-9a-f]{40}$' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run under Windows PowerShell -STA on a disposable GitHub-hosted desktop'
}
$revision = $env:CANDIDATE_COMMIT
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$root = Join-Path $base 'SettingsInput'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
$fixture = Join-Path $PSScriptRoot 'upgrade_access.py'
$packages = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TEMP 'candidate') -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ((Test-Path -LiteralPath $root) -or (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    $packages.Count -ne 1 -or $packages[0].Name -cnotmatch '^SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe$') {
    throw 'Expected a closed candidate, one installer and an unused SettingsInput directory'
}
$version = $Matches[1]
foreach ($path in @($env:RUNNER_TEMP,$base,(Join-Path $base 'ProductData'),(Join-Path $base 'App'),$binary)) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Redirected application or upgrade fixture'
    }
}
function Test-SettingsData([ValidateSet('prepare','verify')][string]$Stage) {
    # Use the same sqlite backup and attachment checks as upgrade_access.py.
    # This profile does not inherit any credentials, owner identity or WebView state.
    @'
from pathlib import Path
import os, runpy, sys
assert __debug__ and sys.platform == 'win32'
phase, fixture = sys.argv[1:]
helpers = runpy.run_path(fixture)
base = Path(os.environ['RUNNER_TEMP']) / 'qa-upgrade'
source, case = base / 'ProductData', base / 'SettingsInput'
target = case / 'ProductData'
assert base.resolve(strict=True) == base and source.resolve(strict=True) == source
assert case.resolve() == case and target.resolve() == target
assert target == Path(os.environ['SBK_TOOLS_WORKSPACE'])
assert case / 'BrowserProfile' == Path(os.environ['WEBVIEW2_USER_DATA_FOLDER'])
regular, digest = helpers['regular'], helpers['digest']
original = {m: digest(regular(source/m/'data.sqlite3').read_bytes()) for m in helpers['MODULES']}
assert regular(source/helpers['LEGACY']).read_bytes() == helpers['PROOF']
if phase == 'prepare':
    helpers['create_fixture'](source, case, target, original)
else:
    assert phase == 'verify'
assert helpers['load'](case/'baseline.json') == dict(original=original, rows=helpers['inventory'](target))
assert regular(target/helpers['LINK']).read_bytes() == helpers['PROOF']
assert not any((target/name).exists() for name in ('.workspace-access.json', '.workspace-editor.json'))
assert not list((target/'backups').glob('*.sbkbackup*'))
print('PASS settings input',phase,'original hashes, integrity, records, histories, drafts, attachment, no access password, editor lock or backups')
'@ | python -I -B - $Stage $fixture
    if ($LASTEXITCODE -ne 0) { throw "Settings data mismatch at $Stage" }
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SettingsInput {
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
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
    public static int[] Frame(IntPtr h,uint child) {
        Check(h,child);
        Point p = new Point();
        Rect r;
        if(!GetClientRect(h,out r) || !ClientToScreen(h,ref p)) throw new InvalidOperationException("Cannot measure client");
        Rect outer;
        if(!GetWindowRect(h,out outer)) throw new InvalidOperationException("Cannot measure window frame");
        return new int[]{p.x,p.y,r.r-r.l,r.b-r.t,outer.r-outer.l,outer.b-outer.t};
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
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    public static void Move(IntPtr h,uint child,int x,int y) {
        Check(h,child);
        Point p = new Point {x=x,y=y};
        if(GetAncestor(WindowFromPoint(p),2)!=h || GetAsyncKeyState(1)<0 || !SetCursorPos(x,y))
            throw new InvalidOperationException("Pointer would leave the verified window");
        Check(h,child);
    }
    // Read only the test control and its outer focus band. No screenshot is persisted.
    public static int[] Sample(IntPtr h,uint child,int x,int y,int w,int k,int pad) {
        int[] f=Frame(h,child);
        if(x-pad<f[0] || y-pad<f[1] || x+w+pad>f[0]+f[2] || y+k+pad>f[1]+f[3] || w<40 || k<16)
            throw new InvalidOperationException("Focus sample outside the verified client");
        int focus=0, hover=0;
        using(var image=new System.Drawing.Bitmap(w+2*pad,k+2*pad)) {
            using(var g=System.Drawing.Graphics.FromImage(image)) {
                g.CopyFromScreen(x-pad,y-pad,0,0,image.Size);
            }
            Check(h,child);
            for(int j=0;j<image.Height;j++) for(int i=pad+w/6;i<pad+w*5/6;i++) {
                var c=image.GetPixel(i,j);
                if(j<pad || j>=k+pad) {
                    if(Math.Abs(c.R-67)<=4 && Math.Abs(c.G-56)<=4 && Math.Abs(c.B-202)<=4) focus++;
                } else if(Math.Abs(c.R-240)<=3 && Math.Abs(c.G-243)<=3 && c.B>=252) hover++;
            }
        }
        return new int[]{focus,hover};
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
            if(GetAsyncKeyState(1)<0 || !GetCursorPos(out p) || p.x!=x || p.y!=y || GetAncestor(WindowFromPoint(p),2)!=h ||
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
$edit = [Windows.Automation.ControlType]::Edit
$checkbox = [Windows.Automation.ControlType]::CheckBox
$editor = 'Режим редактора. Открыть настройки доступа'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$release = 'Перейти в режим просмотра'
$acquire = 'Войти в режим редактирования'
$owner = 'Администрирование сетевой папки'
$ownerFields = @('Новый пароль владельца','Повторите пароль владельца','Настроить владельца')
$tabs = @('Рабочая папка','Мои устройства','Резервные копии','Интерфейс','Обслуживание')
$sections = @('Общая рабочая папка','Инструменты подключения','Создание и защита копий','Интерфейс и история','Контроль вложений')
$refresh = 'Обновлять данные из общей папки'
$refreshNow = 'Обновить сейчас'
$clockValues = @('только вручную','каждые 15 секунд','каждые 30 секунд','каждую минуту','каждые 5 минут')
$netHelp = 'Технические требования к сетевой папке'
$copyHelp = 'Как защищена копия'
$ownerHelp = 'Как устроены права и резервирование'
$buildHelp = 'Техническая справка о сборке'
$failures = [Collections.Generic.List[string]]::new()
function Assert-SettingsWindow {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath -or $env:CANDIDATE_COMMIT -cne $revision) {
        throw 'Lost isolated settings test process, profile or workspace'
    }
    [SettingsInput]::Check($handle,$app.Id)
}
function Wait-SettingsNode([string]$Name,$Kind=$button,[switch]$Focused,[switch]$Disabled,[switch]$Gone) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Name)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    if ($Focused) {
        $filter = [Windows.Automation.AndCondition]::new($filter,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
    } elseif (!$Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty,$true))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        Assert-SettingsWindow
        try {
            $found = $window.FindAll($scope,$filter)
            if ($Gone -and $found.Count -eq 0) { return }
            if (!$Gone -and $found.Count -eq 1 -and $found[0].Current.IsEnabled -eq (!$Disabled) -and
                (!$Focused -or $found[0].Current.HasKeyboardFocus)) {
                $stable++
                if (!$Focused -or $stable -eq 2) { return $found[0] }
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0 }
        Start-Sleep -Milliseconds 85
    } while ($timer.ElapsedMilliseconds -lt 7000)
    throw "Settings UIA mismatch for '$Name' (matches=$($found.Count) disabled=$Disabled focused=$Focused absent=$Gone)"
}
function Assert-SettingsText([string[]]$Show,[string[]]$Hide=@()) {
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-SettingsWindow
        try {
            $cache = $request.Activate()
            try { $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) }
            finally { $cache.Dispose() }
            $text = (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s+',''
            $missing = @($Show | Where-Object { !$text.Contains(($_ -replace '\s+','')) })
            $extra = @($Hide | Where-Object { $text.Contains(($_ -replace '\s+','')) })
            if (!$missing.Count -and !$extra.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 125
    } while ($timer.ElapsedMilliseconds -lt 9000)
    throw "Settings UIA missing '$missing', unexpected '$extra'"
}
function Set-SettingsFocus([string]$Name,$Kind=$button) {
    $item = Wait-SettingsNode $Name $Kind
    Assert-SettingsWindow
    $scroll = $null
    if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 180
    }
    Assert-SettingsWindow
    $item.SetFocus()
    $null = Wait-SettingsNode $Name $Kind -Focused
}
function Send-SettingsKey([string]$Name,[string]$Key,$Kind=$button,[switch]$SetFocus) {
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Down='{DOWN}'; Up='{UP}'; Home='{HOME}'; Open='%{DOWN}' }
    if (!$keys.ContainsKey($Key) -or $Name -cnotin ($tabs + @('О программе','Настройки',$buildHelp,$release,$acquire,
        $owner,$refresh,$refreshNow,$netHelp,$copyHelp,$ownerHelp,'Проверить','Защитить новую ручную копию паролем'))) {
        throw "Unapproved settings key target $Name"
    }
    if ($SetFocus) { Set-SettingsFocus $Name $Kind }
    $item = Wait-SettingsNode $Name $Kind -Focused
    Assert-SettingsWindow
    if (!$item.Current.HasKeyboardFocus -or !$item.Current.IsEnabled -or $item.Current.Name -cne $Name) {
        throw "Settings focus changed before $Key"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 150
    Assert-SettingsWindow
}
function Assert-SettingsPage([int]$Index) {
    $name = $tabs[$Index]
    $shown = @($sections[$Index])
    if ($Index -eq 0) { $shown += @('Обновление данных',$workspace) }
    if ($Index -eq 1) { $shown += @('RustDesk','EnotDesk','Совместная работа') }
    if ($Index -eq 2) { $shown += @('Резервное копирование','Резервных копий пока нет в рабочей папке') }
    Assert-SettingsText $shown (@($sections | Where-Object { $_ -ne $sections[$Index] }) + @('Настройки не прочитаны:'))
    $item = Wait-SettingsNode $name
    $toggle = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$toggle) -and
        [int]$toggle.Current.ToggleState -ne 1) { throw "Tab not pressed: $name" }
}
function Open-SettingsTab([int]$Index) {
    Send-SettingsKey $tabs[$Index] Enter -SetFocus
    Assert-SettingsPage $Index
    $null = Wait-SettingsNode $tabs[$Index] -Focused
}
function Test-SettingsDisclosure([string]$Name,[string]$Body) {
    Assert-SettingsText @($Name) @($Body)
    Send-SettingsKey $Name Enter $null -SetFocus
    Assert-SettingsText @($Name,$Body)
    Send-SettingsKey $Name Space $null
    Assert-SettingsText @($Name) @($Body)
    $null = Wait-SettingsNode $Name $null -Focused
    Write-Host "PASS settings input $mode Enter revealed text, Space closed and retained focus on '$Name'"
}
function Test-SettingsOwner {
    Open-SettingsTab 0
    Assert-SettingsText @($owner) $ownerFields
    Send-SettingsKey $owner Enter -SetFocus
    Assert-SettingsText (@('Связь с общей базой на этом компьютере','Первичную настройку выполняет владелец') + $ownerFields)
    $null = Wait-SettingsNode 'Настроить владельца' $button -Disabled
    foreach ($label in $ownerFields[0..1]) {
        $field = Wait-SettingsNode $label $edit -Disabled:($mode -eq 'viewer')
        if (!$field.Current.IsPassword) { throw 'Expected a masked owner field' }
    }
    Write-Host "PASS settings input $mode owner initially hidden, masked password controls, setup disabled, no credentials entered"
    Test-SettingsDisclosure $ownerHelp 'Прямые права записи в сетевую папку'
    Send-SettingsKey $owner Space -SetFocus
    Assert-SettingsText @($owner) $ownerFields
    Send-SettingsKey $owner Enter
    Assert-SettingsText $ownerFields
    Open-SettingsTab 1
    Wait-SettingsNode $owner -Gone
    Assert-SettingsText @('Совместная работа') $ownerFields
    Open-SettingsTab 0
    Assert-SettingsText @($owner) $ownerFields
    Write-Host "PASS settings input $mode owner collapsed, reopened, hidden after changing to devices, still closed on return"
}
function Assert-SettingsCombo([string]$Expected) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $item = Wait-SettingsNode $refresh $combo -Focused
        $selection = $null
        $value = $null
        $selected = ''
        if ($item.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value)) {
            $selected = $value.Current.Value
        }
        if (!$selected -and $item.TryGetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern,[ref]$selection)) {
            $items = $selection.GetCurrentSelection()
            if ($items.Count -eq 1) { $selected = $items[0].Current.Name }
        }
        if ($selected -ceq $Expected) { return }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 3200)
    throw "Refresh interval not confirmed: expected '$Expected'"
}
function Test-SettingsIntervals {
    Open-SettingsTab 0
    Set-SettingsFocus $refresh $combo
    Assert-SettingsCombo $clockValues[2]
    $keys = @('Home','Down','Down','Down','Down','Up','Up')
    $indices = @(0,1,2,3,4,3,2)
    for ($i=0; $i -lt $keys.Count; $i++) {
        Send-SettingsKey $refresh $keys[$i] $combo
        Assert-SettingsCombo $clockValues[$indices[$i]]
    }
    Send-SettingsKey $refresh Tab $combo
    Send-SettingsKey $refreshNow BackTab
    Assert-SettingsCombo $clockValues[2]
    Assert-SettingsText @($refreshNow) @('Статус общей папки и список резервных копий обновлены.')
    Send-SettingsKey $refreshNow Enter -SetFocus
    Assert-SettingsText @('Статус общей папки и список резервных копий обновлены.') @('Обновление не завершено.')
    $null = Wait-SettingsNode $chip
    Write-Host "PASS settings input $mode refresh combo Home/Down/Up selected 0,15,30,60,300,60,30 seconds, Tab/Shift-Tab, refresh preserved mode"
}
function Get-SettingsListState {
    $control = Wait-SettingsNode $refresh $combo
    $expand = $null
    if (!$control.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand)) {
        throw 'BLOCKED no UIA expansion state for the refresh list'
    }
    return $expand.Current.ExpandCollapseState.ToString()
}
function Test-SettingsPopup {
    Open-SettingsTab 0
    Set-SettingsFocus $refresh $combo
    Assert-SettingsCombo $clockValues[2]
    if ((Get-SettingsListState) -ne 'Collapsed') { throw 'Expected a closed refresh list' }
    Send-SettingsKey $refresh Open $combo
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ((Get-SettingsListState) -ne 'Expanded') {
        if ($timer.ElapsedMilliseconds -gt 3000) { throw 'No expanded list after Alt+Down' }
        Start-Sleep -Milliseconds 80
    }
    # Keep Escape scoped to this specific expanded combo or a selected option
    # inside it. Never send input to an arbitrary popup or a different app.
    $control = Wait-SettingsNode $refresh $combo
    $active = $control
    if (!$control.Current.HasKeyboardFocus) {
        $active = $control.FindFirst($scope,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
        if (!$active -or $active.Current.Name -cnotin $clockValues) { throw 'BLOCKED unknown refresh popup focus' }
    }
    Assert-SettingsWindow
    if (!$active.Current.HasKeyboardFocus -or !$active.Current.IsEnabled) { throw 'BLOCKED refresh popup lost focus' }
    [Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 250
    Assert-SettingsCombo $clockValues[2]
    if ((Get-SettingsListState) -ne 'Collapsed') { throw 'Refresh list did not collapse on Escape' }
    Write-Host "PASS settings input $mode Alt+Down expanded refresh list, Esc collapsed, same focus and 30 s selection"
}
function Test-SettingsBackupFields {
    Open-SettingsTab 2
    $locked = $mode -eq 'viewer'
    foreach ($name in @('Сохранить общую политику','Создать резервную копию','Восстановить из файла…','Очистить старые копии')) {
        $null = Wait-SettingsNode $name $button -Disabled:$locked
    }
    $null = Wait-SettingsNode 'Автоматические резервные копии' $combo -Disabled:$locked
    $null = Wait-SettingsNode 'Защитить расписание и страховочные копии паролем' $checkbox -Disabled:$locked
    $null = Wait-SettingsNode 'Проверить файл'
    $label = 'Защитить новую ручную копию паролем'
    Set-SettingsFocus $label $checkbox
    $previousState = $null
    foreach ($state in @(0,1,0)) {
        if ($null -ne $previousState) { Send-SettingsKey $label Space $checkbox }
        $item = Wait-SettingsNode $label $checkbox -Focused
        if ([int]$item.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne $state) {
            throw 'Unexpected state for manual encryption'
        }
        $previousState = $state
    }
    Send-SettingsKey $label Tab $checkbox
    $secret = Wait-SettingsNode 'Пароль копии' $edit -Focused
    if (!$secret.Current.IsPassword) { throw 'Backup password is not masked' }
    Write-Host "PASS settings input $mode backup restrictions=$locked, Space toggled manual protection on/off, Tab reached masked field"
    Test-SettingsDisclosure $copyHelp 'Argon2id и XChaCha20-Poly1305'
}
function Test-SettingsInterface {
    Open-SettingsTab 3
    $locked = $mode -eq 'viewer'
    $null = Wait-SettingsNode 'Сворачивать навигацию до значков' $checkbox -Disabled:$locked
    $null = Wait-SettingsNode 'Предупреждать об истечении документов' $combo -Disabled:$locked
    $null = Wait-SettingsNode 'Версий на одну запись' $combo -Disabled:$locked
    if (!$locked) {
        Set-SettingsFocus 'Предупреждать об истечении документов' $combo
        $null = Wait-SettingsNode 'Предупреждать об истечении документов' $combo -Focused
    }
    Write-Host "PASS settings input $mode sidebar, expiry and history controls disabled=$locked, no edits"
}
function Test-SettingsAttachments {
    Open-SettingsTab 4
    $null = Wait-SettingsNode 'Очистить неподключённые' $button -Disabled:($mode -eq 'viewer')
    Assert-SettingsText @('Контроль вложений') @('Проверка завершена:')
    Send-SettingsKey 'Проверить' Enter -SetFocus
    Assert-SettingsText @('Проверка завершена: 1 файлов','неподключённых — 0') @('Ошибка проверки вложений:','Удалить все неподключённые вложения?')
    $null = Wait-SettingsNode $chip
    Write-Host "PASS settings input $mode read-only attachment scan, 1 stored, no orphans, no deletion"
}
function Get-SettingsBox([string]$Name) {
    $item = Wait-SettingsNode $Name
    Assert-SettingsWindow
    $client = [SettingsInput]::Frame($handle,$app.Id)
    $box = $item.Current.BoundingRectangle
    if ($box.IsEmpty -or $item.Current.IsOffscreen -or $box.Width -lt 1 -or $box.Height -lt 1 -or
        $box.Left -lt $client[0] -or $box.Top -lt $client[1] -or
        $box.Right -gt $client[0]+$client[2] -or $box.Bottom -gt $client[1]+$client[3]) {
        throw "Tab outside settings client: $Name"
    }
    $point = [Windows.Point]::new([int]($box.Left+$box.Width/2),[int]($box.Top+$box.Height/2))
    $hit = [Windows.Automation.AutomationElement]::FromPoint($point)
    for ($i=0; $i -lt 4 -and $hit -and ![Windows.Automation.Automation]::Compare($hit,$item); $i++) {
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    if (!$hit -or ![Windows.Automation.Automation]::Compare($hit,$item) -or !$item.Current.BoundingRectangle.Equals($box)) {
        throw "Unexpected or moving UIA target at tab centre: $Name"
    }
    return $box
}
function Test-SettingsBounds([string]$SizeName) {
    $frame = [SettingsInput]::Frame($handle,$app.Id)
    $boxes = @()
    foreach ($name in $tabs) {
        $box = Get-SettingsBox $name
        foreach ($other in $boxes) {
            if ($other.Left -lt $box.Right -and $other.Right -gt $box.Left -and
                $other.Top -lt $box.Bottom -and $other.Bottom -gt $box.Top) { throw "Overlapping tabs at $name" }
        }
        $boxes += $box
    }
    $rows = @($boxes | ForEach-Object { [int]$_.Top } | Sort-Object -Unique)
    $null = Wait-SettingsNode $chip
    Write-Host "PASS settings input $mode $SizeName client=$($frame[2])x$($frame[3]) dpi=$dpi five tab bounds, no overlap, 5 UIA hit tests, rows=$($rows.Count)"
}
function Set-SettingsFrame([int]$Width=0,[int]$Height=0) {
    Assert-SettingsWindow
    $pattern = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    if (!$Width) {
        if ($pattern.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Maximized) {
            $pattern.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)
        }
    } else {
        if ($pattern.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Normal) {
            $pattern.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
            Start-Sleep -Milliseconds 350
        }
        Assert-SettingsWindow
        [SettingsInput]::Size($handle,$app.Id,$Width,$Height,$work.Left,$work.Top,$work.Width,$work.Height)
    }
    Start-Sleep -Milliseconds 380
    Assert-SettingsWindow
    $frame = [SettingsInput]::Frame($handle,$app.Id)
    if (!$Width -and $pattern.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Maximized) {
        throw 'Maximized state not confirmed'
    }
    if ($Width -and ($frame[2] -ne $Width -or $frame[3] -ne $Height)) {
        throw "Client size mismatch requested $Width x $Height, got $($frame[2]) x $($frame[3])"
    }
}
function Test-SettingsSizes {
    Set-SettingsFrame
    Open-SettingsTab 3
    Test-SettingsBounds 'maximized'
    $minW = [int](800*$dpi/96)
    $minH = [int](400*$dpi/96)
    $pattern = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    Assert-SettingsWindow
    $pattern.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
    Start-Sleep -Milliseconds 420
    $normal = [SettingsInput]::Frame($handle,$app.Id)
    $maxW = [int]($work.Width-$normal[4]+$normal[2])
    $maxH = [int]($work.Height-$normal[5]+$normal[3])
    $half = [Math]::Max($minW,[int]($work.Width/2-$normal[4]+$normal[2]))
    if ($maxW -lt $minW -or $maxH -lt $minH) { throw 'BLOCKED display cannot fit the minimum installed client' }
    $profiles = [ordered]@{
        normal=@([Math]::Min([int](1024*$dpi/96),$maxW),[Math]::Min([int](640*$dpi/96),$maxH))
        halfClamped=@($half,$maxH)
        narrow=@($minW,$maxH)
        minimum=@($minW,$minH)
        widthPlusOne=@([Math]::Min($minW+1,$maxW),$minH)
        heightPlusOne=@([Math]::Min($minW+1,$maxW),[Math]::Min($minH+1,$maxH))
        wideLow=@($maxW,$minH)
    }
    $seen = @{}
    foreach ($profileName in $profiles.Keys) {
        $size = $profiles[$profileName]
        $id = $size -join 'x'
        if ($seen[$id]) { Write-Host "Settings input $profileName same physical size as $($seen[$id]) $id"; continue }
        $seen[$id] = $profileName
        Test-SettingsPart "bounds $profileName" {
            Set-SettingsFrame $size[0] $size[1]
            Assert-SettingsPage 3
            Test-SettingsBounds $profileName
            if ($id -eq "$($minW)x$minH") {
                foreach ($i in @(0,1,2,3,4)) {
                    Open-SettingsTab $i
                    Test-SettingsBounds "minimum tab $($tabs[$i])"
                }
                Open-SettingsTab 3
            }
        }
    }
    Set-SettingsFrame
    Assert-SettingsPage 3
    Test-SettingsBounds 'restored'
}
function Get-SettingsSample {
    $box = Get-SettingsBox $tabs[1]
    return [SettingsInput]::Sample($handle,$app.Id,[int]$box.Left,[int]$box.Top,[int]$box.Width,[int]$box.Height,[int](6*$dpi/96))
}
function Move-SettingsPointer([int]$Index) {
    $box = Get-SettingsBox $tabs[$Index]
    $null = Wait-SettingsNode $tabs[0] -Focused
    if (!(Get-SettingsBox $tabs[$Index]).Equals($box)) { throw 'Moved pointer target' }
    Assert-SettingsWindow
    [SettingsInput]::Move($handle,$app.Id,[int]($box.Left+$box.Width/2),[int]($box.Top+$box.Height/2))
    Start-Sleep -Milliseconds 240
}
function Test-SettingsMouse {
    Open-SettingsTab 0
    Move-SettingsPointer 0
    $before = Get-SettingsSample
    Move-SettingsPointer 1
    $hover = Get-SettingsSample
    $name = $tabs[1]
    $item = Wait-SettingsNode $name
    $hasHelp = $item.Current.HelpText -ceq 'RustDesk, EnotDesk и совместная работа'
    Move-SettingsPointer 0
    $after = Get-SettingsSample
    if ($hover[1]-$before[1] -lt 100 -or [Math]::Abs($before[1]-$after[1]) -gt 12) {
        throw "No reversible hover on devices tab ($($before[1]) / $($hover[1]) / $($after[1]))"
    }
    Write-Host "PASS settings input $mode devices hover restored, colour samples $($before[1])/$($hover[1])/$($after[1])"
    if ($hasHelp) { Write-Host "PASS settings input $mode devices title exposed through UIA HelpText" }
    else { Write-Warning "BLOCKED settings input $mode devices title not exposed through UIA HelpText" }
    $box = Get-SettingsBox $tabs[0]
    $null = Wait-SettingsNode $tabs[0] -Focused
    if (!(Get-SettingsBox $tabs[0]).Equals($box)) { throw 'Moved double-click target' }
    Assert-SettingsWindow
    [SettingsInput]::Click($handle,$app.Id,[int]($box.Left+$box.Width/2),[int]($box.Top+$box.Height/2),$true)
    Start-Sleep -Milliseconds 220
    Assert-SettingsPage 0
    $null = Wait-SettingsNode $tabs[0] -Focused
    $null = Wait-SettingsNode $refresh $combo
    Write-Host "PASS settings input $mode physical double-click on active workspace left one refresh field and same active tab"
}
function Test-SettingsTabFocus {
    Open-SettingsTab 0
    Move-SettingsPointer 0
    $before = Get-SettingsSample
    Send-SettingsKey $tabs[0] Tab
    $null = Wait-SettingsNode $tabs[1] -Focused
    $focus = Get-SettingsSample
    Send-SettingsKey $tabs[1] BackTab
    $null = Wait-SettingsNode $tabs[0] -Focused
    $after = Get-SettingsSample
    if ($focus[0]-$before[0] -lt 60 -or [Math]::Abs($after[0]-$before[0]) -gt 8) {
        throw "No reversible focus outline on devices ($($before[0])/$($focus[0])/$($after[0]))"
    }
    Write-Host "PASS settings input $mode Tab/Shift-Tab workspace-devices-workspace, blue focus band pixels $($before[0])/$($focus[0])/$($after[0])"
    foreach ($i in @(0,1,2,3)) {
        Send-SettingsKey $tabs[$i] Tab
        $null = Wait-SettingsNode $tabs[$i+1] -Focused
    }
    foreach ($i in @(4,3,2,1)) {
        Send-SettingsKey $tabs[$i] BackTab
        $null = Wait-SettingsNode $tabs[$i-1] -Focused
    }
    Assert-SettingsPage 0
    Write-Host "PASS settings input $mode five tab buttons traversed both ways, selection unchanged"
}
function Test-SettingsPart([string]$Part,[scriptblock]$Run) {
    try { & $Run }
    catch {
        # A failed observation is never promoted to success. Remaining checks
        # can continue only if this exact window still owns the foreground.
        $message = "settings input $mode $Part at line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
        $failures.Add($message)
        Write-Warning $message
        Assert-SettingsWindow
    }
}
function Test-SettingsRole([string]$Mode) {
    $chip = if ($mode -eq 'editor') { $editor } else { $viewer }
    $roleAction = if ($mode -eq 'editor') { $release } else { $acquire }
    $next = if ($mode -eq 'editor') { $viewer } else { $editor }
    $null = Wait-SettingsNode $chip
    Set-SettingsFrame
    Send-SettingsKey 'Настройки' Enter -SetFocus
    Assert-SettingsPage 0
    $null = Wait-SettingsNode $roleAction
    Write-Host "PASS settings input $mode isolated path and access confirmed"
    Test-SettingsPart 'pointer' { Test-SettingsMouse }
    Test-SettingsPart 'tab focus' { Test-SettingsTabFocus }
    foreach ($i in @(0,1,2,3,4)) {
        Test-SettingsPart "page $i" {
            Open-SettingsTab $i
            Write-Host "PASS settings input $mode Enter switched to $($tabs[$i]), only expected section present"
        }
    }
    Test-SettingsPart 'owner' { Test-SettingsOwner }
    Test-SettingsPart 'folder help' {
        Open-SettingsTab 0
        Test-SettingsDisclosure $netHelp 'SMB/NFS-хранилище должно поддерживать межмашинные блокировки'
    }
    Test-SettingsPart 'intervals' { Test-SettingsIntervals }
    Test-SettingsPart 'backup fields' { Test-SettingsBackupFields }
    Test-SettingsPart 'interface' { Test-SettingsInterface }
    Test-SettingsPart 'attachments' { Test-SettingsAttachments }
    Test-SettingsPart 'sizes' { Test-SettingsSizes }
    Set-SettingsFrame
    Test-SettingsPart 'popup' { Test-SettingsPopup }
    Open-SettingsTab 0
    $null = Wait-SettingsNode $chip
    Assert-SettingsText @($workspace,$roleAction)
    Send-SettingsKey $roleAction Enter -SetFocus
    $null = Wait-SettingsNode $next
    Wait-SettingsNode $chip -Gone
    Write-Host "PASS settings input $mode explicit Enter on '$roleAction', new role confirmed"
    Send-SettingsKey 'О программе' Enter -SetFocus
    $null = Wait-SettingsNode $buildHelp $null
}
function Test-InstalledSettings {
    $null = Wait-SettingsNode $editor
    Send-SettingsKey 'О программе' Enter -SetFocus
    Send-SettingsKey $buildHelp Enter $null -SetFocus
    $field = Wait-SettingsNode 'Информация о сборке' $edit
    $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current
    $lines = $value.Value -split '\r?\n'
    if (!$value.IsReadOnly -or "Сборка: $version" -cnotin $lines -or
        "Ревизия: $revision" -cnotin $lines -or 'Вариант: установочный Windows' -cnotin $lines) {
        throw 'Unexpected installed settings version or revision'
    }
    $screen = [Windows.Forms.Screen]::FromHandle($handle)
    $work = $screen.WorkingArea
    $dpi = [SettingsInput]::GetDpiForWindow($handle)
    if (!$dpi) { throw 'Cannot measure Windows DPI' }
    $scale = [int]($dpi*100/96)
    Write-Host "PASS settings input installed $version $revision OS=$([Environment]::OSVersion.Version) screen=$($screen.Bounds.Width)x$($screen.Bounds.Height) work=$($work.Width)x$($work.Height) dpi=$dpi scale=$scale%"
    Test-SettingsRole editor
    Test-SettingsRole viewer
}
$old = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN','TEMP','TMP')) {
    $old[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$oldDpi = [SettingsInput]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($oldDpi -eq [IntPtr]::Zero) { throw 'Cannot establish physical pixel coordinates' }
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-SettingsData prepare
    $env:TEMP = $env:TMP = Join-Path $root 'Temp'
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $binary -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited -or $timer.Elapsed.TotalSeconds -gt 60) { throw 'Settings test startup failed' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero)
        $handle = $app.MainWindowHandle
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Assert-SettingsWindow
        Test-InstalledSettings
    } finally {
        try {
            $app.Refresh()
            if ($app.HasExited -or $app.Path -ne $binary -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000)) {
                throw 'Settings test application did not close normally'
            }
        } finally { $app.Dispose() }
        Test-SettingsData verify
    }
} finally {
    $null = [SettingsInput]::SetThreadDpiAwarenessContext($oldDpi)
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key],'Process') }
}
if ($failures.Count) { throw ($failures -join ' | ') }
Write-Host "Completed settings input editor and viewer $revision. See individual PASS and BLOCKED observations."
