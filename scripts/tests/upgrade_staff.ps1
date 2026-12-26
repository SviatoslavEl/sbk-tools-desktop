# Windows PowerShell 5.1. Called on the staff list after the upgrade grade has been saved.
# The action list deliberately excludes save, restore, delete, export and opening a file.
param(
    [Parameter(Mandatory)][int]$Child,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(Mandatory)][ValidateSet('original','update')][string]$Phase,
    [Parameter(Mandatory)][ValidateSet('editor','viewer')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run inside a disposable GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$fixture = Join-Path $base 'ProductData\staff\attachments\qa-proof.txt'
$expectedRevision = if ($Phase -eq 'original') { 'def16fda08e106cb408a303143c24073f9540c98' } else { $env:CANDIDATE_COMMIT }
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
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$staffRoot = [Windows.Automation.AutomationElement]::FromHandle($handle)
if ($staffRoot.Current.ProcessId -ne $Child) { throw 'Unexpected application window' }
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
$checkbox = [Windows.Automation.ControlType]::CheckBox
$editor = $Mode -eq 'editor'
$chip = if ($editor) { 'Режим редактора. Открыть настройки доступа' } else { 'Режим просмотра. Открыть настройки доступа' }
$employee = 'Учебная карточка обновления'
$openCard = if ($editor) { "Редактировать сотрудника $employee" } else { "Открыть сотрудника $employee" }
$closeCard = if ($editor) { 'Закрыть карточку сотрудника' } else { 'Закрыть просмотр' }
$grade = if ($Phase -eq 'original') { 'Контроль 1' } else { 'Контроль 2' }
$mark = "Выбрать сотрудника $employee"
$historyTitle = "История изменений: $employee"
$historyClose = "Закрыть окно «$historyTitle»"
$restoreClose = 'Закрыть окно «Вернуть сохранённое состояние?»'
$archiveClose = 'Закрыть окно «Переместить карточку в архив?»'
$pickerClose = 'Закрыть окно «Подбор кадров под закупку»'
$discard = 'Закрыть без сохранения'
$document = 'Контрольный документ'
$roles = 'Состав по ролям · 0 из 1 позиций'
$allowed = @(
    $openCard, $closeCard, $mark, $historyTitle, $historyClose, $restoreClose, $archiveClose,
    $pickerClose, $discard, $document, $roles, 'Отмена', 'Сбросить фильтры', 'Проверить назначение',
    'Люди', 'Сертификаты', 'Штат подтверждён на дату · 0', 'Назначение на сверку · 1',
    'Подбор под закупку', 'Добавить роль', 'Все файлы'
)
if ($editor) { $allowed += @('Восстановить это состояние', "Архивировать $employee") }

function Find-StaffNode([string]$Name, $Kind = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Name)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    return $staffRoot.FindFirst($scope, $filter)
}
function Wait-StaffNode([string]$Name, $Kind = $null, [switch]$Gone) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $node = Find-StaffNode $Name $Kind
            if ($Gone -and !$node) { return }
            if (!$Gone -and $node) { return $node }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # The next render can replace the control between queries.
        }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw "Staff UIA transition failed for $Name (expected absent=$Gone)"
}
function Invoke-StaffAction([string]$Name, $Kind = $null) {
    if ($Name -notin $allowed -or $childProcess.HasExited -or $staffRoot.Current.ProcessId -ne $Child) {
        throw 'Invalid staff action or application window'
    }
    $node = Wait-StaffNode $Name $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled staff command: $Name" }
    $pattern = $null
    if ($Name -eq $roles -and $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        $pattern.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        throw "Unsupported staff command: $Name ($($node.Current.ControlType.ProgrammaticName))"
    }
}
function Assert-StaffButton([string]$Name, [bool]$Enabled) {
    $node = Wait-StaffNode $Name $button
    if ($node.Current.IsEnabled -ne $Enabled) { throw "Expected enabled=$Enabled for $Name" }
}
function Assert-StaffValue([string]$Name, [string]$Expected) {
    $node = Wait-StaffNode $Name $edit
    $value = $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if (!$node.Current.IsEnabled -or $value.Current.IsReadOnly -or $value.Current.Value -cne $Expected) {
        throw "Unexpected value or permissions in $Name"
    }
}
function Assert-StaffList([int]$Checked = 0) {
    $null = Wait-StaffNode 'Открыть справку: Кадры'
    $null = Wait-StaffNode $chip
    Assert-StaffButton $openCard $true
    $null = Wait-StaffNode "Экспорт ($Checked)"
    $row = Wait-StaffNode $mark $checkbox
    $state = $row.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if (!$row.Current.IsEnabled -or [int]$state.Current.ToggleState -ne $Checked) {
        throw "Expected selection $Checked in staff registry"
    }
    foreach ($name in @($closeCard, $historyClose, $pickerClose, $archiveClose, $restoreClose, $discard)) {
        if (Find-StaffNode $name $button) { throw "Unexpected open staff dialog: $name" }
    }
}
function Assert-StaffViewer {
    $null = Wait-StaffNode 'Закрыть просмотр'
    $null = Wait-StaffNode $grade
    $null = Wait-StaffNode 'Учебная организация'
    $null = Wait-StaffNode 'Проекты'
    $null = Wait-StaffNode '001'
    $null = Wait-StaffNode '2029-01-01'
    Assert-StaffButton 'Открыть qa-proof.txt' $true
    foreach ($name in @('Сохранить карточку','Заменить файл','Добавить назначение','Вернуть эту версию')) {
        $node = Find-StaffNode $name $button
        if ($node -and $node.Current.IsEnabled) { throw "Viewer could invoke $name" }
    }
    if (Find-StaffNode 'Грейд' $edit) { throw 'Unexpected grade editor in viewer card' }
}
function Close-StaffCard {
    Invoke-StaffAction $closeCard $button
    Wait-StaffNode $closeCard $button -Gone
}
function Test-StaffDraft {
    Invoke-StaffAction $openCard $button
    if ($editor) {
        Assert-StaffButton 'Сохранить карточку' $true
        Assert-StaffValue 'Грейд' $grade
        $draft = "Черновик $Phase"
        $field = Wait-StaffNode 'Грейд' $edit
        $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($draft)
        Start-Sleep -Milliseconds 300
        Assert-StaffValue 'Грейд' $draft
        Invoke-StaffAction $closeCard $button
        $null = Wait-StaffNode 'Закрыть без сохранения?'
        Assert-StaffButton $discard $true
        Invoke-StaffAction 'Отмена' $button
        Wait-StaffNode $discard $button -Gone
        Assert-StaffValue 'Грейд' $draft
        Assert-StaffButton 'Сохранить карточку' $true
        Invoke-StaffAction $closeCard $button
        $null = Wait-StaffNode 'Закрыть без сохранения?'
        Invoke-StaffAction $discard $button
        Wait-StaffNode $discard $button -Gone
        Wait-StaffNode $closeCard $button -Gone
        Assert-StaffList
        Invoke-StaffAction $openCard $button
        Assert-StaffValue 'Грейд' $grade
    } else {
        Assert-StaffViewer
    }
    Close-StaffCard
    Assert-StaffList
    if ($editor) {
        Write-Host "PASS $Phase $Mode staff draft: close X, cancel kept draft, discard and reopen restored $grade"
    } else {
        Write-Host "PASS $Phase $Mode staff card: $grade, attachment command, no editable grade or save"
    }
}

