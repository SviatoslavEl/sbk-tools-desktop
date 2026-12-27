# Windows PowerShell 5.1. Original/Updated straddle installed_update, Current is independent.
# Disposable GitHub-hosted VM only. No model, clipboard or chat submission. Analysis uses two fixed loopback checks.
param([ValidateSet('Original','Updated','Current','Analysis')][string]$Phase = 'Current')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP -or
    $env:CANDIDATE_COMMIT -notmatch '^[0-9a-f]{40}$') { throw 'Windows candidate runner required' }
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$binary = Join-Path $base 'App\SBK-Tools-Fast.exe'
$source = Join-Path $base 'ProductData\staff'
$original = Join-Path $source 'data.sqlite3'
$baseline = 'def16fda08e106cb408a303143c24073f9540c98'
$revision = if ($Phase -eq 'Original') { $baseline } else { $env:CANDIDATE_COMMIT }
$root = if ($Phase -eq 'Current') { Join-Path $base 'AiHistoryCheck' } else { Join-Path $base 'AiUpgradeCheck' }
if ($Phase -eq 'Analysis') {
    if ($env:SBK_AI_CHECK_ROLE -cnotin @('editor','viewer') -or
        $env:SBK_AI_CHECK_ENDPOINT -cnotmatch '^http://127\.0\.0\.1:[0-9]{4,5}/[a-f0-9]{32}$') {
        throw 'Analysis requires the isolated loopback fixture'
    }
    # Load the Desktop utility module explicitly before the first SHA256 check.
    Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
    $hasher = Get-Command Get-FileHash -ErrorAction Stop
    if ($hasher.ModuleName -ne 'Microsoft.PowerShell.Utility') { throw 'Unexpected file hash provider' }
    Write-Host "AI $env:SBK_AI_CHECK_ROLE hash provider $($hasher.ModuleName) in PowerShell $($PSVersionTable.PSVersion)"
    $root = Join-Path $base ('AiAnalysis-' + $env:SBK_AI_CHECK_ROLE)
    $fixtures = Join-Path $base 'AiAnalysis'
    . (Join-Path $PSScriptRoot 'upgrade_owned_dialog.ps1')
    . (Join-Path $PSScriptRoot 'upgrade_ai_analysis.ps1')
}
$proof = Join-Path $root 'seed.txt'
$workspace = Join-Path $root 'ProductData'
$profilePath = Join-Path $root 'BrowserProfile'
if (!(Test-Path -LiteralPath $binary -PathType Leaf) -or
    (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) -or
    [IO.File]::ReadAllText((Join-Path $source 'attachments\qa-proof.txt')) -cne 'Свидетельство № 001. Учебный набор') {
    throw 'Fresh directory, installed candidate and closed synthetic fixture required'
}
$sourceHash = (Get-FileHash -LiteralPath $original).Hash
if ($Phase -eq 'Updated') {
    if (!(Test-Path -LiteralPath $proof -PathType Leaf) -or !(Test-Path -LiteralPath $profilePath -PathType Container) -or
        !(Test-Path -LiteralPath (Join-Path $workspace 'staff\data.sqlite3') -PathType Leaf)) {
        throw 'Missing original UI seed. A fresh profile would not test an upgrade.'
    }
    $previousBuild = [IO.File]::ReadAllLines($proof)
    if ($previousBuild.Count -ne 3 -or $previousBuild[0] -ne $baseline -or $previousBuild[1] -ne $env:CANDIDATE_COMMIT -or
        $previousBuild[2] -notmatch '^[0-9a-f]{64}$' -or $previousBuild[2] -eq (Get-FileHash -LiteralPath $binary).Hash) {
        throw 'Invalid original UI marker or unchanged installed executable'
    }
} else {
    if (Test-Path -LiteralPath $root) { throw 'Refusing to overwrite an existing profile' }
    New-Item -ItemType Directory -Path $workspace,$profilePath -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination (Join-Path $workspace 'staff') -Recurse
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AiTestFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$scope = [Windows.Automation.TreeScope]::Descendants
$button = [Windows.Automation.ControlType]::Button
$edit = [Windows.Automation.ControlType]::Edit
$combo = [Windows.Automation.ControlType]::ComboBox
$search = 'Найти чат в открытой папке'
$composer = 'Сообщение для ИИ'
$project = 'QA Локальная история'
$archived = 'QA Контроль архива'
$noModel = 'Для отправки подключите модель.'
$projectName = 'Название проекта'
$chatName = 'Название чата'
$move = 'Переместить в проект'
$closeChat = 'Закрыть окно «Действия с чатом»'
$closeProject = 'Закрыть окно «Новый проект»'
$longDrafts = @(1..31 | ForEach-Object { ('QA {0:D2} ' -f $_) + ('данные' * 1500) + (' Поиск {0:D2}' -f $_) })
if ($Phase -ne 'Current') { $longDrafts = @($longDrafts[0]) }
$longTitles = @($longDrafts | ForEach-Object { $_.Substring(0,100) })
[array]::Reverse($longTitles)

function Assert-AiChild {
    if ($app.HasExited -or $app.Path -ne $binary -or $window.Current.ProcessId -ne $app.Id -or
        $app.MainWindowHandle -ne $handle -or $env:SBK_TOOLS_WORKSPACE -ne $workspace -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne $profilePath) { throw 'Unexpected application child or workspace' }
}
function Wait-AiNode([string]$Label, $Kind = $null, [switch]$Gone, $Enabled = $null, [int]$TimeoutMs = 6500) {
    $query = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
    # The installed 7b8c091e uses U+FF0B, newer builds render a decorative SVG.
    # Restrict both exact alternatives to buttons to exclude the heading and dialog.
    if ($Kind -eq $button -and $Label -in @('Новый чат','Новый проект')) {
        $query = [Windows.Automation.OrCondition]::new($query,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, "＋ $Label"))
    }
    if ($Kind) {
        $query = [Windows.Automation.AndCondition]::new($query,
            [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
    }
    # On a narrow client the drawer closes on each folder or chat selection.
    # Reopen at most once per lookup, and only if both the requested item and
    # the always-present history search field are missing.
    $canOpen = !$Gone -and ($Label -in @($search,'Новый чат','Новый проект','Чаты','Архив чатов',
        'Пока нет чатов',$project) -or $Label.StartsWith('Действия: QA '))
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AiChild
        try {
            $item = $window.FindFirst($scope, $query)
            if (!$item -and $canOpen) {
                $toggle = [Windows.Automation.AndCondition]::new(
                    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'История'),
                    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $button))
                $field = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $search)
                if ($window.FindFirst($scope,$toggle) -and !$window.FindFirst($scope,$field)) {
                    $canOpen = $false
                    Invoke-AiNode 'История'
                }
            }
            if ($Gone -and !$item) { return }
            if (!$Gone -and $item -and ($null -eq $Enabled -or $item.Current.IsEnabled -eq $Enabled)) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 70
    } while ($timer.ElapsedMilliseconds -lt $TimeoutMs)
    throw "AI UIA timeout: $Label (absent=$Gone enabled=$Enabled)"
}
function Invoke-AiNode([string]$Label, $Kind = $button) {
    $allowed = @('О программе','Техническая справка о сборке','Настройки','Войти в режим редактирования',
        'Перейти в режим просмотра','ИИ-помощник','Новый чат','Чаты','История','Архив чатов',$project,$closeProject,
        'Переименовать','Архивировать чат','Вернуть из архива','Удалить чат…','Отмена','Удалить чат')
    if ($Phase -ne 'Current') { $allowed += @('Настроить подключение','Свернуть подключение') }
    if ($Phase -eq 'Original') { $allowed += @('Новый проект','Создать проект','Сохранить подключение') }
    if ($Phase -eq 'Analysis') {
        $allowed += @('Проверить подключение',$addDocument,'Удалить',$removeDoc,$closeRemove,$hiddenSheet)
        if ($Label -eq 'Проверить подключение') {
            Assert-AiValue 'Модель' ''
            Assert-AiValue 'Адрес сервиса' $env:SBK_AI_CHECK_ENDPOINT
        } elseif ($Label -eq 'Удалить') {
            $null = Wait-AiNode $closeRemove $button -Enabled $true
            $null = Wait-AiNode 'Текст «fixture.doc» будет убран из текущей задачи. Подготовленные ранее карточки сохранят свои ссылки на исходный снимок.'
        }
    }
    if ($Label -notin $allowed -and !$Label.StartsWith('Действия: QA ')) { throw 'Unexpected AI action' }
    $item = Wait-AiNode $Label $Kind -Enabled $true
    $pattern = $null
    Assert-AiChild
    if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
    elseif ($item.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        # WebView2 can expose the aria-expanded connection button as an expander.
        # Expand() on the already open panel raises InvalidOperationException.
        if ($Label -eq 'Свернуть подключение') { $pattern.Collapse() }
        else { $pattern.Expand() }
    }
    else { throw "No UIA command for $Label" }
    if ($Label -eq 'Настроить подключение') {
        $null = Wait-AiNode 'Свернуть подключение' $button -Enabled $true
        $null = Wait-AiNode 'Сохранённые подключения' $combo
        Wait-AiNode $composer $edit -Gone
    } elseif ($Label -eq 'Свернуть подключение') {
        $null = Wait-AiNode 'Настроить подключение' $button -Enabled $true
        Wait-AiNode 'Сохранённые подключения' $combo -Gone
        $null = Wait-AiNode $composer $edit
    }
}
function Get-AiValue([string]$Label) {
    $item = Wait-AiNode $Label $edit
    return $item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Assert-AiValue([string]$Label, [string]$Value) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $documentLength = -1
    do {
        $node = Wait-AiNode $Label $edit
        $pattern = $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        $actual = [string]$pattern.Current.Value
        if ([string]::Equals($actual,$Value,[StringComparison]::Ordinal)) { return }
        # The composer is a multi-line edit. Read the full document as well as
        # ValuePattern, but never accept only a matching title, prefix or length.
        if ($Label -eq $composer -and $Value.Length -gt 0) {
            $textPattern = $null
            if ($node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$textPattern)) {
                $document = $textPattern.DocumentRange.GetText(-1)
                $documentLength = $document.Length
                if ([string]::Equals($document,$Value,[StringComparison]::Ordinal)) {
                    Write-Host "AI composer matched via TextPattern, chars=$documentLength, ValuePattern chars=$($actual.Length)"
                    return
                }
            }
        }
        Start-Sleep -Milliseconds 60
    } while ($timer.ElapsedMilliseconds -lt 3000)
    $prefixCount = 0
    $limit = [Math]::Min($Value.Length,$actual.Length)
    while ($prefixCount -lt $limit -and $Value[$prefixCount] -ceq $actual[$prefixCount]) { $prefixCount++ }
    throw "Incorrect text in $Label. Expected chars=$($Value.Length), ValuePattern=$($actual.Length), TextPattern=$documentLength, common prefix=$prefixCount"
}
function Set-AiValue([string]$Label, [string]$Value) {
    if ($Label -notin @($composer,$projectName,$chatName,$search) -and
        !($Phase -eq 'Original' -and $Label -eq 'Название') -and
        !($Phase -eq 'Analysis' -and (($Label -eq 'Адрес сервиса' -and $Value -ceq $env:SBK_AI_CHECK_ENDPOINT) -or
            ($Label -eq $sourceName -and $Value -cin @('QA 1x2',''))))) { throw 'Unexpected field' }
    if ($Label -eq $composer) {
        $node = Wait-AiNode $composer $edit -Enabled $true
        if (!$node.Current.HasKeyboardFocus) { $node.SetFocus() }
        $ready = [Diagnostics.Stopwatch]::StartNew()
        while (!$node.Current.HasKeyboardFocus -and $ready.ElapsedMilliseconds -lt 1800) { Start-Sleep -Milliseconds 50 }
        if (!$node.Current.HasKeyboardFocus) { throw 'No focus on the new draft' }
    }
    $field = Get-AiValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only field: $Label" }
    Assert-AiChild
    $field.SetValue($Value)
    Assert-AiValue $Label $Value
}
function Send-AiKey([string]$Label, [string]$Key, $Kind = $button, [switch]$Focus) {
    $keys = @{ Tab='{TAB}'; BackTab='+{TAB}'; Space=' '; Enter='{ENTER}'; Esc='{ESC}'
        End='{END}'; Left='{LEFT}'; Right='{RIGHT}'; Backspace='{BACKSPACE}'; Home='{HOME}' }
    $valid = ($Kind -eq $edit -and $Label -eq $search -and $Key -in @('End','Left','Right','Backspace')) -or
        ($Kind -eq $edit -and $Label -in @($projectName,$chatName) -and $Key -eq 'Esc') -or
        ($Kind -eq $combo -and $Label -eq $move -and $Key -eq 'Home') -or
        ($Kind -eq $combo -and $Label -eq 'Сохранённые подключения' -and $Key -eq 'BackTab') -or
        ($Kind -eq $button -and $Label -in @('Настроить подключение','Свернуть подключение','Новый чат',
            'Новый проект','Чаты','Создать проект','Действия с открытым чатом',$closeChat) -and
            $Key -in @('Enter','Space','Tab','BackTab'))
    if ($Phase -eq 'Analysis') { $valid = $valid -or (Test-AiAnalysisKey $Label $Key $Kind) }
    if (!$valid) { throw 'Unexpected key or target' }
    $item = Wait-AiNode $Label $Kind -Enabled $true
    if ($Focus) {
        $scroll = $null
        if ($item.Current.IsOffscreen -and $item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)) {
            $scroll.ScrollIntoView()
        }
        $item.SetFocus()
    }
    if ($Phase -eq 'Analysis' -and $Label -in @($removeDoc,$hiddenSheet,$preview,$closeRemove)) {
        # The file chooser returns to a WebView2 subtree which can be republished
        # while it is scrolled. Reacquire the focused node, without moving focus.
        $item = Wait-AiAnalysisFocus $Label $Kind
    } else {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (!$item.Current.HasKeyboardFocus -and $timer.ElapsedMilliseconds -lt 1800) { Start-Sleep -Milliseconds 60 }
    }
    if ($Label -eq $move) { Start-Sleep -Milliseconds 100 }
    Assert-AiChild
    if (!$item.Current.HasKeyboardFocus -or !$item.Current.IsEnabled -or [AiTestFocus]::GetForegroundWindow() -ne $handle) {
        throw "Blocked $Key without focus on $Label in test child"
    }
    [Windows.Forms.SendKeys]::SendWait($keys[$Key])
    Start-Sleep -Milliseconds 140
}

