# Windows PowerShell 5.1. Invoke as a separate step, after upgrade_probe.ps1 has closed the app.
# All writable state belongs to this job's disposable StaffCheck workspace and profile.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') {
    throw 'Only run against a packaged candidate in a GitHub-hosted Windows job'
}
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$copy = Join-Path $base 'StaffCheck'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$fixtureTool = Join-Path $PSScriptRoot 'upgrade_staff_copy.py'
if ((Test-Path -LiteralPath $copy) -or !(Test-Path -LiteralPath $program -PathType Leaf)) {
    throw 'A fresh personnel test directory and the installed candidate are required'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StaffTestWindow {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr handle, out int pid);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr handle, out Rect size);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,int flags);
    [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr handle);
    public static int[] Narrow(IntPtr handle, int pid) {
        int owner;
        if(GetWindowThreadProcessId(handle,out owner)==0 || owner!=pid)
            throw new InvalidOperationException("Wrong child window");
        if(!SetWindowPos(handle,IntPtr.Zero,8,8,936,662,0x214))
            throw new InvalidOperationException("Could not resize the test child");
        Rect size;
        if(!GetClientRect(handle,out size)) throw new InvalidOperationException("Could not read client bounds");
        return new[]{size.right,size.bottom};
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$employee = 'Учебная карточка обновления'
$extra = 'Проверка архива QA'
$roles = 'Состав по ролям · 0 из 1 позиций'
$closePicker = 'Закрыть окно «Подбор кадров под закупку»'
$closeHistory = "Закрыть окно «История изменений: $employee»"
$editRow = "Редактировать сотрудника $employee"
$extraEdit = "Редактировать сотрудника $extra"
$failures = [Collections.Generic.List[string]]::new()

function Get-StaffTestNode([string]$Label, $Kind = $null, [switch]$Gone) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Child process is gone' }
        try {
            $found = $window.FindFirst($scope, $filter)
            if ($Gone -and !$found) { return }
            if (!$Gone -and $found) { return $found }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 9000)
    throw "UIA failed: $Label (expected absent=$Gone)"
}
function Invoke-StaffTestNode([string]$Label, $Kind = $null) {
    $node = Get-StaffTestNode $Label $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled personnel command: $Label" }
    $action = $null
    if ($Label -eq $roles -and $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) {
        $action.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$action)) {
        $action.Invoke()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$action)) {
        $action.Toggle()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) {
        $action.Expand()
    } elseif ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$action)) {
        $action.Select()
    } else { throw "No child UIA action for $Label" }
}
function Get-StaffTestValue([string]$Label) {
    $node = Get-StaffTestNode $Label $edit
    return $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Assert-StaffTestText([string]$Pattern) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
        $text = ($nodes | ForEach-Object { $_.Current.Name }) -join ' '
        if (($text -replace '\s+',' ') -match $Pattern) { return }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw "Missing personnel detail: $Pattern"
}
function Assert-StaffTestGrade([string]$Expected) {
    Invoke-StaffTestNode $editRow $button
    try {
        $field = Get-StaffTestValue 'Грейд'
        if ($field.Current.Value -cne $Expected) { throw "Expected saved grade $Expected" }
    } finally {
        Invoke-StaffTestNode 'Закрыть карточку сотрудника' $button
        Get-StaffTestNode 'Закрыть карточку сотрудника' $button -Gone
    }
}
function Test-StaffTestRoster([string]$Mode) {
    Invoke-StaffTestNode 'Подбор под закупку' $button
    $null = Get-StaffTestNode $closePicker
    try {
        Invoke-StaffTestNode $roles
        $staffOnly = Get-StaffTestNode 'Только штат' ([Windows.Automation.ControlType]::CheckBox)
        $toggle = $staffOnly.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if ([int]$toggle.Current.ToggleState -ne 1) { throw 'Expected default staff-only filter' }
        $toggle.Toggle()
        $role = Get-StaffTestValue 'Роль'
        $role.SetValue('Аналитик')
        $null = Get-StaffTestNode 'Состав по ролям · 1 из 1 позиций'
        Assert-StaffTestText 'Аналитик\s*·\s*Учебный аналитик А'
        Assert-StaffTestText 'Резерв\s*·\s*Учебный аналитик Б'
        if ($role.Current.Value -cne 'Аналитик' -or [int]$toggle.Current.ToggleState -ne 0) {
            throw 'Role input or checkbox did not survive re-render'
        }
        Write-Host "PASS staff extra $Mode roster: analyst A primary, B reserve, client $($client -join 'x'), DPI $dpi"
    } finally {
        Invoke-StaffTestNode $closePicker $button
        Get-StaffTestNode $closePicker $button -Gone
    }
}
function Show-StaffTestRow([string]$Label) {
    $node = Get-StaffTestNode $Label $button
    $scroll = $null
    if ($node.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
        $scroll.ScrollIntoView()
    } elseif ($node.Current.IsOffscreen) { throw "No ScrollItemPattern on offscreen row $Label" }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 120
        $box = $node.Current.BoundingRectangle
        $outer = $window.Current.BoundingRectangle
        if (!$node.Current.IsOffscreen -and !$box.IsEmpty -and $box.Width -gt 0 -and $box.Height -gt 0 -and
            $box.Top -ge $outer.Top -and $box.Bottom -le $outer.Bottom -and $box.Left -ge $outer.Left -and
            $box.Right -le $outer.Right) { return }
    } while ($clock.ElapsedMilliseconds -lt 3500)
    throw "Certificate row outside the test window: $Label"
}
function Test-StaffTestScroll([string]$Mode) {
    Invoke-StaffTestNode 'Сертификаты'
    $null = Get-StaffTestNode 'Документ QA 001' $button
    try {
        foreach ($index in @('001','031','061','001')) {
            $label = "Документ QA $index"
            Show-StaffTestRow $label
            if ($index -eq '061') { $opposite = 'Документ QA 001' } else { $opposite = 'Документ QA 061' }
            $other = Get-StaffTestNode $opposite $button
            $otherBox = $other.Current.BoundingRectangle
            $outer = $window.Current.BoundingRectangle
            if (!$other.Current.IsOffscreen -and !$otherBox.IsEmpty -and $otherBox.Top -ge $outer.Top -and $otherBox.Bottom -le $outer.Bottom) {
                throw 'Expected a separate offscreen row in the long certificate table'
            }
            Invoke-StaffTestNode $label $button
            $close = if ($Mode -eq 'editor') { 'Закрыть карточку сотрудника' } else { 'Закрыть просмотр' }
            $null = Get-StaffTestNode $close
            try {
                if ($Mode -eq 'editor') {
                    if ((Get-StaffTestValue 'Название').Current.Value -cne $label -or
                        (Get-StaffTestValue 'Серия / номер').Current.Value -cne "QA-$index") {
                        throw "Wrong certificate in editor: $index"
                    }
                } else {
                    $null = Get-StaffTestNode "Просмотр: $extra"
                    $null = Get-StaffTestNode "QA-$index"
                    Get-StaffTestNode 'Сохранить карточку' $button -Gone
                }
            } finally {
                Invoke-StaffTestNode $close $button
                Get-StaffTestNode $close $button -Gone
            }
        }
        Write-Host "PASS staff extra $Mode long table: 001,031,061,001 visible, owner and certificate checked"
    } finally {
        Invoke-StaffTestNode 'Люди'
        $null = Get-StaffTestNode "Выбрать сотрудника $extra"
    }
}

