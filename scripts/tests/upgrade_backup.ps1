# Windows PowerShell 5.1. Called at the end of the candidate restart, in editor mode.
# Only UIA patterns in the selected child tree. No desktop keys, chooser or restore.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $Revision -ne $env:CANDIDATE_COMMIT) {
    throw 'Only run against the installed candidate in a disposable Windows upgrade job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$workspace = Join-Path $base 'ProductData'
$directory = Join-Path $workspace 'backups'
$fixture = Join-Path $workspace 'staff\attachments\qa-proof.txt'
$childProcess = Get-Process -Id $Child
$handle = $childProcess.MainWindowHandle
if ($handle -eq [IntPtr]::Zero -or
    $childProcess.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $base 'BrowserProfile') -or
    !(Test-Path -LiteralPath $fixture -PathType Leaf) -or
    [IO.File]::ReadAllText($fixture) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Expected the isolated application, browser profile and synthetic upgrade fixture'
}
foreach ($path in @($base,$workspace,$directory,(Join-Path $workspace 'logs'))) {
    if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The disposable workspace must use local directories'
    }
}
$proofHash = (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$backupRoot = [Windows.Automation.AutomationElement]::FromHandle($handle)
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$chip = 'Режим редактора. Открыть настройки доступа'
$create = 'Создать резервную копию'
$refresh = 'Проверить сейчас'
$allowed = @('Настройки', 'Резервные копии', $create, 'Центр состояния', $refresh)
$focusFailures = [Collections.Generic.List[string]]::new()

function Assert-BackupWindow {
    if ($childProcess.HasExited -or $backupRoot.Current.ProcessId -ne $Child -or
        $childProcess.MainWindowHandle -ne $handle) { throw 'Unexpected backup window' }
}
function Wait-BackupNode([string]$Label, [switch]$ButtonOnly, [switch]$Focusable) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BackupWindow
        try {
            foreach ($node in $backupRoot.FindAll($scope,$filter)) {
                if ($ButtonOnly -and $node.Current.ControlType -ne $button) { continue }
                if ($Focusable -and !$node.Current.IsKeyboardFocusable) { continue }
                if ($node.Current.IsEnabled) { return $node }
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React replaced a node while loading the list.
        }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 10000)
    throw "Expected an available backup control: $Label"
}
function Assert-BackupText([string[]]$Present, [string[]]$Absent = @()) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BackupWindow
        try {
            # WebView2 can expose parts of a sentence as separate text nodes.
            $names = $backupRoot.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { $_.Current.Name }
            $line = ($names -join '') -replace '\s+',''
            $missing = @($Present | Where-Object { !$line.Contains(($_ -replace '\s+','')) })
            $extra = @($Absent | Where-Object { $line.Contains(($_ -replace '\s+','')) })
            if (!$missing.Count -and !$extra.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # Ignore a stale WebView2 snapshot, never reuse its result.
        }
        Start-Sleep -Milliseconds 140
    } while ($clock.ElapsedMilliseconds -lt 15000)
    throw "Backup text mismatch. Missing: $($missing -join ', '). Unexpected: $($extra -join ', ')"
}
function Invoke-BackupCommand([string]$Label) {
    if ($Label -cnotin $allowed) { throw 'Unexpected backup command' }
    $null = Wait-BackupNode $chip -ButtonOnly
    $node = Wait-BackupNode $Label -ButtonOnly
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($Label -eq 'Резервные копии' -and
              $node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } else { throw "Unsupported command: $Label" }
}
function Get-BackupArchives {
    Get-ChildItem -LiteralPath $directory -File | Where-Object { $_.Name -match '\.sbkbackup(\.enc)?$' }
}
function Wait-BackupRow([string]$FileName) {
    # Never invoke a global "Проверить" or "Проверить файл". Some WebView2 builds
    # flatten layout-only divs. Bind the exact filename to its next row command.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BackupWindow
        try {
            $inRow = $false
            foreach ($node in $backupRoot.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)) {
                $name = $node.Current.Name
                if ($name -ceq $FileName) { $inRow = $true; continue }
                if (!$inRow) { continue }
                if ($name -match '\.sbkbackup(\.enc)?$') { $inRow = $false; continue }
                if ($node.Current.ControlType -ne $button) { continue }
                if ($name -cne 'Проверить' -or !$node.Current.IsEnabled) { $inRow = $false; continue }
                return $node
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 10000)
    throw 'Missing enabled Verify action for the newly created backup row'
}