function Test-StaffCertificates {
    Invoke-StaffAction 'Сертификаты'
    $null = Wait-StaffNode $document $button
    foreach ($label in @('Числится в штате · 1','Есть файл · 1','Нет согласия · 1','Готовы к заявке · 0')) {
        $null = Wait-StaffNode $label
    }
    Invoke-StaffAction 'Штат подтверждён на дату · 0'
    $null = Wait-StaffNode 'Показать все виды'
    Wait-StaffNode $document $button -Gone
    Invoke-StaffAction 'Назначение на сверку · 1'
    $null = Wait-StaffNode $document $button
    Wait-StaffNode 'Показать все виды' -Gone
    Invoke-StaffAction 'Проверить назначение' $button
    if ($editor) {
        $null = Wait-StaffNode 'Юрлица, отделы и оформление'
        Assert-StaffValue 'Юрлицо *' 'Учебная организация'
        Assert-StaffValue 'Отдел *' 'Проекты'
        Assert-StaffValue 'Должность / роль *' 'Аналитик'
        Assert-StaffButton 'Удалить назначение Аналитик' $false
    } else {
        Assert-StaffViewer
    }
    Close-StaffCard
    $null = Wait-StaffNode 'Проверить назначение' $button
    Write-Host "PASS $Phase $Mode staff certificates: 0 confirmed, 1 needs review, employment details and return"
    Invoke-StaffAction $document $button
    if ($editor) {
        $null = Wait-StaffNode 'Сертификаты, удостоверения и допуски'
        Assert-StaffValue 'Название' $document
        Assert-StaffValue 'Серия / номер' '001'
        Assert-StaffValue 'Кем выдан' 'Демо'
        Assert-StaffButton 'Заменить файл' $true
        Invoke-StaffAction 'Все файлы' $button
        $null = Wait-StaffNode 'Все сохранённые файлы'
        $null = Wait-StaffNode 'qa-proof.txt'
    } else {
        Assert-StaffViewer
    }
    Close-StaffCard
    $null = Wait-StaffNode $document $button
    Invoke-StaffAction 'Люди'
    Assert-StaffList
    Write-Host "PASS $Phase $Mode staff certificates: document 001, qa-proof.txt and return to people"
}