# Read every row action in UIA tree order, including off-screen items. Compare exact titles and multiplicity.
function Assert-AiRows([string[]]$Expected) {
    # A closed drawer must never pass an empty-list assertion.
    $null = Wait-AiNode $search $edit
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $button)
    $cache = [Windows.Automation.CacheRequest]::new()
    $cache.Add([Windows.Automation.AutomationElement]::NameProperty)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AiChild
        $active = $cache.Activate()
        try {
            $rows = @($window.FindAll($scope,$buttons) | ForEach-Object {
                $name = $_.Cached.Name
                if ($name -and $name.StartsWith('Действия: ')) { $name.Substring('Действия: '.Length) }
            })
            if (($rows.Count -eq $Expected.Count) -and ($rows -join '|') -ceq ($Expected -join '|')) { return }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        finally { $active.Dispose() }
        Start-Sleep -Milliseconds 80
    } while ($timer.ElapsedMilliseconds -lt 4000)
    throw "Incorrect history content or order: expected $($Expected.Count), got $($rows.Count)"
}
function Open-AiHistory([bool]$Editor) {
    $role = if ($Editor) { 'Режим редактора' } else { 'Режим просмотра' }
    $command = if ($Editor) { 'Войти в режим редактирования' } else { 'Перейти в режим просмотра' }
    $opposite = if ($Editor) { 'Перейти в режим просмотра' } else { 'Войти в режим редактирования' }
    Invoke-AiNode 'Настройки' $null
    $target = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, "$role. Открыть настройки доступа")
    if (!$window.FindFirst($scope, $target)) { Invoke-AiNode $command $null }
    $null = Wait-AiNode $opposite
    $null = Wait-AiNode "$role. Открыть настройки доступа"
    $open = [Diagnostics.Stopwatch]::StartNew()
    Invoke-AiNode 'ИИ-помощник' $null
    $null = Wait-AiNode 'Модель не выбрана'
    $null = Wait-AiNode $noModel
    $chatButton = Wait-AiNode 'Новый чат' $button -Enabled $true
    Write-Host "AI history command exposed as '$($chatButton.Current.Name)'"
    if (($Editor -and $Phase -ne 'Updated') -or $Phase -eq 'Analysis') {
        $null = Wait-AiNode 'Пока нет чатов'
        Assert-AiRows @()
        Assert-AiValue $composer ''
        $null = Wait-AiNode 'Отправить' $button -Enabled $false
    } else {
        $null = Wait-AiNode $project $button
        Assert-AiRows $longTitles
        Assert-AiValue $composer $longDrafts[-1]
    }
    Write-Host "PASS AI $role no model, initial history via UIA in $($open.ElapsedMilliseconds) ms"
}
function Test-AiKeyboard([bool]$Editor) {
    Send-AiKey 'Настроить подключение' Space -Focus
    $null = Wait-AiNode 'Сохранённые подключения' $combo
    Wait-AiNode $composer $edit -Gone
    Send-AiKey 'Свернуть подключение' Tab -Focus
    Send-AiKey 'Сохранённые подключения' BackTab $combo
    Send-AiKey 'Свернуть подключение' Enter
    $null = Wait-AiNode $noModel
    Send-AiKey 'Новый чат' Tab -Focus
    Send-AiKey 'Чаты' BackTab
    Send-AiKey 'Новый чат' Space
    Assert-AiValue $composer ''
    $null = Wait-AiNode 'Отправить' $button -Enabled $false
    Send-AiKey 'Новый проект' Space -Focus
    $null = Wait-AiNode 'Создать проект' $button -Enabled $false
    Set-AiValue $projectName '   '
    $null = Wait-AiNode 'Создать проект' $button -Enabled $false
    Send-AiKey $projectName Esc $edit -Focus
    Wait-AiNode $closeProject $button -Gone
    Send-AiKey 'Новый проект' Enter -Focus
    Assert-AiValue $projectName ''
    Set-AiValue $projectName 'QA Отмена'
    Invoke-AiNode $closeProject
    Wait-AiNode $closeProject $button -Gone
    Wait-AiNode 'QA Отмена' $button -Gone
    if ($Editor) {
        Send-AiKey 'Новый проект' Space -Focus
        Set-AiValue $projectName $project
        Send-AiKey 'Создать проект' Enter -Focus
        Wait-AiNode $closeProject $button -Gone
        $null = Wait-AiNode $project $button
        $null = Wait-AiNode 'Пока нет чатов'
    } else { Invoke-AiNode $project }
    Write-Host "PASS AI editor=$Editor profile and history Tab, Shift-Tab, Space, Enter, Esc, X and empty project validation"
}

