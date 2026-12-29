# Dot-sourced by upgrade_companies.ps1 -Extra in a disposable Windows job only.
if ($MyInvocation.InvocationName -ne '.' -or !$Extra -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use the guarded company launcher'
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CompanyTxtAssociation {
    [ComImport, Guid("4e530b0a-e611-4c77-a3ac-9031d022281b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IApplicationAssociationRegistration {
        [PreserveSig] int QueryCurrentDefault([MarshalAs(UnmanagedType.LPWStr)] string ext, int type,
            int level, [MarshalAs(UnmanagedType.LPWStr)] out string progId);
    }
    public static int Effective(out string progId) {
        var clsid = new Guid("591209c7-767b-42b2-9fba-44ee4615f2c7");
        var api = (IApplicationAssociationRegistration)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
        try { return api.QueryCurrentDefault(".txt", 0, 1, out progId); } // AT_FILEEXTENSION, AL_EFFECTIVE
        finally { Marshal.ReleaseComObject(api); }
    }
    [DllImport("shlwapi.dll", CharSet=CharSet.Unicode)]
    static extern int AssocQueryString(uint flags, uint query, string ext, string verb, StringBuilder value, ref uint n);
    public static int Read(string key, uint query, out string value) {
        uint n=32768;
        var buffer=new StringBuilder((int)n);
        int hr = AssocQueryString(0, query, key, "open", buffer, ref n);
        value = hr == 0 ? buffer.ToString() : "";
        return hr;
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")]
    static extern IntPtr GetParent(IntPtr handle);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr handle, uint msg, IntPtr size, StringBuilder value,
        uint flags, uint timeout, out IntPtr result);
    public static string ReadClassicEdit(IntPtr window, int pid) {
        uint owner;
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window, out owner) == 0 || owner != pid)
            throw new InvalidOperationException("Notepad window owner changed");
        IntPtr edit = FindWindowEx(window, IntPtr.Zero, "Edit", null);
        if (edit == IntPtr.Zero || FindWindowEx(window, edit, "Edit", null) != IntPtr.Zero) return null;
        if (GetParent(edit) != window || GetWindowThreadProcessId(edit, out owner) == 0 || owner != pid)
            throw new InvalidOperationException("Notepad edit owner changed");
        var value = new StringBuilder(128);
        IntPtr count;
        if (SendMessageTimeout(edit, 0x000D, (IntPtr)value.Capacity, value, 2, 400, out count) == IntPtr.Zero)
            return null; // WM_GETTEXT, bounded to this verified child control
        return count.ToInt64() < value.Capacity - 1 ? value.ToString() : null;
    }
}
public static class CompanyPartyKeys {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out int pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiState state);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint kind);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder text,int n);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count,Input[] events,int size);
    [StructLayout(LayoutKind.Sequential)] struct GuiState {
        public int size,flags;
        public IntPtr active,focus,capture,menu,move,caret;
        public int left,top,right,bottom;
    }
    // x64 INPUT, with KEYBDINPUT at offset 8.
    [StructLayout(LayoutKind.Explicit,Size=40)] struct Input {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(12)] public uint flags;
    }
    public static IntPtr Owner(IntPtr window,int child) {
        int pid;
        var s=new GuiState { size=Marshal.SizeOf(typeof(GuiState)) };
        if(IntPtr.Size!=8 || window==IntPtr.Zero || GetForegroundWindow()!=window ||
            GetWindowThreadProcessId(window,out pid)==0 || pid!=child || !GetGUIThreadInfo(0,ref s) ||
            s.active!=window || s.focus==IntPtr.Zero || GetAncestor(s.focus,2)!=window ||
            s.capture!=IntPtr.Zero || s.menu!=IntPtr.Zero || s.move!=IntPtr.Zero || GetForegroundWindow()!=window)
            throw new InvalidOperationException("BLOCKED contract party keyboard owner");
        return s.focus;
    }
    public static string ClassName(IntPtr h) {
        var text=new StringBuilder(128);
        return GetClassName(h,text,text.Capacity)>0 ? text.ToString() : "";
    }
    public static uint SendOnce(IntPtr window,int child,IntPtr owner,ushort key) {
        if(key!=0x23 && key!=0x24) throw new InvalidOperationException("Expected End or Home");
        foreach(int k in new int[] {1,2,9,0x10,0x11,0x12,0x23,0x24,0x5B,0x5C})
            if(GetAsyncKeyState(k)<0) throw new InvalidOperationException("BLOCKED key already down");
        Input[] pair={new Input {type=1,key=key,flags=1},new Input {type=1,key=key,flags=3}};
        if(Owner(window,child)!=owner || ClassName(owner)!="Chrome_WidgetWin_1")
            throw new InvalidOperationException("BLOCKED contract party focus changed");
        return SendInput(2,pair,Marshal.SizeOf(typeof(Input)));
    }
}
'@

