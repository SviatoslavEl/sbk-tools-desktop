# Windows PowerShell 5.1. Run separately after upgrade_probe.ps1 has closed the candidate.
# Only the installed child and its directly owned dialogs. No browser, Office or shell open.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -ne $env:CANDIDATE_COMMIT) {
    throw 'Only run in a disposable Windows upgrade job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$proof = Join-Path $base 'ProductData\staff\attachments\qa-proof.txt'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$testRoot = Join-Path $base 'ContractExport'
$outputDir = Join-Path $testRoot 'Out'
if ((Test-Path -LiteralPath $testRoot) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    !(Test-Path -LiteralPath $original -PathType Leaf) -or !(Test-Path -LiteralPath $proof -PathType Leaf) -or
    [IO.File]::ReadAllText($proof) -cne 'Свидетельство № 001. Учебный набор' -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
    throw 'Expected a closed candidate, synthetic fixture and a new export directory'
}
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$checkbox = [Windows.Automation.ControlType]::CheckBox
$close = 'Закрыть окно «Экспорт договоров»'
$editor = 'Режим редактора. Открыть настройки доступа'

# Only the disposable SQLite copy gets attachments, explicit release flags and a second eligible row.
# Reopen outputs independently, compare the exact public payload and reject unselected/private data.
$fixture = @'
import csv, hashlib, json, os, sqlite3, struct, sys, zipfile, zlib
from contextlib import closing
from pathlib import Path
from xml.etree import ElementTree as ET

base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
src = base / "ProductData" / "contract-experience" / "data.sqlite3"
folder = base / "ContractExport"
target = folder / "ProductData"
dest = target / "contract-experience" / "data.sqlite3"
out = folder / "Out"
if (not __debug__ or Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != target or
        Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != folder / "BrowserProfile" or
        any(p.resolve() != p for p in (src, dest, out, target / "attachments"))):
    raise RuntimeError("Unexpected contract test paths")
fields = ["performingLegalEntity","number","date","customer","subject","amount","currency","startDate","endDate"]
headers = ["Юрлицо-исполнитель","Номер","Дата","Заказчик","Предмет","Сумма","Валюта","Начало","Окончание"]
first = "11111111-1111-4111-8111-111111111111"
other = "00000000-0000-4000-8000-000000000043"

def read_db(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)

def records(conn):
    return {i: (title,json.loads(p),flag,created,updated) for i,title,p,flag,created,updated in
            conn.execute("SELECT id,title,payload,archived,created_at,updated_at FROM records")}

def png(color):
    def chunk(tag, data):
        return struct.pack(">I",len(data)) + tag + data + struct.pack(">I",zlib.crc32(tag+data))
    header = struct.pack(">IIBBBBB",1,1,8,2,0,0,0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR",header) +
            chunk(b"IDAT",zlib.compress(b"\0" + color)) + chunk(b"IEND",b""))

def prepare(conn):
    dest.parent.mkdir(parents=True)
    out.mkdir()
    with closing(sqlite3.connect(dest)) as db, db:
        conn.backup(db)
        db.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(selected),first))
        db.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                   (other,"00043",json.dumps(skipped),created,updated))
    for payload, data in [(selected, chosen_file), (skipped, other_file)]:
        path = target / payload["documents"][0]["relativePath"]
        path.parent.mkdir(parents=True)
        path.write_bytes(data)
    print("PASS contract export copy: two eligible records and two independent attachments")

