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
    function Assert-DialogOwner($Node) {
        if ($process.HasExited -or
            ![UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title) -or
            $dialog.Current.ProcessId -ne $Child -or $Node.Current.ProcessId -ne $Child -or
            !$Node.Current.IsEnabled -or $Node.Current.IsOffscreen) {
            throw 'BLOCKED dialog: owner or native control no longer available'
        }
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
    $submitted = $false
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $buttonId = if ($Action -eq 'Cancel') { '2' } else { '1' }
        do {
            $command = Get-DialogControl $buttonId ([Windows.Automation.ControlType]::Button)
            if ($Action -ne 'Cancel') { $fileName = Get-DialogFileName }
            if ($command -and ($Action -eq 'Cancel' -or $fileName)) { break }
            Start-Sleep -Milliseconds 150
        } while ($clock.ElapsedMilliseconds -lt 5000)
        if (!$command) { throw 'BLOCKED dialog: no standard native confirmation or cancel command' }
        if ($Action -ne 'Cancel') {
            if (!$fileName) { throw 'BLOCKED dialog: no native file-name edit in its expected host' }
            $value = $fileName.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
            if ($value.Current.IsReadOnly) { throw 'BLOCKED dialog: file-name input is read-only' }
            Assert-DialogOwner $fileName
            $value.SetValue($Path)
            Start-Sleep -Milliseconds 200
            Assert-DialogOwner $fileName
            if ($value.Current.Value -cne $Path) { throw 'BLOCKED dialog: unexpected file-name value' }
        }
        $invoke = $command.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
        Assert-DialogOwner $command
        $invoke.Invoke()
        $submitted = $true
        $dismiss = [Diagnostics.Stopwatch]::StartNew()
        while ([UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            if ($dismiss.ElapsedMilliseconds -gt 7000) { throw 'Native file dialog did not close' }
            Start-Sleep -Milliseconds 100
        }
    } finally {
        if (!$submitted -and [UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            $cancel = Get-DialogControl '2' ([Windows.Automation.ControlType]::Button)
            if ($cancel) {
                Assert-DialogOwner $cancel
                $cancel.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            }
        }
    }
}