function Get-CompanyNotepad {
    $progId = ''
    $hr = [CompanyTxtAssociation]::Effective([ref]$progId)
    if ($hr -ne 0 -or !$progId) { throw ('QueryCurrentDefault(.txt) failed or empty, HRESULT=0x{0:X8}' -f $hr) }
    $allowed = @((Join-Path $env:SystemRoot 'System32\notepad.exe'), (Join-Path $env:SystemRoot 'notepad.exe'))
    $path = $null
    $haveCommand = $haveExecutable = $false
    foreach ($key in @('.txt', $progId)) {
        # Inspect the Shell command only. Never execute it or select another handler.
        $command = $exe = ''
        $cmdHr = [CompanyTxtAssociation]::Read($key, 1, [ref]$command)
        $exeHr = [CompanyTxtAssociation]::Read($key, 2, [ref]$exe)
        Write-Host ('Company TXT ProgID={0}, key={1}, ASSOCSTR_COMMAND=0x{2:X8}, ASSOCSTR_EXECUTABLE=0x{3:X8}' -f $progId,$key,$cmdHr,$exeHr)
        if ($command) {
            if ($command -notmatch '^\s*(?:"([^"]+)"|([^\s"]+))\s+(?:"%[1L]"|%[1L])\s*$') {
                throw "Unexpected open command for $key, expected a single file argument"
            }
            $command = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
            $haveCommand = $true
        }
        if ($exe) { $haveExecutable = $true }
        foreach ($candidate in @($exe, $command)) {
            if (!$candidate) { continue }
            $expanded = [Environment]::ExpandEnvironmentVariables($candidate)
            if ($expanded -notin $allowed) { throw "Non-system Notepad target for $key ($([IO.Path]::GetFileName($expanded)))" }
            if ($path -and $expanded -ine $path) { throw "Conflicting Notepad paths for $key" }
            $path = $expanded
        }
    }
    if (!$haveCommand -or !$haveExecutable) { throw "Incomplete association: command=$haveCommand executable=$haveExecutable" }
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "System Notepad is missing at $path" }
    $file = Get-Item -LiteralPath $path -ErrorAction Stop
    if ($file.FullName -ine $path -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Notepad path is redirected'
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName -ErrorAction Stop
    if ($signature.Status -ne 'Valid') { throw "Notepad signature status: $($signature.Status)" }
    if ($signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)O=Microsoft Corporation(?:,|$)') {
        throw 'Notepad signature is not from Microsoft'
    }
    if ($file.VersionInfo.OriginalFilename -notin @('notepad.exe','notepad.exe.mui')) {
        throw "Unexpected original filename: $($file.VersionInfo.OriginalFilename)"
    }
    Write-Host "Company TXT verified Microsoft-signed $($file.FullName)"
    return $file.FullName
}

