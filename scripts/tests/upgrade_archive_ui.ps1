# Windows PowerShell 5.1. Run after upgrade_probe.ps1 has closed the installed candidate.
# Only the disposable ArchiveCheck directory is used for the simulated conflict and permanent delete.
param([ValidateSet('Original','Update')][string]$Measure)
$revision = if ($Measure -eq 'Original') { 'def16fda08e106cb408a303143c24073f9540c98' } else { $env:CANDIDATE_COMMIT }
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') {
    throw 'Only run against a packaged candidate in a GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$copy = Join-Path $base "ArchiveCheck$Measure"
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$tool = Join-Path $copy 'archive_fixture.py'
if ((Test-Path -LiteralPath $copy) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
    throw 'A fresh archive test directory and idle installed candidate are required'
}
$fixture = @'
from contextlib import closing
from pathlib import Path
import hashlib, json, os, sqlite3, sys

base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
measure = sys.argv[2] if len(sys.argv) > 2 else ""
assert measure in ("Original", "Update", "")
home = base / ("ArchiveCheck" + measure)
root = home / "ProductData"
source = base / "ProductData/staff/data.sqlite3"
database = root / "staff/data.sqlite3"
proof = Path("staff/attachments/qa-proof.txt")
marker = "Свидетельство № 001. Учебный набор".encode()
shared = "attachments/staff/qa-archive-2/shared.txt"
private = "attachments/staff/qa-archive-4/private.txt"
other = "attachments/staff/qa-archive-4/other.txt"
files = {shared: b"shared\x00archive", private: b"single", other: b"unrelated"}
phase = sys.argv[1]
if (not __debug__ or Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != root
        or Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != home / "BrowserProfile"
        or phase not in ("prepare", "change", "rollback", "deleted", "check")
        or any(p.resolve() != p for p in (source, base / "ProductData" / proof, database,
                                           root / proof, *(root / f for f in files)))):
    raise RuntimeError("Unexpected archive fixture")
assert (base / "ProductData" / proof).read_bytes() == marker

def read_rows(db):
    return {key: (title, json.loads(data), flag) for key, title, data, flag in
            db.execute("SELECT id,title,payload,archived FROM records")}

with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src:
    original = read_rows(src)
    assert list(original) == ["00000000-0000-4000-8000-000000000075"]
    title, person, flag = next(iter(original.values()))
    assert not flag and title == person["fullName"] == "Учебная карточка обновления"
    assert person["documents"][0]["sha256"] == hashlib.sha256(marker).hexdigest()
    before = src.execute("SELECT * FROM history ORDER BY id").fetchall()
    if phase == "prepare":
        database.parent.mkdir(parents=True, exist_ok=False)
        (root / proof).parent.mkdir()
        (root / proof).write_bytes(marker)
        for f, data in files.items():
            (root / f).parent.mkdir(parents=True, exist_ok=True)
            (root / f).write_bytes(data)
        with closing(sqlite3.connect(database)) as dst:
            src.backup(dst)

def key(n):
    return f"qa-archive-{n}"

def record(n, changed=False):
    title = f"Архив QA {n}" + (" изменён" if n == 4 and changed else "")
    filename = {2: shared, 3: shared, 4: private}.get(n)
    docs = []
    if filename:
        docs.append(dict(person["documents"][0], id=f"doc-{n}", relativePath=filename,
                         fileName=Path(filename).name, sizeBytes=len(files[filename]),
                         sha256=hashlib.sha256(files[filename]).hexdigest()))
    return title, dict(person, fullName=title, documents=docs)

