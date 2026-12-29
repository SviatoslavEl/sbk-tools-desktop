# Windows PowerShell 5.1. Read-only inspection of the synthetic installed update.
# Use only UIA descendants of the selected application and return to the staff list.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(Mandatory)][ValidateSet('update')][string]$Phase,
    [Parameter(Mandatory)][ValidateSet('editor','viewer')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run inside a disposable GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$fixture = Join-Path $base 'ProductData\staff\attachments\qa-proof.txt'
$expectedRevision = $env:CANDIDATE_COMMIT
$childProcess = Get-Process -Id $Child
$handle = $childProcess.MainWindowHandle
if ($handle -eq [IntPtr]::Zero -or $Revision -ne $expectedRevision -or
    $childProcess.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $base 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $base 'BrowserProfile') -or
    !(Test-Path -LiteralPath $fixture -PathType Leaf) -or
    [IO.File]::ReadAllText($fixture) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Expected the isolated application, browser profile and synthetic upgrade fixture'
}
$proofHash = (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','WindowsBase')
$dashboardRoot = [Windows.Automation.AutomationElement]::FromHandle($handle)
if ($dashboardRoot.Current.ProcessId -ne $Child) { throw 'Unexpected application window' }
$scope = [Windows.Automation.TreeScope]::Descendants
$buttons = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
$editor = $Mode -eq 'editor'
$chip = if ($editor) { 'Режим редактора. Открыть настройки доступа' } else { 'Режим просмотра. Открыть настройки доступа' }
$employee = 'Учебная карточка обновления'
$staffCard = if ($editor) { "Редактировать сотрудника $employee" } else { "Открыть сотрудника $employee" }

# upgrade_fixture.py sets two stages of 40000 and 60000 RUB. Only stage one was
# accepted. Its balance became overdue on 16 Dec. Stage two has no acceptance date.
$today = [datetime]::Today
$lateDays = ($today - [datetime]::new(2026,12,15)).Days
$remainingDays = ([datetime]::new(2027,1,16) - $today).Days
if ($lateDays -lt 1 -or $today.AddDays(60) -ge [datetime]::new(2029,1,1)) {
    throw 'The date-sensitive dashboard upgrade fixture needs new deadlines'
}
$paidThisMonth = $today.Year -eq 2026 -and $today.Month -eq 12
# From test.249 the home page distinguishes a checked receipt from a fully dated schedule.
# Keep the previous labels and all three drill-downs for older candidates.
$partialSchedule = $env:QA_SEPARATE_SCHEDULES -ceq 'true'
$turnoverTitle = if ($paidThisMonth) { 'Поступило за месяц · 15 000,00 ₽' } else { 'Поступило за месяц · 0,00 ₽' }
$overdueTitle = 'Просрочено · 25 000,00 ₽'
$zeroUpcoming = 'К получению за 30 дней · 0,00 ₽'
$turnover = $turnoverTitle
$overdue = $overdueTitle
$upcoming = $zeroUpcoming
$emptyQueue = 'В этой группе нет задач.'
if ($partialSchedule) {
    $turnover += ' · по журналу'
    $overdue += ' · по известным срокам'
    $upcoming = 'К получению за 30 дней · Нет расчёта'
    $emptyQueue = 'По доступным данным задач на этот срок нет.'
}
$details = [ordered]@{}
$details[$turnover] = $turnoverTitle
if (!$partialSchedule) { $details[$upcoming] = $upcoming }
$details[$overdue] = $overdueTitle
$payment = '00042 · АО «Пример» 10.12.2026 · Факт · поступление 15 000,00 ₽'
$late = "00042 · АО «Пример» 15.12.2026 · Расчёт · $lateDays дн. 25 000,00 ₽"
$task = "Уточнить оплату 25 000,00 ₽, просрочка $lateDays дн. " + [char]0x2014 + " 00042 · АО «Пример»"
$reminder = '00042 · 15.12.2026 · 25 000,00 ₽'
$storage = 'Хранилище и резервные копии'
$ending = $remainingDays -ge 0 -and $remainingDays -le 30
$clearItems = @('Неподписанные акты')
if (!$ending) { $clearItems += 'Договоры завершаются ≤ 30 дней' }
$clearItems += @('Истёкшие / истекающие документы','Открытые требования','Убыточные расчёты','Черновик расчёта')
$clear = "Без событий: $($clearItems.Count) из 7"
$overdueFilter = if ($remainingDays -lt 0) { 'Просрочено 2' } else { 'Просрочено 1' }
$emptyFilter = if ($remainingDays -eq 0) { 'В ближайшие 7 дней 0' } else { 'Сегодня 0' }
$allowed = @('Главная','Кадры','Открыть: Сотрудники',$emptyFilter,$overdueFilter,$task,$reminder,$late)
foreach ($key in $details.Keys) { $allowed += @($key,"Закрыть окно «$($details[$key])»") }

function Find-HomeNode([string]$Label) {
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    $node = $dashboardRoot.FindFirst($scope, $condition)
    if ($node -or !$Label.Contains('₽')) { return $node }
    # Money formats use both thin and ordinary non-breaking spaces. UIA can
    # collapse them. Only accept the complete button name, including currency.
    $expected = $Label -replace '\s+',''
    foreach ($candidate in $dashboardRoot.FindAll($scope, $buttons)) {
        if (($candidate.Current.Name -replace '\s+','') -ceq $expected) { return $candidate }
    }
}
function Wait-HomeNode([string]$Label, [switch]$Gone) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $node = Find-HomeNode $Label
            if ($Gone -and !$node) { return }
            if (!$Gone -and $node) { return $node }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React replaced a node during the query.
        }
        Start-Sleep -Milliseconds 140
    } while ($timer.ElapsedMilliseconds -lt 7500)
    throw "Dashboard element mismatch (absent=$Gone): $Label"
}
function Assert-HomeText([string[]]$Labels, [switch]$Gone, [string]$Heading) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $names = $dashboardRoot.FindAll($scope, [Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { $_.Current.Name }
            $joined = ($names -join '') -replace '\s+',''
            $mismatch = @($Labels | Where-Object { $joined.Contains(($_ -replace '\s+','')) -eq [bool]$Gone })
            # A substring of a longer tile or its close button is not a dialog title.
            if ($Heading -and ($names -replace '\s+','') -cnotcontains ($Heading -replace '\s+','')) {
                $mismatch += $Heading
            }
            if (!$mismatch.Count) { return }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # Text nodes can be replaced while asynchronous data is arriving.
        }
        Start-Sleep -Milliseconds 150
    } while ($timer.ElapsedMilliseconds -lt 7500)
    throw "Dashboard content mismatch (absent=$Gone): $($mismatch -join ', ')"
}
function Invoke-HomeButton([string]$Label) {
    if ($allowed -cnotcontains $Label) { throw "Unexpected dashboard action: $Label" }
    $node = Wait-HomeNode $Label
    if (!$node.Current.IsEnabled) { throw "Disabled dashboard action: $Label" }
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        throw "Unsupported dashboard action: $Label"
    }
}
function Set-HomeDisclosure([string]$Label, [bool]$Open) {
    if ($Label -cne $storage -and $Label -cne $clear) { throw 'Unexpected disclosure' }
    $node = Wait-HomeNode $Label
    $pattern = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        if ($Open) { $pattern.Expand() } else { $pattern.Collapse() }
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
        $pattern.Toggle()
    } else {
        $types = $node.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }
        throw "Unsupported dashboard disclosure: $Label ($($node.Current.ControlType.ProgrammaticName), $($types -join ', '))"
    }
}
function Open-Dashboard {
    Invoke-HomeButton 'Главная'
    $null = Wait-HomeNode 'Открыть справку: Главная'
    $null = Wait-HomeNode $chip
    foreach ($name in @($turnover,$overdue,$upcoming)) {
        $node = Wait-HomeNode $name
        $enabled = !$partialSchedule -or $name -cne $upcoming
        if ($node.Current.ControlType -ne [Windows.Automation.ControlType]::Button -or
            $node.Current.IsEnabled -ne $enabled) { throw "Dashboard button mismatch (enabled=$enabled): $name" }
    }
    if ($partialSchedule) {
        Wait-HomeNode $zeroUpcoming -Gone
        Assert-HomeText @('Поступления · Сверено 1 из 1','С начала договоров · 15 000,00 ₽','Проверьте график и сроки')
    }
    $null = Wait-HomeNode $reminder
    $null = Wait-HomeNode $clear
}
function Assert-HomeContract {
    $null = Wait-HomeNode 'Открыть справку: Контроль оплат'
    $null = Wait-HomeNode 'Условия и история'
    $null = Wait-HomeNode $chip
    Assert-HomeText @('Договор № 00042 · АО «Пример»','Осталось по цене 85 000',
        'Выполнено Нет данных','Принято 40%','Оплачено 15%')
    if ($partialSchedule) {
        Assert-HomeText @('Поступления сверены · дата не указана','График утверждён','Без срока · 1')
    }
}
function Assert-StaffReturn {
    $null = Wait-HomeNode 'Открыть справку: Кадры'
    $null = Wait-HomeNode $staffCard
    $null = Wait-HomeNode $chip
    Wait-HomeNode 'Открыть справку: Главная' -Gone
}