def check_copy(conn):
    with closing(read_db(dest)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert records(db) == {first:(title,selected,0,created,updated), other:("00043",skipped,0,created,updated)}
        for sql in ("SELECT * FROM history ORDER BY id",
                    "SELECT * FROM drafts WHERE key IN ('company-directory-v1','payments-ledger-v1') ORDER BY key"):
            assert db.execute(sql).fetchall() == conn.execute(sql).fetchall()
    for payload, data in [(selected, chosen_file), (skipped, other_file)]:
        path = target / payload["documents"][0]["relativePath"]
        assert path.resolve() == path and path.read_bytes() == data

def check_xlsx(path):
    tag = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    with zipfile.ZipFile(path) as book:
        assert book.testzip() is None
        names = book.namelist()
        assert [p for p in names if p.startswith("xl/worksheets/") and p.endswith(".xml")] == ["xl/worksheets/sheet1.xml"]
        sheets = ET.fromstring(book.read("xl/workbook.xml")).findall(f"{tag}sheets/{tag}sheet")
        assert [s.attrib["name"] for s in sheets] == ["Договоры"]
        strings = []
        if "xl/sharedStrings.xml" in names:
            strings = ["".join(v.itertext()) for v in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        assert set(strings) <= set(headers + expected)
        sheet = ET.fromstring(book.read("xl/worksheets/sheet1.xml"))
        assert not sheet.findall(f".//{tag}f")
        table = []
        for n,row in enumerate(sheet.find(tag+"sheetData"),1):
            values = []
            for index,cell in enumerate(row.findall(tag+"c")):
                assert cell.attrib["r"] == chr(65+index) + str(n)
                typ = cell.get("t","n")
                value = cell.findtext(tag+"v","")
                if typ == "s":
                    value = strings[int(value)]
                elif typ == "inlineStr":
                    value = "".join(cell.find(tag+"is").itertext())
                if n == 2 and index == 5:
                    assert typ == "n" and float(value) == 100000
                    value = str(int(float(value)))
                values.append(value)
            table.append(values)
        assert table == [headers, expected]
    print("PASS contract XLSX: only 00042, nine fields, leading zeros and numeric 100000 RUB")

def check_zip(path):
    name = "attachments/contract-experience/001/document-001.png"
    with zipfile.ZipFile(path) as package:
        assert package.testzip() is None
        assert sorted(package.namelist()) == sorted(["README.txt","records.json",name])
        assert package.read(name) == chosen_file
        released = {k:selected[k] for k in fields}
        released["documents"] = [dict(relativePath=name,fileName="document-001.png",type="Договор",
                                      sha256=hashlib.sha256(chosen_file).hexdigest())]
        assert json.loads(package.read("records.json")) == [
            dict(id="1",title="Договор 1",payload=released,archived=False,createdAt="",updatedAt="")]
    print("PASS contract ZIP: only 00042 and its verified attachment, no internal fields or unselected document")

stage = sys.argv[1]
with closing(read_db(src)) as conn:
    source = records(conn)
    assert set(source) == {first}
    title, item, flag, created, updated = source[first]
    assert not flag and item["number"] == "00042" and item["amount"] == 100000 and item["paidAmount"] == 15000
    assert item["customer"] == "АО «Пример»" and item["currency"] == "RUB" and not item["documents"]
    assert all(item[k] is True for k in ("disclosureAllowed","discloseCustomer","discloseNumber","discloseSubject","discloseAmount"))
    selected = dict(item, discloseFiles=True, notes="QA_INTERNAL_NOTE")
    skipped = dict(selected, number="00043", subject="QA_UNSELECTED_CONTRACT", amount=90123, paidAmount=0)
    skipped.pop("payments")
    chosen_file, other_file = png(b"\x10\xcd\x60"), png(b"\xcd\x10\x60")
    for record, payload, data in [(first,selected,chosen_file), (other,skipped,other_file)]:
        digest = hashlib.sha256(data).hexdigest()
        payload["documents"] = [dict(id="proof-"+payload["number"],type="Договор",name="QA",fileName="proof.png",
            relativePath="attachments/contract-experience/"+record+"/proof.png",sha256=digest,checkedHash=digest,
            releaseApproved=True,verifiedAt="2026-01-01",comment="QA_INTERNAL_DOCUMENT")]
    expected = [str(selected[k]) for k in fields]
    if stage == "prepare":
        if folder.exists():
            raise FileExistsError("Expected new synthetic export folder")
        prepare(conn)
    check_copy(conn)
    if stage == "check":
        assert sorted(p.name for p in out.iterdir()) == ["00042.csv","00042.xlsx","00042.zip"]
        assert all(p.is_file() and p.resolve() == p for p in out.iterdir())
        with (out / "00042.csv").open("r",encoding="utf-8-sig",newline="") as stream:
            assert list(csv.reader(stream, delimiter=";")) == [headers,expected]
        print("PASS contract CSV: only 00042, nine exact fields with 100000 RUB")
        check_xlsx(out / "00042.xlsx")
        check_zip(out / "00042.zip")
        print("PASS contract records, history, companies, payments and both source attachments unchanged")
'@

function Test-ExportFiles([ValidateSet('prepare','check')][string]$Stage) {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $fixture | python -I -X utf8 - $Stage
    if ($LASTEXITCODE -ne 0) { throw "Contract export data check failed: $Stage" }
}

function Wait-ExportNode([string]$Label, $Kind = $null, [switch]$Gone) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost installed contract window' }
        try {
            $node = $window.FindFirst($scope, $filter)
            if ($Gone -and !$node) { return }
            if (!$Gone -and $node) { return $node }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 10000)
    throw "Contract UIA control mismatch: $Label (expected absent=$Gone)"
}

function Invoke-ExportNode([string]$Label, $Kind = $null) {
    $node = Wait-ExportNode $Label $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled contract command: $Label" }
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        $pattern.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else { throw "No supported contract UIA action: $Label" }
}

function Assert-ExportSelection([int]$Count) {
    $null = Wait-ExportNode "Экспорт ($Count)" $button
    foreach ($number in @('00042','00043')) {
        $box = Wait-ExportNode "Выбрать договор $number" $checkbox
        $expected = if ($number -eq '00042') { $Count } else { 0 }
        $pattern = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if (!$box.Current.IsEnabled -or [int]$pattern.Current.ToggleState -ne $expected) {
            throw "Unexpected checkbox state for $number"
        }
    }
}

# A hosted Windows TaskDialog can expose CommandButton_1 as a Pane without
# InvokePattern. Only accept its one native OK, never a dialog-wide default.
if (!('ContractReceiptButton' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ContractReceiptButton {
    delegate bool ChildProc(IntPtr window,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,ChildProc visit,IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,int relation);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr control);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window,out int pid);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr control);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr control);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder name,int size);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr first,StringBuilder text,uint flags,uint timeout,out IntPtr result);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr first,IntPtr last,uint flags,uint timeout,out IntPtr result);
    static bool Matches(IntPtr window,int child,string kind) {
        int pid;
        var name = new StringBuilder(128);
        return window!=IntPtr.Zero && GetWindowThreadProcessId(window,out pid)!=0 && pid==child &&
            IsWindowVisible(window) && (kind==null || (GetClassName(window,name,name.Capacity)>0 && name.ToString()==kind));
    }
    static bool Owned(IntPtr owner,int child,IntPtr popup) {
        return Matches(owner,child,null) && Matches(popup,child,"#32770") &&
            GetWindow(owner,6)==popup && GetWindow(popup,4)==owner;
    }
    public static void InvokeOK(IntPtr owner,int child,IntPtr popup,string label) {
        if((label!="OK" && label!="ОК") || !Owned(owner,child,popup))
            throw new InvalidOperationException("Lost ZIP notification or unexpected command");
        IntPtr match=IntPtr.Zero;
        int buttons=0;
        EnumChildWindows(popup,delegate(IntPtr hwnd,IntPtr data) {
            if(!Matches(hwnd,child,"Button") || !IsChild(popup,hwnd)) return true;
            buttons++;
            var sink=GetParent(hwnd);
            var text=new StringBuilder(32);
            IntPtr count;
            if(GetDlgCtrlID(hwnd)==0 && Matches(sink,child,"CtrlNotifySink") && IsChild(popup,sink) &&
               SendMessageTimeout(hwnd,13,new IntPtr(text.Capacity),text,2,300,out count)!=IntPtr.Zero &&
               text.ToString()==label) match=hwnd;
            return true;
        },IntPtr.Zero);
        IntPtr result;
        if(buttons!=1 || !Matches(match,child,"Button") || !IsChild(popup,match) || !IsWindowEnabled(match) ||
           !Owned(owner,child,popup) || SendMessageTimeout(match,0xF5,IntPtr.Zero,IntPtr.Zero,2,2000,out result)==IntPtr.Zero)
            throw new InvalidOperationException("Unique native ZIP receipt OK unavailable");
    }
}
'@
}

