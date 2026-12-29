# Windows PowerShell 5.1. Called from Test-LayoutRoute on the installed dashboard.
# The caller owns all window placement. UIA descendants only, no settings writes.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(Mandatory)][ValidateSet('update')][string]$Phase,
    [Parameter(Mandatory)][ValidateSet('editor','viewer')][string]$Mode,
    [Parameter(Mandatory)][string]$ProfileName
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $Revision -ne $env:CANDIDATE_COMMIT) { throw 'Expected an isolated Windows candidate job' }
$qaBase = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$app = Get-Process -Id $Child
if (!$layoutRoot -or $layoutRoot.Current.ProcessId -ne $Child -or $app.MainWindowHandle -ne $hwnd -or
    $app.Path -ne (Join-Path $qaBase 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $qaBase 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $qaBase 'BrowserProfile') -or
    !(Test-Path -LiteralPath (Join-Path $qaBase 'ProductData\staff\attachments\qa-proof.txt') -PathType Leaf)) {
    throw 'Expected the isolated dashboard in upgrade_layout.ps1'
}
$homeFrame = [SbkUpgradeWindow]::Read($hwnd,$Child)
$homeButtons = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
$localDay = [datetime]::Today
$lateDays = ($localDay - [datetime]::new(2026,12,15)).Days
$monthPaid = $localDay.Year -eq 2026 -and $localDay.Month -eq 12
$turnoverLabel = if ($monthPaid) { 'Поступило за месяц · 15 000,00 ₽' } else { 'Поступило за месяц · 0,00 ₽' }
$overdueLabel = 'Просрочено · 25 000,00 ₽'
$upcomingLabel = 'К получению за 30 дней · 0,00 ₽'
$customize = 'Настроить главную'
# The second instalment in upgrade_fixture has no known due date. Test the
# button's exact accessible name separately from the shorter dialog title.
$partialSchedule = $Revision -eq 'ca05dbd962279c3baf4e148870d4f344938befc5'
$titles = @{}
$titles[$customize] = $customize
$turnoverTitle = $turnoverLabel
$overdueTitle = $overdueLabel
if ($partialSchedule) {
    $turnoverLabel += ' · по журналу'
    $overdueLabel += ' · по известным срокам'
    $upcomingLabel = 'К получению за 30 дней · Нет расчёта'
}
$titles[$turnoverLabel] = $turnoverTitle
$titles[$overdueLabel] = $overdueTitle
$popupBody = [ordered]@{}
$popupBody[$customize] = @('Карточки блока «Контроль оплат»','По умолчанию','Отмена','Сохранить')
if ($monthPaid) {
    $popupBody[$turnoverLabel] = @('00042 · АО «Пример» 10.12.2026 · Факт · поступление 15 000,00 ₽')
} else {
    $emptyTurnover = if ($Revision -eq '7b8c091e35e9bb99a89747cb716db1156c6fcb54') {
        'Нет операций по этому показателю.'
    } else { 'За месяц нет подтверждённых операций.' }
    $popupBody[$turnoverLabel] = @($emptyTurnover)
}
$popupBody[$overdueLabel] = @("00042 · АО «Пример» 15.12.2026 · Расчёт · $lateDays дн. 25 000,00 ₽")
if (!$partialSchedule) {
    $popupBody[$upcomingLabel] = @('Нет операций по этому показателю.')
    $titles[$upcomingLabel] = $upcomingLabel
}
$homeChip = if ($Mode -eq 'viewer') { 'Режим просмотра. Открыть настройки доступа' } else { 'Режим редактора. Открыть настройки доступа' }

