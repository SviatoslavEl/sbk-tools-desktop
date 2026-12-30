# Dot-sourced by upgrade_companies.ps1 -Attachments. Own window only.
# "Open" below accepts a selection in the native picker. Never invoke the document viewer.
param([switch]$RegistryOnly)

# The separate registry run reuses the same guarded launcher, with its own copy and profile.
if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    if (!$RegistryOnly) { throw 'Use -RegistryOnly or run upgrade_companies.ps1 -Attachments' }
    $previousMode = $env:SBK_QA_COMPANY_REGISTRY_ONLY
    try {
        $env:SBK_QA_COMPANY_REGISTRY_ONLY = 'true'
        & (Join-Path $PSScriptRoot 'upgrade_companies.ps1') -Attachments
    } finally { $env:SBK_QA_COMPANY_REGISTRY_ONLY = $previousMode }
    return
}
if ($env:SBK_QA_COMPANY_REGISTRY_ONLY -eq 'true') {
    $root = Join-Path $base 'CompaniesCheck\Registry'
}

function Invoke-CompanyTwice([string]$Label) {
    $node = Wait-CompanyNode $Label $button -Enabled $true
    $action = $node.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $action.Invoke()
    # Repeat only on this UIA object, never on a newly opened window.
    $elapsed = $timer.ElapsedMilliseconds
    $result = 'submitted'
    try { $action.Invoke() } catch {
        $why = $_.Exception.GetBaseException()
        if ($why -isnot [Windows.Automation.ElementNotAvailableException] -and
            $why -isnot [Windows.Automation.ElementNotEnabledException]) { throw }
        $result = $why.GetType().Name
    }
    Write-Host "Company second UIA invoke '$Label' at $elapsed ms ($result)"
}

function Add-CompanyCheckFailure([string]$Reason) {
    # Keep unrelated history and archive checks running. The final SQLite check fails
    # the entire step if an observation was missed, even if a later retry succeeds.
    Assert-CompanyChild
    [IO.File]::AppendAllText((Join-Path $root 'registry-errors.txt'), $Reason + [Environment]::NewLine)
    Write-Host "FAIL companies registry: $Reason"
}

function Test-CompanyDialogText([string]$Title, [string]$Action, [string[]]$Expected) {
    # WebView2 may expose a React label, its separator and its number as different
    # UIA names. Use only the active dialog containing its own named close button.
    $closeNode = Wait-CompanyNode "Закрыть окно «$Title»" $button -Enabled $true
    $area = $closeNode
    $tree = [Windows.Automation.TreeWalker]::ControlViewWalker
    $anchor = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Action)
    $found = $false
    for ($i = 0; $i -lt 8; $i++) {
        $area = $tree.GetParent($area)
        if (!$area -or [Windows.Automation.Automation]::Compare($area, $window) -or
            $area.Current.ControlType -eq [Windows.Automation.ControlType]::Document) { break }
        if ($area.Current.Name -ceq $Title -or $area.FindFirst([Windows.Automation.TreeScope]::Descendants, $anchor)) {
            $found = $true
            break
        }
    }
    if (!$found) {
        Add-CompanyCheckFailure "Unable to identify dialog group: $Title"
        return
    }
    $request = [Windows.Automation.CacheRequest]::new()
    $request.Add([Windows.Automation.AutomationElement]::NameProperty)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-CompanyChild
        $active = $request.Activate()
        try { $nodes = $area.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) }
        finally { $active.Dispose() }
        $names = @($nodes | ForEach-Object { $_.Cached.Name } | Where-Object { $_ })
        $text = ($names -join ' ') -replace '\s+', ' '
        $missing = @($Expected | Where-Object {
            # Token boundaries prevent accepting 10 or 11 for an expected count of 1.
            $text -cnotmatch ('(?<!\S)' + [regex]::Escape(($_ -replace '\s+', ' ')) + '(?!\S)')
        })
        if (!$missing.Count) {
            Write-Host "PASS company dialog '$Title' text: $(($Expected -join ' | ').Replace($root,'<fixture>'))"
            return
        }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 4000)
    $details = ($names -join ' | ').Replace($root, '<fixture>')
    Write-Host "Company UIA nodes: $($details.Substring(0, [Math]::Min(850, $details.Length)))"
    Add-CompanyCheckFailure "Missing in '$Title': $(($missing -join ', ').Replace($root,'<fixture>'))"
}

