# The UI Automation scope is strictly the application window of the child process.
param([int]$Child, [string]$Revision, [string]$Phase)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'CI only' }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$process = Get-Process -Id $Child
if ($process.Path -ne (Join-Path $env:RUNNER_TEMP 'qa-upgrade\App\SBK-Tools-Fast.exe')) { throw 'Unexpected application path' }
$window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
function Find-Control([string]$Label) {
  $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.ElapsedMilliseconds -lt 20000) {
    $target = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $filter)
    if ($target) { return $target }
    Start-Sleep -Milliseconds 180
  }
  $window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) |
    Select-Object -First 10 | ForEach-Object { Write-Host $_.Current.ControlType.ProgrammaticName $_.Current.Name }
  throw "Missing UI element: $Label"
}
function Use-Control([string]$Label) {
  $control = Find-Control $Label
  $handler = $null
  if ($control.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$handler)) {
    $handler.Invoke()
  } elseif ($control.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$handler)) {
    $handler.Toggle()
  } elseif ($control.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$handler)) {
    $handler.Expand()
  } elseif ($control.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$handler)) {
    $handler.Select()
  } else {
    throw "Unsupported command: $Label ($($control.Current.ControlType.ProgrammaticName))"
  }
}
function Assert-Detail([string]$Expected) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.ElapsedMilliseconds -lt 10000) {
    $visibleText = $window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) |
      ForEach-Object { $_.Current.Name -replace '[\s\u00a0\u202f]+',' ' }
    # WebView2 can expose labels, separators and amounts as sibling text nodes.
    $line = (($visibleText -join ' ') -replace '\s+', ' ').Trim()
    if ($line -match $Expected) {
      Write-Host "Verified details: $($Matches[0])"
      return
    }
    Start-Sleep -Milliseconds 240
  }
  throw "Missing detail: $Expected. Card: $($line.Substring([Math]::Max(0, $line.Length-1900)))"
}

function Test-PaymentCard([string]$Mode) {
  Use-Control 'Реестр договоров'
  Use-Control 'Этапы и оплаты по договору 00042'
  $null = Find-Control 'Условия и история'
  Assert-Detail 'Осталось по цене 85 000([,.]00)?'
  Assert-Detail '40 000,00 ₽ 15 000,00 ₽ 25 000,00 ₽'
  Write-Host "PASS $Phase $Mode contract 00042 stage 25000 and total 85000 outstanding"
  $checks = @(
    @('Условия и история','Утверждено.*00042'),
    @('Расчёт','Как рассчитаны показатели'),
    @('Поступления','Платёж № 00222.*15 000'),
    @('Документы','Акт № 00001.*40 000'),
    @('График','Открыто по графику 85 000'),
    @('Этапы','Срок работ')
  )
  foreach ($pair in $checks) {
    Use-Control $pair[0]
    Assert-Detail $pair[1]
    Write-Host "PASS $Phase $Mode payment details $($pair[0])"
  }
  Use-Control 'Карточка договора'
  if ($Mode -eq 'editor') {
    $null = Find-Control 'Сохранить договор'
    Use-Control 'Закрыть карточку договора'
  } else {
    $null = Find-Control 'Договор 00042'
    $null = Find-Control 'Действующая цена'
    Use-Control 'Закрыть просмотр'
  }
  $null = Find-Control 'Этапы и оплаты по договору 00042'
  Write-Host "PASS $Phase $Mode return to registry and unchanged contract"
}
# Keep independent measurements even when a supplementary UI check fails.
# The workflow still fails on any reported issue after verifying the restart.
function Test-ExtraView([string]$View, [string]$Mode) {
  if ($Phase -ne 'update') { return }
  try {
    if ($View -eq 'dashboard') {
      & (Join-Path $PSScriptRoot 'upgrade_dashboard.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode $Mode
    } elseif ($View -eq 'contract') {
      & (Join-Path $PSScriptRoot 'upgrade_contract.ps1') -Child $Child -Revision $Revision -Mode $Mode
    } else { throw 'Unknown check' }
  } catch {
    $message = "$View $Mode $($_.Exception.Message) $($_.ScriptStackTrace)"
    Write-Warning $message
    Add-Content -LiteralPath (Join-Path $env:RUNNER_TEMP 'qa-supplement-errors.txt') -Value $message -Encoding UTF8
  }
}
Use-Control 'О программе'
Use-Control 'Техническая справка о сборке'
$info = Find-Control 'Информация о сборке'
$text = $info.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
if (-not $text.Contains($Revision)) { throw "Wrong installed application revision: $text" }
Write-Host "PASS $Phase installed UI revision $Revision"
$routes = @('Главная','ИИ-помощник','Закупки','Калькулятор','Коммерческие предложения','Сканер документов','Контрагенты','Реестр договоров','Контроль оплат','Центр состояния','Архив','Настройки','О программе','Кадры')
if ($Phase -ne 'initialize') {
  foreach ($screen in $routes) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Use-Control $screen
    $null = Find-Control "Открыть справку: $screen"
    Write-Host "PASS $Phase route to $screen in $($clock.ElapsedMilliseconds) ms"
  }
  $null = Find-Control 'Учебная карточка обновления'
  Write-Host "PASS $Phase staff record visible"
}

