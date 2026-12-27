# Windows PowerShell 5.1, standalone after installed_update. The original
# upgrade fixture is read-only. All writes stay in StatusCheck on the runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Only run in a disposable GitHub-hosted Windows job under Windows PowerShell STA'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData'
$proof = Join-Path $source 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'StatusCheck'
$workspace = Join-Path $testRoot 'ProductData'
$browser = Join-Path $testRoot 'BrowserProfile'
$packages = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TEMP 'candidate') -File -Filter 'SBK-Tools-Fast-Setup-*-x64.exe')
if ($packages.Count -ne 1 -or !($packages[0].Name -match '^SBK-Tools-Fast-Setup-(\d+\.\d+\.\d+-test\.\d+)-x64\.exe$')) {
    throw 'Expected an installed candidate and a single test installer'
}
$version = $Matches[1]
if ((Test-Path -LiteralPath $testRoot) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    [IO.File]::ReadAllText($proof) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Expected the closed installed application, upgrade fixture and unused StatusCheck path'
}
# No lock, session or browser state is inherited. Normalize the legacy test
# document path only in the copy so the native attachment checker can see it.
$checkData = @'
import hashlib, json, os, sqlite3, sys
from contextlib import closing
from datetime import datetime, timezone, date
from pathlib import Path

action = sys.argv[1]
base = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'qa-upgrade'
source = base / 'ProductData'
case = base / 'StatusCheck'
target = case / 'ProductData'
assert source.resolve(strict=True) == source and target.resolve() == target
assert Path(os.environ['SBK_TOOLS_WORKSPACE']).resolve() == target
assert Path(os.environ['WEBVIEW2_USER_DATA_FOLDER']).resolve() == case / 'BrowserProfile'
modules = ['settings','staff','contract-experience','procurement','scanner','calculator','tender-calendar','commercial-proposals']
key = 'quality-decisions-v1'
staff_id = '00000000-0000-4000-8000-000000000075'
relative = 'attachments/staff/' + staff_id + '/qa-proof.txt'
attached = target / relative
original = source / 'staff/attachments/qa-proof.txt'
assert original.resolve(strict=True) == original and attached.resolve() == attached
proof = original.read_bytes()
sha = lambda data: hashlib.sha256(data).hexdigest()
encode = lambda data: json.dumps(data,ensure_ascii=False,separators=(',',':'))
issue = encode(['staff',staff_id,'disclosure',''])
baseline = case / 'baseline.json'
def connect(path,write=False):
    assert path.resolve(strict=True) == path
    if write:
        assert path in (target/'settings/data.sqlite3',target/'staff/data.sqlite3')
    return closing(sqlite3.connect(path.as_uri()+('?mode=rw' if write else '?mode=ro'),uri=True,timeout=6))

def inventory():
    files = {'proof': sha(proof)}
    rows = {}
    for module in modules:
        path = source / module / 'data.sqlite3'
        assert path.resolve(strict=True) == path
        files[module] = sha(path.read_bytes())
        with connect(target / module / 'data.sqlite3') as db:
            assert db.execute('pragma user_version').fetchone() == (3,)
            assert db.execute('pragma integrity_check').fetchall() == [('ok',)]
            for table in ('records','history','drafts'):
                query = 'select * from ' + table
                exclude = module == 'settings' and table == 'drafts'
                if exclude: query += ' where key != ?'
                data = db.execute(query+' order by rowid',(key,) if exclude else ()).fetchall()
                rows[module+'/'+table] = sha(repr(data).encode())
    return {'original':files,'copy':rows}

if action == 'prepare':
    assert not case.exists()
    case.mkdir()
    (case / 'BrowserProfile').mkdir()
    for module in modules:
        folder = target / module
        folder.mkdir(parents=True)
        with connect(source/module/'data.sqlite3') as src, closing(sqlite3.connect(folder/'data.sqlite3')) as dst:
            src.backup(dst)
    with connect(target/'staff/data.sqlite3',True) as db:
        raw = db.execute('select payload from records where id=? and archived=0',(staff_id,)).fetchone()[0]
        card = json.loads(raw)
        assert card['grade'] == sys.argv[2] and card['disclosureAllowed'] is False
        assert len(card['documents']) == 1
        doc = card['documents'][0]
        assert doc['relativePath'] == 'staff/attachments/qa-proof.txt'
        assert doc['sha256'] == sha(proof) and doc['sizeBytes'] == len(proof)
        doc['relativePath'] = relative
        db.execute('update records set payload=? where id=?',(encode(card),staff_id))
        db.commit()
    attached.parent.mkdir(parents=True)
    assert not attached.exists()
    baseline.write_text(encode(inventory()),encoding='utf-8')