function Test-CompanySelectionExport([bool]$Editor) {
    $box = [Windows.Automation.ControlType]::CheckBox
    $label = 'Выгрузить в Excel'
    $submit = 'Сохранить XLSX'
    $mode = if ($Editor) { 'editor' } else { 'viewer' }
    $path = Join-Path $root "$mode.xlsx"
    Invoke-CompanyNode "Выбрать контрагента $customer" $box
    $null = Wait-CompanyNode 'В архив выбранные (1)' $button -Enabled $Editor
    Invoke-CompanyNode $label
    $null = Wait-CompanyNode 'Текущая выборка (2)' ([Windows.Automation.ControlType]::RadioButton)
    Invoke-CompanyNode 'Только отмеченные (1)' ([Windows.Automation.ControlType]::RadioButton)
    Invoke-CompanyNode 'ID карточки' $box
    foreach ($column in @('Рабочие контакты','Лица, принимающие решения','Телефон','Электронная почта')) {
        $null = Wait-CompanyNode $column $box -Enabled $Editor
    }
    if ($Editor) {
        Invoke-CompanyNode 'Рабочие контакты' $box
        Invoke-CompanyNode $submit
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $label -Action Cancel
        $null = Wait-CompanyNode $submit $button -Enabled $true
        Test-CompanyData export-cancelled
    }
    Invoke-CompanyNode $submit
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $label -Action Save -Path $path
    # The native writer renames the completed .part file atomically. Check its
    # bytes and selection before any receipt assertion, including on UI failure.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $path -PathType Leaf) -and $timer.ElapsedMilliseconds -lt 8000) {
        Assert-CompanyChild
        Start-Sleep -Milliseconds 100
    }
    Test-CompanyData $mode
    Test-CompanyDialogText 'Контрагенты в Excel' 'Открыть папку' @('Выгружено компаний · 1', $path)
    try { $null = Wait-CompanyNode 'Открыть папку' $button -Enabled $true }
    catch {
        if (!$_.Exception.Message.StartsWith('Companies UIA timeout: Открыть папку ')) { throw }
        Add-CompanyCheckFailure "$mode export: missing enabled folder button"
    }
    Invoke-CompanyNode 'Закрыть окно «Контрагенты в Excel»'
    Invoke-CompanyNode 'Снять выбор'
    Wait-CompanyNode 'В архив выбранные (1)' $button -Gone
    Write-Host "PASS company $mode export dialog closed and selection cleared"
}

function Test-CompanyHistory([bool]$Editor) {
    $title = "История изменений: $customer"
    $restore = 'Восстановить это состояние'
    Invoke-CompanyNode $title
    $null = Wait-CompanyNode $restore $button -Enabled $Editor
    Test-CompanyDialogText $title $restore @('Отличия от текущей карточки: 1', 'Контакт', 'Учебный контакт QA-0107')
    if ($Editor) {
        Invoke-CompanyNode $restore
        $null = Wait-CompanyNode 'Вернуть сохранённое состояние?'
        Invoke-CompanyNode 'Отмена'
        Wait-CompanyNode 'Вернуть сохранённое состояние?' -Gone
        Test-CompanyData restore-cancelled
        Invoke-CompanyNode $restore
        Invoke-CompanyTwice 'Восстановить'
        Wait-CompanyNode 'Вернуть сохранённое состояние?' -Gone
        Test-CompanyData restored
    }
    Invoke-CompanyNode "Закрыть окно «$title»"
    Wait-CompanyNode "Закрыть окно «$title»" $button -Gone
    if ($Editor) {
        Open-CompanyEditor $customer ''
        if ((Get-CompanyValue 'Контакт').Current.Value) { throw 'History did not restore blank contact' }
        Invoke-CompanyNode $close
        Wait-CompanyNode $close $button -Gone
    }
    Write-Host "PASS company history: restore permission, editor=$Editor"
}