function Add-AiDraft([string]$Text, [switch]$FirstInNewProject) {
    # The project already owns a blank composer. A redundant asynchronous
    # New Chat invocation could replace it after the empty-value check.
    if (!$FirstInNewProject) { Invoke-AiNode 'Новый чат' }
    Wait-AiNode 'Действия с открытым чатом' $button -Gone
    $null = Wait-AiNode 'Отправить' $button -Enabled $false
    Assert-AiValue $composer ''
    Set-AiValue $composer $Text
    $title = $Text.Substring(0,[Math]::Min(100,$Text.Length))
    $null = Wait-AiNode "Действия: $title" $button
    $null = Wait-AiNode 'Действия с открытым чатом' $button -Enabled $true
}
function Open-AiActions([string]$Title) {
    Invoke-AiNode "Действия: $Title"
    Assert-AiValue $chatName $Title
    $null = Wait-AiNode 'Переименовать' $button -Enabled $false
    # Allow the portal to finish moving focus before acting on its controls.
    Start-Sleep -Milliseconds 140
    Assert-AiValue $chatName $Title
}
function Wait-AiActionsClosed([string]$Action) {
    try { Wait-AiNode $closeChat $button -Gone }
    catch {
        Assert-AiChild
        $phase = $_.Exception.Message
        $focused = $window.FindFirst($scope, [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,$true))
        $control = 'other'
        if ($focused -and $focused.Current.Name -in @($move,$closeChat,$chatName,'Переименовать','Архивировать чат')) {
            $control = $focused.Current.Name
        }
        throw "AI action=$Action, focused=$control, $phase"
    }
}
function Test-AiSearch([bool]$Editor) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Set-AiValue $search 'ПОИСК 16'
    Assert-AiRows @($longTitles[15])
    $duration = $clock.ElapsedMilliseconds
    Set-AiValue $search 'ПОИСК 1х6'
    $null = Wait-AiNode 'Совпадений нет'
    Assert-AiRows @()
    Send-AiKey $search End $edit -Focus
    foreach ($key in @('Left','Left','Right','Backspace')) { Send-AiKey $search $key $edit }
    Assert-AiValue $search 'ПОИСК 16'
    Assert-AiRows @($longTitles[15])
    Set-AiValue $search ''
    Assert-AiRows $longTitles
    Write-Host "PASS AI editor=$Editor 31 drafts, case-insensitive search by tail text in $duration ms (UIA), empty result, End/arrows/Backspace and reset"
}
function Test-AiSeries([bool]$Editor) {
    $prefix = if ($Editor) { 'QA Серия E' } else { 'QA Серия V' }
    $targets = @("$prefix 03","$prefix 02","$prefix 01")
    foreach ($i in @(2,1,0)) { Add-AiDraft $targets[$i] }
    $remaining = $targets
    Assert-AiRows ($remaining + $longTitles)
    Send-AiKey 'Действия с открытым чатом' Space -Focus
    Assert-AiValue $chatName $targets[0]
    Send-AiKey $chatName Esc $edit -Focus
    Wait-AiNode $closeChat $button -Gone
    # Deliberately do not refocus. Reopen only if the dialog returned focus.
    Send-AiKey 'Действия с открытым чатом' Enter
    Assert-AiValue $chatName $targets[0]
    Send-AiKey $closeChat Space -Focus
    Wait-AiNode $closeChat $button -Gone
    Write-Host "PASS AI editor=$Editor chat dialog returned keyboard focus after Escape, reopened with Enter and closed via X"

    foreach ($position in @(1,0,2)) {
        $title = $targets[$position]
        $renamed = "$title сохранено"
        Set-AiValue $search ($prefix.ToUpperInvariant())
        Assert-AiRows $remaining
        Open-AiActions $title
        Set-AiValue $chatName $renamed
        $clock = [Diagnostics.Stopwatch]::StartNew()
        Invoke-AiNode 'Переименовать'
        Wait-AiActionsClosed "rename row $($position+1)"
        Assert-AiValue $composer $title
        Assert-AiValue $search ''
        $changed = @($remaining | ForEach-Object { if ($_ -ceq $title) { $renamed } else { $_ } })
        Assert-AiRows ($changed + $longTitles)
        $saveMs = $clock.ElapsedMilliseconds
        Write-Host "PASS AI editor=$Editor row=$($position+1) rename, full order, unfiltered list and original text"
        Open-AiActions $renamed
        # Home selects the explicit first option ("Без проекта") regardless of the previous index.
        Send-AiKey $move Home $combo -Focus
        Wait-AiActionsClosed "move row $($position+1)"
        Assert-AiRows @($renamed)
        Assert-AiValue $composer $title
        Write-Host "PASS AI editor=$Editor row=$($position+1) moved into unassigned folder with the same text"
        Open-AiActions $renamed
        Invoke-AiNode 'Архивировать чат'
        Wait-AiActionsClosed "archive row $($position+1)"
        $null = Wait-AiNode 'Пока нет чатов'
        Assert-AiRows @()
        Invoke-AiNode 'Архив чатов'
        if ($Editor) { Assert-AiRows @($renamed) }
        else { Assert-AiRows @($renamed,$archived) }
        $null = Wait-AiNode 'Чат в архиве'
        $null = Wait-AiNode $title
        Wait-AiNode $composer $edit -Gone
        Write-Host "PASS AI editor=$Editor row=$($position+1) archived, text retained, input hidden"
        Invoke-AiNode 'Вернуть из архива'
        Assert-AiValue $composer $title
        Assert-AiRows @($renamed)
        Open-AiActions $renamed
        Invoke-AiNode 'Удалить чат…'
        Invoke-AiNode 'Отмена'
        Wait-AiNode 'Удалить чат' $button -Gone
        Assert-AiRows @($renamed)
        Assert-AiValue $composer $title
        Open-AiActions $renamed
        Invoke-AiNode 'Удалить чат…'
        $null = Wait-AiNode 'Закрыть окно «Удалить чат?»' $button
        Invoke-AiNode 'Удалить чат'
        Wait-AiNode 'Удалить чат' $button -Gone
        $null = Wait-AiNode 'Пока нет чатов'
        Assert-AiRows @()
        Assert-AiValue $composer ''
        Invoke-AiNode $project
        $remaining = @($remaining | Where-Object { $_ -cne $title })
        Assert-AiRows ($remaining + $longTitles)
        Write-Host "PASS AI editor=$Editor filtered original row $($position+1)/3 rename through committed UI in $saveMs ms, move, archive, restore, cancel, delete, adjacent titles intact"
    }
}
function Test-AiArchive([bool]$Restart) {
    if (!$Restart) {
        Add-AiDraft $archived
        Open-AiActions $archived
        Invoke-AiNode 'Архивировать чат'
        Wait-AiActionsClosed 'archive before restart'
        Assert-AiRows $longTitles
    }
    Invoke-AiNode 'Архив чатов'
    Assert-AiRows @($archived)
    $null = Wait-AiNode 'Чат в архиве'
    Wait-AiNode $composer $edit -Gone
    if ($Restart) {
        Invoke-AiNode 'Вернуть из архива'
        Assert-AiValue $composer $archived
        Assert-AiRows (@($archived) + $longTitles)
        Invoke-AiNode $project
        Assert-AiValue $composer $archived
        Invoke-AiNode 'Архив чатов'
        $null = Wait-AiNode 'Архив пуст'
        Assert-AiRows @()
        Write-Host 'PASS AI archived draft survived process restart, restored to the same project in viewer mode'
    }
}
# Measure identical operations on the same 31 rows, before and after exercising
# the three temporary rows. Include UIA readback, not the dialog setup delay.
function Measure-AiHistory([bool]$Editor, [string]$Stage) {
    Invoke-AiNode 'Чаты'
    $null = Wait-AiNode 'Пока нет чатов'
    Assert-AiRows @()
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Invoke-AiNode $project
    Assert-AiRows $longTitles
    Assert-AiValue $composer $longDrafts[-1]
    $openMs = $clock.ElapsedMilliseconds
    $clock.Restart()
    Set-AiValue $search 'ПОИСК 31'
    Assert-AiRows @($longTitles[0])
    $searchMs = $clock.ElapsedMilliseconds
    $changed = $longTitles.Clone()
    $changed[0] = 'QA Замер 31'
    Open-AiActions $longTitles[0]
    Set-AiValue $chatName $changed[0]
    $clock.Restart()
    Invoke-AiNode 'Переименовать'
    Wait-AiActionsClosed "timed rename $Stage"
    Assert-AiRows $changed
    Assert-AiValue $composer $longDrafts[-1]
    $saveMs = $clock.ElapsedMilliseconds
    Open-AiActions $changed[0]
    Set-AiValue $chatName $longTitles[0]
    Invoke-AiNode 'Переименовать'
    Wait-AiActionsClosed "restore measured title $Stage"
    Assert-AiRows $longTitles
    Assert-AiValue $composer $longDrafts[-1]
    Write-Host "PASS AI timing UIA editor=$Editor stage=$Stage count=31 openMs=$openMs searchMs=$searchMs saveMs=$saveMs"
}

