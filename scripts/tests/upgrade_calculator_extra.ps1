# Dot-sourced by upgrade_calculator.ps1. Each role uses its own post-restart backup.
function Test-CalculatorCopies {
    $failures = [Collections.Generic.List[string]]::new()
    foreach ($role in @('viewer','editor')) {
        $sandbox = Join-Path $root "Exchange\$role"
        $workspace = Join-Path $sandbox 'ProductData'
        $profilePath = Join-Path $sandbox 'BrowserProfile'
        $folder = Join-Path $sandbox 'Пример обмена расчётами\Проверка длинного пути с пробелами\Стоимость и налоги'
        if (Test-Path -LiteralPath $sandbox) { throw 'New calculator exchange directory required' }
        $env:SBK_TOOLS_WORKSPACE = $workspace
        $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
        try {
            Test-CalculatorData copy $role
            Start-CalculatorSession $true $role
            Test-CalculatorData exit $role
        } catch {
            $failures.Add("$role calculator exchange line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)")
            Write-Warning $failures[$failures.Count-1]
            if ($_.Exception.Message -like 'BLOCKED*' -or
                (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue)) { throw }
        } finally {
            $env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
            $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'BrowserProfile'
        }
    }
    if ($failures.Count) { throw ($failures -join ' | ') }
}

$calculatorSteps = @('1. Задача','2. Расходы','3. Условия','4. Конкуренты','5. Итог')

function Select-CalculatorStepFromHint([ValidateRange(1,5)][int]$Hint, [ValidateRange(1,5)][int]$Step, [switch]$FocusHint) {
    # WebView2 may report IsKeyboardFocusable=False on every untouched button
    # after loading a record. Walk the real tab order from the hint immediately
    # after the five buttons. Never send a key to an unexpected focused node.
    Send-CalculatorKey "Подсказка к шагу $Hint" BackTab $null -Focus:$FocusHint
    for ($j = $calculatorSteps.Count; $j -gt $Step; $j--) {
        Send-CalculatorKey $calculatorSteps[$j-1] BackTab
    }
    Send-CalculatorKey $calculatorSteps[$Step-1] Enter
    $null = Wait-CalculatorNode "Подсказка к шагу $Step" $null $true
}

function Test-CalculatorHints([string]$Role) {
    $tips = @('Укажите себестоимость, включён ли в неё НДС','Добавьте логистику, комиссию площадки',
        'Если есть агент, соисполнители, валютные закупки','При наличии предложений конкурентов',
        'Проверьте цену, прибыль и предупреждения')
    # Escape has just returned focus to the closed menu. Use its actual Tab
    # successor instead of asking UIA to refocus the already selected step.
    Send-CalculatorKey 'Действия с расчётом' Tab $null
    for ($i = 0; $i -lt $calculatorSteps.Count; $i++) {
        $summary = "Подсказка к шагу $($i+1)"
        if ($i -eq 0) {
            # Send-CalculatorKey checks focus, enablement, foreground HWND and
            # the process before Enter. No fallback to a different step.
            Send-CalculatorKey $calculatorSteps[$i] Enter
            $null = Wait-CalculatorNode $summary $null $true
            Write-Host "PASS calculator $Role Tab from the dismissed actions menu reached the task step"
        } else {
            Select-CalculatorStepFromHint $i ($i+1)
        }
        Assert-CalculatorText @($tips[$i]) -Gone
        # Enter keeps focus on the selected step. Walk forward to the hint
        # through all remaining steps and check HasKeyboardFocus on each one.
        for ($j = $i; $j -lt $calculatorSteps.Count; $j++) {
            Send-CalculatorKey $calculatorSteps[$j] Tab
        }
        Send-CalculatorKey $summary Enter $null
        Assert-CalculatorText @($tips[$i])
        Send-CalculatorKey $summary Space $null
        Assert-CalculatorText @($tips[$i]) -Gone
        Write-Host "PASS calculator $Role hint $($i+1) opened with Enter, correct text, closed with Space"
    }
    Select-CalculatorStepFromHint 5 1
    Test-CalculatorField $nameField $title
    Test-CalculatorField $cost '25 000,4'
    Test-CalculatorField $offer '183 000,61'
    if ($Role -eq 'viewer') {
        $summary = 'Локальный расчёт в режиме просмотра'
        Send-CalculatorKey $summary Space $null -Focus
        Assert-CalculatorText @('Сохранение в общую базу и автоматическая запись черновика отключены.')
        Send-CalculatorKey $summary Enter $null
        Assert-CalculatorText @('Сохранение в общую базу и автоматическая запись черновика отключены.') -Gone
        Write-Host 'PASS calculator viewer disclosure explains save restrictions and closes'
    }
}