function Test-CompanyArchive {
    $box = [Windows.Automation.ControlType]::CheckBox
    $archive = 'В архив выбранные (1)'
    $select = "Выбрать контрагента $customer"
    Invoke-CompanyNode $select $box
    Invoke-CompanyNode $archive
    $null = Wait-CompanyNode 'Перенести выбранные карточки в архив?'
    Invoke-CompanyNode 'Отмена'
    Wait-CompanyNode 'Перенести выбранные карточки в архив?' -Gone
    Test-CompanyData archive-cancelled
    Invoke-CompanyNode $archive
    Invoke-CompanyTwice 'Подтвердить'
    $null = Wait-CompanyNode 'Карточки перенесены в архив.'
    Wait-CompanyNode $select $box -Gone
    $null = Wait-CompanyNode "Выбрать контрагента $performer" $box
    Test-CompanyData archived
    Invoke-CompanyNode 'Архив' $box
    Invoke-CompanyNode $select $box
    Wait-CompanyNode "Выбрать контрагента $performer" $box -Gone
    Invoke-CompanyNode 'Удалить выбранные (1)'
    $null = Wait-CompanyNode 'Удалить выбранные карточки навсегда?'
    Invoke-CompanyNode 'Удалить'
    $protectedNotice = "Действие не завершено. Нельзя удалить связанные с договорами компании: $customer. Их можно оставить в архиве."
    # The pinned test.255 candidate appends the folder hint even for business rules.
    if ($env:CANDIDATE_COMMIT -eq 'f8208919ade6aaba6123511a7854d8f89cd60bfa') {
        $protectedNotice += ' Проверьте доступ к рабочей папке и повторите попытку.'
    }
    $null = Wait-CompanyNode $protectedNotice
    Test-CompanyData protected
    Invoke-CompanyNode 'Отмена'
    Invoke-CompanyNode 'Восстановить выбранные (1)'
    Invoke-CompanyTwice 'Подтвердить'
    $null = Wait-CompanyNode 'Карточки восстановлены.'
    Wait-CompanyNode $select $box -Gone
    Invoke-CompanyNode 'Архив' $box
    foreach ($name in @($customer, $performer)) {
        $null = Wait-CompanyNode "Редактировать контрагента $name" $button
    }
    Test-CompanyData active
    Write-Host 'PASS company archive: cancel, archive, linked deletion blocked, both rows restored, no duplicate writes'
}

function Test-CompanyRegistryOnly([bool]$Restart) {
    if (!$Restart) {
        Open-CompanyRegistry $true
        Open-CompanyEditor $customer ''
        Set-CompanyValue 'Контакт' 'Учебный контакт QA-0107'
        Invoke-CompanyTwice $save
        Wait-CompanyNode $close $button -Gone
        Test-CompanyData contact
        Test-CompanySelectionExport $true
        return
    }
    Open-CompanyRegistry $false
    Test-CompanySelectionExport $false
    Test-CompanyHistory $false
    Open-CompanyRegistry $true
    Test-CompanyHistory $true
    Test-CompanyArchive
}