function Test-BackupFocus($Node) {
    # Keyboard accessibility through UIA only. No global key injection.
    $label = $Node.Current.Name
    try {
        Assert-BackupWindow
        if (!$Node.Current.IsKeyboardFocusable) { throw 'not keyboard focusable' }
        $scroll = $null
        if ($Node.Current.IsOffscreen -and
            $Node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $Node.SetFocus()
        $clock = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($Node.Current.HasKeyboardFocus) { return }
            Start-Sleep -Milliseconds 70
        } while ($clock.ElapsedMilliseconds -lt 1600)
        throw 'UIA did not confirm keyboard focus'
    } catch {
        $focusFailures.Add("$label ($($_.Exception.Message))")
    }
}
function Test-BackupDisclosure([string]$Label, [string[]]$Details) {
    Assert-BackupText -Present @($Label) -Absent $Details
    foreach ($open in @($true,$false)) {
        $node = Wait-BackupNode $Label -Focusable
        if ($open) { Test-BackupFocus $node }
        $pattern = $null
        if ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
            if ($open) { $pattern.Expand() } else { $pattern.Collapse() }
        } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
            $pattern.Invoke()
        } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
            $pattern.Toggle()
        } else { throw "Unsupported status disclosure: $Label" }
        if ($open) { Assert-BackupText -Present $Details }
        else { Assert-BackupText -Present @($Label) -Absent $Details }
    }
    Write-Host "PASS restart editor status expanded, checked and collapsed: $Label"
}

# Use Python 3.12 from the upgrade job. No archive member is extracted to disk.
# The synthetic certificate is in the legacy staff/attachments folder. Verify
# its bytes independently of the application's attachments/ counter.
$inspectArchive = @'
import hashlib, json, sqlite3, sys, zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

archive = Path(sys.argv[1])
proof = Path(sys.argv[2]).read_bytes()
receipt = json.loads(Path(sys.argv[3]).read_bytes())
modules = {'settings','calculator','scanner','contract-experience','staff',
           'procurement','tender-calendar','commercial-proposals'}