# The test.135 control lacks dialog:allow-message. New candidates must show
# the native ZIP receipt and re-enable the same window before we continue.
function Close-ArchiveReceipt {
    $legacy = $Revision -eq '7b8c091e35e9bb99a89747cb716db1156c6fcb54'
    $caption = 'СБК Инструменты'
    $expected = 'Архив создан: 00042.zip'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost installed contract window' }
        $popup = [UpgradeDialogOwner]::Find($handle,$app.Id,$caption)
        if ($popup -ne [IntPtr]::Zero) { break }
        if ($legacy -and $clock.ElapsedMilliseconds -ge 3000 -and $window.Current.IsEnabled) {
            Write-Host 'Contract ZIP notification unavailable on test.135, only the file will be verified'
            return
        }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 8000)
    if ($popup -eq [IntPtr]::Zero) { throw 'BLOCKED dialog: missing directly owned ZIP notification' }

    $clock.Restart()
    do {
        $dialog = [Windows.Automation.AutomationElement]::FromHandle($popup)
        if ($app.HasExited -or [UpgradeDialogOwner]::Find($handle,$app.Id,$caption) -ne $popup -or
            $dialog.Current.ProcessId -ne $app.Id) { throw 'BLOCKED dialog: lost ZIP notification owner' }
        $nodes = $dialog.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
        $message = @($nodes | Where-Object {
            $_.Current.ProcessId -eq $app.Id -and $_.Current.Name -ceq $expected -and !$_.Current.IsOffscreen
        })
        $commands = @($nodes | Where-Object {
            ($_.Current.ControlType -eq $button -or
                ($_.Current.ControlType -eq [Windows.Automation.ControlType]::Pane -and
                 $_.Current.ClassName -ceq 'CCPushButton')) -and
            $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
            $_.Current.AutomationId -ne 'Close' -and $_.Current.Name -notin @('Close','Закрыть')
        })
        if ($message.Count -eq 1 -and $commands.Count -eq 1 -and $commands[0].Current.ProcessId -eq $app.Id -and
            $commands[0].Current.Name -cin @('OK','ОК') -and ($commands[0].Current.ControlType -eq $button -or
            $commands[0].Current.AutomationId -ceq 'CommandButton_1')) { break }
        if ($clock.ElapsedMilliseconds -gt 5500) {
            Write-Host "Contract ZIP receipt exactMessages=$($message.Count) commands=$($commands.Count) pid=$($app.Id)"
            foreach ($node in ($nodes | Select-Object -First 24)) {
                $info = $node.Current
                if ($info.ProcessId -ne $app.Id) { continue }
                Write-Host "Contract ZIP UIA role=$($info.ControlType.ProgrammaticName) id=[$($info.AutomationId)] class=[$($info.ClassName)] enabled=$($info.IsEnabled) offscreen=$($info.IsOffscreen)"
            }
            throw 'BLOCKED dialog: exact ZIP success message and single OK required'
        }
        Start-Sleep -Milliseconds 100
    } while ($true)
    $ok = $commands[0]
    $invoke = $null
    $hasInvoke = $ok.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)
    if ($app.HasExited -or [UpgradeDialogOwner]::Find($handle,$app.Id,$caption) -ne $popup -or
        $message[0].Current.ProcessId -ne $app.Id -or $message[0].Current.Name -cne $expected -or
        $message[0].Current.IsOffscreen -or $ok.Current.ProcessId -ne $app.Id -or
        $ok.Current.Name -cnotin @('OK','ОК') -or !$ok.Current.IsEnabled -or $ok.Current.IsOffscreen) {
        throw 'BLOCKED dialog: unexpected owner or ZIP receipt control'
    }
    Write-Host "Contract ZIP receipt exactMessage=True pid=$($app.Id) role=$($ok.Current.ControlType.ProgrammaticName) id=[$($ok.Current.AutomationId)] class=[$($ok.Current.ClassName)] invoke=$hasInvoke"
    if ($hasInvoke) {
        $invoke.Invoke()
    } elseif ($ok.Current.ClassName -ceq 'CCPushButton' -and $ok.Current.AutomationId -ceq 'CommandButton_1') {
        [ContractReceiptButton]::InvokeOK($handle,$app.Id,$popup,$ok.Current.Name)
    } else {
        throw 'BLOCKED dialog: no verified ZIP receipt action available'
    }
    $clock.Restart()
    while ([UpgradeDialogOwner]::Owned($handle,$popup,$app.Id,$caption) -or !$window.Current.IsEnabled) {
        if ($app.HasExited -or $clock.ElapsedMilliseconds -gt 5500) { throw 'ZIP notification did not release the contract window' }
        Start-Sleep -Milliseconds 100
    }
    Write-Host 'PASS contract ZIP confirmation and dismissal in directly owned dialog'
}