function Test-CompanyNotepad([string]$Label, [string]$File, [string]$Expected) {
    $path = Join-Path $workspace "attachments\contract-experience\$File"
    if ($File -notin @('qa-198.txt','qa-191.txt') -or [IO.File]::ReadAllText($path) -cne $Expected) {
        throw 'Unexpected company document'
    }
    try { $notepad = Get-CompanyNotepad }
    catch {
        Write-Host "BLOCKED company open $File, $($_.Exception.Message)"
        return
    }
    if (Get-Process -Name notepad -ErrorAction SilentlyContinue) { throw 'Unexpected existing Notepad' }
    Assert-CompanyChild
    Invoke-CompanyNode $Label
    $stem = [IO.Path]::GetFileNameWithoutExtension($File)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $owners = @(Get-Process -Name notepad -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -ieq $notepad -and $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle.Contains($stem)
        })
        if ($owners.Count -eq 1) { break }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 6000)
    if ($owners.Count -ne 1) { throw "Expected one Notepad window for $File" }
    $reader = $owners[0]
    $command = (Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$($reader.Id)").CommandLine
    if (!$command -or $command -notmatch ('\s"?' + [regex]::Escape($path) + '"?\s*$')) {
        throw 'Notepad command line does not identify our local fixture'
    }
    $readerWindow = $reader.MainWindowHandle
    try {
        $view = [Windows.Automation.AutomationElement]::FromHandle($readerWindow)
        if ($view.Current.ProcessId -ne $reader.Id) { throw 'Unexpected document window owner' }
        $lengths = @{ ValuePattern = -1; TextPattern = -1; WM_GETTEXT = -1 }
        $timer.Restart()
        do {
            $reader.Refresh()
            if ($reader.HasExited -or $reader.MainWindowHandle -ne $readerWindow -or $reader.Path -ine $notepad -or
                !$reader.MainWindowTitle.Contains($stem) -or $view.Current.ProcessId -ne $reader.Id) {
                throw 'Verified company document is no longer active in the expected Notepad window'
            }
            $values = [ordered]@{}
            foreach ($node in $view.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)) {
                if ($node.Current.ProcessId -ne $reader.Id -or
                    $node.Current.ControlType -notin @($edit, [Windows.Automation.ControlType]::Document)) { continue }
                $pattern = $null
                if ($node.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $values['ValuePattern'] = $pattern.Current.Value
                }
                # The classic Edit may expose an empty ValuePattern and a complete TextPattern.
                $pattern = $null
                if ($node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
                    $values['TextPattern'] = $pattern.DocumentRange.GetText(-1)
                }
            }
            $values['WM_GETTEXT'] = [CompanyTxtAssociation]::ReadClassicEdit($readerWindow, $reader.Id)
            foreach ($method in $values.Keys) {
                if ($null -eq $values[$method]) { continue }
                $value = $values[$method].TrimEnd([char[]]@(10,13))
                $lengths[$method] = $value.Length
                if ([string]::Equals($value, $Expected, [StringComparison]::Ordinal)) {
                    Write-Host "PASS company $File opened from its card in Windows Notepad, text matched via $method ($($value.Length) chars)"
                    return
                }
            }
            Start-Sleep -Milliseconds 120
        } while ($timer.ElapsedMilliseconds -lt 4000)
        throw "Wrong Notepad contents for $File (expected=$($Expected.Length), ValuePattern=$($lengths.ValuePattern), TextPattern=$($lengths.TextPattern), WM_GETTEXT=$($lengths.WM_GETTEXT), -1=unavailable)"
    } finally {
        # Close only the verified synthetic window. No process-wide or desktop input.
        $reader.Refresh()
        if (!$reader.HasExited -and ($reader.MainWindowHandle -ne $readerWindow -or $reader.Path -ine $notepad -or !$reader.MainWindowTitle.Contains($stem) -or
            !$reader.CloseMainWindow() -or !$reader.WaitForExit(6000))) { throw 'Test Notepad did not close normally' }
        $reader.Dispose()
    }
}