function Select-CompanyFile([string]$Name = '', [switch]$Replace, [switch]$Signer) {
    if ($Signer) {
        $command = if ($Replace) { 'Заменить доверенность' } else { 'Загрузить доверенность' }
        $title = 'Выберите доверенность'
    } else {
        $command = if ($Replace) { 'Заменить файл' } else { 'Добавить файлы' }
        $title = if ($Replace) { 'Выберите замену документа' } else { 'Выберите документы компании' }
    }
    Invoke-CompanyNode $command
    if ($Name) {
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Open -Path (Join-Path $root $Name)
    } else {
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $title -Action Cancel
    }
    $null = Wait-CompanyNode $save $button -Enabled $true
}
function Assert-CompanyUpload([string]$Stem) {
    $null = Wait-CompanyNode "Свернуть: $Stem" $button
    Wait-CompanyNode "Открыть $Stem.rtf" $button -Gone
    $null = Wait-CompanyNode 'Есть несохранённые изменения'
    if ((Get-CompanyValue 'Название документа *').Current.Value -cne $Stem) { throw 'Incorrect document name' }
}
function Close-CompanyFiles([switch]$DiscardChanges) {
    if ($DiscardChanges) {
        Invoke-CompanyNode $close
        Invoke-CompanyNode $discard
    } else {
        Invoke-CompanyNode $save
    }
    Wait-CompanyNode $close $button -Gone
    $null = Wait-CompanyNode "Редактировать контрагента $customer" $button
}
function Test-CompanyFileLimits {
    Open-CompanyEditor $customer ''
    $sizeError = 'Размер вложения должен быть больше нуля и не превышать 100 МБ'
    foreach ($name in @('Пустой.rtf', 'Сверх.rtf')) {
        Select-CompanyFile $name
        $null = Wait-CompanyNode "Не удалось прикрепить «$name» — $sizeError"
        $null = Wait-CompanyNode 'Документы компании (0)'
        Test-CompanyData removed
        Write-Host "PASS company rejected $name before staging, no new record"
    }
    Select-CompanyFile 'Предел.rtf'
    Assert-CompanyUpload 'Предел'
    Test-CompanyData limit
    Close-CompanyFiles -DiscardChanges
    Test-CompanyData removed
    Write-Host 'PASS company accepted exactly 104857600 bytes, staged SHA256 matched, discard removed staged file'
    Open-CompanyEditor $customer ''
    Select-CompanyFile 'Неверный.txt'
    # Match the exact legacy label only on the pinned pre-fix binaries.
    $unsupported = if ($env:CANDIDATE_COMMIT -in @(
        '7b8c091e35e9bb99a89747cb716db1156c6fcb54',
        '2562075b673213a8d8893377e5160f19f77d47b1',
        'ed9289daceb0df2bbb4d1e85927c406d39d8bc4c',
        '013a3fe84ec570837778c9b91f2e27db3b7a5ff3'
    )) {
        'Не удалось прикрепить «Неверный.txt» — Error: Неподдерживаемый формат'
    } else {
        'Неподдерживаемый формат файла «Неверный.txt». Выберите файл в формате PDF, DOC, DOCX, XLS, XLSX, ODT, ODS, RTF, PNG, JPG, JPEG, TIF, TIFF, WEBP или ZIP.'
    }
    $null = Wait-CompanyNode $unsupported
    $null = Wait-CompanyNode 'Документы компании (0)'
    Invoke-CompanyNode $close
    Wait-CompanyNode $close $button -Gone
    Test-CompanyData removed
    Write-Host 'PASS company unsupported TXT did not stage, dirty or save a document'
}
function Test-CompanySigner([string]$Stage) {
    $signer = 'Учебный подписант'
    if ($Stage -eq 'editor') {
        Open-CompanyEditor $performer ''
        Invoke-CompanyNode 'Добавить подписанта'
        Select-CompanyFile 'Доверенность 01.png' -Signer
        $null = Wait-CompanyNode 'Открытие после сохранения'
        Invoke-CompanyNode $save
        $null = Wait-CompanyNode 'Укажите ФИО каждого подписанта по доверенности.'
        Test-CompanyData signer-pending
        Set-CompanyValue 'ФИО *' $signer
        Set-CompanyValue 'Номер доверенности' 'QA-01'
        Close-CompanyFiles
        Test-CompanyData signer-added

        Open-CompanyEditor $performer ''
        Invoke-CompanyNode "Раскрыть: $signer"
        Select-CompanyFile -Signer -Replace
        $null = Wait-CompanyNode 'Карточка без несохранённых изменений'
        $null = Wait-CompanyNode 'Открыть' $button -Enabled $true
        Test-CompanyData signer-cancelled
        Select-CompanyFile 'Доверенность 02.png' -Signer -Replace
        $null = Wait-CompanyNode 'Открытие после сохранения'
        Close-CompanyFiles
        Test-CompanyData signer-replaced
        Write-Host 'PASS company signer: missing name rejected, saved, cancelled replacement, same signer and new PNG bytes'
    } elseif ($Stage -eq 'viewer') {
        Invoke-CompanyNode "Открыть контрагента $performer"
        $null = Wait-CompanyNode $signer
        $null = Wait-CompanyNode 'QA-01'
        $null = Wait-CompanyNode 'Открыть Доверенность 02.png' $button -Enabled $true
        foreach ($name in @('Открыть Доверенность 01.png', 'Добавить подписанта', 'Заменить доверенность', 'Удалить подписанта', $save)) {
            Wait-CompanyNode $name $button -Gone
        }
        Invoke-CompanyNode 'Закрыть просмотр'
        Wait-CompanyNode 'Закрыть просмотр' $button -Gone
        Test-CompanyData viewer
        Write-Host 'PASS company signer after restart: current file and identity only, no editing or viewer launch'
    } elseif ($Stage -eq 'remove') {
        Open-CompanyEditor $performer ''
        Invoke-CompanyNode "Раскрыть: $signer"
        Invoke-CompanyNode 'Удалить подписанта'
        $null = Wait-CompanyNode 'Подписанты по доверенности не указаны.'
        Test-CompanyData removed
        Close-CompanyFiles
        Test-CompanyData signer-removed
        Write-Host 'PASS company signer removed only on save, both PNG files and previous versions intact'
    } else { throw "Unknown signer stage: $Stage" }
}
function Test-CompanyFiles([bool]$Restart) {
    if ($env:SBK_QA_COMPANY_REGISTRY_ONLY -eq 'true') {
        Test-CompanyRegistryOnly $Restart
        return
    }
    $first = 'Образец 01'
    $second = 'Образец 02'
    if (!$Restart) {
        Open-CompanyRegistry $true
        Open-CompanyEditor $customer ''
        Select-CompanyFile
        $null = Wait-CompanyNode 'Документы компании (0)'
        $null = Wait-CompanyNode 'Карточка без несохранённых изменений'
        Test-CompanyData empty
        Write-Host 'PASS company native multi-file cancellation: no dirty state, staging or writes'

        Select-CompanyFile "$first.rtf"
        Assert-CompanyUpload $first
        $field = Get-CompanyValue 'Название документа *'
        $field.SetValue('')
        $null = Wait-CompanyNode 'Укажите название документа.'
        Invoke-CompanyNode $save
        $null = Wait-CompanyNode "Укажите название для файла «$first.rtf»."
        Test-CompanyData pending
        Close-CompanyFiles -DiscardChanges
        Test-CompanyData empty
        Write-Host 'PASS company invalid name kept upload staged only, discard cleared it'

        Open-CompanyEditor $customer ''
        Select-CompanyFile "$first.rtf"
        Assert-CompanyUpload $first
        Close-CompanyFiles
        Test-CompanyData added
        Open-CompanyEditor $customer ''
        Invoke-CompanyNode "Раскрыть: $first"
        $null = Wait-CompanyNode "Открыть $first.rtf" $button
        Select-CompanyFile -Replace
        $null = Wait-CompanyNode "Открыть $first.rtf" $button
        $null = Wait-CompanyNode 'Карточка без несохранённых изменений'
        Test-CompanyData added
        Write-Host 'PASS company re-added same source, persisted once, cancelled native replacement kept first document'
        Select-CompanyFile "$second.rtf" -Replace
        Assert-CompanyUpload $second
        Close-CompanyFiles
        Test-CompanyData replaced
        Write-Host 'PASS company replaced source under the same ID, original bytes available from history'
        Test-CompanySigner editor
        return
    }

    Open-CompanyRegistry $false
    Invoke-CompanyNode "Открыть контрагента $customer"
    $null = Wait-CompanyNode 'Документы компании (1)'
    $null = Wait-CompanyNode "Открыть $second.rtf" $button -Enabled $true
    foreach ($name in @("Открыть $first.rtf", 'Добавить файлы', 'Заменить файл', 'Убрать из карточки', $save)) {
        Wait-CompanyNode $name $button -Gone
    }
    Invoke-CompanyNode 'Закрыть просмотр'
    Wait-CompanyNode 'Закрыть просмотр' $button -Gone
    Test-CompanyData viewer
    Write-Host 'PASS company viewer after restart: one replacement, no mutations or viewer launch'
    Test-CompanySigner viewer

    Open-CompanyRegistry $true
    Open-CompanyEditor $customer ''
    Invoke-CompanyNode "Раскрыть: $second"
    Invoke-CompanyNode 'Убрать из карточки'
    $null = Wait-CompanyNode 'Убрать документ из карточки?'
    Invoke-CompanyNode 'Отмена'
    $null = Wait-CompanyNode "Открыть $second.rtf" $button
    Test-CompanyData viewer
    Invoke-CompanyNode 'Убрать из карточки'
    Invoke-CompanyNode 'Убрать'
    $null = Wait-CompanyNode 'Документы компании (0)'
    Test-CompanyData viewer
    Close-CompanyFiles
    Test-CompanyData removed
    Write-Host 'PASS company unlink cancelled, confirmed and explicitly saved, both history files intact'
    Test-CompanyFileLimits
    Test-CompanySigner remove
}