function Find-DashboardItem([string]$Name) {
    if (!$Name.Contains('₽')) {
        # The trigger can be a split button in WebView2. Other button names
        # can also appear on Text children. Prefer the actual Button node.
        $named = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty, $Name)
        $command = $layoutRoot.FindFirst($descendants, [Windows.Automation.AndCondition]::new($named,$homeButtons))
        if ($command) { return $command }
        return Find-LayoutNode $Name
    }
    # UIA may collapse the thin spaces in amounts or omit gaps between text nodes.
    $formatted = $Name -replace '(?<=\d) (?=\d{3},|₽)',[char]0x00a0
    $exact = Find-LayoutNode $formatted
    if ($exact -and $exact.Current.ControlType -eq [Windows.Automation.ControlType]::Button) { return $exact }
    $expectedName = $Name -replace '\s+',''
    foreach ($candidate in $layoutRoot.FindAll($descendants, $homeButtons)) {
        if (($candidate.Current.Name -replace '\s+','') -ceq $expectedName) { return $candidate }
    }
}
function Wait-DashboardItem([string]$Name, [switch]$Gone) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $found = Find-DashboardItem $Name
            if ($Gone -and !$found) { return }
            if (!$Gone -and $found) { return $found }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # A newly mounted dialog may have replaced the dashboard subtree.
        }
        Start-Sleep -Milliseconds 80
    } while ($clock.ElapsedMilliseconds -lt 4500)
    throw "Dashboard layout item mismatch (absent=$Gone): $Name"
}
function Get-DashboardBox([string]$Name) {
    $element = Wait-DashboardItem $Name
    $expectedDisabled = $partialSchedule -and $Name -ceq $upcomingLabel
    if ($element.Current.IsEnabled -eq $expectedDisabled) { throw "Unexpected availability of dashboard control: $Name" }
    if ($expectedDisabled -and $element.Current.ControlType -ne [Windows.Automation.ControlType]::Button) {
        throw "Expected a disabled forecast button: $Name"
    }
    $bounds = Read-LayoutBox $element $homeFrame
    if (!$bounds.visible -or $bounds.x -lt 0 -or $bounds.y -lt 0 -or
        ($bounds.x + $bounds.w) -gt $homeFrame.Client[0] -or
        ($bounds.y + $bounds.h) -gt $homeFrame.Client[1]) {
        throw "Dashboard control outside client: $Name ($($bounds.x),$($bounds.y) $($bounds.w)x$($bounds.h))"
    }
    return @($bounds.x,$bounds.y,$bounds.w,$bounds.h)
}
function Test-DashboardGroup([string[]]$Names) {
    $boxes = [ordered]@{}
    foreach ($name in $Names) {
        $box = @(Get-DashboardBox $name)
        foreach ($other in $boxes.Keys) {
            $previous = $boxes[$other]
            # Allow for half-pixel rounding at a shared CSS edge, never a 2px overlap.
            $dx = [Math]::Min(($box[0]+$box[2]),($previous[0]+$previous[2])) - [Math]::Max($box[0],$previous[0])
            $dy = [Math]::Min(($box[1]+$box[3]),($previous[1]+$previous[3])) - [Math]::Max($box[1],$previous[1])
            if ($dx -gt 1 -and $dy -gt 1) { throw "Dashboard controls overlap: $name / $other" }
        }
        $boxes[$name] = $box
    }
    return $boxes
}
function Invoke-DashboardPopupCommand([string]$Name) {
    if (!$popupBody.Contains($Name) -and $Name -notin @($titles.Values | ForEach-Object { "Закрыть окно «$_»" })) {
        throw "Unexpected popup command: $Name"
    }
    $item = Wait-DashboardItem $Name
    if (!$item.Current.IsEnabled) { throw "Disabled popup command: $Name" }
    $pattern = $null
    if ($Name -eq $customize -and
        $item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
        $pattern.Expand()
    } elseif ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($Name -eq $customize -and
        $item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
        $pattern.Toggle()
    } else {
        $types = $item.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }
        throw "Unsupported dashboard command: $Name ($($item.Current.ControlType.ProgrammaticName), $($types -join ', '))"
    }
    $measurement.actions[$Name] = $pattern.GetType().Name
}

$measurement = [ordered]@{
    revision=$Revision; phase=$Phase; mode=$Mode; profile=$ProfileName; screen=$homeFrame.Screen
    dpi=$homeFrame.Dpi; client=$homeFrame.Client; work=$homeFrame.Work; dialogs=[ordered]@{}; actions=[ordered]@{}; status='error'
}
try {
    $null = Wait-LayoutNode 'Открыть справку: Главная'
    $measurement.controls = Test-DashboardGroup @($homeChip,'Открыть сводку',$customize,$turnoverLabel,$overdueLabel,$upcomingLabel)
    if ($partialSchedule) {
        $null = Wait-DashboardItem 'Проверьте график и сроки'
        $measurement.disabled = $upcomingLabel
    }
    foreach ($title in $popupBody.Keys) {
        $close = "Закрыть окно «$($titles[$title])»"
        $null = Wait-DashboardItem $close -Gone
        try {
            Invoke-DashboardPopupCommand $title
            $null = Wait-DashboardItem $close
            Start-Sleep -Milliseconds 75
            $labels = @($close) + $popupBody[$title]
            $positions = Test-DashboardGroup $labels
        } finally {
            if (Find-DashboardItem $close) {
                Invoke-DashboardPopupCommand $close
                Wait-DashboardItem $close -Gone
            }
        }
        $null = Wait-DashboardItem $title
        $null = Wait-DashboardItem $homeChip
        $measurement.dialogs[$title] = $positions
    }
    $afterFrame = [SbkUpgradeWindow]::Read($hwnd,$Child)
    if ($afterFrame.Dpi -ne $homeFrame.Dpi -or $afterFrame.Maximized -ne $homeFrame.Maximized -or
        ($afterFrame.Client -join 'x') -ne ($homeFrame.Client -join 'x')) { throw 'Dashboard geometry changed' }
    $measurement.status = 'pass'
} catch {
    $measurement.reason = $_.Exception.Message
    throw
} finally {
    Write-Host ('QA_DASHBOARD_LAYOUT ' + (ConvertTo-Json -InputObject $measurement -Depth 6 -Compress))
}