# Save a name only, without selecting a model or testing a connection.
function Test-AiUpgrade {
    $profileName = 'QA Настройка до обновления'
    if ($Phase -eq 'Original') {
        Open-AiHistory $true
        Invoke-AiNode 'Новый проект'
        Set-AiValue $projectName $project
        Invoke-AiNode 'Создать проект'
        Wait-AiNode $closeProject $button -Gone
        $null = Wait-AiNode $project $button
        Add-AiDraft $longDrafts[0] -FirstInNewProject
        Test-AiArchive $false
        Invoke-AiNode $project
        Assert-AiValue $composer $longDrafts[0]
        Invoke-AiNode 'Настроить подключение'
        Assert-AiValue 'Модель' ''
        Set-AiValue 'Название' $profileName
        Invoke-AiNode 'Сохранить подключение'
        $null = Wait-AiNode 'Подключение сохранено на этом компьютере. Ключ доступа не сохранён.'
        Assert-AiValue 'Название' $profileName
        Assert-AiValue 'Модель' ''
        Write-Host 'PASS AI baseline profile saved and read back with empty model before panel collapse'
        Invoke-AiNode 'Свернуть подключение'
        $null = Wait-AiNode $noModel
        Assert-AiRows $longTitles
        Write-Host 'PASS AI baseline active draft, archive, project and saved model-free settings'
        return
    }
    foreach ($roleEditor in @($false,$true)) {
        Open-AiHistory $roleEditor
        Invoke-AiNode 'Настроить подключение'
        Assert-AiValue 'Название' $profileName
        Assert-AiValue 'Модель' ''
        Invoke-AiNode 'Свернуть подключение'
        $null = Wait-AiNode $noModel
        Invoke-AiNode 'Архив чатов'
        Assert-AiRows @($archived)
        $null = Wait-AiNode 'Чат в архиве'
        Wait-AiNode $composer $edit -Gone
        Invoke-AiNode $project
        Assert-AiRows $longTitles
        Assert-AiValue $composer $longDrafts[0]
        Write-Host "PASS AI migrated editor=$roleEditor active draft (9015 chars), archive, project and model-free profile name"
    }
}

