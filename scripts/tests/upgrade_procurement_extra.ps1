# Windows PowerShell 5.1. Loaded only by upgrade_procurement.ps1 -Extra.
if (!$Extra -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $testRoot -ne (Join-Path $env:RUNNER_TEMP 'qa-upgrade\ProcurementCheck\Extra') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $testRoot 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $testRoot 'BrowserProfile')) {
    throw 'Only the disposable procurement extra profile may run this step'
}
$extraHelper = Join-Path $PSScriptRoot 'upgrade_procurement_extra.py'
$extraTitle = 'Комплект QA303'
$extraOpen = 'Открыть закупку ' + $extraTitle
$extraArchive = 'Архивировать ' + $extraTitle
$extraOffer = 'Создать КП из закупки ' + $extraTitle
$extraRow = 'Открыть КП QA-303 · редакция 1'
$extraOutput = Join-Path $testRoot 'Output'
$extraApprove = 'Содержимое и подписи проверены, эту версию разрешено передавать заказчику'
$extraInclude = 'Включить в пакет'
$extraZip = 'Сохранить ZIP'
$extraFailures = [Collections.Generic.List[string]]::new()

function Test-ExtraData([string]$Phase) {
    python -I $extraHelper $Phase
    if ($LASTEXITCODE) { throw "Procurement extra data mismatch at $Phase" }
}
function Assert-ExtraEnabled([string]$Label, [bool]$Enabled, $Kind = $button, [int]$Timeout = 4000) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $node = Wait-BidNode $Label $Kind
        if ($node.Current.IsEnabled -eq $Enabled) { return }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt $Timeout)
    throw "Wrong command state for $Label (expected enabled=$Enabled)"
}
function Set-ExtraText([string]$Label, [string]$Value) {
    if ($Label -notin @('Проверил','Замечание','Номер КП *','Исполнитель: Полное наименование',
                         'Условия выполнения / поставки','Условия оплаты')) { throw 'Unexpected extra input' }
    if ($Label -in @('Проверил','Замечание')) { $null = Wait-BidNode $saveLabel $button }
    else { $null = Wait-BidNode 'Сохранить КП' $button }
    Assert-ExtraEnabled $Label $true $edit
    $field = Get-BidValue $Label
    if ($field.Current.IsReadOnly) { throw "Read-only field $Label" }
    $field.SetValue($Value)
    Start-Sleep -Milliseconds 155
    if ((Get-BidValue $Label).Current.Value -cne $Value) { throw "Input lost in $Label" }
}
function Test-ExtraCheck([string]$Label, [bool]$Checked, [switch]$Toggle) {
    $node = Wait-BidNode $Label $checkbox
    if ($Toggle) {
        if (!$node.Current.IsEnabled) { throw "Disabled checkbox $Label" }
        $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
    }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        $node = Wait-BidNode $Label $checkbox
        $value = $node.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
        if ([int]$value.Current.ToggleState -eq [int]$Checked) { return }
        Start-Sleep -Milliseconds 120
    } while ($watch.ElapsedMilliseconds -lt 2500)
    throw "Checkbox state mismatch for $Label"
}
function Get-ExtraModalAction([string]$Title, [string]$Action, [switch]$Measure) {
    # "Восстановить" also exists in an archive row. Walk up from the
    # dialog's exact close button and never use a window-wide fallback.
    $closeNode = Wait-BidNode "Закрыть окно «$Title»" $button
    $query = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Action),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$button))
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $dialog = $walker.GetParent($closeNode)
    for ($i=0; $i -lt 6 -and $dialog -and $dialog.Current.NativeWindowHandle -ne $handle.ToInt64(); $i++) {
        $buttons = $dialog.FindAll($scope,$query)
        if ($buttons.Count -eq 1 -and $buttons[0].Current.IsEnabled) {
            if ($Measure) {
                Start-Sleep -Milliseconds 250
                $frame = $window.Current.BoundingRectangle
                $box = $dialog.Current.BoundingRectangle
                $dpi = [BidInput]::GetDpiForWindow($handle)
                $a = $closeNode.Current.BoundingRectangle
                $b = $buttons[0].Current.BoundingRectangle
                $description = "$Title dialog $($box.Width)x$($box.Height), app $($frame.Width)x$($frame.Height), DPI=$dpi"
                if ($dpi -eq 0 -or $box.Width -le 0 -or $box.Height -le 0 -or !$frame.Contains($box) -or
                    $a.Width -le 0 -or $a.Height -le 0 -or $b.Width -le 0 -or $b.Height -le 0 -or
                    !$box.Contains($a) -or !$box.Contains($b) -or $a.IntersectsWith($b) -or
                    $closeNode.Current.IsOffscreen -or $buttons[0].Current.IsOffscreen) {
                    $extraFailures.Add("Bounds or visibility: $description")
                    Write-Warning "FAIL procurement extra $description"
                } else {
                    Write-Host "PASS procurement extra $description, close and $Action visible, separate and contained"
                }
            }
            return $buttons[0]
        }
        $dialog = $walker.GetParent($dialog)
    }
    throw "No unambiguous action $Action inside $Title"
}
function Invoke-ExtraDialog([string]$Title, [string]$Action) {
    $target = Get-ExtraModalAction $Title $Action -Measure
    Assert-BidChild
    $target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-BidNode "Закрыть окно «$Title»" $button -Gone
}
function Open-ExtraList([bool]$Editor) {
    Select-BidMode $Editor
    Invoke-BidNode 'Закупки'
    $null = Wait-BidNode $extraOpen $button
    if ($Editor) { $null = Wait-BidNode $extraArchive $button }
    else { Wait-BidNode $extraArchive $button -Gone }
}
function Open-ExtraBundle([bool]$Editor, [bool]$Approved) {
    Invoke-BidNode $extraOpen $button
    $null = Wait-BidNode $closeLabel $button
    Assert-BidFlag $true $Editor
    if ((Get-BidValue $procedureLabel).Current.Value -cne 'QA303') { throw 'Wrong bid' }
    Select-BidStage 6 'Проверка и подача' 2
    $null = Wait-BidNode $extraZip $button
    $state = if ($Approved) { 'Проверено' } else { 'К проверке' }
    $label = "1. Согласие QA303 · Обязательно · $state"
    if (!(Find-BidNode $label)) {
        # WebView2 may concatenate separate renderer text nodes in a summary.
        $normalized = $label -replace '\s',''
        $labels = @(Read-BidNames | Where-Object { ($_ -replace '\s','') -ceq $normalized })
        if ($labels.Count -eq 1) { $label = $labels[0] }
    }
    Invoke-BidNode $label
    $null = Wait-BidNode 'Версия файла' $combo
    Test-ExtraCheck $extraInclude $Approved
    Test-ExtraCheck $extraApprove $Approved
    Assert-ExtraEnabled $extraZip ($Approved -and $Editor)
    Assert-ExtraEnabled 'Сохранить папку' ($Approved -and $Editor)
    if ($Approved) {
        Wait-BidTexts @('Согласие 303.docx','Готово к ручной проверке','Комплект готов к ручной финальной проверке')
        if ((Get-BidValue 'Проверил').Current.Value -cne 'Проверяющий QA303') { throw 'Missing approver' }
    } else {
        Wait-BidTexts @('Рабочий комплект · возможны пропуски','Нет актуального файла')
    }
    if (!$Editor) {
        foreach ($label in @($extraInclude,$extraApprove)) { Assert-ExtraEnabled $label $false $checkbox }
        Assert-ExtraEnabled 'Версия файла' $false $combo
        Assert-ExtraEnabled 'Проверил' $false $edit
        Wait-BidNode $saveLabel $button -Gone
    }
    Write-Host "PASS procurement extra bundle editor=$Editor approved=$Approved, correct procedure, readiness, checks and export access"
}
function Close-ExtraBundle {
    Invoke-BidNode $closeLabel $button
    Wait-BidNode $closeLabel $button -Gone
    $null = Wait-BidNode $extraOpen $button
}
function Save-ExtraBundle([ValidateSet('cancel','zip','rejected','retry')][string]$Name) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Assert-ExtraEnabled $extraZip $true
    Invoke-BidNode $extraZip $button
    if ($Name -eq 'cancel') {
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Заявка' -Action Cancel
        Assert-ExtraEnabled $extraZip $true
        Test-ExtraData cancel
        Write-Host 'PASS procurement extra cancelled ZIP, no output or history change'
        return
    }
    $path = Join-Path $extraOutput "$Name.zip"
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Заявка' -Action Save -Path $path
    Assert-ExtraEnabled $extraZip $true
    if ($Name -eq 'rejected') {
        Wait-BidTexts @('Нет разрешения, проверка истекла или изменилось вложение. Проверьте комплект заново.')
        if (Test-Path -LiteralPath $path) { throw 'Changed file was exported' }
        return
    }
    Wait-BidTexts @('Заявка · файлов 1. Опись проверена. Подача не выполнялась.')
    $bytes = (Get-Item -LiteralPath $path).Length
    $elapsed = $timer.ElapsedMilliseconds
    Test-ExtraData $Name
    Write-Host "PASS procurement extra $Name.zip, bytes=$bytes, in $elapsed ms including picker and UIA"
}
function Test-ExtraBundle {
    Open-ExtraList $true
    Open-ExtraBundle $true $false
    Assert-ExtraEnabled $extraApprove $false $checkbox
    Send-BidKey 'Версия файла' Down $combo
    Wait-BidTexts @('Согласие 303.docx')
    Test-ExtraCheck $extraInclude $true -Toggle
    Assert-ExtraEnabled $extraApprove $false $checkbox
    Set-ExtraText 'Замечание' 'Уточнить подпись'
    Set-ExtraText 'Проверил' 'Проверяющий QA303'
    Assert-ExtraEnabled $extraApprove $false $checkbox
    Set-ExtraText 'Замечание' ''
    Assert-ExtraEnabled $extraApprove $true $checkbox
    Test-ExtraCheck $extraApprove $true -Toggle
    Assert-ExtraEnabled $extraZip $false
    Wait-BidTexts @('Готово к ручной проверке','Сохраните закупку перед выгрузкой.')
    # Editing the approval must invalidate it. Reject changes and compare SQLite.
    Set-ExtraText 'Замечание' 'Нужна новая проверка'
    Test-ExtraCheck $extraApprove $false
    Assert-ExtraEnabled $extraZip $false
    Invoke-BidNode $closeLabel $button
    Invoke-ExtraDialog 'Закрыть без сохранения?' $discardLabel
    Wait-BidNode $closeLabel $button -Gone
    Test-ExtraData unchanged
    Write-Host 'PASS procurement extra unresolved remark blocks approval, new remark clears approval, discard left original bid unchanged'
    Open-ExtraBundle $true $false
    Send-BidKey 'Версия файла' Down $combo
    Test-ExtraCheck $extraInclude $true -Toggle
    Set-ExtraText 'Проверил' 'Проверяющий QA303'
    Test-ExtraCheck $extraApprove $true -Toggle
    Assert-ExtraEnabled $extraZip $false
    Invoke-BidNode $saveLabel $button
    $null = Wait-BidNode 'Закупка сохранена в рабочей папке.'
    Assert-ExtraEnabled $extraZip $true
    Test-ExtraData approved
    Close-ExtraBundle
    Open-ExtraBundle $true $true
    Save-ExtraBundle cancel
    Save-ExtraBundle zip
    Test-ExtraData change
    try { Save-ExtraBundle rejected }
    finally { Test-ExtraData recover }
    Write-Host 'PASS procurement extra changed DOCX blocked with a visible error, no rejected.zip or residue, original bytes restored'
    Save-ExtraBundle retry
    Close-ExtraBundle
}
function Test-ExtraArchive {
    $title = 'Переместить закупку в архив?'
    Invoke-BidNode $extraArchive $button
    Invoke-ExtraDialog $title 'Отмена'
    $null = Wait-BidNode $extraOpen $button
    Test-ExtraData retry
    Invoke-BidNode $extraArchive $button
    Invoke-ExtraDialog $title 'В архив'
    Wait-BidNode $extraOpen $button -Gone
    Test-ExtraData archived
    Invoke-BidNode 'Архив'
    $label = 'Выбрать ' + $extraTitle
    Assert-ExtraEnabled $label $true $checkbox
    Test-ExtraCheck $label $true -Toggle
    Invoke-BidNode 'Восстановить выбранные (1)' $button
    Invoke-ExtraDialog 'Восстановить выбранные записи?' 'Восстановить'
    Wait-BidNode $label $checkbox -Gone
    $null = Wait-BidNode 'В архиве нет записей'
    Test-ExtraData restored
    Invoke-BidNode 'Закупки'
    Open-ExtraBundle $true $true
    Close-ExtraBundle
    Write-Host 'PASS procurement extra archive cancelled, confirmed, restored, opened again with signed current file and unchanged checklist'
}
function Test-ExtraOfferFields([bool]$Editor) {
    $null = Wait-BidNode 'К списку' $button
    Assert-ExtraEnabled 'Предмет предложения *' $Editor $edit
    if ((Get-BidValue 'Предмет предложения *').Current.Value -cne $extraTitle -or
        (Get-BidValue 'Заказчик: Полное наименование').Current.Value -cne 'Заказчик QA303') {
        throw 'Incorrect proposal handoff identity'
    }
    Wait-BidTexts @('Источник: закупка','Итого: 1 220 000,00 ₽')
    if ($Editor) {
        Set-ExtraText 'Номер КП *' 'QA-303'
        Set-ExtraText 'Исполнитель: Полное наименование' 'Учебный исполнитель'
    } elseif ((Get-BidValue 'Номер КП *').Current.Value -cne 'QA-303' -or
              (Get-BidValue 'Исполнитель: Полное наименование').Current.Value -cne 'Учебный исполнитель') {
        throw 'Proposal identity lost at restart'
    }
    Invoke-BidNode 'Далее' $button
    $price = (Get-BidValue 'Позиция 1: Цена за единицу, ₽').Current.Value -replace '\s',''
    if ((Get-BidValue 'Позиция 1: Наименование').Current.Value -cne 'Поставка деталей QA303' -or
        (Get-BidValue 'Позиция 1: Количество').Current.Value -cne '1' -or $price -notmatch '^1220000(,00)?$') {
        throw 'Bid item quantity, title or gross amount changed in proposal'
    }
    Wait-BidTexts @('Итого: 1 220 000,00 ₽','Без налога: 1 000 000,00 ₽','НДС: 220 000,00 ₽')
    Write-Host "PASS procurement extra handoff editor=$Editor, title, customer, position, quantity, net, VAT, total"
}
function Test-ExtraOffer {
    Open-ExtraList $true
    $title = 'Цена для коммерческого предложения'
    Invoke-BidNode $extraOffer $button
    Invoke-ExtraDialog $title 'Отмена'
    $null = Wait-BidNode $extraOpen $button
    Test-ExtraData 'no-offer'
    Write-Host 'PASS procurement extra cancelled handoff, no proposal record, history or draft'
    Invoke-BidNode $extraOffer $button
    Invoke-ExtraDialog $title 'Создать черновик КП'
    Test-ExtraOfferFields $true
    Invoke-BidNode 'Далее' $button
    Set-ExtraText 'Условия выполнения / поставки' 'За 10 дней'
    Set-ExtraText 'Условия оплаты' 'После приёмки'
    Assert-ExtraEnabled 'Сохранить КП' $true
    Invoke-BidNode 'Сохранить КП' $button
    $null = Wait-BidNode 'Все изменения сохранены в общей базе'
    Assert-ExtraEnabled 'Сохранить КП' $false
    Invoke-BidNode 'К списку' $button
    $null = Wait-BidNode $extraRow $button
    Test-ExtraData offer
}
function Test-ExtraReview {
    Open-ExtraList $false
    Open-ExtraBundle $false $true
    Close-ExtraBundle
    Invoke-BidNode 'Коммерческие предложения'
    Invoke-BidNode $extraRow $button
    Test-ExtraOfferFields $false
    Assert-ExtraEnabled 'Сохранить КП' $false
    Test-ExtraData offer
    foreach ($target in @('Условия оплаты', 'Добавить логотип', 'Скачать DOCX')) {
        Invoke-BidNode 'Далее' $button
        $null = Wait-BidNode $target
    }
    foreach ($extension in @('docx', 'pdf')) {
        $command = 'Скачать ' + $extension.ToUpperInvariant()
        $path = Join-Path $extraOutput "QA-303.$extension"
        Assert-ExtraEnabled $command $true
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Invoke-BidNode $command $button
        Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Сохранить коммерческое предложение' -Action Save -Path $path
        Assert-ExtraEnabled $command $true $button 35000
        $elapsed = $timer.ElapsedMilliseconds
        Test-ExtraData $extension
        Write-Host "PASS procurement extra commercial proposal $extension in $elapsed ms including UIA and native dialog"
    }
    Invoke-BidNode 'К списку' $button
    $null = Wait-BidNode $extraRow $button
}
function Invoke-BidExtra {
    Test-ExtraData prepare
    Test-BidSession $false -Scenario 'bundle'
    Test-ExtraData restored
    Test-BidSession $true -Scenario 'handoff'
    Test-ExtraData offer
    Test-BidSession $true -Scenario 'review'
    Test-ExtraData review
    if ($extraFailures.Count) { throw ($extraFailures -join ' | ') }
}