hash256 = lambda value: hashlib.sha256(value).hexdigest()
report = receipt['check']
digest = hash256(archive.read_bytes())
assert receipt['fileName'] == archive.name and receipt['sizeBytes'] == archive.stat().st_size
assert report['sha256'] == digest and report['missingLinks'] == 0
with zipfile.ZipFile(archive) as source:
    names = source.namelist()
    assert len(names) == len(set(names))
    manifest = json.loads(source.read('manifest.json'))
    assert manifest['product'] == 'sbk-tools-desktop'
    assert manifest['backupFormatVersion'] == 2 and manifest['schemaVersion'] == 3
    assert set(manifest['modules']) == modules and len(manifest['modules']) == 8
    assert report['modules'] == manifest['modules'] and report['createdAt'] == manifest['createdAt']
    created = datetime.fromisoformat(manifest['createdAt'])
    checked = datetime.fromisoformat(receipt['checkedAt'])
    assert created <= checked and 0 <= (datetime.now(timezone.utc) - created).total_seconds() < 180
    files = manifest['files']
    assert set(names) == set(files) | {'manifest.json'} and report['files'] == len(files)
    assert report['unpackedBytes'] == sum(meta['sizeBytes'] for meta in files.values())
    assert {name for name in files if name.endswith('/data.sqlite3')} == {m+'/data.sqlite3' for m in modules}
    for name, metadata in files.items():
        data = source.read(name)
        assert metadata['sizeBytes'] == len(data) and metadata['sha256'] == hash256(data)
    assert source.read('staff/attachments/qa-proof.txt') == proof
    for module in sorted(modules):
        with closing(sqlite3.connect(':memory:')) as db:
            db.deserialize(source.read(module + '/data.sqlite3'))
            db.execute('pragma trusted_schema=off')
            db.execute('pragma query_only=on')
            assert db.execute('pragma integrity_check').fetchall() == [('ok',)]
            assert db.execute('pragma user_version').fetchone()[0] == 3
            assert db.execute('select count(*) from records').fetchone()[0] == report['records'][module]
            def draft(key):
                return json.loads(db.execute('select payload from drafts where key=?',(key,)).fetchone()[0])
            def record(key):
                return json.loads(db.execute('select payload from records where id=? and archived=0',(key,)).fetchone()[0])
            if module == 'staff':
                person = record('00000000-0000-4000-8000-000000000075')
                assert person['grade'] == sys.argv[4]
                document = person['documents'][0]
                assert document['relativePath'] == 'staff/attachments/qa-proof.txt'
                assert document['sha256'] == hash256(proof) and document['sizeBytes'] == len(proof)
            elif module == 'settings':
                assert draft('qa-upgrade-marker') == {'size':125}
            elif module == 'contract-experience':
                contract = record('11111111-1111-4111-8111-111111111111')
                assert (contract['number'],contract['amount'],contract['paidAmount']) == ('00042',100000,15000)
                assert draft('payments-ledger-v1')['operations'][0]['amount'] == 1500000
print(json.dumps(dict(files=len(files),digest=digest)))
'@

