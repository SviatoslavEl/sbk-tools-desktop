# Windows PowerShell 5.1. The source database is only opened read-only by upgrade_payments.py.
param([ValidatePattern('^[0-9a-f]{40}$')][string]$Revision = $env:CANDIDATE_COMMIT)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    !$Revision -or $Revision -cne $env:CANDIDATE_COMMIT) { throw 'Isolated Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$original = Join-Path $base 'ProductData\contract-experience\data.sqlite3'
$root = Join-Path $base 'PaymentCheck'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw 'Closed app and a fresh payment directory required' }
$sourceHash = (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash
. (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PaymentTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
$amountField = 'Сумма, RUB'
$confirmation = 'Основание подтверждения'
$documentNo = 'Номер документа'
$reasonField = 'Причина изменения'
$post = 'Записать платёж'
$closeEntry = 'Закрыть окно «Внести оплату»'
$discard = 'Закрыть без сохранения'
$keep = 'Закрыть окно «Закрыть без сохранения?»'
$editorChip = 'Режим редактора. Открыть настройки доступа'
$viewerChip = 'Режим просмотра. Открыть настройки доступа'
$issues = [Collections.Generic.List[string]]::new()

function Test-PaymentData([string]$Action, [string]$Phase) {
    python -I (Join-Path $PSScriptRoot 'upgrade_payments.py') $Action $Phase
    if ($LASTEXITCODE -ne 0) { throw "Payment evidence mismatch at $Action / $Phase" }
}
function Assert-PaymentOwner($Node = $null) {
    $app.Refresh()
    if ($app.HasExited -or $app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $app.Id -or $window.Current.NativeWindowHandle -ne $handle.ToInt32() -or
        $env:SBK_TOOLS_WORKSPACE -ne $workspace -or $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) {
        throw 'BLOCKED payment: unexpected child or workspace'
    }
    if (!$Node -or $Node.Current.ProcessId -eq $app.Id) { return }
    # A UIA descendant can be supplied by the isolated WebView2 browser.
    $id = $Node.Current.ProcessId
    if (!$webProcesses.ContainsKey($id)) {
        $control = Get-Process -Id $id -ErrorAction SilentlyContinue
        if (!$control -or $control.ProcessName -ine 'msedgewebview2' -or $control.StartTime -lt $app.StartTime) {
            throw 'BLOCKED payment: unexpected renderer'
        }
        $browserId = $id
        $verified = $false
        for ($depth=0; $depth -lt 4; $depth++) {
            $browser = Get-CimInstance Win32_Process -Filter "ProcessId = $browserId" -Property Name,ParentProcessId,CommandLine
            if (!$browser -or $browser.Name -ine 'msedgewebview2.exe') { break }
            if ($browser.ParentProcessId -eq $app.Id) {
                if ($browser.CommandLine -match '(?:^|\s)--user-data-dir=(?:"([^"]+)"|(\S+))') {
                    $dir = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                    $verified = ([IO.Path]::GetFullPath($dir).TrimEnd('\') + '\').StartsWith(($profilePath+'\'),[StringComparison]::OrdinalIgnoreCase)
                }
                break
            }
            $browserId = [int]$browser.ParentProcessId
        }
        if (!$verified) { throw 'BLOCKED payment: WebView2 profile or ancestry not confirmed' }
        $webProcesses[$id] = $control
    }
    if ($webProcesses[$id].HasExited -or $Node.Current.ProcessId -ne $id) { throw 'BLOCKED payment: renderer changed' }
}
function Get-PaymentNodes([string]$Label, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $window.FindAll($scope,$filter)
}
function Wait-PaymentNode([string]$Label, $Kind = $null, [switch]$Gone, [switch]$Enabled, [int]$Index = 0) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        try {
            $items = @(Get-PaymentNodes $Label $Kind)
            if ($Gone -and !$items.Count) { return }
            if (!$Gone -and $items.Count -gt $Index -and (!$Enabled -or $items[$Index].Current.IsEnabled)) {
                return $items[$Index]
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 110
    } while ($clock.ElapsedMilliseconds -lt 7500)
    throw "Payment UI timeout: $Label #$Index gone=$Gone enabled=$Enabled"
}
function Invoke-PaymentNode([string]$Label,$Kind = $null) {
    $node = Wait-PaymentNode $Label $Kind -Enabled
    Assert-PaymentOwner $node
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
    elseif ($Label -in @('Этапы','Поступления') -and
        $node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
        # WebView2 exposes the aria-pressed detail tabs as toggle buttons.
        if ($pattern.Current.ToggleState -ne [Windows.Automation.ToggleState]::On) { $pattern.Toggle() }
    }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
    elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) { $pattern.Expand() }
    else { throw "No payment UIA action for $Label" }
}
function Get-PaymentText {
    $items = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
    return (($items | ForEach-Object { $_.Current.Name }) -join '') -replace '\s',''
}
function Assert-PaymentText([string[]]$Expected) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        try {
            $text = Get-PaymentText
            $missing = @($Expected | Where-Object { !$text.Contains(($_ -replace '\s','')) })
            if (!$missing.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 130
    } while ($clock.ElapsedMilliseconds -lt 5500)
    throw "Missing payment text: $($missing -join ', ')"
}
function Test-PaymentField([string]$Label,[string]$Expected,[int]$Index = 0,[switch]$Write) {
    $inputNode = Wait-PaymentNode $Label $edit -Enabled -Index $Index
    if ($Write) {
        if ($Label -notin @($amountField,$confirmation,$documentNo,$reasonField,'Сумма части')) { throw 'Unexpected payment field' }
        Assert-PaymentOwner $inputNode
        $inputNode.SetFocus()
        $value = $inputNode.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        if ($value.Current.IsReadOnly) { throw "Read-only payment field $Label" }
        Assert-PaymentOwner $inputNode
        $value.SetValue($Expected)
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $inputNode = Wait-PaymentNode $Label $edit -Enabled -Index $Index
        $actual = $inputNode.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if ($Label -in @($amountField,'Сумма части')) {
            if (($actual -replace '\s','' -replace '[,.]00$','') -ceq $Expected) { return }
        } elseif ($actual -ceq $Expected) { return }
        Start-Sleep -Milliseconds 100
    } while ($clock.ElapsedMilliseconds -lt 3000)
    throw "Payment $Label #$Index expected $Expected, received $actual"
}
function Test-PaymentCard([string]$Phase) {
    $null = Wait-PaymentNode 'Условия и история' $button
    Invoke-PaymentNode 'Этапы' $button
    $data = @{
        plan=@('0','100000','0','40000','0','60000')
        partial=@('15','85000','15000','25000','0','60000')
        full=@('100','0','40000','0','60000','0')
        corrected=@('95','5000','40000','0','55000','5000')
        reversed=@('15','85000','15000','25000','0','60000')
    }[$Phase]
    Assert-PaymentText @('АО «Пример»','ООО «Демонстрация»','Выполнено70%','Принято40%',
        "Оплачено$($data[0])%","Осталосьпоцене$($data[1]),00₽",
        "40000,00₽$($data[2]),00₽$($data[3]),00₽","0,00₽$($data[4]),00₽$($data[5]),00₽")
    Write-Host "PASS payments UI $Phase work=70% accepted=40% paid=$($data[0])% left=$($data[1]) stages=$($data[3])/$($data[5])"
}
function Test-PaymentExcel([string]$Phase) {
    $path = Join-Path $root "$Phase.xlsx"
    $title = 'Сохранить отчёт по оплатам'
    try {
        if ($Phase -eq 'partial') {
            Invoke-PaymentNode 'В Excel' $button
            Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Cancel
            $null = Wait-PaymentNode 'В Excel' $button -Enabled
            if (Test-Path -LiteralPath $path) { throw 'Unexpected report after cancellation' }
            Test-PaymentData same $Phase
            Write-Host 'PASS payments cancelled Excel export did not create an output or change payment data'
        }
        Invoke-PaymentNode 'В Excel' $button
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Save -Path $path
        $clock = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 150
            if ((Test-Path -LiteralPath $path -PathType Leaf) -and (Get-Item -LiteralPath $path).Length -gt 0) { break }
        } while ($clock.ElapsedMilliseconds -lt 18000)
        $null = Wait-PaymentNode 'В Excel' $button -Enabled
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing workbook $Phase" }
        Test-PaymentData xlsx $Phase
    } catch {
        if ($_.Exception.Message -like 'BLOCKED*' -or !$window.Current.IsEnabled) { throw }
        $issues.Add("Excel $Phase $($_.Exception.Message)")
        Write-Warning $issues[$issues.Count-1]
    }
}
function Start-PaymentEntry([string]$Opening) {
    # The first command is in the contract toolbar, before the two per-stage commands.
    Invoke-PaymentNode 'Внести оплату' $button
    $null = Wait-PaymentNode $post $button -Enabled
    Test-PaymentField $amountField $Opening
}
function Test-PaymentDiscard {
    Start-PaymentEntry '100000'
    Test-PaymentField $amountField '12345' -Write
    Test-PaymentField $documentNo 'QA-NEVER-SAVE' -Write
    Invoke-PaymentNode 'Отмена' $button
    $null = Wait-PaymentNode $discard $button
    Invoke-PaymentNode $keep $button
    Wait-PaymentNode $discard $button -Gone
    Test-PaymentField $amountField '12345'
    Test-PaymentField $documentNo 'QA-NEVER-SAVE'
    Test-PaymentData same plan
    Write-Host 'PASS payments Cancel then decline closing retained amount and number, SQLite unchanged'
    $field = Wait-PaymentNode $documentNo $edit -Enabled
    Assert-PaymentOwner $field
    $field.SetFocus()
    Start-Sleep -Milliseconds 180
    Assert-PaymentOwner $field
    if ($field.Current.HasKeyboardFocus -and $field.Current.IsEnabled -and
        [PaymentTestFocus]::GetForegroundWindow() -eq $handle) {
        [Windows.Forms.SendKeys]::SendWait('{ESC}')
        $null = Wait-PaymentNode $discard $button
        Invoke-PaymentNode $keep $button
        Wait-PaymentNode $discard $button -Gone
        Test-PaymentField $amountField '12345'
        Test-PaymentData same plan
        Write-Host 'PASS payments Escape in focused document number then decline closing retained draft'
    } else {
        $issues.Add('BLOCKED payment Escape: input does not hold focus in the foreground child')
        Write-Warning $issues[$issues.Count-1]
    }
    Invoke-PaymentNode $closeEntry $button
    Invoke-PaymentNode $discard $button
    Wait-PaymentNode $post $button -Gone
    Test-PaymentData same plan
    Write-Host 'PASS payments X then discard closed entry without writing'
}
function Submit-Payment([string]$Label,[string]$Phase,[switch]$Double) {
    $target = Wait-PaymentNode $Label $button -Enabled
    Assert-PaymentOwner $target
    $action = $target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $action.Invoke()
    if ($Double) {
        # The second attempt must use the exact same object, never a button in a new form.
        $outcome = 'invoked'
        try { $action.Invoke() }
        catch [Windows.Automation.ElementNotAvailableException] { $outcome = 'removed' }
        catch [Windows.Automation.ElementNotEnabledException] { $outcome = 'disabled' }
        catch [System.Management.Automation.MethodInvocationException] {
            if ($_.Exception.InnerException -is [Windows.Automation.ElementNotAvailableException]) { $outcome = 'removed' }
            elseif ($_.Exception.InnerException -is [Windows.Automation.ElementNotEnabledException]) { $outcome = 'disabled' }
            else { throw }
        }
        Write-Host "QA_PAYMENT_SECOND_ATTEMPT $Phase $outcome"
    }
    Wait-PaymentNode $Label $button -Gone
    Wait-PaymentNode $confirmation $edit -Gone
    Test-PaymentData write $Phase
    Test-PaymentCard $Phase
    if ($Double) {
        Start-Sleep -Milliseconds 500
        Test-PaymentData same $Phase
        Write-Host "PASS payments second attempt $outcome, one transaction and no delayed duplicate"
    }
    Test-PaymentExcel $Phase
}
function Set-PaymentIdentity([string]$Number) {
    Test-PaymentField $documentNo $Number -Write
    Test-PaymentField $confirmation "QA $Number" -Write
}
function Open-PaymentReceipt([string]$Number,[string]$Amount,[string]$Command) {
    Invoke-PaymentNode 'Поступления' $button
    $expected = "Платёж№$Number·$Amount,00₽"
    Assert-PaymentText @($expected)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-PaymentOwner
        $controls = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
        foreach ($candidate in $controls) {
            $name = $candidate.Current.Name -replace '\s',''
            if ($name -cnotmatch ('^\d{2}\.\d{2}\.\d{4}·' + [regex]::Escape($expected) + '$')) { continue }
            Assert-PaymentOwner $candidate
            $pattern = $null
            if ($candidate.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
                $pattern.Expand()
            } elseif ($candidate.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
                $pattern.Invoke()
            } else { continue }
            Assert-PaymentText @("QA $Number")
            $null = Wait-PaymentNode $Command $button -Enabled
            if (@(Get-PaymentNodes $Command $button).Count -ne 1) { throw 'Ambiguous operation action' }
            Invoke-PaymentNode $Command $button
            Test-PaymentField $amountField $Amount
            return
        }
        Start-Sleep -Milliseconds 150
    } while ($clock.ElapsedMilliseconds -lt 5500)
    throw "Payment summary missing: $expected"
}
function Test-PaymentFirst {
    Test-PaymentData same plan
    Test-PaymentCard plan
    Test-PaymentExcel plan
    Test-PaymentDiscard
    Start-PaymentEntry '100000'
    Test-PaymentField $documentNo ''
    Test-PaymentField $amountField '15000' -Write
    Set-PaymentIdentity '001'
    Test-PaymentField 'Сумма части' '15000'
    Assert-PaymentText @('Распределено·15000,00₽','Осталось100000,00₽→85000,00₽')
    Submit-Payment $post partial -Double
}
function Test-PaymentRemainder {
    Test-PaymentData same partial
    Test-PaymentCard partial
    Write-Host 'PASS payments restart partial 15000, remaining 25000 and 85000'
    Start-PaymentEntry '85000'
    Set-PaymentIdentity '002'
    Test-PaymentField 'Сумма части' '25000'
    Test-PaymentField 'Сумма части' '60000' 1
    Assert-PaymentText @('Распределено·85000,00₽','Осталось85000,00₽→0,00₽')
    Submit-Payment $post full
    Open-PaymentReceipt '002' '85000' 'Скорректировать'
    Test-PaymentField $amountField '80000' -Write
    Test-PaymentField 'Сумма части' '55000' 1 -Write
    Set-PaymentIdentity '002C'
    Test-PaymentField $reasonField 'QA исправление' -Write
    Assert-PaymentText @('Распределено·80000,00₽','Осталось0,00₽→5000,00₽')
    Test-PaymentData same full
    Submit-Payment 'Записать корректировку' corrected
    Open-PaymentReceipt '002C' '80000' 'Оформить возврат'
    Set-PaymentIdentity '003'
    Test-PaymentField $reasonField 'QA возврат' -Write
    Assert-PaymentText @('Распределено·80000,00₽','Осталось5000,00₽→85000,00₽')
    Submit-Payment 'Записать возврат' reversed
}
function Open-PaymentCard {
    Invoke-PaymentNode 'Реестр договоров'
    Invoke-PaymentNode 'Этапы и оплаты по договору 00042' $button
    $null = Wait-PaymentNode 'Условия и история' $button
}
function Test-PaymentRestart {
    Test-PaymentData same reversed
    Test-PaymentCard reversed
    Invoke-PaymentNode 'Поступления' $button
    Assert-PaymentText @('Платёж№001·15000,00₽','Платёж№002·85000,00₽','Возврат№002C·-85000,00₽',
        'Платёж№002C·80000,00₽','Возврат№003·-80000,00₽','Сначаладоговора15000,00₽')
    Write-Host 'PASS payments restart: two receipts, correction pair, refund, net 15000'
    Invoke-PaymentNode 'Настройки'
    Invoke-PaymentNode 'Перейти в режим просмотра'
    $null = Wait-PaymentNode $viewerChip
    Open-PaymentCard
    Test-PaymentCard reversed
    foreach ($label in @('Внести оплату','+ Внести оплату',$post)) {
        if (@(Get-PaymentNodes $label $button | Where-Object { $_.Current.IsEnabled }).Count) {
            throw "Unexpected viewer command $label"
        }
    }
    Invoke-PaymentNode 'Поступления' $button
    Assert-PaymentText @('Платёж№001·15000,00₽','Возврат№003·-80000,00₽')
    Test-PaymentData same reversed
    Write-Host 'PASS payments viewer retained corrected journal, controls unavailable, database unchanged'
}
function Start-PaymentSession([string]$Stage) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Another SBK app is running' }
    $webProcesses = @{}
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'Payment app exited early' }
            Start-Sleep -Milliseconds 160
            $app.Refresh()
            $handle = $app.MainWindowHandle
        } while ((!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 45000)
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'Payment session did not start' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        Invoke-PaymentNode 'О программе'
        Invoke-PaymentNode 'Техническая справка о сборке'
        $info = Wait-PaymentNode 'Информация о сборке' $edit
        if (!$info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value.Contains($Revision)) {
            throw 'Unexpected payment build'
        }
        $null = Wait-PaymentNode $editorChip
        Write-Host "PASS payments isolated $Stage $Revision editor pid=$($app.Id)"
        Open-PaymentCard
        switch ($Stage) {
            'first' { Test-PaymentFirst }
            'remainder' { Test-PaymentRemainder }
            'restart' { Test-PaymentRestart }
        }
    } catch {
        Write-Warning "Payment test $Stage line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message) $($_.ScriptStackTrace)"
        if (!$app.HasExited -and $window -and $window.Current.ProcessId -eq $app.Id -and $window.Current.IsEnabled) {
            try {
                $detail = Get-PaymentText
                Write-Host ('QA_PAYMENTS_UI ' + $detail.Substring([Math]::Max(0,$detail.Length-1650)))
                if (@(Get-PaymentNodes $discard $button).Count) { Invoke-PaymentNode $discard $button }
                elseif (@(Get-PaymentNodes $confirmation $edit).Count -and @(Get-PaymentNodes 'Отмена' $button).Count -eq 1) {
                    Invoke-PaymentNode 'Отмена' $button
                    Start-Sleep -Milliseconds 400
                    if (@(Get-PaymentNodes $discard $button).Count) { Invoke-PaymentNode $discard $button }
                }
            } catch { Write-Warning "Payment diagnostic failed: $($_.Exception.Message)" }
        }
        throw
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $binary -or $app.MainWindowHandle -ne $handle -or
                !$app.CloseMainWindow() -or !$app.WaitForExit(15000))) {
            throw 'Payment child did not close normally'
        }
        foreach ($webProcess in $webProcesses.Values) { $webProcess.Dispose() }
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
    Test-PaymentData prepare plan
    foreach ($stage in @('first','remainder','restart')) { Start-PaymentSession $stage }
    Test-PaymentData same reversed
    if ($issues.Count) { throw ($issues -join ' | ') }
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne $sourceHash) {
        throw 'Original upgraded contract database changed'
    }
    Write-Host 'PASS payments original contract SQLite SHA-256 unchanged'
}
Write-Host "PASS payments installed editor and viewer $Revision with five verified XLSX reports"
