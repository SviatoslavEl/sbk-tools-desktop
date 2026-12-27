# Windows PowerShell 5.1. Dot-source from a disposable installed application test.
# No desktop tree scan, global input, active-window fallback or cross-process dialogs.
function Invoke-UpgradeFileDialog {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][int]$Child,
        [Parameter(Mandatory)][IntPtr]$Handle,
        [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Title,
        [Parameter(Mandatory)][ValidateSet('Open','Save','Cancel','Folder')][string]$Action,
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
    function Assert-EmptyTestOutput {
        $prefix = (Join-Path $base 'ScannerNative\Extra') + '\'
        if (!$Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and
            $Path -cne (Join-Path $base 'AccessCheck\Mirror')) {
            throw 'BLOCKED dialog: folder outside the scanner or backup test'
        }
        $outDir = [IO.DirectoryInfo]::new($Path)
        if (!$outDir.Exists -or ($outDir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ($outDir.GetFileSystemInfos().Length -ne 0)) {
            throw 'BLOCKED dialog: expected a new empty local test folder'
        }
    }
    if ($Action -ne 'Cancel') {
        if (!$Path -or ![IO.Path]::IsPathRooted($Path) -or [IO.Path]::GetFullPath($Path) -cne $Path -or
            $Path.Substring(2).Contains(':') -or $Path.IndexOfAny([char[]]'*?"|<>') -ge 0) {
            throw 'BLOCKED dialog: expected a single absolute local path'
        }
        $approved = $false
        foreach ($folder in @('StaffExchange','StaffInput','ScannerNative','ContractExport','ProposalCheck','CompaniesCheck','PaymentCheck','AccessCheck','ProcurementCheck','CalculatorCheck','ContractsExtra')) {
            $prefix = (Join-Path $base $folder) + '\'
            if ($Path.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { $approved = $true }
        }
        if ($Action -eq 'Open' -and
            $Path.StartsWith(((Join-Path $base 'AiAnalysis') + '\'),[StringComparison]::OrdinalIgnoreCase)) {
            $approved = $true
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
        } elseif ($Action -eq 'Folder') {
            Assert-EmptyTestOutput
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
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr control);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr control);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr control);
    delegate bool ChildProc(IntPtr window,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,ChildProc visit,IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr count,string text,uint flags,uint timeout,out IntPtr result);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr count,StringBuilder text,uint flags,uint timeout,out IntPtr result);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control,uint message,IntPtr first,IntPtr last,uint flags,uint timeout,out IntPtr result);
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
    // Some CI images expose only the shell list and search in the UIA tree.
    // Restrict native fallback to visible child HWNDs of this exact modal window.
    static string ClassOf(IntPtr window) {
        var name = new StringBuilder(128);
        return GetClassName(window,name,name.Capacity)>0 ? name.ToString() : "";
    }
    static bool ChildOf(IntPtr dialog,IntPtr control,int child) {
        int pid;
        return control!=IntPtr.Zero && IsChild(dialog,control) && IsWindowVisible(control)
            && GetWindowThreadProcessId(control,out pid)!=0 && pid==child;
    }
    static bool FileName(IntPtr dialog,IntPtr control,int child) {
        if(ClassOf(control)!="Edit") return false;
        if(GetDlgCtrlID(control)==1152 && GetParent(control)==dialog) return true; // edt1
        IntPtr parent=GetParent(control);
        // Modern Save As exposes two nameless combos. Only the file-name
        // combo contains a visible Edit#1001; Control() requires one match.
        if(GetDlgCtrlID(control)==1001 && ChildOf(dialog,parent,child) &&
                ClassOf(parent)=="ComboBox" && GetDlgCtrlID(parent)==0) {
            IntPtr sink=GetParent(parent);
            return ChildOf(dialog,sink,child) && ClassOf(sink)=="FloatNotifySink" && GetDlgCtrlID(sink)==0;
        }
        for(int i=0;i<4 && ChildOf(dialog,parent,child);i++,parent=GetParent(parent)) {
            string kind=ClassOf(parent);
            if((kind=="ComboBox" || kind=="ComboBoxEx32") && GetDlgCtrlID(parent)==1148) return true; // cmb13
        }
        return false;
    }
    public static IntPtr Control(IntPtr owner,IntPtr dialog,int child,string title,bool edit) {
        if(!Owned(owner,dialog,child,title)) return IntPtr.Zero;
        IntPtr found=IntPtr.Zero;
        int count=0;
        EnumChildWindows(dialog,delegate(IntPtr w,IntPtr data) {
            if(ChildOf(dialog,w,child) && (edit ? FileName(dialog,w,child)
                    : ClassOf(w)=="Button" && GetDlgCtrlID(w)==1 && GetParent(w)==dialog)) {
                found=w; count++;
            }
            return true;
        },IntPtr.Zero);
        return count==1 && Owned(owner,dialog,child,title) && ChildOf(dialog,found,child) ? found : IntPtr.Zero;
    }
    public static string Describe(IntPtr owner,IntPtr dialog,int child,string title) {
        if(!Owned(owner,dialog,child,title)) return "owner changed";
        var result=new StringBuilder();
        EnumChildWindows(dialog,delegate(IntPtr w,IntPtr data) {
            if(ChildOf(dialog,w,child)) {
                string kind=ClassOf(w);
                if(kind=="Edit" || kind=="Button" || kind=="ComboBox" || kind=="ComboBoxEx32")
                    result.AppendFormat("{0}#{1} parent={2}#{3} ",kind,GetDlgCtrlID(w),ClassOf(GetParent(w)),GetDlgCtrlID(GetParent(w)));
            }
            return true;
        },IntPtr.Zero);
        return result.ToString();
    }
    public static bool SetFileName(IntPtr owner,IntPtr dialog,int child,string title,IntPtr edit,string path) {
        IntPtr result;
        if(edit==IntPtr.Zero || Control(owner,dialog,child,title,true)!=edit || !IsWindowEnabled(edit)) return false;
        // The modern Save As combo tracks edit notifications. WM_SETTEXT on
        // the embedded Edit may leave the picker's proposed name unchanged.
        // Select all and replace only within this verified filename control.
        if(GetDlgCtrlID(edit)==1001 && GetDlgCtrlID(GetParent(edit))==0) {
            if(SendMessageTimeout(edit,0x00B1,IntPtr.Zero,new IntPtr(-1),2,2000,out result)==IntPtr.Zero) return false; // EM_SETSEL
            return Control(owner,dialog,child,title,true)==edit && IsWindowEnabled(edit) &&
                SendMessageTimeout(edit,0x00C2,IntPtr.Zero,path,2,2000,out result)!=IntPtr.Zero; // EM_REPLACESEL
        }
        // WM_SETTEXT for the standard Open picker.
        return SendMessageTimeout(edit,0x000C,IntPtr.Zero,path,2,2000,out result)!=IntPtr.Zero && result!=IntPtr.Zero;
    }
    public static bool CheckFileName(IntPtr owner,IntPtr dialog,int child,string title,IntPtr edit,string path) {
        IntPtr result;
        var value=new StringBuilder(path.Length+2);
        return edit!=IntPtr.Zero && Control(owner,dialog,child,title,true)==edit &&
            SendMessageTimeout(edit,0x000D,(IntPtr)value.Capacity,value,2,2000,out result)!=IntPtr.Zero && value.ToString()==path; // WM_GETTEXT
    }
    public static bool Confirm(IntPtr owner,IntPtr dialog,int child,string title,IntPtr button) {
        if(button==IntPtr.Zero || Control(owner,dialog,child,title,false)!=button || !IsWindowEnabled(button))
            throw new InvalidOperationException("BLOCKED dialog: native IDOK no longer available");
        // A missing synchronous reply does not guarantee that the click was ignored.
        IntPtr result;
        return SendMessageTimeout(button,0x00F5,IntPtr.Zero,(string)null,2,5000,out result)!=IntPtr.Zero; // BM_CLICK once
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
        $names = if ($Id -eq '2') { @('Cancel','Отмена') } elseif ($Action -eq 'Save') { @('Save','Сохранить') } elseif ($Action -eq 'Folder') { @('Select Folder','Выбор папки','Выбрать папку') } else { @('Open','Открыть') }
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
        $nativeEdit = [IntPtr]::Zero
        $nativeConfirm = [IntPtr]::Zero
        $fileName = $null
        do {
            # Refresh the UIA provider after the shell has populated DirectUI.
            if (![UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
                throw 'BLOCKED dialog: unexpected owner change before interaction'
            }
            $dialog = [Windows.Automation.AutomationElement]::FromHandle($dialogHandle)
            Assert-DialogWindow
            $command = Get-DialogButton $buttonId
            if ($Action -eq 'Cancel') {
                if ($command -or $clock.ElapsedMilliseconds -gt 1000) { break }
            } else {
                $fileName = Get-DialogFileName
                if ($fileName -and $fileName.Current.ProcessId -ne $Child) { $fileName = $null }
                if (!$fileName) { $nativeEdit = [UpgradeDialogOwner]::Control($Handle,$dialogHandle,$Child,$Title,$true) }
                if (!$command) { $nativeConfirm = [UpgradeDialogOwner]::Control($Handle,$dialogHandle,$Child,$Title,$false) }
                if (($command -or $nativeConfirm -ne [IntPtr]::Zero) -and ($fileName -or $nativeEdit -ne [IntPtr]::Zero)) { break }
            }
            Start-Sleep -Milliseconds 150
        } while ($clock.ElapsedMilliseconds -lt 5000)
        if ($Action -ne 'Cancel') {
            if (!$command -and $nativeConfirm -eq [IntPtr]::Zero) { throw 'BLOCKED dialog: no standard native confirmation command' }
            Assert-DialogWindow
            if ($fileName) {
                $value = $fileName.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
                if ($value.Current.IsReadOnly) { throw 'BLOCKED dialog: file-name input is read-only' }
                Assert-DialogOwner $fileName
                $value.SetValue($Path)
            } elseif (![UpgradeDialogOwner]::SetFileName($Handle,$dialogHandle,$Child,$Title,$nativeEdit,$Path)) {
                throw 'BLOCKED dialog: no writable native file-name edit in its expected host'
            }
            Start-Sleep -Milliseconds 200
            Assert-DialogWindow
            if ($fileName) {
                Assert-DialogOwner $fileName
                if ($value.Current.Value -cne $Path) { throw 'BLOCKED dialog: unexpected file-name value' }
            } elseif (![UpgradeDialogOwner]::CheckFileName($Handle,$dialogHandle,$Child,$Title,$nativeEdit,$Path)) {
                throw 'BLOCKED dialog: native file-name readback mismatch'
            }
            Write-Host "Owned dialog $Action file-name readback matched (pid=$Child, native=$(!$fileName))"
            if ($Action -eq 'Folder') { Assert-EmptyTestOutput }
            if ($Action -eq 'Save' -and (Test-Path -LiteralPath $Path)) { throw 'BLOCKED dialog: output now exists' }
        }
        $verifyDelayedZip = $false
        $invoke = $null
        if ($command -and $command.Current.IsEnabled -and
            $command.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
            Assert-DialogOwner $command
            $invoke.Invoke()
        } elseif ($Action -eq 'Cancel') {
            Close-VerifiedPicker
        } elseif (!$command -and $nativeConfirm -ne [IntPtr]::Zero) {
            Assert-DialogWindow
            if ([UpgradeDialogOwner]::Confirm($Handle,$dialogHandle,$Child,$Title,$nativeConfirm)) {
                Write-Host "Owned dialog $Action invoked by verified IDOK (pid=$Child)"
            } elseif ($Action -eq 'Save' -and [IO.Path]::GetExtension($Path) -ieq '.zip' -and
                      [IO.Path]::GetDirectoryName($Path) -ceq (Join-Path $base 'ContractExport\Out')) {
                # Only this export writes immediately. Other forms can require more UI steps.
                $verifyDelayedZip = $true
                Write-Host "Owned dialog ZIP IDOK did not reply, checking the result without retrying (pid=$Child)"
            } else {
                throw 'BLOCKED dialog: no reply from verified IDOK'
            }
        } else {
            throw 'BLOCKED dialog: disabled confirmation button or missing invoke pattern'
        }
        $dismiss = [Diagnostics.Stopwatch]::StartNew()
        while ([UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            if ($dismiss.ElapsedMilliseconds -gt 7000) { throw 'Native file dialog did not close' }
            Start-Sleep -Milliseconds 100
        }
        if ($verifyDelayedZip) {
            $dismiss.Restart()
            do {
                if ($process.HasExited -or [UpgradeDialogOwner]::IsWindowVisible($dialogHandle)) {
                    throw 'BLOCKED dialog: lost child process or ZIP dialog still visible'
                }
                $file = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
                if ($file -and !$file.PSIsContainer -and !($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $file.Length -gt 0) { break }
                if ($dismiss.ElapsedMilliseconds -gt 20000) { throw 'No new contract ZIP after a single verified IDOK' }
                Start-Sleep -Milliseconds 150
            } while ($true)
            Write-Host "Owned dialog closed and contract ZIP appeared after one IDOK (pid=$Child)"
        }
        $dismissed = $true
    } catch {
        Write-Warning "Owned dialog $Action failed at line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
        if ([UpgradeDialogOwner]::Owned($Handle,$dialogHandle,$Child,$Title)) {
            Write-Host ('Owned native controls: ' + [UpgradeDialogOwner]::Describe($Handle,$dialogHandle,$Child,$Title))
            $kinds = @([Windows.Automation.ControlType]::Button,[Windows.Automation.ControlType]::Edit,[Windows.Automation.ControlType]::ComboBox)
            $diag = @($dialog.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
              $_.Current.ControlType -in $kinds
            } | ForEach-Object { "$($_.Current.ControlType.ProgrammaticName)=$($_.Current.AutomationId) off=$($_.Current.IsOffscreen) pid=$($_.Current.ProcessId)" })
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