Assert-BackupWindow
Invoke-BackupCommand 'Настройки'
$null = Wait-BackupNode 'Открыть справку: Настройки'
Assert-BackupText -Present @('Общая рабочая папка', $workspace)
Invoke-BackupCommand 'Резервные копии'
$null = Wait-BackupNode $create -ButtonOnly
Assert-BackupText -Present @('Резервное копирование') -Absent @('Проверяем список копий','Загружаем общую политику резервирования')
$before = @(Get-BackupArchives | ForEach-Object { $_.Name })
$timer = [Diagnostics.Stopwatch]::StartNew()
Invoke-BackupCommand $create
Assert-BackupText -Present @('Резервная копия создана:') -Absent @('Создаём резервную копию')
$newFiles = @(Get-BackupArchives | Where-Object { $_.Name -notin $before })
if ($newFiles.Count -ne 1 -or $newFiles[0].Name -cnotmatch '^sbk-tools-all-\d{8}-\d{6}-[a-f0-9]{32}\.sbkbackup$') {
    throw 'Expected precisely one new complete unencrypted backup'
}
$archive = $newFiles[0]
$name = $archive.Name
Assert-BackupText -Present @("Резервная копия создана: $name", 'Последняя копия:')
$null = Wait-BackupNode $create -ButtonOnly
$null = Wait-BackupNode 'Проверить файл' -ButtonOnly
$sha = [Security.Cryptography.SHA256]::Create()
try { $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($name))).Replace('-','').ToLowerInvariant() }
finally { $sha.Dispose() }
$receipt = Join-Path $workspace "logs\backup-check-$key.json"
$originalReport = [IO.File]::ReadAllText($receipt) | ConvertFrom-Json
$originalHash = (Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($originalReport.fileName -cne $name -or $originalReport.check.sha256 -cne $originalHash) {
    throw 'Creation receipt differs from the new archive'
}
Write-Host "PASS restart editor full backup created once, maintenance buttons re-enabled, elapsed=$($timer.ElapsedMilliseconds) ms"
$null = Wait-BackupNode $chip -ButtonOnly
$verify = Wait-BackupRow $name
$timer.Restart()
$verify.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
$unexpected = @('Проверяем целостность резервной копии','Ошибка комплектности','Ошибка проверки:')
# The historical comparison build still displays its previous success message.
if ($Revision -eq '7b8c091e35e9bb99a89747cb716db1156c6fcb54') {
    Write-Host 'Historical build: creation notice not checked for removal after Verify'
} else { $unexpected += 'Резервная копия создана:' }
Assert-BackupText -Present @("Проверена в этом сеансе: $name",'Копия проверена: 8 разделов,','Повреждений не обнаружено.') -Absent $unexpected
$null = Wait-BackupRow $name
$null = Wait-BackupNode $create -ButtonOnly
$null = Wait-BackupNode 'Проверить файл' -ButtonOnly
$verifiedReport = [IO.File]::ReadAllText($receipt) | ConvertFrom-Json
if ($originalReport.checkedAt -eq $verifiedReport.checkedAt -or $originalHash -cne $verifiedReport.check.sha256) {
    throw 'The row action did not produce a new verification receipt for the same archive'
}
Write-Host "PASS restart editor row Verify produced a new receipt, maintenance buttons re-enabled, elapsed=$($timer.ElapsedMilliseconds) ms"
$raw = & python -I -c $inspectArchive $archive.FullName $fixture $receipt 'Контроль 2'
if ($LASTEXITCODE -ne 0) { throw 'Independent verification of the created archive failed' }
$result = $raw | ConvertFrom-Json
if ($result.digest -cne $originalHash) { throw 'The archive changed during verification' }
Assert-BackupText -Present @("Копия проверена: 8 разделов, $($result.files) файлов")
Write-Host "PASS restart editor manifest v2, SHA-256, 8 SQLite integrity checks, staff grade and proof, settings, contract 00042 and payment 15000"
Invoke-BackupCommand 'Центр состояния'
$null = Wait-BackupNode 'Открыть справку: Центр состояния'
$positive = @('Доступна для чтения','Сеанс редактора этого экземпляра','Последний файл ·','· успешно',
    "8 разделов · $($result.files) файлов",'Последняя проверенная полная копия ·')
$negative = @('Нет подтверждённой полной копии','Копий не найдено','Свежая проверка не выполнена','Целостность не подтверждена')
Assert-BackupText -Present $positive -Absent $negative
Test-BackupFocus (Wait-BackupNode $refresh -ButtonOnly)
Invoke-BackupCommand $refresh
$null = Wait-BackupNode $refresh -ButtonOnly
Assert-BackupText -Present $positive -Absent $negative
Test-BackupFocus (Wait-BackupNode 'Настройки и резервные копии' -ButtonOnly)
Test-BackupFocus (Wait-BackupNode 'Проверить данные' -ButtonOnly)
Test-BackupDisclosure 'Путь и проверка доступа' @('Ответ папки:', 'Чтение проверяется без записи')
Test-BackupDisclosure 'Сведения о сеансе' @('Сеанс с ')
Test-BackupDisclosure 'Файл, состав и ограничения проверки' @($name, "SHA-256 · $originalHash", 'Разделы и число записей', 'В архив не входят внешние файлы')
Test-BackupDisclosure 'Попытки и сроки хранения' @('Последняя попытка ·', 'В рабочей папке хранится до')
Test-BackupDisclosure 'О журнале операций' @('Журнал находится только в памяти этого экземпляра')
$null = Wait-BackupNode $chip -ButtonOnly
$after = @(Get-BackupArchives | ForEach-Object { $_.Name })
if ($after.Count -ne ($before.Count + 1) -or $name -notin $after -or
    @($before | Where-Object { $_ -notin $after }).Count -or
    (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash -cne $proofHash) {
    throw 'Archive list or synthetic attachment changed unexpectedly'
}
Write-Host "PASS restart editor status fresh full backup, matching name and digest, editor retained, no extra archives ($Revision)"
if ($focusFailures.Count) { throw ('Status keyboard focus failed: ' + ($focusFailures -join ', ')) }
Write-Host 'PASS restart editor status UIA keyboard focus confirmed on 3 buttons and 5 disclosures'
