# Dot-sourced by upgrade_companies.ps1 -Extra in a disposable Windows job only.
if ($MyInvocation.InvocationName -ne '.' -or !$Extra -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use the guarded company launcher'
}
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class CompanyTxtAssociation {
    [DllImport("shlwapi.dll", CharSet=CharSet.Unicode)]
    static extern int AssocQueryString(uint flags, uint query, string ext, string verb, StringBuilder value, ref uint n);
    public static string Executable() {
        uint n=1024;
        var buffer=new StringBuilder((int)n);
        return AssocQueryString(0,2,".txt","open",buffer,ref n)==0 ? buffer.ToString() : "";
    }
}
'@

function Get-CompanyNotepad {
    $path = [Environment]::ExpandEnvironmentVariables([CompanyTxtAssociation]::Executable())
    $allowed = @((Join-Path $env:SystemRoot 'System32\notepad.exe'), (Join-Path $env:SystemRoot 'notepad.exe'))
    if (!$path -or $path -notin $allowed -or !(Test-Path -LiteralPath $path -PathType Leaf)) { return }
    $file = Get-Item -LiteralPath $path
    if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.VersionInfo.OriginalFilename -ine 'notepad.exe' -or
        $file.VersionInfo.CompanyName -ine 'Microsoft Corporation') { return }
    return $file.FullName
}

function Test-CompanyNotepad([string]$Label, [string]$File, [string]$Expected) {
    $path = Join-Path $workspace "attachments\contract-experience\$File"
    if ($File -notin @('qa-198.txt','qa-191.txt') -or [IO.File]::ReadAllText($path) -cne $Expected) {
        throw 'Unexpected company document'
    }
    $notepad = Get-CompanyNotepad
    if (!$notepad) {
        Write-Host "BLOCKED company open $File, .txt is not associated with the Windows system Notepad"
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
    if (!$command -or $command.IndexOf($path, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        throw 'Notepad command line does not identify our local fixture'
    }
    try {
        $view = [Windows.Automation.AutomationElement]::FromHandle($reader.MainWindowHandle)
        if ($view.Current.ProcessId -ne $reader.Id) { throw 'Unexpected document window owner' }
        $timer.Restart()
        do {
            foreach ($node in $view.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)) {
                if ($node.Current.ControlType -notin @($edit, [Windows.Automation.ControlType]::Document)) { continue }
                $pattern = $null
                if ($node.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $value = $pattern.Current.Value
                } elseif ($node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
                    $value = $pattern.DocumentRange.GetText(-1)
                } else { continue }
                if ($value.TrimEnd([char[]]@(10,13)) -ceq $Expected) {
                    Write-Host "PASS company $File opened from its card in Windows Notepad, text matched"
                    return
                }
            }
            Start-Sleep -Milliseconds 120
        } while ($timer.ElapsedMilliseconds -lt 4000)
        throw "Wrong Notepad contents for $File"
    } finally {
        # Close only the verified synthetic window. No process-wide or desktop input.
        $reader.Refresh()
        if (!$reader.HasExited -and ($reader.Path -ine $notepad -or !$reader.MainWindowTitle.Contains($stem) -or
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
        Send-CompanyKey $label End $combo -Focus
        $null = Wait-CompanyNode $field $edit -Enabled $true
        Send-CompanyKey $label Home $combo -Focus
        Wait-CompanyNode $field $edit -Gone
        $choice = Wait-CompanyNode $label $combo -Enabled $true
        $party = if ($label -eq $client) { $customer } else { $performer }
        $id = if ($label -eq $client) { '33333333-3333-4333-8333-333333333333' } else { '22222222-2222-4222-8222-222222222222' }
        $pattern = $null
        if ($choice.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
            $value = $pattern.Current.Value
        } elseif ($choice.TryGetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern, [ref]$pattern)) {
            $value = $pattern.GetCurrentSelection()[0].Current.Name
        } else { throw "Cannot inspect party $label" }
        if ($value -cne "$party · ИНН не указан · ID $id") { throw "Wrong party or ID: $label" }
    }
    Send-CompanyKey $client End $combo -Focus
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