function Test-StaffHistory {
    Invoke-StaffAction $historyTitle $button
    $null = Wait-StaffNode $historyClose
    Assert-StaffButton 'Восстановить это состояние' $editor
    $null = Wait-StaffNode 'Выбранное состояние'
    $null = Wait-StaffNode 'Грейд'
    $null = Wait-StaffNode $grade
    if ($Phase -eq 'update') { $null = Wait-StaffNode 'Контроль 1' }
    if ($editor) {
        # Only open and cancel the confirmation. Restoring a snapshot would append history.
        Invoke-StaffAction 'Восстановить это состояние' $button
        $null = Wait-StaffNode $restoreClose
        Assert-StaffButton 'Восстановить' $true
        Invoke-StaffAction $restoreClose $button
        Wait-StaffNode $restoreClose $button -Gone
        Assert-StaffButton 'Восстановить это состояние' $true
        $null = Wait-StaffNode $grade
    }
    Invoke-StaffAction $historyClose $button
    Wait-StaffNode $historyClose $button -Gone
    Assert-StaffList
    Write-Host "PASS $Phase $Mode staff history: saved grade differs from snapshot, restore enabled=$editor, no restore committed"
}

function Test-StaffSelection {
    $query = Find-StaffNode 'Поиск' $edit
    if (!$query) { $query = Wait-StaffNode 'ФИО, юрлицо, сертификат или номер' $edit }
    $field = $query.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($field.Current.IsReadOnly -or $field.Current.Value) { throw 'Expected empty staff filter' }
    Invoke-StaffAction $mark $checkbox
    Assert-StaffList 1
    $field.SetValue('ZzzNoStaffMatches9901')
    $null = Wait-StaffNode 'Ничего не найдено'
    Wait-StaffNode $openCard $button -Gone
    Wait-StaffNode $mark $checkbox -Gone
    Assert-StaffButton 'Экспорт (1)' $true
    Assert-StaffButton 'Снять выбор (1)' $true
    Invoke-StaffAction 'Сбросить фильтры' $button
    Assert-StaffList 1
    if ($field.Current.Value) { throw 'Staff text filter was not reset' }
    Invoke-StaffAction $mark $checkbox
    Assert-StaffList
    Write-Host "PASS $Phase $Mode staff selection: hidden row remained selected, filter reset, row checked, selection cleared"
}

