# Windows PowerShell 5.1. Run after upgrade_probe.ps1, with no other SBK instance.
# No desktop tree, simulated input, external viewer, print command or production data.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -ne $env:CANDIDATE_COMMIT) {
    throw 'Only run on an isolated GitHub Windows runner after upgrading the candidate'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$mainData = Join-Path $base 'ProductData'
$attachment = Join-Path $mainData 'staff\attachments\qa-proof.txt'
$testRoot = Join-Path $base 'ScannerNative'
if (!(Test-Path -LiteralPath $binary -PathType Leaf) -or
    !(Test-Path -LiteralPath $attachment -PathType Leaf) -or
    [IO.File]::ReadAllText($attachment) -cne 'Свидетельство № 001. Учебный набор' -or
    (Test-Path -LiteralPath $testRoot) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) {
    throw 'An unused scanner directory and a closed installed upgrade session are required'
}
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$descendants = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$image = [Windows.Automation.ControlType]::Image
$openTitle = 'Выберите PDF, DOCX, JPEG и PNG'
$saveTitle = 'Сохранить обработанный PDF'
$source = Join-Path $testRoot 'Три страницы.pdf'
$stamp = Join-Path $testRoot 'Метка QA.png'
$allowed = @(
    'О программе','Техническая справка о сборке','Настройки','Перейти в режим просмотра',
    'Войти в режим редактирования','Сканер документов','Выбрать файл','Заменить файл',
    'Показать оригинал','Показать обработку','Страница целиком','На весь экран','Закрыть полный экран',
    '1','2','3','↷ 90°','↶ Отменить','↷ Повторить','Проверить итоговый вид','Вернуться к редактированию',
    'Добавить факсимиле','Печать · 40 мм','Зафиксировать','Сохранить PDF','Другой файл',
    'Конвертер файлов','Добавить файлы','Выбрать папку','Обработка документа','Объединение файлов'
)

