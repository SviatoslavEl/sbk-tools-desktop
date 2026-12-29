# Run only from upgrade_access.ps1, with the temporary profile. Never open
# external programs, start sessions, submit invitations or save server settings.
function Set-DeviceFixture([ValidateSet('Ваше имя','Адрес сервера EnotDesk','Сервер совместной работы')]$Label,
        [ValidateSet('QA','invalid','')]$Value) {
    $field = Wait-AccessItem $Label ([Windows.Automation.ControlType]::Edit) -Focus
    # Keep the real focus obtained by Shift+Tab on the name field.
    if ($Label -cne 'Ваше имя' -or !$field.Current.HasKeyboardFocus) { $field.SetFocus() }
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
# UIA can report focus while WebView2 still routes input to its renderer.
if (!('DeviceWebView' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DeviceWebView {
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiState state);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint level);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder text,int capacity);
    public static IntPtr Owner(IntPtr window, uint expected) {
        uint pid;
        GuiState s = new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if (window==IntPtr.Zero || GetForegroundWindow()!=window ||
            GetWindowThreadProcessId(window,out pid)==0 || pid!=expected ||
            !GetGUIThreadInfo(0,ref s) || s.active!=window || s.focus==IntPtr.Zero ||
            GetAncestor(s.focus,2)!=window || s.capture!=IntPtr.Zero || s.menu!=IntPtr.Zero ||
            s.move!=IntPtr.Zero || GetForegroundWindow()!=window)
            throw new InvalidOperationException("BLOCKED device keyboard outside isolated window");
        foreach (int key in new int[] {1,2,9,13,16,17,18,32,91,92})
            if (GetAsyncKeyState(key)<0) throw new InvalidOperationException("BLOCKED device input already down");
        return s.focus;
    }
    public static string ClassName(IntPtr owner) {
        var text = new System.Text.StringBuilder(256);
        return GetClassName(owner,text,text.Capacity)>0 ? text.ToString() : "";
    }
}
'@
}
function Send-DeviceMethodKey([ValidateSet('Ваше имя','Через интернет')][string]$Label) {
    $fromName = $Label -ceq 'Ваше имя'
    $kind = if ($fromName) { [Windows.Automation.ControlType]::Edit } else { $button }
    $key = if ($fromName) { '+{TAB}' } else { ' ' }
    $item = Wait-AccessItem $Label $kind -Focus
    $id = $item.GetRuntimeId() -join '.'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $last = [IntPtr]::Zero
    $stable = 0
    do {
        Start-Sleep -Milliseconds 80
        Assert-AccessWindow
        $owner = [DeviceWebView]::Owner($handle,$app.Id)
        $class = [DeviceWebView]::ClassName($owner)
        $ready = $id -and ($item.GetRuntimeId() -join '.') -ceq $id -and $item.Current.Name -ceq $Label -and
            $item.Current.ControlType -eq $kind -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen -and
            $item.Current.HasKeyboardFocus
        if ($owner -ne $last) { $stable = 0 }
        $last = $owner
        if ($ready -and $class -ceq 'Chrome_WidgetWin_1' -and [DeviceWebView]::Owner($handle,$app.Id) -eq $owner) {
            $stable++
            if ($stable -eq 3) { break }
        } else { $stable = 0 }
    } while ($clock.ElapsedMilliseconds -lt 4000)
    if ($stable -ne 3) { throw "BLOCKED device input target=$Label runtime=$id hwnd=$owner/$class ready=$ready calls=0" }
    [Windows.Forms.SendKeys]::SendWait($key)
    Write-Host "QA_DEVICE_KEY target=$Label runtime=$id hwnd=$owner/$class stable=3 calls=1"
    if (!$fromName) {
        Assert-DeviceMethod $true
        Wait-AccessFocus $Label $button
        if (!$item.Current.HasKeyboardFocus -or ($item.GetRuntimeId() -join '.') -cne $id -or
            [DeviceWebView]::Owner($handle,$app.Id) -ne $owner) { throw 'Device target changed after Space' }
    }
}
function Assert-DeviceMethod([bool]$Online) {
    $shared = 'В обеих копиях СБК выберите одну рабочую папку.'
    $internet = 'Внешний компьютер подключается через отдельный канал СБК.'
    if ($Online) {
        Assert-AccessText @($internet) @($shared,'Проверяем настройки сервера…')
        $null = Wait-AccessItem 'Сервер совместной работы' ([Windows.Automation.ControlType]::Edit)
    } else {
        Assert-AccessText @($shared) @($internet,'Проверяем настройки сервера…')
        $null = Wait-AccessItem 'Сервер совместной работы' ([Windows.Automation.ControlType]::Edit) -Gone
    }
    # WebView2 may omit TogglePattern for an aria-pressed button.
    foreach ($label in 'Общая папка','Через интернет') {
        $item = Wait-AccessItem $label
        $pattern = $null
        $state = 'not exposed'
        if ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
            $state = [int]$pattern.Current.ToggleState
            if ($state -ne [int](($label -ceq 'Через интернет') -eq $Online)) {
                throw "Device method expected online=$Online, button=$label state=$state"
            }
        }
        Write-Host "QA_DEVICE_METHOD online=$Online button=$label toggle=$state"
    }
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
    # In PairPanel the internet button immediately precedes the name field.
    # Do not SetFocus, invoke, or retry the target if the navigation fails.
    Assert-DeviceMethod $false
    Send-DeviceMethodKey 'Ваше имя'
    Send-DeviceMethodKey 'Через интернет'
    Set-DeviceFixture 'Сервер совместной работы' 'invalid'
    Assert-AccessText @('Укажите публичный адрес сервера в формате')
    $null = Wait-AccessItem 'Запомнить адрес' $button $false
    $null = Wait-AccessItem 'Создать приглашение' $button $false
    $null = Wait-AccessItem 'Запросить доступ' $button $false
    $null = Send-AccessKey 'Общая папка' Enter
    Assert-DeviceMethod $false
    Wait-AccessFocus 'Общая папка' $button
    $null = Send-AccessKey 'RustDesk' Enter
    Assert-AccessText @('Клиент не запущен') @('Проверяем клиент…')
    $null = Wait-AccessItem $mode
    Write-Host "PASS devices $Role server validation, no request, return to shared folder and local client, mode unchanged"
}