function Test-CompanyLinks([bool]$Editor, [switch]$Missing) {
    $exitLabel = if ($Editor) { $close } else { 'Закрыть просмотр' }
    foreach ($isSigner in @($false, $true)) {
        $name = if ($isSigner) { $performer } else { $customer }
        $file = if ($isSigner) { 'qa-191.txt' } else { 'qa-198.txt' }
        $expected = if ($isSigner) { 'SBK authority QA191' } else { 'SBK company document QA198' }
        $open = "Открыть $file"
        $errorLabel = 'Не удалось открыть вложение: Документ недоступен'
        if ($Editor) {
            Open-CompanyEditor $name ''
            if ($isSigner) {
                Invoke-CompanyNode 'Раскрыть: Учебный подписант QA191'
                $null = Wait-CompanyNode 'Заменить доверенность' $button
                $open = 'Открыть'
                $errorLabel = 'Не удалось открыть доверенность: Документ недоступен'
            } else {
                Invoke-CompanyNode 'Раскрыть: Учебный документ QA198'
            }
        } else {
            Invoke-CompanyNode "Открыть контрагента $name"
            $null = Wait-CompanyNode "Просмотр: $name"
            foreach ($item in @($save,'Заменить доверенность','Удалить подписанта','Заменить файл','Убрать из карточки')) {
                Wait-CompanyNode $item $button -Gone
            }
        }
        $null = Wait-CompanyNode $open $button -Enabled $true
        if ($Missing) {
            if (Test-Path -LiteralPath (Join-Path $workspace "attachments\contract-experience\$file")) {
                throw 'Expected an absent document'
            }
            Invoke-CompanyNode $open
            $null = Wait-CompanyNode $errorLabel
            $null = Wait-CompanyNode 'Карточка без несохранённых изменений'
            Write-Host "PASS company missing $file reported unavailable, clean form"
        } else {
            Test-CompanyNotepad $open $file $expected
        }
        Invoke-CompanyNode $exitLabel
        Wait-CompanyNode $exitLabel $button -Gone
    }
}

function Get-CompanyPartySelection($Choice) {
    $pattern = $null
    if ($Choice.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
        return $pattern.Current.Value
    }
    if ($Choice.TryGetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern, [ref]$pattern)) {
        $items = $pattern.GetCurrentSelection()
        if ($items.Count -eq 1) { return $items[0].Current.Name }
    }
    throw 'Cannot inspect the selected contract party'
}

function Send-CompanyPartyKey([string]$Label, [ValidateSet('End','Home')][string]$Key) {
    if ($Label -cne $client -and $Label -cne $supplier) { throw 'Unexpected party selector' }
    $item = Wait-CompanyNode $Label $combo -Enabled $true
    $runtime = $item.GetRuntimeId() -join '.'
    if (!$runtime) { throw 'Missing selector identity' }
    if ($Key -eq 'End') {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        if (!$item.Current.HasKeyboardFocus) { $item.SetFocus() }
    }
    $vk = if ($Key -eq 'End') { 0x23 } else { 0x24 }
    $stable = 0
    $last = [IntPtr]::Zero
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-CompanyChild
        $before = [CompanyPartyKeys]::Owner($handle,$app.Id)
        $ready = $false
        try {
            $live = [Windows.Automation.AutomationElement]::FocusedElement
            $ready = $live -and [Windows.Automation.Automation]::Compare($item,$live) -and
                ($live.GetRuntimeId() -join '.') -ceq $runtime -and $live.Current.Name -ceq $Label -and
                $live.Current.ControlType -eq $combo -and $live.Current.IsEnabled -and !$live.Current.IsOffscreen -and
                $live.Current.IsKeyboardFocusable -and $live.Current.HasKeyboardFocus
        } catch [Windows.Automation.ElementNotAvailableException] { $ready = $false }
        $after = [CompanyPartyKeys]::Owner($handle,$app.Id)
        $class = [CompanyPartyKeys]::ClassName($after)
        if ($before -ne $last) { $stable = 0 }
        $last = $after
        if ($ready -and $before -eq $after -and $class -ceq 'Chrome_WidgetWin_1') { $stable++ } else { $stable = 0 }
        if ($stable -eq 3) { break }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt 1800)
    if ($stable -ne 3) { throw "BLOCKED company $Key $Label native=$class focus=$ready stable=$stable" }
    Assert-CompanyChild
    $sent = [CompanyPartyKeys]::SendOnce($handle,$app.Id,$after,$vk)
    Write-Host "Company $Key $Label native=$class stable=$stable sent=$sent"
    if ($sent -ne 2) { throw 'Incomplete company navigation key' }
    Start-Sleep -Milliseconds 190
    if ([CompanyPartyKeys]::Owner($handle,$app.Id) -ne $after) { throw "Company focus changed after $Key" }
}