function Test-AiSession([bool]$Restart) {
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) { throw 'Previous session still running' }
    $env:SBK_ONEFILE_GUI_READY_TOKEN = [guid]::NewGuid().ToString()
    $marker = Join-Path $env:TEMP "SBKTools-ready-$env:SBK_ONEFILE_GUI_READY_TOKEN.marker"
    if (Test-Path -LiteralPath $marker) { throw 'Unexpected ready marker' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $binary -PassThru
    try {
        do {
            if ($app.HasExited) { throw 'AI app exited early' }
            Start-Sleep -Milliseconds 140
            $app.Refresh()
        } while ((!(Test-Path -LiteralPath $marker) -or $app.MainWindowHandle -eq [IntPtr]::Zero) -and $timer.ElapsedMilliseconds -lt 40000)
        $handle = $app.MainWindowHandle
        if (!(Test-Path -LiteralPath $marker) -or $handle -eq [IntPtr]::Zero) { throw 'No ready AI window' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $ready = $timer.ElapsedMilliseconds
        Invoke-AiNode 'О программе' $null
        Invoke-AiNode 'Техническая справка о сборке' $null
        $details = Get-AiValue 'Информация о сборке'
        if (!$details.Current.IsReadOnly -or !$details.Current.Value.Contains($revision)) { throw 'Wrong AI build' }
        if (!(Get-ChildItem -LiteralPath $profilePath -Force | Select-Object -First 1)) { throw 'No isolated WebView2 profile' }
        Write-Host "PASS AI installed $revision phase=$Phase restart=$Restart ready=$ready ms"
        if ($Phase -eq 'Analysis') { Test-AiAnalysis; return }
        if ($Phase -ne 'Current') { Test-AiUpgrade; return }
        $editor = !$Restart
        Open-AiHistory $editor
        if ($Restart) {
            Invoke-AiNode 'Архив чатов'
            Assert-AiRows @($archived)
            $null = Wait-AiNode 'Чат в архиве'
            Wait-AiNode $composer $edit -Gone
            Invoke-AiNode $project
            Assert-AiValue $composer $longDrafts[-1]
            Write-Host 'PASS AI project, ordered history, last draft text and archive after process restart'
        }
        Test-AiKeyboard $editor
        if ($editor) {
            $batch = [Diagnostics.Stopwatch]::StartNew()
            for ($n = 0; $n -lt $longDrafts.Count; $n++) {
                try { Add-AiDraft $longDrafts[$n] -FirstInNewProject:($n -eq 0) }
                catch { throw "AI draft $($n + 1)/$($longDrafts.Count): $($_.Exception.Message)" }
                if ($n -in @(0,15,30)) { Write-Host "AI history reached $($n + 1) drafts with full field and row readback" }
            }
            Assert-AiRows $longTitles
            Write-Host "PASS AI created 31 unsent drafts of $($longDrafts[0].Length) characters each through UIA in $($batch.ElapsedMilliseconds) ms"
        }
        Test-AiSearch $editor
        Measure-AiHistory $editor before
        Test-AiSeries $editor
        Measure-AiHistory $editor after
        $null = Wait-AiNode $noModel
        Assert-AiValue $composer $longDrafts[-1]
        Test-AiArchive $Restart
    } finally {
        $app.Refresh()
        if (!$app.HasExited -and ($app.Path -ne $binary -or !$app.CloseMainWindow() -or !$app.WaitForExit(15000))) {
            throw 'Test application did not close normally'
        }
        $app.Dispose()
    }
}
$previous = @{}
foreach ($key in @('SBK_TOOLS_WORKSPACE','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','SBK_ONEFILE_GUI_READY_TOKEN')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$elapsed = [Diagnostics.Stopwatch]::StartNew()
try {
    $env:SBK_TOOLS_WORKSPACE = $workspace
    $env:WEBVIEW2_USER_DATA_FOLDER = $profilePath
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
    Test-AiSession $false
    if ($Phase -eq 'Current') { Test-AiSession $true }
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    if ((Get-FileHash -LiteralPath $original).Hash -ne $sourceHash) { throw 'Source fixture changed' }
    Write-Host 'PASS AI source staff database SHA256 unchanged'
}
if ($Phase -eq 'Original') {
    $identity = [string[]]@($baseline,$env:CANDIDATE_COMMIT,(Get-FileHash -LiteralPath $binary).Hash)
    [IO.File]::WriteAllLines($proof,$identity)
    if (([IO.File]::ReadAllLines($proof) -join '|') -cne ($identity -join '|')) { throw 'Baseline identity readback mismatch' }
    Write-Host "PASS AI baseline seed marker recorded for $baseline -> $env:CANDIDATE_COMMIT"
}
Write-Host "PASS AI installed UI phase=$Phase finished in $($elapsed.ElapsedMilliseconds) ms"