function Test-ExportFormat([string]$Command, [string]$Title, [ValidateSet('csv','xlsx','zip')][string]$Extension) {
    $path = Join-Path $outputDir "00042.$Extension"
    Assert-ExportSelection 1
    Invoke-ExportNode 'Экспорт (1)' $button
    $null = Wait-ExportNode $close $button
    Invoke-ExportNode 'Записи и вложения (1)'
    $null = Wait-ExportNode '00042 · АО «Пример»'
    $null = Wait-ExportNode 'proof.png'
    Wait-ExportNode '00043 · АО «Пример»' -Gone
    Invoke-ExportNode $Command $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action Cancel
    $null = Wait-ExportNode $close $button
    if (Test-Path -LiteralPath $path) { throw "A cancelled export created $Extension" }
    Write-Host "PASS contract $Extension cancellation kept the export window open"
    Invoke-ExportNode $Command $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action Save -Path $path
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 150
        $result = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
        if ($result -and $result.Length -gt 0) { break }
    } while ($clock.ElapsedMilliseconds -lt 20000)
    if (!$result -or !$result.Length) { throw "No $Extension export file after Save" }
    if ($Extension -eq 'zip') { Close-ArchiveReceipt }
    Invoke-ExportNode $close $button
    Wait-ExportNode $close $button -Gone
    Assert-ExportSelection 1
    Write-Host "PASS contract $Extension saved through the child dialog, bytes=$($result.Length), selection retained"
}