function Read-ScannerHashes {
    $db = @(Get-ChildItem -LiteralPath $mainData -File -Recurse -Filter 'data.sqlite3' | Sort-Object FullName)
    if ($db.Count -lt 7) { throw 'Upgrade database fixture is incomplete' }
    foreach ($path in @($db.FullName) + @($attachment, $source, $stamp)) {
        $path + '=' + (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    }
}
function Write-ScanEvent([string]$Step, [string]$Status = 'pass', $Detail = $null) {
    $record = [ordered]@{ revision=$Revision; mode=$mode; step=$Step; status=$Status; detail=$Detail }
    Write-Host ('QA_SCANNER_UI ' + (ConvertTo-Json -InputObject $record -Depth 5 -Compress))
}

# The oracle makes an image-only source, then independently checks the PDF the UI saved.
# It never calls the application's renderer or an external PDF viewer.
$oracle = @'
import hashlib, io, json, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader

source, stamp, target, font = map(Path, sys.argv[1:])
if target == source:
    assert not source.exists() and not stamp.exists()
    pages = []
    face = ImageFont.truetype(str(font), 76)
    for index, ink in enumerate(((226,30,29),(25,186,29),(22,49,222)), 1):
        sheet = Image.new("RGB", (1000, 1300), "white")
        draw = ImageDraw.Draw(sheet)
        draw.rectangle((100, 130, 300, 390), fill=ink)
        for y, line in enumerate((f"PAGE {index}", "INVOICE 4826", "TOTAL 7350")):
            draw.text((120, 470 + y*143), line, font=face, fill="black")
        pages.append(sheet)
    pages[0].save(source, save_all=True, append_images=pages[1:], resolution=150, quality=95)
    Image.new("RGB", (250,100), (175,14,195)).save(stamp)
    original = PdfReader(source)
    assert len(original.pages) == 3 and not any(p.extract_text().strip() for p in original.pages)
    print(json.dumps({"pages":3, "text":False, "sha256":hashlib.sha256(source.read_bytes()).hexdigest()}))
else:
    reader = PdfReader(target)
    assert len(reader.pages) == 3, "Expected three output pages"
    proof = []
    for i, page in enumerate(reader.pages):
        rotated = i == 1
        assert (page.mediabox.width > page.mediabox.height) == rotated, "Wrong page orientation"
        objects = list(page["/Resources"]["/XObject"].values())
        assert len(objects) == 1, "Expected one flattened output raster"
        image = Image.open(io.BytesIO(objects[0].get_object().get_data())).convert("RGB")
        sample = image.getpixel((round(image.width*(.8 if rotated else .2)),round(image.height*.2)))
        assert sample[i] > 145 and sample[i] - max(sample[:i] + sample[i+1:]) > 75, (i, sample)
        pixels = image.resize((180,180)).getdata()
        purple = sum(r>115 and b>125 and g<75 and abs(r-b)<75 for r,g,b in pixels)
        assert (purple > 20) == rotated, (i, purple)
        content = "".join(page.extract_text().split())
        if not rotated:
            assert "4826" in content and "7350" in content, "OCR numbers missing on upright page"
        proof.append(dict(page=i+1, marker=sample, landscape=rotated, stampPixels=purple, ocrChars=len(content)))
    print(json.dumps(dict(pages=proof, sha256=hashlib.sha256(target.read_bytes()).hexdigest())))
'@
function Test-ScanPdf([string]$Path) {
    $font = Join-Path $PSScriptRoot '..\..\scanner-worker\resources\fonts\NotoSans-Regular.ttf'
    $result = $oracle | python -I - $source $stamp $Path $font
    if ($LASTEXITCODE -ne 0 -or !$result) { throw 'PDF fixture or independent output verification failed' }
    return ($result | ConvertFrom-Json)
}

function Find-ScanNode([string]$Name, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Name)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    return $window.FindFirst($descendants, $filter)
}
function Wait-ScanNode([string]$Name, $Kind = $null, $Enabled = $null, [switch]$Gone, [int]$Seconds = 15) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost the installed scanner process' }
        try {
            $node = Find-ScanNode $Name $Kind
            if ($Gone -and !$node) { return }
            if (!$Gone -and $node -and ($null -eq $Enabled -or $node.Current.IsEnabled -eq $Enabled)) { return $node }
            $failureTitle = Find-ScanNode 'Не удалось обработать документ'
            if ($failureTitle) {
                Assert-ScanOwner $failureTitle
                $message = [Windows.Automation.TreeWalker]::ControlViewWalker.GetNextSibling($failureTitle)
                $reason = 'Message unavailable'
                if ($message -and $message.Current.ControlType -eq [Windows.Automation.ControlType]::Text) {
                    Assert-ScanOwner $message
                    $reason = $message.Current.Name.Replace($base,'[fixture]').Replace($env:USERPROFILE,'[profile]')
                    $reason = ($reason -replace '\s+',' ').Trim()
                    $reason = $reason.Substring(0,[Math]::Min(400,$reason.Length))
                }
                $file = Get-Item -LiteralPath $outputPath -ErrorAction SilentlyContinue
                Write-ScanEvent 'scanner-error' 'error' @{ expected=$Name; message=$reason; outputExists=($null -ne $file); outputBytes=$file.Length }
                throw "Scanner reported failure while waiting for $Name ($reason)"
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React is changing the preview or the active tool.
        }
        Start-Sleep -Milliseconds 180
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    throw "Missing scanner transition for $Name, enabled=$Enabled, gone=$Gone"
}
function Assert-ScanOwner($Node) {
    if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id -or
        $window.Current.NativeWindowHandle -ne $handle.ToInt32()) {
        throw 'BLOCKED scanner: unexpected root window'
    }
    # WebView2 may serve web controls from its own browser/renderer process.
    # This exception only applies to nodes found under this application's root.
    # File pickers use the stricter native PID and HWND checks in upgrade_owned_dialog.
    $controlId = $Node.Current.ProcessId
    if ($controlId -eq $app.Id) { return }
    if (!$webProcesses.ContainsKey($controlId)) {
        $control = Get-Process -Id $controlId -ErrorAction SilentlyContinue
        if (!$control -or $control.ProcessName -ine 'msedgewebview2' -or $control.StartTime -lt $app.StartTime) {
            throw "BLOCKED scanner: unexpected web control process (app=$($app.Id), control=$controlId)"
        }
        $browserId = $controlId
        $verified = $false
        for ($depth=0; $depth -lt 4; $depth++) {
            $browser = Get-CimInstance Win32_Process -Filter "ProcessId = $browserId" -Property Name,ParentProcessId,CommandLine
            if (!$browser -or $browser.Name -ine 'msedgewebview2.exe') { break }
            if ($browser.ParentProcessId -eq $app.Id) {
                if ($browser.CommandLine -match '(?:^|\s)--user-data-dir=(?:"([^"]+)"|(\S+))') {
                    $profile = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                    $expected = $env:WEBVIEW2_USER_DATA_FOLDER.TrimEnd('\') + '\'
                    $verified = ([IO.Path]::GetFullPath($profile).TrimEnd('\') + '\').StartsWith($expected,[StringComparison]::OrdinalIgnoreCase)
                }
                break
            }
            $browserId = [int]$browser.ParentProcessId
        }
        if (!$verified) { throw "BLOCKED scanner: WebView2 ancestry or isolated profile not confirmed (app=$($app.Id), control=$controlId)" }
        $webProcesses[$controlId] = $control
        Write-ScanEvent 'webview-owner' 'pass' @{ app=$app.Id; control=$controlId; browser=$browserId; isolatedProfile=$true }
    }
    if ($app.HasExited -or $webProcesses[$controlId].HasExited -or $Node.Current.ProcessId -ne $controlId) {
        throw 'BLOCKED scanner: WebView2 owner changed before action'
    }
}
function Invoke-Scan([string]$Name) {
    if ($Name -cnotin $allowed) { throw "Unapproved scanner action: $Name" }
    $kind = if ($Name -match '^[123]$') { $button } else { $null }
    $node = Wait-ScanNode $Name $kind -Enabled $true
    Assert-ScanOwner $node
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        $pattern.Expand()
    } else { throw "Unsupported scanner command: $Name" }
}
function Invoke-ScanDialog([string]$ButtonName, [string]$Title, [string]$Action, [string]$Path = '') {
    Write-ScanEvent 'picker' 'start' @{ command=$ButtonName; action=$Action; title=$Title }
    Invoke-Scan $ButtonName
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $Title -Action $Action -Path $Path
    Write-ScanEvent 'picker' 'dismissed' @{ command=$ButtonName; action=$Action }
    Start-Sleep -Milliseconds 240
}
function Wait-ScanPage([int]$Page, [switch]$Original) {
    $label = if ($Original) { 'Оригинал' } else { 'Обработка' }
    $null = Wait-ScanNode "$label страницы $Page" $image -Seconds 45
    # The alt text can already have changed while the previous bitmap is still displayed.
    $null = Wait-ScanNode 'Страница целиком' $button -Enabled $true -Seconds 45
    $node = Wait-ScanNode "$label страницы $Page" $image
    $box = $node.Current.BoundingRectangle
    if ($box.IsEmpty -or $box.Width -le 0 -or $box.Height -le 0) { throw "Collapsed page image $Page" }
    $null = Wait-ScanNode '3' $button
    if (Find-ScanNode '4' $button) { throw 'Unexpected fourth page' }
    return @{ page=$Page; width=[int]$box.Width; height=[int]$box.Height; offscreen=$node.Current.IsOffscreen }
}
function Open-ScanPageControls {
    if (Find-ScanNode '↷ 90°' $button) { return }
    # The summary includes the live count. Expand only this exact three-page summary.
    $nodes = $window.FindAll($descendants,[Windows.Automation.Condition]::TrueCondition)
    foreach ($node in $nodes) {
        if ($node.Current.Name -notmatch '^Страницы и сохранение\s*(3 стр\. · один PDF)?$') { continue }
        Assert-ScanOwner $node
        $pattern = $null
        if ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
            $pattern.Expand()
        } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
        } else { continue }
        $null = Wait-ScanNode '↷ 90°' $button -Enabled $true
        return
    }
    throw 'No expandable scanner page settings in the WebView'
}
function Enable-ScanOcr {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::CheckBox)
    $found = @($window.FindAll($descendants,$filter) | Where-Object { $_.Current.Name -match '^Поисковый OCR(\s|$)' })
    if ($found.Count -ne 1 -or !$found[0].Current.IsEnabled) { throw 'No unique search OCR checkbox' }
    Assert-ScanOwner $found[0]
    $toggle = $found[0].GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ([string]$toggle.Current.ToggleState -eq 'Off') { $toggle.Toggle() }
    Start-Sleep -Milliseconds 350
    if ([string]$toggle.Current.ToggleState -ne 'On') { throw 'OCR checkbox did not stay selected' }
}