mode = "rw" if phase in ("prepare", "change") else "ro"
with closing(sqlite3.connect(database.as_uri() + "?mode=" + mode, uri=True)) as db:
    if measure:
        assert phase in ("prepare", "check")
        from datetime import datetime, timedelta, timezone
        expected = original.copy()
        for i in range(1, 1002):
            name = f"Большой архив {i:04d}"
            expected[key(i)] = (name, dict(person, fullName=name, grade="QA", documents=[]), 1)
        if phase == "prepare":
            with db:
                for i in range(1, 1002):
                    name, payload, _ = expected[key(i)]
                    stamp = (datetime(2026, 1, 1, tzinfo=timezone.utc) - timedelta(seconds=i)).isoformat()
                    db.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES(?,?,?,1,?,?)",
                               (key(i), name, json.dumps(payload, ensure_ascii=False), stamp, stamp))
        assert read_rows(db) == expected
        assert db.execute("SELECT * FROM history ORDER BY id").fetchall() == before
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert (root / proof).read_bytes() == marker
        print(f"PASS archive benchmark {measure} {phase}: 1001 archived, single active record and history unchanged")
        sys.exit(0)
    if phase == "prepare":
        with db:
            for n in range(1, 6):
                title, data = record(n)
                stamp = f"2026-01-0{6-n}T12:00:00Z"
                db.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES(?,?,?,1,?,?)",
                           (key(n), title, json.dumps(data, ensure_ascii=False), stamp, stamp))
                db.execute("INSERT INTO history(record_id,action,created_at) VALUES(?,'archived',?)", (key(n), stamp))
    if phase == "change":
        title, data = record(4, True)
        with db:
            assert db.execute("UPDATE records SET title=?,payload=?,updated_at=? WHERE id=? AND archived=1 AND updated_at=?",
                              (title, json.dumps(data, ensure_ascii=False), "2026-01-10T12:00:00Z",
                               key(4), "2026-01-02T12:00:00Z")).rowcount == 1
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert db.execute("SELECT * FROM history WHERE record_id=? ORDER BY id", (next(iter(original)),)).fetchall() == before
    expected = original.copy()
    for n in range(1, 6):
        actions = ["archived"]
        if phase != "prepare" and n % 2:
            actions.append("restored")
        if phase == "deleted" and not n % 2:
            actions.clear()
        else:
            expected[key(n)] = (*record(n, phase != "prepare"), int(len(actions) == 1))
        assert [x for x, in db.execute("SELECT action FROM history WHERE record_id=? ORDER BY id", (key(n),))] == actions
    assert read_rows(db) == expected
assert (root / proof).read_bytes() == marker
for f, data in files.items():
    if phase == "deleted" and f == private:
        assert not (root / f).exists()
    else:
        assert (root / f).read_bytes() == data
print(f"PASS archive {phase}: {len(expected)} exact records, history, attachment bytes and SQLite integrity")
'@

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$check = [Windows.Automation.ControlType]::CheckBox
$remove = 'Закрыть окно «Удалить выбранные записи навсегда?»'
$restore = 'Закрыть окно «Восстановить выбранные записи?»'