function Test-ContractExportSession {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $verified = $false
    $completed = $false
    $handle = [IntPtr]::Zero
    $app = Start-Process -FilePath $binary -PassThru
    try {
        $childId = $app.Id
        $started = $app.StartTime
        $null = $app.Handle
        do {
            if ($app.HasExited) { throw 'Candidate exited before export checks' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
            $handle = $app.MainWindowHandle
            if ((Test-Path -LiteralPath $marker) -and $handle -ne [IntPtr]::Zero) { break }
        } while ($clock.ElapsedMilliseconds -lt 50000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $binary) {
            throw 'Unexpected executable or missing readiness marker'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Wrong root process' }
        Invoke-ExportNode 'О программе'
        Invoke-ExportNode 'Техническая справка о сборке'
        $about = Wait-ExportNode 'Информация о сборке'
        $info = $about.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if (!$info.Contains($Revision) -or !(Get-ChildItem -LiteralPath $env:WEBVIEW2_USER_DATA_FOLDER -Force | Select-Object -First 1)) {
            throw 'Unexpected installed revision or missing disposable browser profile'
        }
        $verified = $true
        Write-Host "Contract export installed revision=$Revision pid=$childId"
        $null = Wait-ExportNode $editor
        Invoke-ExportNode 'Реестр договоров'
        $null = Wait-ExportNode 'Открыть справку: Реестр договоров'
        Assert-ExportSelection 0
        Invoke-ExportNode 'Выбрать договор 00042' $checkbox
        Test-ExportFormat 'Таблица CSV' 'Экспорт договоров' 'csv'
        Test-ExportFormat 'Таблица XLSX' 'Экспорт договоров' 'xlsx'
        Test-ExportFormat 'Документы и сведения (ZIP)' 'Договоры и все документы' 'zip'
        Invoke-ExportNode 'Выбрать договор 00042' $checkbox
        Assert-ExportSelection 0
        $null = Wait-ExportNode $editor
        $completed = $true
    } finally {
        try {
            $app.Refresh()
            if ($app.HasExited -or $app.Path -ne $binary -or $handle -eq [IntPtr]::Zero -or
                $app.MainWindowHandle -ne $handle -or !$app.CloseMainWindow() -or !$app.WaitForExit(20000)) {
                throw 'Could not close the verified contract test window normally'
            }
            if ($app.ExitCode -ne 0) { throw "Contract export process exited with code $($app.ExitCode)" }
            Write-Host "PASS contract export child closed normally pid=$childId exit=0"
        } catch {
            # Keep the original assertion if cleanup also fails. Never target by
            # name or by PID alone, and never report forced cleanup as success.
            $cleanupError = $_.Exception.Message
            Write-Warning "Contract export cleanup pid=$childId : $cleanupError"
            try {
                if ($verified -and !$app.HasExited -and $app.Id -eq $childId -and
                    $app.StartTime -eq $started -and $app.Path -eq $binary -and
                    $env:SBK_TOOLS_WORKSPACE -ceq (Join-Path $testRoot 'ProductData') -and
                    $env:WEBVIEW2_USER_DATA_FOLDER -ceq (Join-Path $testRoot 'BrowserProfile')) {
                    $app.Kill()
                    if (!$app.WaitForExit(10000)) { throw 'Isolated child did not exit after failed cleanup' }
                    Write-Warning "Terminated only the failed contract test child pid=$childId"
                }
            } catch {
                Write-Warning "Contract export child cleanup failed pid=$childId : $($_.Exception.Message)"
            }
            if ($completed) { throw $cleanupError }
        } finally {
            $app.Dispose()
        }
    }
}

$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$before = (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
try {
    $env:SBK_TOOLS_WORKSPACE = Join-Path $testRoot 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $testRoot 'BrowserProfile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-ExportFiles 'prepare'
    Test-ContractExportSession
    Test-ExportFiles 'check'
} catch {
    Write-Warning "$($_.Exception.Message) $($_.ScriptStackTrace)"
    throw
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $before) {
        throw 'Original contract database changed'
    }
}
Write-Host "QA_WINDOW_CONTRACT_EXPORT revision=$Revision mode=editor selected=00042 omitted=00043 csv=pass xlsx=pass zip=pass source=unchanged"
