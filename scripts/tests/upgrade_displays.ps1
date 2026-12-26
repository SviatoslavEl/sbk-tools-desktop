# Windows PowerShell 5.1 / pwsh. Inspect is read-only and needs no running app.
# In upgrade_ui.ps1 call the other parameter set after checking the installed revision and the
# normal layout pass in each role, with the synthetic staff list still open.
[CmdletBinding(DefaultParameterSetName='Inspect')]
param(
    [Parameter(ParameterSetName='Inspect', Mandatory)][switch]$Inspect,
    [Parameter(ParameterSetName='Update', Mandatory)][ValidateRange(1,2147483647)][int]$Child,
    [Parameter(ParameterSetName='Update', Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [Parameter(ParameterSetName='Update', Mandatory)][ValidateSet('original','update')][string]$Phase,
    [Parameter(ParameterSetName='Update', Mandatory)][ValidateSet('viewer','editor')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
    throw 'Only run in a disposable GitHub-hosted Windows job'
}

if (!('SbkUpgradeDisplay' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SbkUpgradeDisplay {
    // Public DEVMODEW, wingdi.h. The printer union, device name and unused
    // trailing fields stay in the struct. Never request private driver bytes.
    [StructLayout(LayoutKind.Explicit, Size=220)]
    public struct Mode {
        [FieldOffset(68)] internal ushort size;
        [FieldOffset(70)] internal ushort extra;
        [FieldOffset(72)] internal uint fields;
        [FieldOffset(168)] public int bits;
        [FieldOffset(172)] public int width;
        [FieldOffset(176)] public int height;
        [FieldOffset(180)] public int flags;
        [FieldOffset(184)] public int hz;
        public string resolution { get { return width + "x" + height; } }
        public string key { get { return resolution + "/" + bits + "bpp/" + hz + "Hz/flags=" + flags; } }
    }
    const int ENUM_CURRENT_SETTINGS = -1, SM_CMONITORS = 80;
    const uint DM_BITSPERPEL = 0x40000, DM_PELSWIDTH = 0x80000, DM_PELSHEIGHT = 0x100000;
    const uint DM_DISPLAYFLAGS = 0x200000, DM_DISPLAYFREQUENCY = 0x400000, CDS_TEST = 2;
    [DllImport("user32.dll", ExactSpelling=true)]
    static extern bool EnumDisplaySettingsW(IntPtr device, int index, ref Mode mode);
    [DllImport("user32.dll", ExactSpelling=true)]
    static extern int ChangeDisplaySettingsExW(IntPtr device, ref Mode mode, IntPtr hwnd, uint flags, IntPtr param);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr hwnd);
    public static int Count() { return GetSystemMetrics(SM_CMONITORS); }
    static bool Read(int index, out Mode mode) {
        mode = new Mode();
        mode.size = (ushort)Marshal.SizeOf(typeof(Mode));
        return EnumDisplaySettingsW(IntPtr.Zero,index,ref mode);
    }
    public static Mode Current() {
        Mode current;
        if (!Read(ENUM_CURRENT_SETTINGS,out current)) throw new InvalidOperationException("No current display mode");
        return current;
    }
    public static Mode[] All() {
        var modes = new List<Mode>();
        Mode m;
        for (int i=0; Read(i,out m); i++) modes.Add(m);
        return modes.ToArray();
    }
    public static int Change(Mode m, bool testOnly) {
        if (Count()!=1) throw new InvalidOperationException("A single display is required");
        m.fields = DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFLAGS | DM_DISPLAYFREQUENCY;
        m.size = (ushort)Marshal.SizeOf(typeof(Mode));
        m.extra = 0;
        return ChangeDisplaySettingsExW(IntPtr.Zero,ref m,IntPtr.Zero,testOnly ? CDS_TEST : 0u,IntPtr.Zero);
    }
}
'@
}

function Write-DisplayEvent([string]$Event, $Detail) {
    $record = [ordered]@{ event=$Event; mode=$Mode; revision=$Revision; detail=$Detail }
    Write-Host ('QA_DISPLAY ' + (ConvertTo-Json -InputObject $record -Depth 5 -Compress))
}

$requested = @('1280x720','1366x768','1536x864','1920x1080','2560x1440','3840x2160')
$count = [SbkUpgradeDisplay]::Count()
if ($count -lt 1) {
    Write-DisplayEvent 'blocked' @{ reason='No active display'; monitors=$count; requested=$requested }
    return
}
try {
    $baseline = [SbkUpgradeDisplay]::Current()
    $enumerated = @([SbkUpgradeDisplay]::All())
} catch {
    Write-DisplayEvent 'blocked' @{ reason=$_.Exception.Message; monitors=$count; requested=$requested }
    return
}
$published = @($enumerated | ForEach-Object { $_.resolution } | Sort-Object -Unique)
$available = @($requested | Where-Object { $_ -in $published })
$missing = @($requested | Where-Object { $_ -notin $published })
Write-DisplayEvent 'inventory' ([ordered]@{
    monitors=$count; current=$baseline.key; entries=$enumerated.Count; resolutions=$published
    requested=$requested; enumerated=$available; missing=$missing
})
foreach ($size in $available) {
    $modes = @($enumerated | Where-Object { $_.resolution -eq $size } | ForEach-Object { $_.key } | Sort-Object -Unique)
    Write-DisplayEvent 'advertised' @{ target=$size; variants=$modes }
}
if ($count -ne 1 -or !$available.Count) {
    $reason = if ($count -ne 1) { 'Multiple displays' } else { 'Driver lists no requested resolutions' }
    Write-DisplayEvent 'blocked' @{ reason=$reason; monitors=$count; requested=$requested }
    return
}
if ($PSCmdlet.ParameterSetName -eq 'Inspect') { return }

# From this point on the candidate revision has already been checked in the UI.
# Do not touch the display unless the isolated application and profile match too.
$base = Join-Path $env:RUNNER_TEMP 'qa-upgrade'
$layoutScript = Join-Path $PSScriptRoot 'upgrade_layout.ps1'
$app = Get-Process -Id $Child
$handle = $app.MainWindowHandle
$expectedRevision = if ($Phase -eq 'original') { 'def16fda08e106cb408a303143c24073f9540c98' } else { $env:CANDIDATE_COMMIT }
if ($expectedRevision -ne $Revision -or $handle -eq [IntPtr]::Zero -or
    $app.Path -ne (Join-Path $base 'App\SBK-Tools-Fast.exe') -or
    $env:SBK_TOOLS_WORKSPACE -ne (Join-Path $base 'ProductData') -or
    $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $base 'BrowserProfile') -or
    !(Test-Path -LiteralPath (Join-Path $base 'ProductData\staff\attachments\qa-proof.txt') -PathType Leaf) -or
    !(Test-Path -LiteralPath $layoutScript -PathType Leaf)) {
    throw 'Expected the isolated upgrade candidate and synthetic fixture'
}
$initialDpi = [SbkUpgradeDisplay]::GetDpiForWindow($handle)
if ($initialDpi -le 0) { throw 'Cannot measure installed application DPI' }

function Wait-DisplayMode($Expected) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $successive = 0
    do {
        Start-Sleep -Milliseconds 250
        $actual = [SbkUpgradeDisplay]::Current()
        if ($actual.key -eq $Expected.key -and [SbkUpgradeDisplay]::Count() -eq 1) {
            $successive++
            if ($successive -ge 2) { return $actual }
        } else {
            $successive = 0
        }
    } while ($clock.ElapsedMilliseconds -lt 6000)
    throw "Expected stable $($Expected.key), measured $($actual.key)"
}
function Assert-DisplayDpi {
    $app.Refresh()
    $actualDpi = [SbkUpgradeDisplay]::GetDpiForWindow($handle)
    if ($app.HasExited -or $app.MainWindowHandle -ne $handle -or $actualDpi -ne $initialDpi) {
        throw "Expected unchanged application and DPI $initialDpi, measured $actualDpi"
    }
}

# Check that a dynamic return to the exact baseline is possible before leaving it.
$rollbackCheck = [SbkUpgradeDisplay]::Change($baseline, $true)
Write-DisplayEvent 'return-test' @{ before=$baseline.key; dpi=$initialDpi; code=$rollbackCheck }
if ($rollbackCheck -ne 0) {
    Write-DisplayEvent 'blocked' @{ reason='CDS_TEST rejected the original mode'; code=$rollbackCheck }
    return
}
$failed = @()
$passed = @()
foreach ($size in $available) {
    if ($size -eq $baseline.resolution) {
        Write-DisplayEvent 'unchanged' @{ target=$size; reason='Already the normal layout pass' }
        continue
    }
    # Keep color depth and scan type. Prefer the current refresh rate.
    $variants = @($enumerated | Where-Object {
        $_.resolution -eq $size -and $_.bits -eq $baseline.bits -and $_.flags -eq $baseline.flags
    } | Sort-Object -Property @{ Expression={ [Math]::Abs($_.hz - $baseline.hz) } })
    $target = $null
    foreach ($candidate in $variants) {
        $test = [SbkUpgradeDisplay]::Change($candidate, $true)
        Write-DisplayEvent 'test' @{ target=$candidate.key; code=$test }
        if ($test -eq 0) { $target = $candidate; break }
    }
    if (!$target) {
        $reason = if ($variants.Count) { 'CDS_TEST rejected all modes' } else { 'No matching depth and scan type' }
        Write-DisplayEvent 'blocked' @{ target=$size; reason=$reason }
        continue
    }
    $before = [SbkUpgradeDisplay]::Current()
    Assert-DisplayDpi
    if ($before.key -ne $baseline.key) { throw 'Unexpected display change between tests' }
    try {
        $code = [SbkUpgradeDisplay]::Change($target, $false)
        Write-DisplayEvent 'change' @{ before=$before.key; target=$target.key; code=$code }
        if ($code -ne 0) {
            Write-DisplayEvent 'blocked' @{ target=$target.key; reason='Dynamic change rejected'; code=$code }
            continue
        }
        $active = Wait-DisplayMode $target
        Assert-DisplayDpi
        Write-DisplayEvent 'confirmed' @{ target=$target.key; actual=$active.key; dpi=$initialDpi }
        & $layoutScript -Child $Child -Revision $Revision -Phase $Phase -Mode $Mode
        $after = [SbkUpgradeDisplay]::Current()
        Assert-DisplayDpi
        if ($after.key -ne $target.key) { throw "Display changed during layout check to $($after.key)" }
        Write-DisplayEvent 'layout-pass' @{ target=$target.key; actual=$after.key; dpi=$initialDpi }
        $passed += $size
    } catch {
        $failed += $size
        Write-DisplayEvent 'error' @{ target=$target.key; reason=$_.Exception.Message }
    } finally {
        # Never rely on default/registry settings. Restore this session's
        # exact captured mode even after an application or layout failure.
        $restored = $null
        for ($attempt=1; $attempt -le 2; $attempt++) {
            try {
                $code = [SbkUpgradeDisplay]::Change($before, $false)
                $restored = Wait-DisplayMode $before
                break
            } catch {
                Write-DisplayEvent 'restore-error' @{ expected=$before.key; attempt=$attempt; reason=$_.Exception.Message }
                if ($attempt -eq 2) { throw }
            }
        }
        Write-DisplayEvent 'restored' @{ expected=$before.key; actual=$restored.key; code=$code; attempt=$attempt }
        Assert-DisplayDpi
    }
}
Write-DisplayEvent 'summary' @{ requested=$requested; passed=$passed; failed=$failed; original=$baseline.key; dpi=$initialDpi }
if ($failed.Count) { throw "Display layout failures in $Mode at $($failed -join ', ')" }