function Get-ArchiveOriginalHashes {
    $source = Join-Path $base 'ProductData'
    $paths = @(Get-ChildItem -Path "$source\*\data.sqlite3" -File | Sort-Object FullName | ForEach-Object { $_.FullName })
    if (!$paths.Count) { throw 'Missing original database' }
    $paths += Join-Path $source 'staff\attachments\qa-proof.txt'
    return (($paths | ForEach-Object { (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash }) -join ',')
}
function Invoke-ArchiveFixture([string]$Phase) {
    if ($Measure) { python -I -X utf8 $tool $Phase $Measure }
    else { python -I -X utf8 $tool $Phase }
    if ($LASTEXITCODE -ne 0) { throw "Archive database check failed: $Phase" }
}
function Get-ArchiveCondition([string]$Label, $Kind) {
    $byName = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if (!$Kind) { return $byName }
    return [Windows.Automation.AndCondition]::new($byName,
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
}
function Get-ArchiveNode([string]$Label, $Kind = $null, [switch]$Gone, [switch]$Enabled) {
    $filter = Get-ArchiveCondition $Label $Kind
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Child process is gone' }
        try {
            $found = $window.FindFirst($scope, $filter)
            if ($Gone -and !$found) { return }
            if (!$Gone -and $found -and (!$Enabled -or $found.Current.IsEnabled)) { return $found }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 10000)
    throw "UIA failed: $Label (expected absent=$Gone)"
}
function Invoke-ArchiveNode([string]$Label, $Kind = $null) {
    $node = Get-ArchiveNode $Label $Kind -Enabled
    $action = $null
    if ($Kind -eq $check) {
        $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$action)) {
        $action.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) {
        $action.Expand()
    } else { throw "No child UIA action for $Label" }
}
function Confirm-ArchiveModal([string]$Close, [string]$Label) {
    $closeControl = Get-ArchiveNode $Close $button -Enabled
    $modal = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($closeControl)
    $find = Get-ArchiveCondition $Label $button
    for ($i=0; $i -lt 6 -and $modal -and $modal.Current.NativeWindowHandle -ne $handle.ToInt64(); $i++) {
        $choices = $modal.FindAll($scope,$find)
        if ($choices.Count -eq 1 -and $choices[0].Current.IsEnabled) {
            $choices[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            return
        }
        $modal = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($modal)
    }
    throw "No unambiguous archive modal command: $Label"
}
function Assert-ArchiveSelection([string[]]$Names) {
    $null = Get-ArchiveNode "Восстановить выбранные ($($Names.Count))" $button -Enabled
    foreach ($name in $Names) {
        $item = Get-ArchiveNode "Выбрать $name" $check -Enabled
        if ([int]$item.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne 1) {
            throw "Unexpected archive selection: $name"
        }
    }
}
function Test-ArchiveWindow([string]$Phase) {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $app = Start-Process $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited) { throw 'Test application exited before archive checks' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 50000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $program) {
            throw 'Isolated application failed to start'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Wrong process for test window' }
        Invoke-ArchiveNode 'О программе'
        Invoke-ArchiveNode 'Техническая справка о сборке'
        $info = Get-ArchiveNode 'Информация о сборке' ([Windows.Automation.ControlType]::Edit)
        if (!$info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value.Contains($revision)) {
            throw 'Unexpected installed revision'
        }
        $null = Get-ArchiveNode 'Режим редактора. Открыть настройки доступа'
        if ($Measure) {
            $timings = @()
            foreach ($sample in 1..3) {
                $timer.Restart()
                Invoke-ArchiveNode 'Архив'
                $null = Get-ArchiveNode 'Выбрать Большой архив 0001' $check -Enabled
                $first = $timer.ElapsedMilliseconds
                $null = Get-ArchiveNode 'Выбрать Большой архив 1001' $check -Enabled
                $last = $timer.ElapsedMilliseconds
                $null = Get-ArchiveNode 'Выбрать Большой архив 0501' $check -Enabled
                $timings += @{first=$first; last=$last; sample=$sample}
                if ($sample -lt 3) {
                    Invoke-ArchiveNode 'О программе'
                    $null = Get-ArchiveNode 'Техническая справка о сборке'
                    Get-ArchiveNode 'Выбрать Большой архив 0001' $check -Gone
                }
            }
            foreach ($key in '0001','0501','1001') { Invoke-ArchiveNode "Выбрать Большой архив $key" $check }
            foreach ($key in '0001','0501','1001') {
                $item = Get-ArchiveNode "Выбрать Большой архив $key" $check -Enabled
                if ([int]$item.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne 1) {
                    throw "Archive benchmark selection differs at $key"
                }
            }
            Write-Host ('QA_ARCHIVE_TIME ' + (ConvertTo-Json -Compress -Depth 4 -InputObject @{
                revision=$revision; phase=$Measure; mode='editor'; records=1001; milliseconds=$timings
            }))
            Invoke-ArchiveNode 'Настройки'
            Invoke-ArchiveNode 'Перейти в режим просмотра'
            $null = Get-ArchiveNode 'Войти в режим редактирования'
            $readings = @()
            $text = [Windows.Automation.ControlType]::Text
            foreach ($sample in 1..3) {
                $timer.Restart()
                Invoke-ArchiveNode 'Архив'
                $null = Get-ArchiveNode 'Большой архив 0001' $text
                $first = $timer.ElapsedMilliseconds
                $null = Get-ArchiveNode 'Большой архив 1001' $text
                $last = $timer.ElapsedMilliseconds
                $null = Get-ArchiveNode 'Большой архив 0501' $text
                $readings += @{first=$first; last=$last; sample=$sample}
                foreach ($id in '0001','0501','1001') { Get-ArchiveNode "Выбрать Большой архив $id" $check -Gone }
                Get-ArchiveNode 'Выбрать все' $check -Gone
                if ($sample -lt 3) {
                    Invoke-ArchiveNode 'О программе'
                    $null = Get-ArchiveNode 'Техническая справка о сборке'
                    Get-ArchiveNode 'Большой архив 0001' $text -Gone
                }
            }
            Write-Host ('QA_ARCHIVE_TIME ' + (ConvertTo-Json -Compress -Depth 4 -InputObject @{
                revision=$revision; phase=$Measure; mode='viewer'; records=1001; milliseconds=$readings
            }))
            return
        }
        Invoke-ArchiveNode 'Архив'
        if ($Phase -eq 'restart') {
            $null = Get-ArchiveNode 'В архиве нет записей'
            Invoke-ArchiveNode 'Кадры'
            foreach ($n in 1,3,5) { $null = Get-ArchiveNode "Редактировать сотрудника Архив QA $n" $button }
            Write-Host 'PASS archive restart: empty and 3 restored cards visible in personnel'
            return
        }
        $fourth = 'Архив QA 4 изменён'
        if ($Phase -eq 'conflict') {
            foreach ($n in 1..5) { $null = Get-ArchiveNode "Выбрать Архив QA $n" $check -Enabled }
            foreach ($n in 1,3,5) { Invoke-ArchiveNode "Выбрать Архив QA $n" $check }
            Assert-ArchiveSelection @('Архив QA 1','Архив QA 3','Архив QA 5')
            Invoke-ArchiveNode 'Восстановить выбранные (3)' $button
            Confirm-ArchiveModal $restore 'Восстановить'
            Get-ArchiveNode $restore $button -Gone
            $fourth = 'Архив QA 4'
        }
        foreach ($n in 1,3,5) { Get-ArchiveNode "Выбрать Архив QA $n" $check -Gone }
        $null = Get-ArchiveNode 'Выбрать Архив QA 2' $check -Enabled
        $null = Get-ArchiveNode "Выбрать $fourth" $check -Enabled
        Invoke-ArchiveNode 'Выбрать все' $check
        Assert-ArchiveSelection @('Архив QA 2',$fourth)
        Invoke-ArchiveNode 'Удалить выбранные' $button
        $null = Get-ArchiveNode $remove $button
        if ($Phase -eq 'conflict') {
            Invoke-ArchiveFixture 'change'
            Confirm-ArchiveModal $remove 'Удалить'
            $null = Get-ArchiveNode 'Повторить' $button -Enabled
            $text = ($window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { $_.Current.Name }) -join ' '
            if ($text -notmatch 'Состав или состояние записей изменилось') { throw 'Missing version conflict' }
            Confirm-ArchiveModal $remove 'Отмена'
            Get-ArchiveNode $remove $button -Gone
            Invoke-ArchiveNode 'Повторить загрузку' $button
            $null = Get-ArchiveNode 'Выбрать Архив QA 4 изменён' $check -Enabled
            Get-ArchiveNode 'Выбрать Архив QA 4' $check -Gone
            Get-ArchiveNode 'Повторить загрузку' $button -Gone
            Write-Host 'PASS archive restore first/middle/last, stale batch rejected, reload shows new title'
        } elseif ($Phase -eq 'delete') {
            Confirm-ArchiveModal $remove 'Удалить'
            Get-ArchiveNode $remove $button -Gone
            $null = Get-ArchiveNode 'В архиве нет записей'
            Write-Host 'PASS archive two confirmed deletions and empty view'
        } else { throw 'Unexpected archive phase' }
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Test application did not close normally'
        }
    }
}
$saved = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$hashes = Get-ArchiveOriginalHashes
try {
    $null = New-Item -ItemType Directory -Path $copy
    [IO.File]::WriteAllText($tool,$fixture,[Text.UTF8Encoding]::new($false))
    $env:SBK_TOOLS_WORKSPACE = Join-Path $copy 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $copy 'BrowserProfile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Invoke-ArchiveFixture 'prepare'
    if ($Measure) {
        Test-ArchiveWindow 'measure'
        Invoke-ArchiveFixture 'check'
        return
    }
    Test-ArchiveWindow 'conflict'
    Invoke-ArchiveFixture 'rollback'
    Test-ArchiveWindow 'delete'
    Invoke-ArchiveFixture 'deleted'
    Test-ArchiveWindow 'restart'
    Invoke-ArchiveFixture 'deleted'
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
    if ((Get-ArchiveOriginalHashes) -cne $hashes) { throw 'Unexpected source database or attachment change' }
}
Write-Host "PASS archive batch UI and unchanged source revision=$env:CANDIDATE_COMMIT"