function Test-StaffPicker {
    Invoke-StaffAction 'Подбор под закупку' $button
    $null = Wait-StaffNode $pickerClose
    Assert-StaffButton 'Разобрать исключения (1)' $true
    Assert-StaffButton 'Выбрать разрешённых' $false
    Assert-StaffButton 'Excel' $false
    Assert-StaffButton 'ZIP · выбранные файлы (0)' $false
    Invoke-StaffAction $roles
    $null = Wait-StaffNode 'Причины исключения · 1'
    Invoke-StaffAction 'Добавить роль' $button
    $null = Wait-StaffNode 'Состав по ролям · 0 из 2 позиций'
    Assert-StaffButton 'Выбрать разрешённых' $false
    Invoke-StaffAction $pickerClose $button
    Wait-StaffNode $pickerClose $button -Gone
    Assert-StaffList
    Invoke-StaffAction 'Подбор под закупку' $button
    $null = Wait-StaffNode $roles
    Wait-StaffNode 'Состав по ролям · 0 из 2 позиций' -Gone
    Invoke-StaffAction $pickerClose $button
    Wait-StaffNode $pickerClose $button -Gone
    Assert-StaffList
    Write-Host "PASS $Phase $Mode staff picker: one excluded, Excel/ZIP disabled, role slots 1 to 2, fresh picker reset"
}

function Test-StaffRights {
    foreach ($name in @("Архивировать $employee", 'Добавить человека', 'Добавить из файла', 'Обновить из файла')) {
        if ($editor) {
            Assert-StaffButton $name $true
        } else {
            $cmd = Find-StaffNode $name $button
            if ($cmd -and $cmd.Current.IsEnabled) { throw "Viewer could invoke $name" }
        }
    }
    if ($editor) {
        Invoke-StaffAction "Архивировать $employee" $button
        $null = Wait-StaffNode $archiveClose
        Assert-StaffButton 'В архив' $true
        Invoke-StaffAction $archiveClose $button
        Wait-StaffNode $archiveClose $button -Gone
    }
    Assert-StaffList
    Write-Host "PASS $Phase $Mode staff access: add/import/update/archive enabled=$editor, no archive committed"
}

function Reset-StaffList {
    # Never leave the next scenario behind a dialog or a filter. Inner confirmations first.
    foreach ($label in @($restoreClose, $historyClose, $archiveClose, $pickerClose, $discard)) {
        if (Find-StaffNode $label $button) {
            Invoke-StaffAction $label $button
            Wait-StaffNode $label $button -Gone
        }
    }
    if (Find-StaffNode $closeCard $button) {
        Invoke-StaffAction $closeCard $button
        Start-Sleep -Milliseconds 350
        if (Find-StaffNode $discard $button) { Invoke-StaffAction $discard $button }
        Wait-StaffNode $discard $button -Gone
        Wait-StaffNode $closeCard $button -Gone
    }
    if (Find-StaffNode 'Владельцы · 1') {
        Invoke-StaffAction 'Люди'
        $null = Wait-StaffNode $openCard
    }
    if (Find-StaffNode 'Сбросить фильтры' $button) {
        Invoke-StaffAction 'Сбросить фильтры' $button
        $null = Wait-StaffNode $openCard
    }
    $box = Wait-StaffNode $mark $checkbox
    if ([int]$box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -eq 1) {
        Invoke-StaffAction $mark $checkbox
    }
    Assert-StaffList
}

Assert-StaffList
$issues = [Collections.Generic.List[string]]::new()
foreach ($scenario in @('Rights','Draft','Certificates','History','Selection','Picker')) {
    try {
        & "Test-Staff$scenario"
    } catch {
        $message = "$Phase $Mode staff $scenario at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
        Write-Warning $message
        $issues.Add($message)
        Reset-StaffList
    }
}
# Independently verify the original saved grade through another opening after all operations.
try {
    Invoke-StaffAction $openCard $button
    if ($editor) { Assert-StaffValue 'Грейд' $grade } else { Assert-StaffViewer }
    Close-StaffCard
} finally {
    Reset-StaffList
}
if ((Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash -cne $proofHash) {
    throw 'The synthetic attachment changed during staff checks'
}
if ($issues.Count) { throw ($issues -join ' | ') }
Write-Host "PASS $Phase $Mode staff restored people list, original grade and attachment checksum intact ($Revision)"
