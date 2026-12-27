# Dot-sourced by upgrade_companies.ps1 -Attachments. Own window only.
# "Open" below accepts a selection in the native picker. Never invoke the document viewer.
function Select-CompanyFile([string]$Name = '', [switch]$Replace) {
    $command = if ($Replace) { 'Заменить файл' } else { 'Добавить файлы' }
    $title = if ($Replace) { 'Выберите замену документа' } else { 'Выберите документы компании' }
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
function Test-CompanyFiles([bool]$Restart) {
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
}