else:
    assert inventory() == json.loads(baseline.read_text(encoding='utf-8')), 'Card, history, unrelated draft or source changed'

with connect(target/'staff/data.sqlite3') as db:
    stamp = db.execute('select updated_at from records where id=?',(staff_id,)).fetchone()[0]
version = encode([stamp,[]])
other = {issue:dict(kind='rejected',reason='QA-OTHER-189',at='2025-01-02',version=version)}
if action == 'attach':
    with attached.open('xb') as f: f.write(proof)
if action != 'prepare': assert attached.read_bytes() == proof
if action == 'concurrent':
    # Simulate another version only in this test copy while the form is open.
    # An unexpected existing decision aborts the insert, never replace it.
    with connect(target/'settings/data.sqlite3',True) as db:
        db.execute('insert into drafts(key,payload,updated_at) values(?,?,?)',
                   (key,encode(other),datetime.now(timezone.utc).isoformat()))
        db.commit()
with connect(target/'settings/data.sqlite3') as db:
    result = db.execute('select payload,updated_at from drafts where key=?',(key,)).fetchone()
    marker = db.execute('select payload from drafts where key=?',('qa-upgrade-marker',)).fetchone()
    assert json.loads(marker[0]) == {'size':125}
    if action in ('prepare','attach'):
        assert result is None
    elif action in ('concurrent','blocked'):
        assert json.loads(result[0]) == other
    else:
        saved = json.loads(result[0])
        assert set(saved) == {issue} and saved[issue]['kind'] == 'confirmed'
        assert saved[issue]['version'] == version and 'reason' not in saved[issue]
        date.fromisoformat(saved[issue]['at'])
        receipt = case/'confirmed.sha256'
        if action == 'saved': receipt.write_text(sha(repr(result).encode()),encoding='ascii')
        assert receipt.read_text(encoding='ascii') == sha(repr(result).encode())