function Test-CalculatorKeyOrder([string]$Role) {
    Send-CalculatorKey $cost Tab $edit -Focus
    Send-CalculatorKey $offer BackTab $edit
    Send-CalculatorKey $cost Up $edit
    Test-CalculatorField $cost '25 000,41'
    Assert-CalculatorText @('Прибыль 50 000,09 ₽')
    $null = Wait-CalculatorNode $save $button ($Role -eq 'editor')
    Send-CalculatorKey $cost Down $edit
    Test-CalculatorField $cost '25 000,4'
    Assert-CalculatorText @('Прибыль 50 000,10 ₽')
    $null = Wait-CalculatorNode $save $button $false
    Write-Host "PASS calculator $Role Tab and reverse Tab, arrow keys change profit by one kopeck and restore it"
    $menu = 'Действия с расчётом'
    Send-CalculatorKey $menu Enter $null -Focus
    $null = Wait-CalculatorNode 'Импорт' $button $true
    Send-CalculatorKey $menu Tab $null
    Send-CalculatorKey 'Импорт' Tab
    Send-CalculatorKey 'Экспорт' BackTab
    Send-CalculatorKey 'Импорт' Esc
    $summary = Wait-CalculatorNode $menu $null $true -Focusable
    $named = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, 'Импорт')
    if (!$summary.Current.HasKeyboardFocus -or $window.FindFirst($scope, $named)) {
        throw 'Escape did not dismiss calculator actions and return keyboard focus to the disclosure'
    }
    Test-CalculatorField $offer '183 000,61'
    Write-Host "PASS calculator $Role Enter, Tab through import/export, Shift-Tab, Esc, menu closed and focus returned"
}

function Read-CalculatorColors([string]$Role) {
    # This candidate has a single light calculator stylesheet. UIA reports text
    # attributes on some WebView2 versions only. Never change OS appearance.
    Assert-CalculatorChild
    $highContrast = [Windows.Forms.SystemInformation]::HighContrast
    $query = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document)
    foreach ($document in $window.FindAll($scope,$query)) {
        try {
            $pattern = $null
            if (!$document.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern)) { continue }
            $range = $pattern.DocumentRange.FindText('Себестоимость',$false,$false)
            if (!$range) { continue }
            $fg = $range.GetAttributeValue([Windows.Automation.TextPattern]::ForegroundColorAttribute)
            $bg = $range.GetAttributeValue([Windows.Automation.TextPattern]::BackgroundColorAttribute)
            if ($fg -isnot [int] -or $bg -isnot [int] -or $fg -eq $bg) { continue }
            $levels = foreach ($color in @($fg,$bg)) {
                $channels = foreach ($shift in @(0,8,16)) {
                    $v = (($color -shr $shift) -band 255) / 255.0
                    if ($v -le 0.04045) { $v / 12.92 } else { [Math]::Pow(($v+0.055)/1.055,2.4) }
                }
                0.2126*$channels[0] + 0.7152*$channels[1] + 0.0722*$channels[2]
            }
            $ratio = ([Math]::Max($levels[0],$levels[1])+0.05)/([Math]::Min($levels[0],$levels[1])+0.05)
            Write-Host "OBS calculator $Role cost label UIA colors fg=$fg bg=$bg ratio=$([Math]::Round($ratio,2)) highContrast=$highContrast"
            if ($ratio -lt 4.5) { Write-Warning 'Low UIA label contrast, verify against rendered pixels' }
            return
        } catch [Windows.Automation.ElementNotAvailableException] { }
          catch [System.InvalidOperationException] { }
          catch [System.NotSupportedException] { }
    }
    Write-Host "OBS calculator $Role highContrast=$highContrast, label colors not reported, contrast unverified"
}