$null = Wait-HomeNode $chip
$activeClose = $null
$returned = $false
try {
    Open-Dashboard
    Assert-HomeText @('Сверено 1 из 1','Просроченные оплаты 1')
    Assert-HomeText @('Данные неполные','Есть несверенные договоры','На сверку') -Gone
    if ($ending) {
        $null = Wait-HomeNode "00042: $remainingDays дн."
        Assert-HomeText @('Договоры завершаются ≤ 30 дней 1')
    }
    Write-Host "PASS $Phase $Mode dashboard 1/1; $turnover; $overdue; $upcoming; remainingDays=$remainingDays"

    $idleText = $clearItems -join ' · '
    Assert-HomeText @($idleText) -Gone
    Set-HomeDisclosure $clear $true
    Assert-HomeText @($idleText)
    Set-HomeDisclosure $clear $false
    Assert-HomeText @($idleText) -Gone
    Write-Host "PASS $Phase $Mode dashboard $clear exact list expanded and collapsed"

    $backupLinks = @('Состояние резервных копий','Управление резервными копиями')
    foreach ($link in $backupLinks) { Wait-HomeNode $link -Gone }
    foreach ($cycle in 1..2) {
        Set-HomeDisclosure $storage $true
        foreach ($link in $backupLinks) {
            $node = Wait-HomeNode $link
            if (!$node.Current.IsEnabled) { throw "Disabled backup link: $link" }
        }
        Set-HomeDisclosure $storage $false
        foreach ($link in $backupLinks) { Wait-HomeNode $link -Gone }
    }
    Write-Host "PASS $Phase $Mode dashboard storage twice expanded and collapsed, both links available"

    foreach ($tile in $details.Keys) {
        $title = $details[$tile]
        $activeClose = "Закрыть окно «$title»"
        Invoke-HomeButton $tile
        $close = Wait-HomeNode $activeClose
        if ($partialSchedule) {
            if (!$close.Current.IsEnabled -or $close.Current.ControlType -ne [Windows.Automation.ControlType]::Button) {
                throw "Dashboard close button unavailable: $activeClose"
            }
            $count = if ($tile -eq $turnover -and !$paidThisMonth) { 0 } else { 1 }
            Assert-HomeText @("На $($today.ToString('dd.MM.yyyy')) · договоров $count") -Heading $title
        }
        if ($tile -eq $turnover -and $paidThisMonth) {
            $null = Wait-HomeNode $payment
        } elseif ($tile -eq $turnover -and $Revision -ne '7b8c091e35e9bb99a89747cb716db1156c6fcb54') {
            Assert-HomeText @('За месяц нет подтверждённых операций.')
        } elseif ($tile -eq $upcoming -or $tile -eq $turnover) {
            Assert-HomeText @('Нет операций по этому показателю.')
        } else {
            Invoke-HomeButton $late
            Assert-HomeContract
        }
        if ($tile -ne $overdue) { Invoke-HomeButton $activeClose }
        Wait-HomeNode $activeClose -Gone
        $activeClose = $null
        if ($tile -eq $overdue) { Open-Dashboard }
        $null = Wait-HomeNode $tile
        Write-Host "PASS $Phase $Mode dashboard details and return: $tile"
    }

    $null = Wait-HomeNode $task
    Invoke-HomeButton $emptyFilter
    $null = Wait-HomeNode $emptyQueue
    Wait-HomeNode $task -Gone
    Invoke-HomeButton $overdueFilter
    $null = Wait-HomeNode $task
    Wait-HomeNode $emptyQueue -Gone
    Write-Host "PASS $Phase $Mode dashboard queue $emptyFilter then $overdueFilter, $lateDays days late"

    foreach ($route in @($task,$reminder)) {
        Invoke-HomeButton $route
        Assert-HomeContract
        Open-Dashboard
        $null = Wait-HomeNode $route
        Write-Host "PASS $Phase $Mode dashboard to 00042, unknown progress, accepted 40%, paid 15%, balance 85000 and back: $route"
    }
    Invoke-HomeButton 'Открыть: Сотрудники'
    Assert-StaffReturn
    $returned = $true
} finally {
    if (!$returned) {
        if ($activeClose -and (Find-HomeNode $activeClose)) { Invoke-HomeButton $activeClose }
        if (!(Find-HomeNode 'Открыть справку: Кадры')) { Invoke-HomeButton 'Кадры' }
        Assert-StaffReturn
    }
    if ((Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash -ne $proofHash) {
        throw 'Dashboard actions changed the fixture attachment'
    }
}
Write-Host "PASS $Phase $Mode dashboard staff shortcut and access preserved, attachment unchanged revision=$Revision"
