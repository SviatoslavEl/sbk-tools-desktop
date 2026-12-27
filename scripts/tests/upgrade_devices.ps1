# Run only from upgrade_access.ps1, with the temporary profile. Never open
# external programs, start sessions, submit invitations or save server settings.
function Set-DeviceFixture([ValidateSet('Ваше имя','Адрес сервера EnotDesk','Сервер совместной работы')]$Label,
        [ValidateSet('QA','invalid','')]$Value) {
    $field = Wait-AccessItem $Label ([Windows.Automation.ControlType]::Edit) -Focus
    $field.SetFocus()
    Wait-AccessFocus $Label ([Windows.Automation.ControlType]::Edit) $field
    $pattern = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($field.Current.IsPassword -or $pattern.Current.IsReadOnly) { throw 'Unexpected remote input field' }
    $pattern.SetValue($Value)
    Start-Sleep -Milliseconds 190
    Assert-AccessWindow
    if ($pattern.Current.Value -cne $Value) { throw "Field did not retain the disposable value: $Label" }
}
function Click-ClientControl([ValidateSet('Обновить статус','Выбрать RustDesk.exe')][string]$Label) {
    $item = Wait-AccessItem $Label
    $scroll = $null
    if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
        Start-Sleep -Milliseconds 200
    }
    $item = Wait-AccessItem $Label
    $box = $item.Current.BoundingRectangle
    if ($box.IsEmpty -or $item.Current.IsOffscreen) { throw 'Client control not visible' }
    $x = [int]($box.Left + $box.Width / 2)
    $y = [int]($box.Top + $box.Height / 2)
    $hit = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($x,$y))
    for ($i=0; $i -lt 4 -and $hit -and ![Windows.Automation.Automation]::Compare($hit,$item); $i++) {
        $hit = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    Assert-AccessWindow
    if (!$hit -or ![Windows.Automation.Automation]::Compare($hit,$item) -or !$item.Current.BoundingRectangle.Equals($box)) {
        throw 'BLOCKED pointer outside the client control'
    }
    [AccessTestInput]::Click($handle,$x,$y)
    Write-Host "Device click on $Label verified for isolated child $($app.Id)"
}
function Test-DeviceInputs([ValidateSet('editor','viewer')][string]$Role) {
    $edit = [Windows.Automation.ControlType]::Edit
    $check = [Windows.Automation.ControlType]::CheckBox
    $mode = if ($Role -eq 'editor') { $editor } else { $viewer }
    $null = Wait-AccessItem $mode
    $null = Send-AccessKey 'Мои устройства' Enter
    Assert-AccessText @('RustDesk на этом ПК','Клиент не запущен') @('Проверяем клиент…')
    $toggle = Wait-AccessItem 'Запускать RustDesk вместе с СБК' $check $false
    if ($toggle.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne
        [Windows.Automation.ToggleState]::Off) { throw 'RustDesk autostart should be off on the disposable machine' }
    $null = Wait-AccessItem 'Запустить RustDesk' -Gone
    Click-ClientControl 'Обновить статус'
    Start-Sleep -Milliseconds 350
    Assert-AccessText @('Клиент не запущен') @('Проверяем клиент…')
    Click-ClientControl 'Выбрать RustDesk.exe'
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Выберите ваш клиент RustDesk для Windows' -Action Cancel
    $null = Wait-AccessItem 'Выбрать RustDesk.exe'
    $null = Wait-AccessItem 'Запускать RustDesk вместе с СБК' $check $false
    Assert-AccessText @('Клиент не запущен') @('Проверяем клиент…','Изменить файл')
    Write-Host "PASS devices $Role status refresh and cancel executable picker, autostart off and unavailable"
    # Move from the group into the list with Tab. Calling SetFocus on either
    # client command directly is not a measurement of the actual tab order.
    try {
        $null = Send-AccessKey 'Совместная работа' Tab
        Wait-AccessFocus 'Выбрать RustDesk.exe'
        [Windows.Forms.SendKeys]::SendWait('{TAB}')
        Wait-AccessFocus 'Обновить статус'
        [Windows.Forms.SendKeys]::SendWait('+{TAB}')
        Wait-AccessFocus 'Выбрать RustDesk.exe'
        Write-Host "PASS devices $Role physical Tab through client controls and Shift+Tab back"
    } catch { Add-AccessInputFailure "Client navigation in $Role failed: $($_.Exception.Message)" }
    Test-AccessTab 'RustDesk' 'EnotDesk' Tab
    $null = Send-AccessKey 'EnotDesk' Space
    Assert-AccessText @('Разовая помощь · EnotDesk') @('Проверяем состояние окна…')
    Set-DeviceFixture 'Адрес сервера EnotDesk' 'invalid'
    $null = Send-AccessKey 'Адрес сервера EnotDesk' Tab $edit
    Assert-AccessText @('Укажите HTTPS-адрес публичного сервера без пути, параметров и данных входа.')
    $null = Wait-AccessItem 'Сохранить адрес' $button $false
    Set-DeviceFixture 'Адрес сервера EnotDesk' ''
    Assert-AccessText @('Разовая помощь · EnotDesk') @('Укажите HTTPS-адрес публичного сервера')
    Write-Host "PASS devices $Role EnotDesk invalid address after Tab, save disabled and message cleared"
    Test-AccessTab 'EnotDesk' 'Совместная работа' Tab
    Test-AccessTab 'Совместная работа' 'EnotDesk' BackTab
    $null = Send-AccessKey 'Совместная работа' Enter
    Assert-AccessText @('Работа вдвоём в СБК','В обеих копиях СБК выберите одну рабочую папку.')
    $null = Wait-AccessItem 'Создать приглашение' $button $false
    $null = Wait-AccessItem 'Запросить доступ' $button $false
    $null = Send-AccessKey 'Ваше имя' Tab $edit
    Wait-AccessFocus 'Код приглашения' $edit
    $null = Send-AccessKey 'Код приглашения' BackTab $edit
    Wait-AccessFocus 'Ваше имя' $edit
    Set-DeviceFixture 'Ваше имя' 'QA'
    $null = Wait-AccessItem 'Создать приглашение'
    $null = Wait-AccessItem 'Запросить доступ' $button $false
    Set-DeviceFixture 'Ваше имя' ''
    $null = Wait-AccessItem 'Создать приглашение' $button $false
    Write-Host "PASS devices $Role local form Tab and reverse, invite enablement by name, blank request blocked"
    $null = Send-AccessKey 'Через интернет' Space
    Assert-AccessText @('Внешний компьютер подключается через отдельный канал СБК.') @('Проверяем настройки сервера…')
    Set-DeviceFixture 'Сервер совместной работы' 'invalid'
    Assert-AccessText @('Укажите публичный адрес сервера в формате')
    $null = Wait-AccessItem 'Запомнить адрес' $button $false
    $null = Wait-AccessItem 'Создать приглашение' $button $false
    $null = Wait-AccessItem 'Запросить доступ' $button $false
    $null = Send-AccessKey 'Общая папка' Enter
    $null = Wait-AccessItem 'Сервер совместной работы' $edit -Gone
    $null = Send-AccessKey 'RustDesk' Enter
    Assert-AccessText @('Клиент не запущен') @('Проверяем клиент…')
    $null = Wait-AccessItem $mode
    Write-Host "PASS devices $Role server validation, no request, return to shared folder and local client, mode unchanged"
}
