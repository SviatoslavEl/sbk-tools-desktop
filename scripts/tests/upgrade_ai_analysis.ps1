# Loaded only by upgrade_ai.ps1 -Phase Analysis. No action may submit text to a model.
$addDocument = 'Добавить PDF, DOC, DOCX или XLSX'
$note = 'Добавить текст или заметку'
$sourceName = 'Название источника'
$preview = 'Просмотреть текст'
$removeDoc = 'Удалить источник fixture.doc'
$closeRemove = 'Закрыть окно «Удалить источник?»'
$hiddenSheet = 'Лист Архив источника fixture.xlsx'
$analysisBlocked = [Collections.Generic.List[string]]::new()

function Test-AiAnalysisKey([string]$Label, [string]$Key, $Kind) {
    return ($Kind -eq $button -and $Label -eq 'Разбор документов' -and $Key -eq 'Space') -or
        ($Kind -eq $button -and $Label -eq $addDocument -and $Key -eq 'Tab') -or
        ($null -eq $Kind -and $Label -eq $note -and $Key -in @('BackTab','Enter')) -or
        ($null -eq $Kind -and $Label -eq $preview -and $Key -in @('Enter','Tab')) -or
        ($Kind -eq $edit -and $Label -eq $sourceName -and $Key -in @('Tab','End','Left','Right','Backspace')) -or
        ($Kind -eq $edit -and $Label -eq 'Текст' -and $Key -eq 'BackTab') -or
        ($Kind -eq $button -and $Label -eq $removeDoc -and $Key -in @('Space','Enter','Tab')) -or
        ($Kind -eq $button -and $Label -eq $closeRemove -and $Key -in @('Esc','Space')) -or
        ($Kind -eq [Windows.Automation.ControlType]::CheckBox -and $Label -eq $hiddenSheet -and $Key -in @('Space','Tab'))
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

function Wait-AiAnalysisFocus([string]$Label, $Kind) {
    $query = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Label),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    do {
        Assert-AiChild
        try {
            $item = $window.FindFirst($scope, $query)
            if ($item -and (!$Kind -or $item.Current.ControlType -eq $Kind) -and $item.Current.IsEnabled -and
                $item.Current.HasKeyboardFocus -and [AiTestFocus]::GetForegroundWindow() -eq $handle) {
                $stable++
                if ($stable -ge 3) { return $item }
            } else { $stable = 0 }
        } catch [Windows.Automation.ElementNotAvailableException] { $stable = 0 }
        Start-Sleep -Milliseconds 65
    } while ($timer.ElapsedMilliseconds -lt 1800)
    throw "Blocked unstable focus on $Label"
}

function Get-AiFocusDiagnostic {
    Assert-AiChild
    $front = [AiTestFocus]::GetForegroundWindow() -eq $handle
    $target = 'none'
    $state = 'Unavailable'
    try {
        $focused = $window.FindFirst($scope, [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
        if ($focused) {
            # Never log UI text outside the synthetic test labels.
            $target = $focused.Current.ControlType.ProgrammaticName
            if ($focused.Current.Name -in @($addDocument,$preview,$removeDoc,$closeRemove,$hiddenSheet,
                'Текст источника fixture.doc','Текст источника fixture.xlsx','Что нужно сделать','Отмена')) {
                $target += '/' + $focused.Current.Name
            }
        }
        $summary = $window.FindFirst($scope,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty,$preview))
        $pattern = $null
        if ($summary -and $summary.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
            $state = $pattern.Current.ExpandCollapseState.ToString()
        }
    } catch [Windows.Automation.ElementNotAvailableException] { $state = 'republished' }
    return "foreground=$front focused=$target disclosure=$state"
}

function Add-AiBlockedFocus([string]$Step) {
    $analysisBlocked.Add($Step)
    Write-Warning "BLOCKED AI $env:SBK_AI_CHECK_ROLE focus $Step $(Get-AiFocusDiagnostic)"
}

function Test-AiPreviewKeys([string]$Name) {
    # Retry only the initial Tab from the known adjacent control. Enter must
    # never toggle the disclosure twice, even if the Edit appears late.
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        $step = 'anchor Tab'
        try {
            if ($Name -ceq 'fixture.doc') {
                Send-AiKey $removeDoc Tab -Focus
            } else {
                Send-AiKey $hiddenSheet Tab ([Windows.Automation.ControlType]::CheckBox) -Focus
            }
            $step = 'Tab to preview'
            $null = Wait-AiAnalysisFocus $preview $null
            $step = 'preview Enter'
            Send-AiKey $preview Enter $null
            $step = 'preview Tab'
            Send-AiKey $preview Tab $null
            $step = 'Tab to source edit'
            $null = Wait-AiAnalysisFocus "Текст источника $Name" $edit
            Write-Host "PASS AI $env:SBK_AI_CHECK_ROLE focus $Name Tab to preview, Enter, Tab to exact source field attempt=$attempt"
            return $true
        } catch {
            Assert-AiChild
            $reason = $_.Exception.Message
            if ($reason -notlike 'Blocked *' -and $_.Exception -isnot [Windows.Automation.ElementNotAvailableException]) { throw }
            if ($attempt -eq 1 -and $step -in @('anchor Tab','Tab to preview')) {
                Write-Warning "AI $env:SBK_AI_CHECK_ROLE unstable $Name $step attempt=1 $(Get-AiFocusDiagnostic)"
                Start-Sleep -Milliseconds 320
                continue
            }
            Add-AiBlockedFocus "$Name $step attempt=$attempt"
            return $false
        }
    }
}