function Test-CompanyContract([bool]$Editor) {
    $combo = [Windows.Automation.ControlType]::ComboBox
    $client = 'Заказчик *: выбор из справочника'
    $supplier = 'Юрлицо-исполнитель *: выбор из справочника'
    $closeContract = 'Закрыть карточку договора'
    Invoke-CompanyNode 'Реестр договоров' $null
    Invoke-CompanyNode 'Открыть договор 00042'
    if (!$Editor) {
        $null = Wait-CompanyNode 'Договор 00042'
        $null = Wait-CompanyNode $customer
        $null = Wait-CompanyNode $performer
        Wait-CompanyNode $client $combo -Gone
        Wait-CompanyNode $supplier $combo -Gone
        Wait-CompanyNode 'Сохранить договор' $button -Gone
        Send-CompanyKey 'Закрыть просмотр' Esc -Focus
        Wait-CompanyNode 'Закрыть просмотр' $button -Gone
        Write-Host 'PASS company parties displayed on read-only 00042, no selectors, Esc closed'
        return
    }
    foreach ($label in @($client, $supplier)) { $null = Wait-CompanyNode $label $combo -Enabled $false }
    Send-CompanyKey $closeContract Esc -Focus
    Wait-CompanyNode $closeContract $button -Gone
    Invoke-CompanyNode 'Добавить договор'
    $null = Wait-CompanyNode 'Сохранить договор' $button
    foreach ($label in @($client, $supplier)) {
        $field = $label.Replace('выбор из справочника','название')
        $party = if ($label -eq $client) { $customer } else { $performer }
        $id = if ($label -eq $client) { '33333333-3333-4333-8333-333333333333' } else { '22222222-2222-4222-8222-222222222222' }
        $expected = "$party · ИНН не указан · ID $id"
        # A blank contract starts on the last option. The edit alone cannot
        # prove that the combo is ready. Keep focus through End -> Home.
        Send-CompanyPartyKey $label End
        $null = Wait-CompanyNode $field $edit -Enabled $true
        $choice = Wait-CompanyNode $label $combo -Enabled $true
        if (!$choice.Current.HasKeyboardFocus -or (Get-CompanyPartySelection $choice) -cne '+ Ввести новую компанию') {
            throw "Expected the focused manual option before Home: $label"
        }
        Send-CompanyPartyKey $label Home
        try {
            Wait-CompanyNode $field $edit -Gone
            $choice = Wait-CompanyNode $label $combo -Enabled $true
            if ((Get-CompanyPartySelection $choice) -cne $expected) { throw "Wrong party or ID: $label" }
        } catch {
            # Inspect only the already verified control. Never retry Home or print field contents.
            try {
                Assert-CompanyChild
                $selected = Get-CompanyPartySelection $choice
                $front = [CompanyTestFocus]::GetForegroundWindow() -eq $handle
                Write-Warning "Company Home $label foreground=$front focus=$($choice.Current.HasKeyboardFocus) manual=$($selected -ceq '+ Ввести новую компанию') expected=$($selected -ceq $expected)"
            } catch { Write-Warning "Company Home $label state unavailable" }
            throw
        }
    }
    Send-CompanyPartyKey $client End
    $manual = 'Заказчик *: название'
    Set-CompanyValue $manual 'Черновой заказчик QA200'
    Send-CompanyKey $manual Esc $edit -Focus
    $null = Wait-CompanyNode $discard $button
    Invoke-CompanyNode 'Отмена'
    Wait-CompanyNode $discard $button -Gone
    if ((Get-CompanyValue $manual).Current.Value -cne 'Черновой заказчик QA200') { throw 'Contract draft lost' }
    Invoke-CompanyNode $closeContract
    Invoke-CompanyNode $discard
    Wait-CompanyNode $closeContract $button -Gone
    Test-CompanyData contract-cancelled
    Write-Host 'PASS linked parties locked on 00042, two directory IDs in new contract, manual entry and discard'
}