function Open-StaffItem {
  Use-Control 'Редактировать сотрудника Учебная карточка обновления'
  $null = Find-Control 'Сохранить карточку'
  $condition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Грейд'),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit))
  $field = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
  if (!$field) { throw 'No grade input' }
  return $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
if ($Phase -ne 'initialize') {
  $value = Open-StaffItem
  $before = switch ($Phase) { 'original' { '' } 'update' { 'Контроль 1' } 'restart' { 'Контроль 2' } }
  if ($value.Current.Value -ne $before) { throw "Unexpected grade in $Phase" }
  if ($Phase -ne 'restart') {
    $expected = if ($Phase -eq 'original') { 'Контроль 1' } else { 'Контроль 2' }
    $value.SetValue($expected)
    Start-Sleep -Milliseconds 400
    if ($value.Current.Value -ne $expected) { throw 'Value did not survive re-render' }
    Use-Control 'Сохранить карточку'
    $null = Find-Control 'Редактировать сотрудника Учебная карточка обновления'
    $again = Open-StaffItem
    if ($again.Current.Value -ne $expected) { throw 'Value did not survive save' }
  }
  Use-Control 'Закрыть карточку сотрудника'
  Write-Host "PASS $Phase staff field value after reopening"
  if ($env:ONLY_NATIVE_DIALOGS -eq 'true') {
    Write-Host "DIALOG TEST ONLY: isolated fixture verified, screen matrix runs separately in full acceptance"
    return
  }
  Test-PaymentCard 'editor'
  Test-ExtraView 'contract' 'editor'
}

# Exercise both UI modes before and after the upgrade, with a disposable unlocked folder.
if ($Phase -in @('original','update')) {
  Use-Control 'Настройки'
  Use-Control 'Перейти в режим просмотра'
  $null = Find-Control 'Войти в режим редактирования'
  foreach ($screen in $routes) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Use-Control $screen
    $null = Find-Control "Открыть справку: $screen"
    Write-Host "PASS $Phase viewer route to $screen in $($clock.ElapsedMilliseconds) ms"
  }
  Use-Control 'Открыть сотрудника Учебная карточка обновления'
  $null = Find-Control 'Закрыть просмотр'
  $save = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Сохранить карточку')
  $command = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $save)
  if ($command -and $command.Current.IsEnabled) { throw 'Save available to viewer' }
  Use-Control 'Закрыть просмотр'
  & (Join-Path $PSScriptRoot 'upgrade_staff.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode viewer
  Test-ExtraView 'dashboard' 'viewer'
  $viewerFailure = $null
  try {
    & (Join-Path $PSScriptRoot 'upgrade_layout.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode viewer
    if ($Phase -eq 'update' -or !$env:CANDIDATE_RUN) { & (Join-Path $PSScriptRoot 'upgrade_displays.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode viewer }
  } catch {
    $viewerFailure = $_
    Write-Warning $_
  }
  Test-PaymentCard 'viewer'
  Test-ExtraView 'contract' 'viewer'
  Use-Control 'Настройки'
  Use-Control 'Войти в режим редактирования'
  $null = Find-Control 'Перейти в режим просмотра'
  Use-Control 'Кадры'
  $null = Find-Control 'Редактировать сотрудника Учебная карточка обновления'
  Write-Host "PASS $Phase viewer card, no active save, editor reacquired"
  & (Join-Path $PSScriptRoot 'upgrade_staff.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode editor
  Test-ExtraView 'dashboard' 'editor'
  & (Join-Path $PSScriptRoot 'upgrade_layout.ps1') -Child $Child -Revision $Revision -Phase $Phase
  if ($Phase -eq 'update' -or !$env:CANDIDATE_RUN) { & (Join-Path $PSScriptRoot 'upgrade_displays.ps1') -Child $Child -Revision $Revision -Phase $Phase -Mode editor }
  if ($viewerFailure) { throw $viewerFailure }
}

if ($Phase -eq 'restart') {
  & (Join-Path $PSScriptRoot 'upgrade_backup.ps1') -Child $Child -Revision $Revision
}
