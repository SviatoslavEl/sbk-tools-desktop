# Shared UI Automation actions for the isolated staff upgrade tests.
# Each calling script supplies its own process, window and permitted commands.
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

function Get-StaffTestValue([string]$Label) {
    $node = Get-StaffTestNode $Label $edit
    return $node.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}

function Invoke-StaffElement([string]$Label, $Kind, [switch]$ExpandFirst) {
    $node = Get-StaffTestNode $Label $Kind
    if (!$node.Current.IsEnabled) { throw "Disabled personnel command: $Label" }
    $action = $null
    if ($ExpandFirst -and $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$action)) {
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