function Test-StaffTestRestore {
    Assert-StaffTestGrade 'Контроль 2'
    Invoke-StaffTestNode "История изменений: $employee" $button
    $null = Get-StaffTestNode 'Контроль 1'
    $null = Get-StaffTestNode 'Контроль 2'
    Invoke-StaffTestNode 'Восстановить это состояние' $button
    $null = Get-StaffTestNode 'Вернуть сохранённое состояние?'
    Invoke-StaffTestNode 'Восстановить' $button
    Get-StaffTestNode 'Восстановить' $button -Gone
    $null = Get-StaffTestNode $closeHistory $button
    Assert-StaffTestText 'Возврат версии'
    Invoke-StaffTestNode $closeHistory $button
    Get-StaffTestNode $closeHistory $button -Gone
    Assert-StaffTestGrade 'Контроль 1'
    Write-Host 'PASS staff extra restored prior version in UI and reopened the same employee'
}
function Test-StaffTestArchive {
    Invoke-StaffTestNode "Архивировать $extra" $button
    $null = Get-StaffTestNode 'Переместить карточку в архив?'
    $confirm = Get-StaffTestNode 'В архив' $button
    $invoke = $confirm.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $invoke.Invoke()
    $elapsed = $clock.ElapsedMilliseconds
    # Reuse the same UIA element. Never resolve a second confirmation on another record.
    $repeat = 'submitted'
    try {
        $invoke.Invoke()
    } catch {
        $reason = $_.Exception.GetBaseException()
        if ($reason -is [Windows.Automation.ElementNotAvailableException] -or
            $reason -is [Windows.Automation.ElementNotEnabledException]) {
            $repeat = $reason.GetType().Name
        } else { throw }
    }
    Get-StaffTestNode 'В архив' $button -Gone
    Get-StaffTestNode $extraEdit $button -Gone
    foreach ($name in @($employee,'Учебный аналитик А','Учебный аналитик Б')) {
        $null = Get-StaffTestNode "Редактировать сотрудника $name" $button
    }
    Write-Host "PASS staff extra archive UI: second invoke at $elapsed ms ($repeat), target absent, other 3 active"
}
function Use-StaffTestMode([string]$Mode) {
    Invoke-StaffTestNode 'Настройки'
    if ($Mode -eq 'viewer') {
        Invoke-StaffTestNode 'Перейти в режим просмотра'
        $null = Get-StaffTestNode 'Войти в режим редактирования'
        $row = "Открыть сотрудника $extra"
    } else {
        Invoke-StaffTestNode 'Войти в режим редактирования'
        $null = Get-StaffTestNode 'Перейти в режим просмотра'
        $row = $extraEdit
    }
    Invoke-StaffTestNode 'Кадры'
    $null = Get-StaffTestNode $row $button
}
function Test-StaffArchiveReturn {
    # Never submit the deletion dialog. Test cancellation on an isolated archived copy.
    foreach ($mode in @('viewer','editor')) {
        Invoke-StaffTestNode 'Настройки'
        if ($mode -eq 'viewer') {
            Invoke-StaffTestNode 'Перейти в режим просмотра'
            $null = Get-StaffTestNode 'Войти в режим редактирования'
        } else {
            Invoke-StaffTestNode 'Войти в режим редактирования'
            $null = Get-StaffTestNode 'Перейти в режим просмотра'
        }
        $time = [Diagnostics.Stopwatch]::StartNew()
        Invoke-StaffTestNode 'Архив'
        $null = Get-StaffTestNode $extra
        Write-Host "PASS archive $mode exact record after $($time.ElapsedMilliseconds) ms"
        if ($mode -eq 'viewer') {
            Get-StaffTestNode 'Восстановить' $button -Gone
            Get-StaffTestNode 'Удалить навсегда' $button -Gone
            Get-StaffTestNode "Выбрать $extra" ([Windows.Automation.ControlType]::CheckBox) -Gone
            Write-Host 'PASS archive viewer has no commands to select, restore or delete'
        }
    }
    $remove = 'Закрыть окно «Удалить выбранные записи навсегда?»'
    $restore = 'Закрыть окно «Восстановить выбранные записи?»'
    $select = "Выбрать $extra"
    Invoke-StaffTestNode 'Удалить навсегда' $button
    $null = Get-StaffTestNode $remove $button
    Invoke-StaffTestNode 'Отмена' $button
    Get-StaffTestNode $remove $button -Gone
    $null = Get-StaffTestNode $extra
    Invoke-StaffTestNode $select ([Windows.Automation.ControlType]::CheckBox)
    Invoke-StaffTestNode 'Удалить выбранные' $button
    Invoke-StaffTestNode $remove $button
    Get-StaffTestNode $remove $button -Gone
    Invoke-StaffTestNode 'Восстановить выбранные (1)' $button
    $null = Get-StaffTestNode $restore $button
    Invoke-StaffTestNode 'Отмена' $button
    Get-StaffTestNode $restore $button -Gone
    $null = Get-StaffTestNode $extra
    Write-Host 'PASS archive cancellation via button and close, pending selection retained'
    Invoke-StaffTestNode 'Восстановить выбранные (1)' $button
    $closeControl = Get-StaffTestNode $restore $button
    $modal = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($closeControl)
    $find = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,'Восстановить'),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button))
    for ($i=0; $i -lt 6 -and $modal -and $modal.Current.NativeWindowHandle -ne $handle.ToInt64(); $i++) {
        $choices = $modal.FindAll($scope,$find)
        if ($choices.Count -eq 1) { break }
        $modal = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($modal)
    }
    if ($choices.Count -ne 1 -or !$choices[0].Current.IsEnabled) { throw 'Ambiguous modal restore command' }
    $choices[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    $null = Get-StaffTestNode 'В архиве нет записей'
    Get-StaffTestNode $restore $button -Gone
    Invoke-StaffTestNode 'Кадры'
    $null = Get-StaffTestNode $extraEdit $button
    Write-Host 'PASS archive empty state and restored card visible in staff registry'
}
function Test-StaffTestApp([bool]$Restart, [switch]$Archive, [switch]$Restored) {
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected GUI marker collision' }
    $app = Start-Process $program -PassThru
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.HasExited) { throw 'Test application exited before staff checks' }
            Start-Sleep -Milliseconds 150
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 50000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero -or $app.Path -ne $program) {
            throw 'Isolated application failed to start'
        }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $app.Id) { throw 'Wrong process for test window' }
        Invoke-StaffTestNode 'О программе'
        Invoke-StaffTestNode 'Техническая справка о сборке'
        if (!(Get-StaffTestValue 'Информация о сборке').Current.Value.Contains($env:CANDIDATE_COMMIT)) {
            throw 'Unexpected installed revision'
        }
        Invoke-StaffTestNode 'Кадры'
        $null = Get-StaffTestNode $editRow $button
        $null = Get-StaffTestNode 'Редактировать сотрудника Учебный аналитик А' $button
        $null = Get-StaffTestNode 'Редактировать сотрудника Учебный аналитик Б' $button
        if ($Archive) {
            Test-StaffArchiveReturn
            return
        }
        if ($Restored) {
            $null = Get-StaffTestNode $extraEdit $button
            Invoke-StaffTestNode 'Архив'
            $null = Get-StaffTestNode 'В архиве нет записей'
            Write-Host 'PASS archive still empty and card active on restart'
            return
        }
        if ($Restart) {
            Get-StaffTestNode $extraEdit $button -Gone
            Assert-StaffTestGrade 'Контроль 1'
            Write-Host 'PASS staff extra restart: grade retained, archived row absent, peers still listed'
            return
        }
        $null = Get-StaffTestNode $extraEdit $button
        $native = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
        $native.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
        Start-Sleep -Milliseconds 300
        $client = [StaffTestWindow]::Narrow($handle,$app.Id)
        $dpi = [StaffTestWindow]::GetDpiForWindow($handle)
        if ($dpi -le 0 -or $client[0] -le 0 -or $client[0] -gt 960 -or $client[1] -le 0) {
            throw "Unexpected narrow client size or DPI: $client $dpi"
        }
        Start-Sleep -Milliseconds 350
        foreach ($mode in @('viewer','editor')) {
            Use-StaffTestMode $mode
            foreach ($test in @('Roster','Scroll')) {
                try { & "Test-StaffTest$test" $mode }
                catch {
                    $issue = "$mode $test at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
                    Write-Warning $issue
                    $failures.Add($issue)
                }
                $null = Get-StaffTestNode "Выбрать сотрудника $extra"
            }
        }
        Test-StaffTestRestore
        Test-StaffTestArchive
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) {
            throw 'Test application did not close normally'
        }
    }
}

$saved = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
try {
    $env:SBK_TOOLS_WORKSPACE = Join-Path $copy 'ProductData'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $copy 'BrowserProfile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    python -I $fixtureTool prepare
    if ($LASTEXITCODE -ne 0) { throw 'Could not create separate synthetic staff database' }
    Test-StaffTestApp $false
    Test-StaffTestApp $true
    python -I $fixtureTool verify
    if ($LASTEXITCODE -ne 0) { throw 'Staff data or history verification failed' }
    Test-StaffTestApp $true -Archive
    Test-StaffTestApp $true -Restored
    python -I $fixtureTool restored
    if ($LASTEXITCODE -ne 0) { throw 'Archive restoration verification failed' }
    if ($failures.Count) { throw ($failures -join ' | ') }
    Write-Host "PASS staff extra UI and database checks revision=$env:CANDIDATE_COMMIT"
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process') }
}
