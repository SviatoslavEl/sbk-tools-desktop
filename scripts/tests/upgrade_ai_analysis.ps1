# Loaded only by upgrade_ai.ps1 -Phase Analysis. No action may submit text to a model.
$addDocument = 'Добавить PDF, DOC, DOCX или XLSX'
$note = 'Добавить текст или заметку'
$sourceName = 'Название источника'
$preview = 'Просмотреть текст'
$removeDoc = 'Удалить источник fixture.doc'
$closeRemove = 'Закрыть окно «Удалить источник?»'
$hiddenSheet = 'Лист Архив источника fixture.xlsx'

function Test-AiAnalysisKey([string]$Label, [string]$Key, $Kind) {
    return ($Kind -eq $button -and $Label -eq 'Разбор документов' -and $Key -eq 'Space') -or
        ($Kind -eq $button -and $Label -eq $addDocument -and $Key -eq 'Tab') -or
        ($null -eq $Kind -and $Label -eq $note -and $Key -in @('BackTab','Enter')) -or
        ($null -eq $Kind -and $Label -eq $preview -and $Key -eq 'Enter') -or
        ($Kind -eq $edit -and $Label -eq $sourceName -and $Key -in @('Tab','End','Left','Right','Backspace')) -or
        ($Kind -eq $edit -and $Label -eq 'Текст' -and $Key -eq 'BackTab') -or
        ($Kind -eq $button -and $Label -eq $removeDoc -and $Key -in @('Space','Enter')) -or
        ($Kind -eq $button -and $Label -eq $closeRemove -and $Key -in @('Esc','Space')) -or
        ($Kind -eq [Windows.Automation.ControlType]::CheckBox -and $Label -eq $hiddenSheet -and $Key -eq 'Space')
}

function Assert-AiStubClosed {
    $marker = Join-Path $fixtures ($env:SBK_AI_CHECK_ROLE + '.closed')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $marker -PathType Leaf) -and $timer.ElapsedMilliseconds -lt 2500) {
        Start-Sleep -Milliseconds 60
    }
    if ([IO.File]::ReadAllText($marker) -cne $env:SBK_AI_CHECK_ENDPOINT.Split('/')[-1]) {
        throw 'The probe listener must be closed before opening a file'
    }
}

function Assert-AiSource([string]$Name, [string]$Expected) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $field = Get-AiValue "Текст источника $Name"
        $actual = ($field.Current.Value -replace '\s+',' ').Trim()
        if ($actual -ceq $Expected) { return }
        Start-Sleep -Milliseconds 80
    } while ($timer.ElapsedMilliseconds -lt 12000)
    throw "Wrong file content: $Name actual length=$($actual.Length), expected length=$($Expected.Length)"
}

function Open-AiSource([ValidateSet('fixture.doc','fixture.xlsx')][string]$Name, [string]$Expected) {
    Assert-AiStubClosed
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-AiNode $addDocument
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Источник для ИИ — PDF, DOC, DOCX или XLSX' -Action Open -Path (Join-Path $fixtures $Name)
    $null = Wait-AiNode "Удалить источник $Name" $button -Enabled $true -TimeoutMs 32000
    Send-AiKey $preview Enter $null -Focus
    Assert-AiSource $Name $Expected
    Write-Host "PASS AI $env:SBK_AI_CHECK_ROLE installed picker and complete normalized $Name text in $($timer.ElapsedMilliseconds) ms"
}

function Assert-AiSheet([bool]$Included, [string]$Expected) {
    Assert-AiSource 'fixture.xlsx' $Expected
    $node = Wait-AiNode $hiddenSheet ([Windows.Automation.ControlType]::CheckBox) -Enabled $true
    $state = $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState
    $want = if ($Included) { 'On' } else { 'Off' }
    if ($state.ToString() -cne $want) { throw 'Hidden sheet selection disagrees with source text' }
    Write-Host "PASS AI $env:SBK_AI_CHECK_ROLE XLSX hidden sheet included=$Included with matching complete text"
}

function Test-AiAnalysis {
    $role = $env:SBK_AI_CHECK_ROLE
    Open-AiHistory ($role -ceq 'editor')
    Invoke-AiNode 'Настроить подключение'
    Assert-AiValue 'Модель' ''
    Set-AiValue 'Адрес сервиса' $env:SBK_AI_CHECK_ENDPOINT
    Invoke-AiNode 'Проверить подключение'
    $null = Wait-AiNode 'Модель подключена'
    Assert-AiValue 'Модель' 'qa-offline'
    Assert-AiStubClosed
    Invoke-AiNode 'Свернуть подключение'
    Send-AiKey 'Разбор документов' Space -Focus
    Wait-AiNode $composer $edit -Gone
    $null = Wait-AiNode $addDocument $button -Enabled $true
    Write-Host "PASS AI $role opened analysis via Space after local simulation ended"
    Send-AiKey $addDocument Tab -Focus
    Send-AiKey $note BackTab $null
    Send-AiKey $addDocument Tab
    Send-AiKey $note Enter $null
    Set-AiValue $sourceName 'QA 1x2'
    Send-AiKey $sourceName Tab $edit -Focus
    Send-AiKey 'Текст' BackTab $edit
    foreach ($key in @('End','Left','Left','Right','Backspace')) { Send-AiKey $sourceName $key $edit }
    Assert-AiValue $sourceName 'QA 12'
    Set-AiValue $sourceName ''
    Write-Host "PASS AI $role analysis Tab, Shift+Tab, Enter, End, Left/Right and Backspace with exact readback"

    $doc = 'Проверка источника QA771 Сумма 1398,72 руб.'
    Open-AiSource 'fixture.doc' $doc
    Send-AiKey $removeDoc Space -Focus
    foreach ($key in @('Esc','Space')) {
        Send-AiKey $closeRemove $key -Focus
        Wait-AiNode $closeRemove $button -Gone
        Assert-AiSource 'fixture.doc' $doc
        # Reopening without SetFocus proves the dialog restored focus to its own opener.
        Send-AiKey $removeDoc Enter
        $null = Wait-AiNode $closeRemove $button -Enabled $true
        Write-Host "PASS AI $role source retained and opener focus restored after $key on close button"
    }
    Invoke-AiNode 'Удалить'
    Wait-AiNode $closeRemove $button -Gone
    Wait-AiNode $removeDoc $button -Gone
    Wait-AiNode 'Текст источника fixture.doc' $edit -Gone
    $null = Wait-AiNode $addDocument $button -Enabled $true
    Write-Host "PASS AI $role removed only the in-memory DOC source"

    $visible = 'Текущая цена 13841.25'
    Open-AiSource 'fixture.xlsx' $visible
    Assert-AiSheet $false $visible
    Send-AiKey $hiddenSheet Space ([Windows.Automation.ControlType]::CheckBox) -Focus
    Assert-AiSheet $true "$visible Старый расчёт QA18"
    Send-AiKey $hiddenSheet Space ([Windows.Automation.ControlType]::CheckBox) -Focus
    Assert-AiSheet $false $visible
}
