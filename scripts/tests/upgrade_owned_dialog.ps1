# Windows PowerShell 5.1. Dot-source from a disposable installed application test.
# No desktop tree scan, global input, active-window fallback or cross-process dialogs.
function Invoke-UpgradeFileDialog {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][int]$Child,
        [Parameter(Mandatory)][IntPtr]$Handle,
        [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Title,
        [Parameter(Mandatory)][ValidateSet('Open','Save','Cancel')][string]$Action,
        [string]$Path
    )
    $ErrorActionPreference = 'Stop'
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
        $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
        throw 'BLOCKED dialog: isolated GitHub Windows runner required'
    }
    $base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
    $process = Get-Process -Id $Child -ErrorAction SilentlyContinue
    if (!$process -or $process.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
        $Handle -eq [IntPtr]::Zero -or $process.MainWindowHandle -ne $Handle) {
        throw 'BLOCKED dialog: unexpected owner process or window'
    }
    if ($Action -ne 'Cancel') {
        if (!$Path -or ![IO.Path]::IsPathRooted($Path) -or [IO.Path]::GetFullPath($Path) -cne $Path -or
            $Path.Substring(2).Contains(':') -or $Path.IndexOfAny([char[]]'*?"|<>') -ge 0) {
            throw 'BLOCKED dialog: expected a single absolute local path'
        }
        $approved = $false
        foreach ($folder in @('StaffExchange','ScannerNative','ContractExport')) {
            $prefix = (Join-Path $base $folder) + '\'
            if ($Path.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { $approved = $true }
        }
        if (!$approved) { throw 'BLOCKED dialog: path outside the disposable input or output directory' }
        $parent = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($Path))
        while ($parent -and $parent.FullName -ne $env:RUNNER_TEMP.TrimEnd('\')) {
            if (!$parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'BLOCKED dialog: missing or redirected test directory'
            }
            $parent = $parent.Parent
        }
        if (!$parent) { throw 'BLOCKED dialog: invalid directory ancestor' }
        if ($Action -eq 'Open') {
            $file = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
            if (!$file -or $file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'BLOCKED dialog: expected a regular test input file'
            }
        } elseif (Test-Path -LiteralPath $Path) {
            throw 'BLOCKED dialog: refusing to overwrite an existing output'
        }
    }
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    if (!('UpgradeDialogOwner' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class UpgradeDialogOwner {
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,int relation);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder name,int size);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window,StringBuilder name,int size);
    public static bool Owned(IntPtr owner,IntPtr dialog,int child,string title) {
        int p1,p2;
        if(owner==IntPtr.Zero || dialog==IntPtr.Zero || owner==dialog ||
           GetWindowThreadProcessId(owner,out p1)==0 || p1!=child ||
           GetWindowThreadProcessId(dialog,out p2)==0 || p2!=child ||
           GetWindow(dialog,4)!=owner || !IsWindowVisible(owner) || !IsWindowVisible(dialog)) return false;
        var name=new StringBuilder(512);
        if(GetClassName(dialog,name,name.Capacity)==0 || name.ToString()!="#32770") return false;
        name.Clear();
        return GetWindowText(dialog,name,name.Capacity)>0 && name.ToString()==title;
    }
    public static IntPtr Find(IntPtr owner,int child,string title) {
        IntPtr dialog = GetWindow(owner,6); // GW_ENABLEDPOPUP
        return Owned(owner,dialog,child,title) ? dialog : IntPtr.Zero;
    }
}
'@
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $dialogHandle = [UpgradeDialogOwner]::Find($Handle,$Child,$Title)
        if ($dialogHandle -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 120
    } while ($timer.ElapsedMilliseconds -lt 10000)
    if ($dialogHandle -eq [IntPtr]::Zero) {
        throw 'BLOCKED dialog: no visible file dialog matching the title, PID and direct owner'
    }
    $dialog = [Windows.Automation.AutomationElement]::FromHandle($dialogHandle)
    $scope = [Windows.Automation.TreeScope]::Descendants
    function Assert-DialogWindow {
        if ($process.HasExited -or
            ![UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title) -or
            $dialog.Current.ProcessId -ne $Child -or
            $dialog.Current.NativeWindowHandle -ne $dialogHandle.ToInt32()) {
            throw 'BLOCKED dialog: expected the original file dialog and owner process'
        }
    }
    function Assert-DialogOwner($Node) {
        Assert-DialogWindow
        if ($Node.Current.ProcessId -ne $Child -or
            !$Node.Current.IsEnabled -or $Node.Current.IsOffscreen) {
            throw 'BLOCKED dialog: owner or native control no longer available'
        }
    }
    function Close-VerifiedPicker {
        # A shell picker can expose only a WindowPattern while its controls
        # are unavailable. Closing that exact modal window is cancellation.
        Assert-DialogWindow
        $close = $null
        if (!$dialog.TryGetCurrentPattern([Windows.Automation.WindowPattern]::Pattern, [ref]$close)) {
            throw 'BLOCKED dialog: verified window has no UIA close pattern'
        }
        Assert-DialogWindow
        $close.Close()
        Write-Host "Owned dialog cancelled by WindowPattern (pid=$Child)"
    }
    function Get-DialogControl([string]$Id, $Kind = $null) {
        $matchId = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
        if ($Kind) {
            $matchId = [Windows.Automation.AndCondition]::new($matchId,
                [Windows.Automation.PropertyCondition]::new(
                    [Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind))
        }
        return $dialog.FindFirst($scope, $matchId)
    }
    function Get-DialogButton([string]$Id) {
        $kind = [Windows.Automation.ControlType]::Button
        $node = Get-DialogControl $Id $kind
        if ($node -and $node.Current.ProcessId -eq $Child -and !$node.Current.IsOffscreen) { return $node }
        # The DirectUI host on recent Windows builds can name these buttons instead of giving them numeric IDs.
        $names = if ($Id -eq '2') { @('Cancel','Отмена') } elseif ($Action -eq 'Save') { @('Save','Сохранить') } else { @('Open','Открыть') }
        $test = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $kind)
        $buttons = @($dialog.FindAll($scope,$test) | Where-Object {
            $_.Current.ProcessId -eq $Child -and $_.Current.Name -in $names -and !$_.Current.IsOffscreen
        })
        if ($buttons.Count -eq 1) { return $buttons[0] }
        return $null
    }
    function Get-DialogFileName {
        $kind = [Windows.Automation.ControlType]::Edit
        $isEdit = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $kind)
        foreach ($id in @('FileNameControlHost','1148')) {
            $hostNode = Get-DialogControl $id
            if (!$hostNode) { continue }
            if ($hostNode.Current.ControlType -eq $kind) { return $hostNode }
            $field = $hostNode.FindFirst($scope,$isEdit)
            if ($field) { return $field }
        }
        return $null
    }
    $dismissed = $false
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $buttonId = if ($Action -eq 'Cancel') { '2' } else { '1' }
        do {
            # Refresh the UIA provider after the shell has populated DirectUI.
            if (![UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
                throw 'BLOCKED dialog: unexpected owner change before interaction'
            }
            $dialog = [Windows.Automation.AutomationElement]::FromHandle($dialogHandle)
            Assert-DialogWindow
            $command = Get-DialogButton $buttonId
            if ($Action -ne 'Cancel') { $fileName = Get-DialogFileName }
            if ($command -and ($Action -eq 'Cancel' -or $fileName)) { break }
            Start-Sleep -Milliseconds 150
        } while ($clock.ElapsedMilliseconds -lt 5000)
        if ($Action -ne 'Cancel') {
            if (!$command) { throw 'BLOCKED dialog: no standard native confirmation command' }
            if (!$fileName) { throw 'BLOCKED dialog: no native file-name edit in its expected host' }
            $value = $fileName.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
            if ($value.Current.IsReadOnly) { throw 'BLOCKED dialog: file-name input is read-only' }
            Assert-DialogOwner $fileName
            $value.SetValue($Path)
            Start-Sleep -Milliseconds 200
            Assert-DialogOwner $fileName
            if ($value.Current.Value -cne $Path) { throw 'BLOCKED dialog: unexpected file-name value' }
        }
        $invoke = $null
        if ($command -and $command.Current.IsEnabled -and
            $command.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
            Assert-DialogOwner $command
            $invoke.Invoke()
        } elseif ($Action -eq 'Cancel') {
            Close-VerifiedPicker
        } else {
            throw 'BLOCKED dialog: disabled confirmation button or missing invoke pattern'
        }
        $dismiss = [Diagnostics.Stopwatch]::StartNew()
        while ([UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            if ($dismiss.ElapsedMilliseconds -gt 7000) { throw 'Native file dialog did not close' }
            Start-Sleep -Milliseconds 100
        }
        $dismissed = $true
    } catch {
        Write-Warning "Owned dialog $Action failed at line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
        if ([UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            $kinds = @([Windows.Automation.ControlType]::Button,[Windows.Automation.ControlType]::Edit,[Windows.Automation.ControlType]::ComboBox)
            $diag = @($dialog.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
              $_.Current.ControlType -in $kinds -and $_.Current.ProcessId -eq $Child
            } | ForEach-Object { "$($_.Current.ControlType.ProgrammaticName)=$($_.Current.AutomationId) off=$($_.Current.IsOffscreen)" })
            Write-Host "Owned dialog controls: $($diag -join ', ')"
        }
        throw
    } finally {
        if (!$dismissed -and [UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            try {
                Close-VerifiedPicker
                Start-Sleep -Milliseconds 350
            } catch {
                Write-Warning "Owned dialog cleanup: $($_.Exception.Message)"
            }
        }
    }
}