function Invoke-CalculatorPicker([ValidateSet('Импорт','Экспорт','Экспортировать результат')][string]$Label,
        [ValidateSet('Cancel','Save','Open')][string]$Action, [string]$FileName) {
    $importing = $Label -eq 'Импорт'
    if (($Action -eq 'Open' -and !$importing) -or ($Action -eq 'Save' -and $importing)) { throw 'Unexpected calculator picker' }
    if ($Action -ne 'Cancel' -and $FileName -notin @('Исходный.sbkcalc.json','Неверная ставка.sbkcalc.json',
        'Другая цена.sbkcalc.json','Повторный экспорт.sbkcalc.json')) { throw 'Unexpected file in calculator exchange' }
    $pickerTitle = if ($importing) { 'Импорт расчёта' } else { 'Экспорт расчёта' }
    if ($Label -ne 'Экспортировать результат') {
        # Enter toggles the disclosure. Never close an unexpectedly open
        # menu and then report the command as missing.
        Assert-CalculatorChild
        $named = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty, 'Импорт')
        if ($window.FindFirst($scope, $named)) {
            Write-CalculatorNavigationState
            throw "Calculator actions remained open before $Label $Action"
        }
        Write-Host "OBS calculator $Role opening closed actions menu for $Label $Action"
        Send-CalculatorKey 'Действия с расчётом' Enter $null -Focus
    }
    $command = Wait-CalculatorNode $Label $button $true
    $invoke = $command.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    Assert-CalculatorChild
    $invoke.Invoke()
    if ($Action -eq 'Cancel') {
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $pickerTitle -Action Cancel
    } else {
        $path = Join-Path $folder $FileName
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title $pickerTitle -Action $Action -Path $path
        Write-Host "Calculator $Action path length $($path.Length)"
    }
    $null = Wait-CalculatorNode '1. Задача' $button $true
    Assert-CalculatorChild
}

function Test-CalculatorExchange([ValidateSet('viewer','editor')][string]$Role) {
    $null = Wait-CalculatorNode $save $button $true
    Send-CalculatorKey 'Текущий расчёт' End $combo -Focus
    Test-CalculatorField $nameField $title
    Test-CalculatorField $offer '183 000,61'
    if ($Role -eq 'viewer') {
        Invoke-CalculatorNode 'Настройки'
        Invoke-CalculatorNode 'Перейти в режим просмотра'
        $null = Wait-CalculatorNode $viewerChip
        Invoke-CalculatorNode 'Калькулятор'
        Test-CalculatorField $nameField $title
    } else { $null = Wait-CalculatorNode $editorChip }
    Test-CalculatorKeyOrder $Role
    Test-CalculatorHints $Role
    Read-CalculatorColors $Role
    $current = @('Цена с НДС 183 000,61 ₽', 'Прибыль 50 000,10 ₽','Маржа 33,3%')
    Assert-CalculatorText $current
    Invoke-CalculatorPicker 'Импорт' Cancel
    Test-CalculatorField $nameField $title
    Assert-CalculatorText $current
    Select-CalculatorStepFromHint 1 5 -FocusHint
    Invoke-CalculatorPicker 'Экспортировать результат' Cancel
    Assert-CalculatorText $current
    Test-CalculatorData cancel $Role
    Invoke-CalculatorPicker 'Экспортировать результат' Save 'Исходный.sbkcalc.json'
    Test-CalculatorData export $Role
    Invoke-CalculatorNode '1. Задача'
    # Invoke returns before the click and focus handoff have necessarily
    # reached React. Step buttons exist on every step, so check the updated
    # hint and the original task fields before focusing the menu again.
    $null = Wait-CalculatorNode 'Подсказка к шагу 1' $null $true
    Test-CalculatorField $nameField $title
    Test-CalculatorField $cost '25 000,4'
    Test-CalculatorField $offer '183 000,61'
    Assert-CalculatorText $current
    Write-Host "PASS calculator $Role returned to task after export, fields and totals intact"
    Invoke-CalculatorPicker 'Импорт' Open 'Неверная ставка.sbkcalc.json'
    Assert-CalculatorText @('В файле указана неподдерживаемая ставка НДС.','Введённые данные остаются в форме.')
    Test-CalculatorField $nameField $title
    Assert-CalculatorText $current
    Test-CalculatorData invalid $Role
    Invoke-CalculatorPicker 'Импорт' Open 'Другая цена.sbkcalc.json'
    Test-CalculatorField $nameField 'Учебный расчёт 048'
    Test-CalculatorField $offer '244 000,61'
    Assert-CalculatorText @('В файле указана неподдерживаемая ставка НДС.') -Gone
    Assert-CalculatorText @('Цена с НДС 244 000,61 ₽','Прибыль 100 000,10 ₽','Маржа 50,0%')
    $null = Wait-CalculatorNode $save $button ($Role -eq 'editor')
    # Allow the editor debounce to run and give the viewer the same interval.
    Start-Sleep -Milliseconds 850
    Test-CalculatorData imported $Role
    Invoke-CalculatorPicker 'Экспорт' Save 'Повторный экспорт.sbkcalc.json'
    Test-CalculatorData roundtrip $Role
    Write-Host "PASS calculator $Role JSON: both cancels, refused bad VAT, stale total recalculated, re-export, record and history intact"
}