print('PASS status SQLite',action,'8 original hashes and integrity checks, unchanged records, histories, unrelated drafts and proof')
'@
function Test-StatusData([ValidateSet('prepare','attach','concurrent','blocked','saved','restart','viewer')][string]$Action) {
    & python -I -c $checkData $Action 'Контроль 2' | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Status fixture mismatch at $Action" }
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbkStatusWindow {
    [StructLayout(LayoutKind.Sequential)] struct CursorInfo {
        public int size, flags; public IntPtr cursor; public int x,y;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint level);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr h, IntPtr id);
    public static bool Hover(IntPtr window,int x,int y) {
        long point=((long)y << 32) | (uint)x;
        return GetForegroundWindow()==window && GetAncestor(WindowFromPoint(point),2)==window && SetCursorPos(x,y);
    }
    public static bool Hand(int x,int y) {
        var info = new CursorInfo();
        info.size=Marshal.SizeOf(info);
        return GetCursorInfo(ref info) && info.x==x && info.y==y && info.cursor!=IntPtr.Zero &&
            info.cursor==LoadCursor(IntPtr.Zero,(IntPtr)32649);
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$combo = [Windows.Automation.ControlType]::ComboBox
$editor = 'Режим редактора. Открыть настройки доступа'
$viewer = 'Режим просмотра. Открыть настройки доступа'
$failures = [Collections.Generic.List[string]]::new()
function Assert-StatusWindow {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $program -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $browser) { throw 'Lost isolated status window or profile' }
}
function Wait-StatusItem([string]$Label,$Kind=$null,$Enabled=$null,[switch]$Gone,[switch]$Focusable) {
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    if ($Focusable) {
        $condition = [Windows.Automation.AndCondition]::new($condition,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty,$true))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            Assert-StatusWindow
            $item = $window.FindFirst($scope,$condition)
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 10000)
    throw "Status UIA mismatch: $Label (absent=$Gone enabled=$Enabled)"
}
function Invoke-StatusAction([string]$Label,$Kind=$button) {
    if ($Label -notin @('Настройки','Центр состояния','О программе','Перейти в режим просмотра',
        'Проверить данные','Обновить проверку','Сбросить фильтры','Принять решение','Сохранить решение',
        'Применить ввод к свежей версии')) { throw 'Unexpected status action' }
    $node = Wait-StatusItem $Label $Kind $true
    $pattern = $null
    Assert-StatusWindow
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    else { throw "Status UIA missing action $Label" }
}
function Read-StatusText {
    Assert-StatusWindow
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $cache = $request.Activate()
    try { $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) }
    finally { $cache.Dispose() }
    return (($nodes | ForEach-Object { $_.Cached.Name }) -join '') -replace '\s+',''
}
function Assert-StatusText([string[]]$Present,[string[]]$Absent=@()) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $text = Read-StatusText
            $miss = @($Present | Where-Object { !$text.Contains(($_ -replace '\s+','')) })
            $extra = @($Absent | Where-Object { $text.Contains(($_ -replace '\s+','')) })
            if (!$miss.Count -and !$extra.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 130
    } while ($timer.ElapsedMilliseconds -lt 9000)
    throw "Status text mismatch: missing $miss unexpected $extra"
}
function Send-StatusKey([string]$Label,[ValidateSet('Enter','Space','Tab','BackTab','End','Down','Up')][string]$Key,
        $Kind=$null,[switch]$AlreadyFocused) {
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; End='{END}'; Down='{DOWN}'; Up='{UP}' }
    $item = Wait-StatusItem $Label $Kind $true -Focusable
    if (!$item.Current.IsKeyboardFocusable) { throw "Not keyboard focusable: $Label" }
    if (!$AlreadyFocused) {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $item.SetFocus()
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        Start-Sleep -Milliseconds 90
        Assert-StatusWindow
        if ($item.Current.HasKeyboardFocus -and $item.Current.IsEnabled -and [SbkStatusWindow]::GetForegroundWindow() -eq $handle) {
            $stable++
        } else { $stable = 0 }
    } while ($stable -lt 3 -and $timer.ElapsedMilliseconds -lt 4000)
    if ($stable -lt 3) { throw "BLOCKED $Key without stable focus on $Label" }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 240
}
function Test-StatusHover([string]$Label) {
    $item = Wait-StatusItem $Label -Focusable
    $scroll = $null
    if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 200
    }
    $box = $item.Current.BoundingRectangle
    if ($box.IsEmpty -or $item.Current.IsOffscreen) { throw "BLOCKED hover on invisible label $Label" }
    $x = [int]($box.Left + $box.Width / 2)
    $y = [int]($box.Top + $box.Height / 2)
    Assert-StatusWindow
    if (![SbkStatusWindow]::Hover($handle,$x,$y)) {
        throw "BLOCKED hover outside test window $Label"
    }
    Start-Sleep -Milliseconds 300
    Assert-StatusWindow
    if (![SbkStatusWindow]::Hand($x,$y)) { throw "No hand cursor over $Label" }
}
function Test-StatusDetails([string]$Mode) {
    $details = [ordered]@{
        'Путь и проверка доступа'='Ответ папки:'
        'Сведения о сеансе'='Сеанс с '
        'Файл, состав и ограничения проверки'='В архив не входят внешние файлы'
        'Попытки и сроки хранения'='В рабочей папке хранится до'
        'О журнале операций'='Журнал находится только в памяти этого экземпляра'
    }
    Send-StatusKey 'Путь и проверка доступа' Tab
    Send-StatusKey 'Сведения о сеансе' BackTab -AlreadyFocused
    $first = $true
    foreach ($label in $details.Keys) {
        $statement = $details[$label]
        $noOwner = $Mode -eq 'viewer' -and $label -eq 'Сведения о сеансе'
        $collapsed = 'СведенияосеансеРезервнаякопия'
        if ($noOwner) { Assert-StatusText @($collapsed) }
        else { Assert-StatusText @($label) @($statement) }
        Send-StatusKey $label Enter -AlreadyFocused:$first
        $first = $false
        if ($noOwner) { Assert-StatusText @($label) @($collapsed) }
        else { Assert-StatusText @($statement) }
        if ($label -eq 'Путь и проверка доступа') { Assert-StatusText @($workspace,'Чтение проверяется без записи') }
        Send-StatusKey $label Space -AlreadyFocused
        if ($noOwner) { Assert-StatusText @($collapsed) }
        else { Assert-StatusText @($label) @($statement) }
        Write-Host "PASS status $Mode Enter, Space, stable focus, expanded and collapsed: $label"
        try {
            Test-StatusHover $label
            Write-Host "PASS status $Mode hover hand cursor: $label"
        } catch {
            $failures.Add($_.Exception.Message)
            Write-Warning $_.Exception.Message
        }
    }
    Write-Host "PASS status $Mode Tab and Shift+Tab between first and second disclosures"
}
function Open-StatusPage([string]$Mode) {
    $chip = if ($Mode -eq 'viewer') { $viewer } else { $editor }
    $null = Wait-StatusItem $chip $button
    Invoke-StatusAction 'Центр состояния'
    $null = Wait-StatusItem 'Открыть справку: Центр состояния'
    Assert-StatusText @('Доступна для чтения','Попытки и сроки хранения','Копий не найдено')
    if ($Mode -ne 'restart') {
        try { Test-StatusDetails $Mode }
        catch {
            $failures.Add($_.Exception.Message)
            Write-Warning $_.Exception.Message
        }
    }
    $null = Wait-StatusItem $chip $button
    Invoke-StatusAction 'Проверить данные'
    $null = Wait-StatusItem 'Обновить проверку' $button $true
    Assert-StatusText @('карточек 4','Путей к файлам','1. Проверены наличие и размер.')
    $summary = [regex]::Match((Read-StatusText),'требуютрешения(\d+)из(\d+)')
    if (!$summary.Success) { throw 'Missing status totals' }
    $total = [int]$summary.Groups[2].Value
    $pending = [int]$summary.Groups[1].Value
    $expectedPending = if ($Mode -eq 'editor') { $total } else { $total-1 }
    if ($total -lt 3 -or $pending -ne $expectedPending) {
        throw "Unexpected initial status $Mode pending=$pending total=$total"
    }
    Write-Host "PASS status $Mode 4 cards, 1 attachment, pending=$pending total=$total"
    return $total
}
function Select-StatusStaff {
    Send-StatusKey 'Раздел' Down $combo
    Send-StatusKey 'Раздел' Down $combo -AlreadyFocused
}
function Test-StatusConflict {
    $count = Open-StatusPage 'editor'
    $after = $count-1
    Select-StatusStaff
    Send-StatusKey 'Важность' Down $combo
    Assert-StatusText @("Найдено 1 из $count",'Кадры · Вложение','Файл отсутствует или недоступен','Контрольный документ')
    Test-StatusData attach
    Invoke-StatusAction 'Обновить проверку'
    Assert-StatusText @("Найдено 0 из $after",'Замечаний с такими фильтрами нет') @('Кадры · Вложение')
    $null = Wait-StatusItem 'Обновить проверку' $button $true
    Invoke-StatusAction 'Сбросить фильтры'
    Assert-StatusText @("Найдено $after из $after")
    Write-Host "PASS status editor missing proof, staff and severity filters, attachment, new scan $count -> $after, empty selection and reset"
    Select-StatusStaff
    Send-StatusKey 'Важность' End $combo
    Send-StatusKey 'Важность' Up $combo -AlreadyFocused
    Assert-StatusText @("Найдено 2 из $after",'Кадры · Раскрытие','Нет разрешения на передачу данных.','Кадры · Сертификат')
    Invoke-StatusAction 'Принять решение'
    Assert-StatusText @('Учебная карточка обновления · Раскрытие')
    $null = Wait-StatusItem 'Сохранить решение' $button $true
    $null = Wait-StatusItem $editor $button
    Assert-StatusWindow
    Test-StatusData concurrent
    Invoke-StatusAction 'Сохранить решение'
    Assert-StatusText @('Решение не записано. Ваш ввод сохранён ниже.','Текущее решение · Отклонено · QA-OTHER-189')
    $null = Wait-StatusItem 'Сохранить решение' $button $false
    Test-StatusData blocked
    Write-Host 'PASS status conflict retained previous decision, save disabled, open form preserved'
    Invoke-StatusAction 'Применить ввод к свежей версии'
    Invoke-StatusAction 'Сохранить решение'
    Assert-StatusText @('Решение сохранено для проверенной версии.','Подтверждено ·') @('QA-OTHER-189')
    $null = Wait-StatusItem 'Изменить решение' $button $true
    Test-StatusData saved
    Write-Host 'PASS status explicit rebase, confirmed disclosure only'
    return $after
}
function Test-StatusReadback([string]$Mode,[int]$Expected) {
    $found = Open-StatusPage $Mode
    if ($found -ne $Expected) { throw "Status findings changed in $Mode, $found instead of $Expected" }
    Send-StatusKey 'Решения' Down $combo
    Assert-StatusText @("Найдено 1 из $Expected",'Кадры · Раскрытие','Подтверждено ·','Учебная карточка обновления') @('QA-OTHER-189','Кадры · Вложение','Кадры · Сертификат')
    $null = Wait-StatusItem 'Открыть карточку' $button $true
    if ($Mode -eq 'viewer') {
        Assert-StatusText @('Режим просмотра. Для сохранения решения нужен редактор.')
        foreach ($label in @('Принять решение','Изменить решение','Сохранить решение','Применить ввод к свежей версии')) {
            Wait-StatusItem $label $button -Gone
        }
    } else {
        $null = Wait-StatusItem 'Изменить решение' $button $true
    }
    Test-StatusData $Mode
    Write-Host "PASS status $Mode confirmed decision filter, exactly one disclosure, expected rights"
}
function Start-StatusSession([switch]$Restart) {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $app = Start-Process -FilePath $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited -or $timer.Elapsed.TotalSeconds -gt 60) { throw 'Isolated status candidate failed to start' }
            Start-Sleep -Milliseconds 160
            $app.Refresh()
        } while (!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero)
        $handle = $app.MainWindowHandle
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $null = Wait-StatusItem $editor $button
        Invoke-StatusAction 'О программе'
        Send-StatusKey 'Техническая справка о сборке' Enter
        $field = Wait-StatusItem 'Информация о сборке' ([Windows.Automation.ControlType]::Edit)
        $value = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current
        $lines = $value.Value -split '\r?\n'
        if (!$value.IsReadOnly -or "Сборка: $version" -cnotin $lines -or "Ревизия: $env:CANDIDATE_COMMIT" -cnotin $lines) {
            throw 'Unexpected status candidate version or revision'
        }
        Invoke-StatusAction 'Настройки'
        Assert-StatusText @('Общая рабочая папка',$workspace)
        Write-Host "PASS status isolated profile, installed $version $env:CANDIDATE_COMMIT restart=$Restart"
        if ($Restart) {
            Test-StatusReadback 'restart' $remaining
            Invoke-StatusAction 'Настройки'
            Invoke-StatusAction 'Перейти в режим просмотра'
            $null = Wait-StatusItem 'Войти в режим редактирования'
            Test-StatusReadback 'viewer' $remaining
        } else {
            return (Test-StatusConflict)
        }
    } finally {
        try {
            if ($app.HasExited -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000)) {
                throw 'Status test window failed to close normally'
            }
        } finally { $app.Dispose() }
    }
}
function Get-StatusSourceHashes {
    $files = @(Get-ChildItem -LiteralPath $source -Directory | ForEach-Object {
        Get-ChildItem -LiteralPath $_.FullName -Filter data.sqlite3 -File
    } | Sort-Object FullName)
    if ($files.Count -ne 8) { throw 'Expected exactly 8 source databases' }
    $paths = @($files.FullName) + @($proof)
    return ((Get-FileHash -LiteralPath $paths -Algorithm SHA256).Hash -join ',')
}
$hashes = Get-StatusSourceHashes
$savedEnv = @{}
foreach ($name in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $browser
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-StatusData prepare
    [int]$remaining = Start-StatusSession
    Start-StatusSession -Restart
    Test-StatusData viewer
    if ($failures.Count) { throw ('Status details failures: ' + ($failures -join ', ')) }
} finally {
    foreach ($name in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($name,$savedEnv[$name],'Process') }
    if ((Get-StatusSourceHashes) -cne $hashes) { throw 'Original upgrade fixture changed' }
    Write-Host 'PASS status original 8 SQLite files and synthetic proof unchanged'
}