function Set-ScanRole([string]$Role) {
    $chip = if ($Role -eq 'editor') { 'Режим редактора. Открыть настройки доступа' }
        else { 'Режим просмотра. Открыть настройки доступа' }
    if (!(Find-ScanNode $chip)) {
        Invoke-Scan 'Настройки'
        if ($Role -eq 'editor') { Invoke-Scan 'Войти в режим редактирования' }
        else { Invoke-Scan 'Перейти в режим просмотра' }
        $null = Wait-ScanNode $chip
    }
    Invoke-Scan 'Сканер документов'
    $null = Wait-ScanNode 'Открыть справку: Сканер документов'
    $null = Wait-ScanNode $chip
}
function Test-ScanDocument {
    $null = Wait-ScanNode 'Выбрать файл' $button -Enabled $true
    Invoke-ScanDialog 'Выбрать файл' $openTitle 'Cancel'
    $null = Wait-ScanNode 'Выбрать файл' $button -Enabled $true
    if (Find-ScanNode 'Заменить файл') { throw 'Cancel selected a document' }
    Write-ScanEvent 'cancel-open'
    Invoke-ScanDialog 'Выбрать файл' $openTitle 'Open' $source
    $first = Wait-ScanPage 1
    $null = Wait-ScanNode 'Заменить файл' $button -Enabled $true
    Write-ScanEvent 'open' 'pass' $first

    Invoke-Scan 'Показать оригинал'
    $null = Wait-ScanPage 1 -Original
    $null = Wait-ScanNode 'Маркер' -Enabled $false
    Invoke-Scan 'Показать обработку'
    $null = Wait-ScanPage 1
    $null = Wait-ScanNode 'Маркер' -Enabled $true
    Invoke-Scan 'На весь экран'
    Invoke-Scan 'Страница целиком'
    $null = Wait-ScanPage 1
    Invoke-Scan 'Закрыть полный экран'
    $null = Wait-ScanNode 'На весь экран'
    Write-ScanEvent 'original-tools-and-fullscreen'

    $measurements = @($first)
    foreach ($n in @(2,3,1,2)) {
        Invoke-Scan "$n"
        $measurements += Wait-ScanPage $n
    }
    Write-ScanEvent 'page-navigation' 'pass' $measurements
    Open-ScanPageControls
    Invoke-Scan '↷ 90°'
    $null = Wait-ScanNode '2 · 90°' $button
    $rotated = Wait-ScanPage 2
    $null = Wait-ScanNode 'Есть несохранённые изменения'
    Invoke-Scan '↶ Отменить'
    Wait-ScanNode '2 · 90°' $button -Gone
    $undo = Wait-ScanPage 2
    $null = Wait-ScanNode 'Исходный файл не изменяется'
    Invoke-Scan '↷ Повторить'
    $null = Wait-ScanNode '2 · 90°' $button
    $redo = Wait-ScanPage 2
    Write-ScanEvent 'rotate-undo-redo' 'pass' @{ rotation=$rotated; undo=$undo; redo=$redo }

    foreach ($attempt in @(1,2)) {
        Invoke-ScanDialog 'Заменить файл' $openTitle 'Cancel'
        $null = Wait-ScanPage 2
        $null = Wait-ScanNode '2 · 90°' $button
        $null = Wait-ScanNode 'Есть несохранённые изменения'
    }
    Write-ScanEvent 'cancel-replace-twice'

    $opposite = if ($mode -eq 'editor') { 'viewer' } else { 'editor' }
    foreach ($role in @($opposite,$mode)) {
        Set-ScanRole $role
        $null = Wait-ScanPage 2
        Open-ScanPageControls
        $null = Wait-ScanNode '2 · 90°' $button
        $null = Wait-ScanNode 'Есть несохранённые изменения'
    }
    Write-ScanEvent 'role-roundtrip' 'pass' @{ via=$opposite; page=2; degrees=90 }

    # A generated purple rectangle is the only permitted mark. No saved signatures or templates.
    Invoke-ScanDialog 'Добавить факсимиле' 'Выберите факсимиле' 'Open' $stamp
    $null = Wait-ScanNode 'Сохранить готовый пресет' $button -Enabled ($mode -eq 'editor')
    Invoke-Scan 'Печать · 40 мм'
    Invoke-Scan 'Зафиксировать'
    $null = Wait-ScanNode 'Изменить зафиксированное факсимиле Метка QA.png'
    Write-ScanEvent 'synthetic-mark-and-template-access' 'pass' @{ page=2; templateEnabled=($mode -eq 'editor') }
    Enable-ScanOcr
    Invoke-Scan 'Проверить итоговый вид'
    $preview = Wait-ScanNode 'Итоговый вид страницы 2' $image -Seconds 60
    $size = $preview.Current.BoundingRectangle
    if ($size.IsEmpty -or $size.Height -le 0 -or $size.Width -le 0) { throw 'Final preview is empty' }
    Invoke-Scan 'Вернуться к редактированию'
    Wait-ScanNode 'Итоговый вид страницы 2' $image -Gone
    Write-ScanEvent 'final-preview' 'pass' @{ width=[int]$size.Width; height=[int]$size.Height }

    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Cancel'
    $null = Wait-ScanNode 'Сохранить PDF' $button -Enabled $true
    $null = Wait-ScanNode 'Есть несохранённые изменения'
    if ((Test-Path -LiteralPath $outputPath) -or (Find-ScanNode 'Другой файл')) { throw 'Unexpected result after cancelling save' }
    Write-ScanEvent 'cancel-save'
    Invoke-ScanDialog 'Сохранить PDF' $saveTitle 'Save' $outputPath
    $null = Wait-ScanNode 'Другой файл' $button -Enabled $true -Seconds 135
    $null = Wait-ScanNode 'Настройки сохранены в PDF'
    $null = Wait-ScanNode 'Сведения о файле и распознанный текст'
    if (!(Test-Path -LiteralPath $outputPath -PathType Leaf)) { throw 'Saved PDF missing' }
    $proof = Test-ScanPdf $outputPath
    Write-ScanEvent 'saved-pixels-and-ocr' 'pass' $proof

    # Reopen through Scanner, never through the system PDF viewer.
    Invoke-Scan 'Другой файл'
    Invoke-ScanDialog 'Выбрать файл' $openTitle 'Open' $outputPath
    $null = Wait-ScanPage 1
    Invoke-Scan '2'
    $reopened = Wait-ScanPage 2
    $null = Wait-ScanNode 'Исходный файл не изменяется'
    if ((Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash -ne $proof.sha256) {
        throw 'Reopening modified the exported PDF'
    }
    Write-ScanEvent 'reopened-pdf' 'pass' $reopened

    Invoke-Scan 'Конвертер файлов'
    foreach ($attempt in @(1,2)) {
        Invoke-ScanDialog 'Добавить файлы' 'Выберите файлы для конвертации' 'Cancel'
        Invoke-ScanDialog 'Выбрать папку' 'Выберите папку для результатов конвертации' 'Cancel'
        $null = Wait-ScanNode 'Папка не выбрана'
        $null = Wait-ScanNode 'Конвертировать' $button -Enabled $false
        if (Find-ScanNode 'Файлы для конвертации') { throw 'Unexpected files after cancelling selection' }
    }
    Invoke-Scan 'Объединение файлов'
    $null = Wait-ScanNode 'Объедините документы'
    Invoke-Scan 'Обработка документа'
    $null = Wait-ScanPage 2
    Write-ScanEvent 'cancel-converter-pickers-twice-and-retain-page'
}

function Test-ScanSession([string]$Mode) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Previous application still running' }
    $webProcesses = @{}
    $folder = Join-Path $testRoot $Mode
    $env:SBK_TOOLS_WORKSPACE = Join-Path $folder 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $folder 'BrowserProfile'
    New-Item -ItemType Directory -Path $folder,$env:SBK_TOOLS_WORKSPACE,$env:WEBVIEW2_USER_DATA_FOLDER | Out-Null
    $outputPath = Join-Path $folder 'Проверено.pdf'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $failure = $null
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Installed scanner session exited prematurely' }
            $app.Refresh()
            $handle = $app.MainWindowHandle
            if ((Test-Path -LiteralPath $marker) -and $handle -ne [IntPtr]::Zero) { break }
            Start-Sleep -Milliseconds 160
        } while ($clock.Elapsed.TotalSeconds -lt 50)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $binary) {
            throw 'Unexpected scanner startup or executable'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Unexpected root window' }
        Invoke-Scan 'О программе'
        Invoke-Scan 'Техническая справка о сборке'
        $info = Wait-ScanNode 'Информация о сборке'
        $build = $info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if (!$build.Contains($Revision) -or
            !(Get-ChildItem -LiteralPath $env:WEBVIEW2_USER_DATA_FOLDER -Force | Select-Object -First 1) -or
            !(Get-ChildItem -LiteralPath $env:SBK_TOOLS_WORKSPACE -File -Recurse -Filter 'data.sqlite3' | Select-Object -First 1)) {
            throw 'Wrong scanner revision or missing isolated profile and workspace'
        }
        Set-ScanRole $Mode
        Write-ScanEvent 'isolated-start' 'pass' @{ elapsedMs=$clock.ElapsedMilliseconds; pid=$app.Id }
        Test-ScanDocument
    } catch {
        $failure = $_
        Write-ScanEvent 'document' 'error' @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$_.Exception.Message; trace=$_.ScriptStackTrace }
        throw
    } finally {
        try {
            $app.Refresh()
            if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
                throw 'Scanner session did not close normally'
            }
        } catch {
            Write-ScanEvent 'close' 'error' @{ reason=$_.Exception.Message }
            if (!$failure) { throw }
        } finally {
            foreach ($webProcess in $webProcesses.Values) { $webProcess.Dispose() }
            $app.Dispose()
        }
    }
}

$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
New-Item -ItemType Directory -Path $testRoot | Out-Null
$mode = 'fixture'
Write-ScanEvent 'image-only-source' 'pass' (Test-ScanPdf $source)
$before = @(Read-ScannerHashes)
$errorsByMode = @()
try {
    foreach ($mode in @('editor','viewer')) {
        try {
            Test-ScanSession $mode
            Write-ScanEvent 'closed'
        } catch {
            $reason = $_.Exception.Message
            $status = if ($reason -like 'BLOCKED *') { 'blocked' } else { 'error' }
            Write-ScanEvent 'session' $status @{ line=$_.InvocationInfo.ScriptLineNumber; reason=$reason }
            $errorsByMode += "$mode $reason"
        }
    }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    if (Compare-Object $before @(Read-ScannerHashes)) { throw 'Original PDF, PNG, upgrade databases or attachment changed' }
    $mode = 'fixture'
    Write-ScanEvent 'unchanged-sha256'
}
if ($errorsByMode.Count) { throw ($errorsByMode -join ' | ') }
