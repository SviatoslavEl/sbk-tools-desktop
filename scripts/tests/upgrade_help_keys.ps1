# Synthetic QA on a dedicated GitHub-hosted desktop only. No user machine or shared directory.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'GitHub Windows runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$program = Join-Path $base 'App\SBK-Tools-Fast.exe'
$root = Join-Path $base 'HelpAndSearch'
$source = Join-Path $base 'ProductData\staff'
if ((Test-Path -LiteralPath $root) -or !(Test-Path -LiteralPath $program -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    [IO.File]::ReadAllText((Join-Path $source 'attachments\qa-proof.txt')) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Closed app and a verified synthetic staff folder required'
}
$backupHash = (Get-FileHash -LiteralPath (Join-Path $source 'data.sqlite3')).Hash
$env:SBK_TOOLS_WORKSPACE = Join-Path $root 'ProductData'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'Profile'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
New-Item -ItemType Directory -Path $env:SBK_TOOLS_WORKSPACE,$env:WEBVIEW2_USER_DATA_FOLDER -Force | Out-Null
Copy-Item -LiteralPath $source -Destination (Join-Path $env:SBK_TOOLS_WORKSPACE 'staff') -Recurse
$fixture = Join-Path $PSScriptRoot 'upgrade_search_documents.py'
python -I $fixture seed
if ($LASTEXITCODE -ne 0) { throw 'Isolated document fixture not ready' }
Add-Type -AssemblyName @('UIAutomationClient','UIAutomationTypes','System.Windows.Forms')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbkTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiState state);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,int kind);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder text,int capacity);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public int left,top,right,bottom;
    }
    public static IntPtr KeyboardOwner(IntPtr window) {
        GuiState state=new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if(window==IntPtr.Zero || GetForegroundWindow()!=window ||
            !GetGUIThreadInfo(0,ref state) || state.active!=window || state.focus==IntPtr.Zero ||
            (state.focus!=window && GetAncestor(state.focus,2)!=window) ||
            state.menu!=IntPtr.Zero || state.move!=IntPtr.Zero || state.capture!=IntPtr.Zero ||
            GetForegroundWindow()!=window) throw new InvalidOperationException("BLOCKED search keyboard outside the owned window");
        return state.focus;
    }
    public static string KeyboardClass(IntPtr owner) {
        var text=new System.Text.StringBuilder(256);
        return GetClassName(owner,text,text.Capacity)>0 ? text.ToString() : "";
    }
    public static void CheckEnter(IntPtr window,IntPtr expected) {
        foreach(int key in new int[] {1,2,9,13,16,17,18,0x5B,0x5C})
            if(GetAsyncKeyState(key)<0) throw new InvalidOperationException("BLOCKED search key already down");
        IntPtr live=KeyboardOwner(window);
        if(live!=expected || KeyboardClass(live)!="Chrome_WidgetWin_1")
            throw new InvalidOperationException("BLOCKED search Enter recipient changed: "+expected+" -> "+live+"/"+KeyboardClass(live));
    }
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$edit = [Windows.Automation.ControlType]::Edit
$button = [Windows.Automation.ControlType]::Button
function Assert-HelpChild {
    if ($app.HasExited -or $app.Path -ne $program -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle) { throw 'Unexpected application child or window' }
}
function Find-HelpItem([string]$Label, $Kind = $null, [switch]$Gone) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $item = $window.FindFirst($scope, $query)
        if ($Gone -and !$item) { return }
        if (!$Gone -and $item) { return $item }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 6000)
    throw "Help and search UIA: $Label (absent=$Gone)"
}
function Invoke-HelpItem([string]$Label) {
    $item = Find-HelpItem $Label
    $pattern = $null
    if (!$item.Current.IsEnabled) { throw "Disabled $Label" }
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
    else { throw "Missing UIA command $Label" }
}
function Test-HelpKey([string]$Label, [ValidateSet('Enter','Space','Tab','BackTab','Esc','Search','Down','Up')][string]$Key,
    $Kind = $null, $SearchRow = $null) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true)
    $item = Find-HelpItem $Label $Kind
    if (!$item.Current.HasKeyboardFocus) {
        $named = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty,$Label)
        $item = $window.FindFirst($scope, [Windows.Automation.AndCondition]::new($filter,$named))
        if (!$item -or ($Kind -and $item.Current.ControlType -ne $Kind)) {
            $active = $window.FindFirst($scope, $filter)
            throw "Unexpected focus before $Key (expected $Label, actual $($active.Current.Name))"
        }
    }
    $keys = @{ Enter='{ENTER}'; Space=' '; Tab='{TAB}'; BackTab='+{TAB}'; Esc='{ESC}'; Search='^k'; Down='{DOWN}'; Up='{UP}' }
    Assert-HelpChild
    if (!$item.Current.HasKeyboardFocus -or !$item.Current.IsEnabled -or [SbkTestFocus]::GetForegroundWindow() -ne $handle) {
        throw "BLOCKED keyboard: no focus on the expected $Label before $Key"
    }
    if ($SearchRow) {
        if ($Key -cne 'Enter' -or $Kind -ne $button -or $item.Current.IsOffscreen -or
            ![Windows.Automation.Automation]::Compare($SearchRow.node,$item) -or
            ($item.GetRuntimeId() -join '.') -cne $SearchRow.runtime -or
            $item.Current.BoundingRectangle -ne $SearchRow.rect) { throw 'BLOCKED search row moved before Enter' }
        [SbkTestFocus]::CheckEnter($handle,$SearchRow.owner)
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 270
}
function Test-SearchFilters([string]$Mode) {
    $section = [Windows.Automation.ControlType]::ComboBox
    $check = [Windows.Automation.ControlType]::CheckBox
    Test-HelpKey 'Раздел' Down $section
    Test-HelpKey 'Раздел' Up $section
    Test-HelpKey 'Раздел' Tab $section
    $label = 'Включая архив'
    $pressed = $false
    foreach ($expected in @('Off','On','Off')) {
        $box = Find-HelpItem $label $check
        $pattern = $box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if ($pattern.Current.ToggleState.ToString() -ne $expected) { throw "Wrong archived flag, expected $expected" }
        if ($expected -eq 'On') { Test-HelpKey $label Space $check }
        elseif (!$pressed) { Test-HelpKey $label Space $check; $pressed = $true }
    }
    Test-HelpKey $label BackTab $check
    Write-Host "PASS help $Mode archive filter off, Space on, Space off, Tab and Shift-Tab"
}
function Get-SearchTexts {
    Assert-HelpChild
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Text)
    return (($window.FindAll($scope,$condition) | ForEach-Object { $_.Current.Name }) -join ' ') -replace '\s+', ' '
}
function Wait-SearchRowFocus($Node,[string]$Runtime,[int]$Number) {
    # WebView2 may report UIA focus while it is still scrolling the result
    # or forwarding native focus to the keyboard widget. Observe only.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $stable = 0
    $last = [IntPtr]::Zero
    $previous = $null
    do {
        Assert-HelpChild
        $before = [SbkTestFocus]::KeyboardOwner($handle)
        $rect = $Node.Current.BoundingRectangle
        $bounds = $window.Current.BoundingRectangle
        $ready = $Node.Current.HasKeyboardFocus -and $Node.Current.IsKeyboardFocusable -and
            $Node.Current.IsEnabled -and !$Node.Current.IsOffscreen -and $rect.Height -gt 0 -and
            $rect.Top -ge $bounds.Top -and $rect.Bottom -le $bounds.Bottom -and
            ($Node.GetRuntimeId() -join '.') -ceq $Runtime
        $after = [SbkTestFocus]::KeyboardOwner($handle)
        $class = [SbkTestFocus]::KeyboardClass($after)
        if ($last -ne $before -or $before -ne $after) {
            Write-Host "QA_SEARCH_FOCUS row=$Number prior=$last before=$before after=$after/$class uiaReady=$ready"
            $stable = 0
        }
        if ($rect -ne $previous) { $stable = 0 }
        $previous = $rect
        $last = $after
        if ($ready -and $before -eq $after -and $class -ceq 'Chrome_WidgetWin_1') {
            $stable++
            if ($stable -eq 3) {
                Write-Host "QA_SEARCH_FOCUS row=$Number stable=3 native=$after/$class runtime=$Runtime rect=$rect"
                return @{ node=$Node; runtime=$Runtime; owner=$after; rect=$rect }
            }
        } else { $stable = 0 }
        Start-Sleep -Milliseconds 110
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "BLOCKED search row=$Number Enter not sent, runtime=$Runtime native=$last/$class uiaReady=$ready stable=$stable"
}
function Test-LongSearch([string]$Mode) {
    $query = 'Что найти?'
    $close = 'Закрыть окно «Поиск по рабочей папке»'
    $card = 'Закрыть карточку закупки'
    $buttons = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    foreach ($number in 1,50,100) {
        Invoke-HelpItem 'Глобальный поиск'
        $inputNode = Find-HelpItem $query $edit
        $inputNode.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('Учебная заявка')
        $null = Find-HelpItem 'Показаны первые 100 совпадений. Уточните запрос или выберите раздел.'
        if (!(Get-SearchTexts).Contains('Найдено: 301.')) { throw 'Incorrect total in long global search' }
        $list = @($window.FindAll($scope,$buttons) | Where-Object {
            $_.Current.Name -match 'Учебная заявка [0-9]{3}' -and !$_.Current.Name.StartsWith('Открыть закупку ')
        })
        if ($list.Count -ne 100) { throw "Rendered search count $($list.Count), expected 100" }
        for ($i=0; $i -lt 100; $i++) {
            $title = 'Учебная заявка {0:000}' -f ($i+1)
            $label = $list[$i].Current.Name
            if ([regex]::Matches($label,[regex]::Escape($title)).Count -ne 1) {
                throw "Incorrect order or duplicate tender result at $i"
            }
        }
        $row = $list[$number-1]
        $wasOutside = $row.Current.IsOffscreen
        $runtime = $row.GetRuntimeId() -join '.'
        if (!$runtime) { throw "Missing runtime ID for search row $number" }
        Assert-HelpChild
        $null = [SbkTestFocus]::KeyboardOwner($handle)
        $row.SetFocus()
        $target = Wait-SearchRowFocus $row $runtime $number
        Test-HelpKey $row.Current.Name Enter $button -SearchRow $target
        Write-Host "QA_SEARCH_ENTER role=$Mode row=$number runtime=$runtime owner=$($target.owner) calls=1"
        try {
            Find-HelpItem $close $button -Gone
        } catch {
            $native = 'unavailable'
            try {
                $owner = [SbkTestFocus]::KeyboardOwner($handle)
                $native = "$owner/$([SbkTestFocus]::KeyboardClass($owner))"
            } catch {}
            Write-Warning "QA_SEARCH_ENTER role=$Mode row=$number runtime=$runtime close failed after one Enter native=$native"
            throw
        }
        $null = Find-HelpItem $card $button
        $field = Find-HelpItem 'Номер процедуры' $edit
        $actual = $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if ($actual -cne ('Процедура {0:000}' -f $number)) { throw "Wrong tender for row $number" }
        $titleField = Find-HelpItem 'Название *' $edit
        if ($titleField.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -cne ('Учебная заявка {0:000}' -f $number)) {
            throw "Wrong title for tender $number"
        }
        if ($field.Current.IsEnabled -ne ($Mode -eq 'editor') -or $titleField.Current.IsEnabled -ne ($Mode -eq 'editor')) {
            throw "Unexpected permissions for tender $number"
        }
        if ($Mode -eq 'editor') {
            if (!(Find-HelpItem 'Сохранить закупку' $button).Current.IsEnabled) { throw 'Save blocked in the editor' }
        } else { Find-HelpItem 'Сохранить закупку' $button -Gone }
        Write-Host "PASS help $Mode search $number exact title, field permissions and Save state"
        Invoke-HelpItem $card
        Find-HelpItem $card $button -Gone
        Write-Host "PASS help $Mode search 301 tenders, ordered 100 unique titles, focused row $number, offscreen before focus=$wasOutside, Enter exact procedure and close"
        Invoke-HelpItem 'О программе'
        $null = Find-HelpItem 'Глобальный поиск' $button
    }
}
function Test-DocumentSearch([string]$Mode) {
    $index = 'Индексировать вложения (6)'
    $excerpt = 'Фрагмент документа'
    $close = 'Закрыть окно «Поиск по рабочей папке»'
    Invoke-HelpItem 'Глобальный поиск'
    $field = Find-HelpItem 'Что найти?' $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('ЛИСТОПАД75642')
    $null = Find-HelpItem $index $button
    if (!(Get-SearchTexts).Contains('Совпадений нет.')) { throw 'Unexpected search content before indexing' }
    Invoke-HelpItem $index
    Invoke-HelpItem 'Остановить'
    $null = Find-HelpItem $index $button
    if (!(Get-SearchTexts).Contains('Индексация остановлена. Доступен поиск по карточкам.')) {
        throw 'No acknowledgement after cancelling the search job'
    }
    Find-HelpItem $excerpt -Gone
    Write-Host "PASS help $Mode stopped indexing, no partial excerpt"
    Invoke-HelpItem $index
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $seen = Get-SearchTexts
        if ($seen.Contains('Проверено 6 из 6') -and $seen.Contains('Найдено: 1.')) { break }
        if ($timer.ElapsedMilliseconds -gt 30000) {
            throw ('Document search unfinished: ' + ($seen -split 'Локальный поиск')[-1].Substring(0,[Math]::Min(430,($seen -split 'Локальный поиск')[-1].Length)))
        }
        Start-Sleep -Milliseconds 160
    } while ($true)
    if ($seen.Contains('конец88192')) { throw 'Full text visible before expanding the excerpt' }
    $summary = Find-HelpItem $excerpt
    $summary.SetFocus()
    Start-Sleep -Milliseconds 160
    Test-HelpKey $excerpt Enter
    $expanded = Get-SearchTexts
    if (!$expanded.Contains('конец88192') -or !$expanded.Contains('Вложение 5.docx')) { throw 'Incorrect document excerpt' }
    Test-HelpKey $excerpt Space
    if ((Get-SearchTexts).Contains('конец88192')) { throw 'Excerpt failed to collapse' }
    Test-HelpKey $excerpt Esc
    Find-HelpItem $close $button -Gone
    Write-Host "PASS help $Mode six indexed files, one result from file five, Enter and Space toggled full excerpt"
}
function Test-HelpAndSearch([string]$Mode) {
    Invoke-HelpItem 'О программе'
    $title = 'Техническая справка о сборке'
    $copy = 'Скопировать информацию о сборке'
    $info = 'Информация о сборке'
    $search = 'Что найти?'
    $close = 'Закрыть окно «Поиск по рабочей папке»'
    $row = 'Учебная карточка обновления'
    $summary = Find-HelpItem $title
    $summary.SetFocus()
    Start-Sleep -Milliseconds 180
    Test-HelpKey $title Enter
    $details = Find-HelpItem $info $edit
    $pattern = $details.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    $expected = $pattern.Current.Value
    if (!$pattern.Current.IsReadOnly -or !$expected.Contains($env:CANDIDATE_COMMIT)) { throw 'Wrong build or editable support text' }
    Write-Host "PASS help $Mode Enter, read-only build text and installed revision $env:CANDIDATE_COMMIT"
    Test-HelpKey $title Tab
    Test-HelpKey $info BackTab
    Test-HelpKey $title Space
    Find-HelpItem $info $edit -Gone
    Test-HelpKey $title BackTab
    $sentinel = [guid]::NewGuid().ToString()
    [Windows.Forms.Clipboard]::SetText($sentinel)
    if ([Windows.Forms.Clipboard]::GetText() -cne $sentinel) { throw 'Clipboard precondition failed' }
    Test-HelpKey $copy Enter
    $null = Find-HelpItem 'Информация о сборке скопирована.'
    if (([Windows.Forms.Clipboard]::GetText() -replace '\r\n',"`n") -cne ($expected -replace '\r\n',"`n")) {
        throw 'Copied information differs from the read-only text'
    }
    Write-Host "PASS help $Mode Tab, Shift-Tab, Space, reverse focus, Enter and exact clipboard content"
    $copyButton = Find-HelpItem $copy $button
    $copyButton.SetFocus()
    Start-Sleep -Milliseconds 180
    Test-HelpKey $copy Search $button
    $null = Find-HelpItem $close $button
    $field = Find-HelpItem $search $edit
    if (!$field.Current.HasKeyboardFocus) { throw 'No autofocus on search after Ctrl+K' }
    Test-HelpKey $search Tab $edit
    Test-SearchFilters $Mode
    Test-HelpKey 'Раздел' BackTab ([Windows.Automation.ControlType]::ComboBox)
    Test-HelpKey $search BackTab $edit
    # The connectivity action is rendered inside the modal header after its close button.
    Test-HelpKey 'Связь и диагностика' BackTab $button
    Test-HelpKey $close Enter $button
    Find-HelpItem $close $button -Gone
    Write-Host "PASS help $Mode Ctrl+K, initial focus, Tab, reverse focus, Enter closes via X"
    Invoke-HelpItem 'Глобальный поиск'
    $null = Find-HelpItem $close $button
    $field = Find-HelpItem $search $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('нет-такой-строки-54791')
    $checked = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $messages = @($window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -like 'Совпадений нет.*' })
        if ($messages.Count) { break }
        Start-Sleep -Milliseconds 150
    } while ($checked.ElapsedMilliseconds -lt 9000)
    if (!$messages.Count) { throw 'Empty query state was not displayed' }
    $field.SetFocus()
    Start-Sleep -Milliseconds 120
    Test-HelpKey $search Esc $edit
    Find-HelpItem $close $button -Gone
    Write-Host "PASS help $Mode empty query result, Esc closes search"
    Invoke-HelpItem 'Глобальный поиск'
    $field = Find-HelpItem $search $edit
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($row)
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-HelpChild
        $matchesFound = @($window.FindAll($scope,$buttons) | Where-Object { $_.Current.Name.Contains($row) -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen })
        if ($matchesFound.Count -eq 1) { break }
        Start-Sleep -Milliseconds 160
    } while ($timer.ElapsedMilliseconds -lt 6500)
    if ($matchesFound.Count -ne 1) { throw 'Expected one staff result in search' }
    if ([regex]::Matches($matchesFound[0].Current.Name,[regex]::Escape($row)).Count -ne 1) {
        throw 'Staff name was duplicated in the result'
    }
    $field.SetFocus()
    Start-Sleep -Milliseconds 170
    Test-HelpKey $search Tab $edit
    Test-HelpKey 'Раздел' Down ([Windows.Automation.ControlType]::ComboBox)
    if (!(Get-SearchTexts).Contains('Совпадения скрыты условиями поиска.')) { throw 'Section did not hide the staff result' }
    Test-HelpKey 'Раздел' Up ([Windows.Automation.ControlType]::ComboBox)
    if (!(Get-SearchTexts).Contains('Найдено: 1.')) { throw 'Section did not restore the staff result' }
    $matchesFound = @($window.FindAll($scope,$buttons) | Where-Object { $_.Current.Name.Contains($row) -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen })
    if ($matchesFound.Count -ne 1) { throw 'Unexpected restored result' }
    Write-Host "PASS help $Mode single staff title, filter Down and Up: one, hidden, one"
    $matchesFound[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Find-HelpItem $close $button -Gone
    if ($Mode -eq 'editor') {
        $field = Find-HelpItem 'Грейд' $edit
        if ($field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -cne 'Контроль 2') { throw 'Wrong search target' }
        Invoke-HelpItem 'Закрыть карточку сотрудника'
    } else {
        $null = Find-HelpItem 'Закрыть просмотр'
        Find-HelpItem 'Сохранить карточку' $button -Gone
        Invoke-HelpItem 'Закрыть просмотр'
    }
    Write-Host "PASS help $Mode reopened search, one matching result, correct staff card, closed without saving"
}
$env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
$marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
if (Test-Path -LiteralPath $marker) { throw 'Unexpected ready marker' }
$app = Start-Process $program -PassThru
try {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited) { throw 'Application exited during startup' }
        Start-Sleep -Milliseconds 150
        $app.Refresh()
    } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $clock.ElapsedMilliseconds -lt 50000)
    $handle = $app.MainWindowHandle
    if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'App did not start' }
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    Assert-HelpChild
    Test-HelpAndSearch editor
    Test-DocumentSearch editor
    Test-LongSearch editor
    Invoke-HelpItem 'Настройки'
    Invoke-HelpItem 'Перейти в режим просмотра'
    $null = Find-HelpItem 'Войти в режим редактирования'
    Test-HelpAndSearch viewer
    Test-DocumentSearch viewer
    Test-LongSearch viewer
} finally {
    if (!$app.HasExited -and (!$app.CloseMainWindow() -or !$app.WaitForExit(20000))) { throw 'Test application did not close normally' }
    $app.Dispose()
    if ((Get-FileHash -LiteralPath (Join-Path $source 'data.sqlite3')).Hash -ne $backupHash) { throw 'Isolated fixture changed' }
}
python -I $fixture verify
if ($LASTEXITCODE -ne 0) { throw 'Document search changed the private fixture' }