function Show-AiSourceForReadback([string]$Name) {
    # This independent UIA path earns no keyboard credit. An expanded summary
    # can precede its Edit in UIA. Never invoke it again while waiting.
    $fieldQuery = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,"Текст источника $Name"),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$edit))
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $method = 'already visible'
    do {
        Assert-AiChild
        if ($window.FindFirst($scope, $fieldQuery)) {
            Write-Host "AI $env:SBK_AI_CHECK_ROLE $Name independent readback via $method"
            return
        }
        if ($method -eq 'already visible' -and $clock.ElapsedMilliseconds -ge 650) {
            $summary = Wait-AiNode $preview $null -Enabled $true
            if (!$summary.Current.IsKeyboardFocusable) {
                $focusable = $window.FindFirst($scope, [Windows.Automation.AndCondition]::new(
                    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$preview),
                    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty,$true)))
                if ($focusable) { $summary = $focusable }
            }
            $pattern = $null
            Assert-AiChild
            if ($summary.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern) -and
                $pattern.Current.ExpandCollapseState.ToString() -ne 'LeafNode') {
                if ($pattern.Current.ExpandCollapseState.ToString() -eq 'Expanded') { $method = 'already expanded' }
                else { $method = 'UIA Expand'; $pattern.Expand() }
            } elseif ($summary.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
                $method = 'UIA Invoke'
                $pattern.Invoke()
            } else {
                $method = 'explicitly focused Enter'
                Send-AiKey $preview Enter $null -Focus
            }
        }
        Start-Sleep -Milliseconds 70
    } while ($clock.ElapsedMilliseconds -lt 6500)
    throw "AI $Name edit not exposed via $method $(Get-AiFocusDiagnostic)"
}

function Open-AiSource([ValidateSet('fixture.doc','fixture.xlsx')][string]$Name, [string]$Expected) {
    Assert-AiStubClosed
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-AiNode $addDocument
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Источник для ИИ — PDF, DOC, DOCX или XLSX' -Action Open -Path (Join-Path $fixtures $Name)
    Write-Host "AI $env:SBK_AI_CHECK_ROLE $Name picker returned after $($timer.ElapsedMilliseconds) ms $(Get-AiFocusDiagnostic)"
    $null = Wait-AiNode "Удалить источник $Name" $button -Enabled $true -TimeoutMs 32000
    $null = Wait-AiNode $addDocument $button -Enabled $true
    $null = Wait-AiNode $preview $null -Enabled $true
    Write-Host "AI $env:SBK_AI_CHECK_ROLE $Name source row ready after $($timer.ElapsedMilliseconds) ms $(Get-AiFocusDiagnostic)"
    if (!(Test-AiPreviewKeys $Name)) { Show-AiSourceForReadback $Name }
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

function Invoke-AiSourceControl([string]$Label, [string]$Key, [switch]$Focus) {
    $kind = if ($Label -eq $hiddenSheet) { [Windows.Automation.ControlType]::CheckBox } else { $button }
    try {
        Send-AiKey $Label $Key $kind -Focus:$Focus
        return $true
    } catch {
        # The input guard fails before sending anything. No fallback is allowed
        # after a key has been delivered or on an unexpected application child.
        Assert-AiChild
        if ($_.Exception.Message -notlike 'Blocked *' -or $Label -notin @($removeDoc,$closeRemove,$hiddenSheet)) { throw }
        Add-AiBlockedFocus "$Key on $Label"
        Invoke-AiNode $Label $kind
        Write-Host "AI $env:SBK_AI_CHECK_ROLE continued via UIA on $Label without keyboard credit"
        return $false
    }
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
    $null = Invoke-AiSourceControl $removeDoc Space -Focus
    foreach ($key in @('Esc','Space')) {
        $closedByKey = Invoke-AiSourceControl $closeRemove $key -Focus
        Wait-AiNode $closeRemove $button -Gone
        Assert-AiSource 'fixture.doc' $doc
        # Reopening without SetFocus proves the dialog restored focus to its own opener.
        $reopenedByKey = Invoke-AiSourceControl $removeDoc Enter
        $null = Wait-AiNode $closeRemove $button -Enabled $true
        if ($closedByKey -and $reopenedByKey) {
            Write-Host "PASS AI $role source retained and opener focus restored after $key on close button"
        } else { Write-Host "PASS AI $role source retained after cancellation via UIA, keyboard check incomplete" }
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
    $checkedByKey = Invoke-AiSourceControl $hiddenSheet Space -Focus
    Assert-AiSheet $true "$visible Старый расчёт QA18"
    $clearedByKey = Invoke-AiSourceControl $hiddenSheet Space -Focus
    Assert-AiSheet $false $visible
    Write-Host "PASS AI $role full DOC, XLSX visible/hidden/visible. Sheet Space on=$checkedByKey off=$clearedByKey"
    if ($analysisBlocked.Count) { throw "BLOCKED AI $role keyboard: $($analysisBlocked -join ', ')" }
    Write-Host "PASS AI $role all analysis keyboard checks"
}