function Test-CompanyExtra([bool]$Restart) {
    $tempName = 'Учебная карточка QA205'
    $box = [Windows.Automation.ControlType]::CheckBox
    Open-CompanyRegistry (!$Restart)
    if (!$Restart) {
        Test-CompanyLinks $true -Missing
        Test-CompanyData missing
        Test-CompanyData available
        Test-CompanyLinks $true
        Test-CompanyData opened
        Test-CompanyContract $true
        Open-CompanyRegistry $true
        Invoke-CompanyNode 'Внешние'
        Send-CompanyKey 'Добавить компанию' Enter -Focus
        Set-CompanyValue 'Полное название *' $tempName
        Send-CompanyKey $close Esc -Focus
        $null = Wait-CompanyNode $discard $button
        Invoke-CompanyNode 'Отмена'
        Wait-CompanyNode $discard $button -Gone
        if ((Get-CompanyValue 'Полное название *').Current.Value -cne $tempName) { throw 'Lost draft' }
        Test-CompanyData draft
        Send-CompanyKey $save Enter -Focus
        Wait-CompanyNode $close $button -Gone
        $null = Wait-CompanyNode "Редактировать контрагента $tempName" $button
        Test-CompanyData created
        return
    }
    Test-CompanyLinks $false
    Set-CompanyValue $search 'QA205'
    $null = Wait-CompanyNode "Открыть контрагента $tempName" $button
    Wait-CompanyNode "Открыть контрагента $customer" $button -Gone
    Send-CompanyKey "Выбрать контрагента $tempName" Space $box -Focus
    $null = Wait-CompanyNode 'В архив выбранные (1)' $button -Enabled $false
    Set-CompanyValue $search ''
    Test-CompanyContract $false
    Test-CompanyData viewer
    Open-CompanyRegistry $true
    Invoke-CompanyNode "Выбрать контрагента $tempName" $box
    Invoke-CompanyNode 'В архив выбранные (1)'
    Invoke-CompanyNode 'Подтвердить'
    $null = Wait-CompanyNode 'Карточки перенесены в архив.'
    Test-CompanyData archived
    Invoke-CompanyNode 'Архив' $box
    Invoke-CompanyNode "Выбрать контрагента $tempName" $box
    $delete = 'Удалить выбранные (1)'
    Invoke-CompanyNode $delete
    $null = Wait-CompanyNode 'Удалить выбранные карточки навсегда?'
    Send-CompanyKey 'Отмена' Esc -Focus
    Wait-CompanyNode 'Удалить выбранные карточки навсегда?' -Gone
    Test-CompanyData cancelled
    Invoke-CompanyNode $delete
    $null = Wait-CompanyNode "Выбрано: 1. $tempName. Удаление необратимо. Если на выбранную компанию ссылаются договоры или другие карточки, удаление будет отменено."
    Invoke-CompanyNode 'Удалить'
    $null = Wait-CompanyNode 'Несвязанные архивные карточки удалены.'
    Wait-CompanyNode "Выбрать контрагента $tempName" $box -Gone
    Invoke-CompanyNode 'Архив' $box
    foreach ($name in @($customer, $performer)) { $null = Wait-CompanyNode "Редактировать контрагента $name" $button }
    Test-CompanyData removed
    Write-Host 'PASS keyboard create, filtered viewer denied archive, Escape cancelled, only QA205 deleted'
}
