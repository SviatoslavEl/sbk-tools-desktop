// Windows installer tests only. Hold open a real file or directory while
// allowing the installer to read its contents and denying DELETE access.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class InstallerRegressionLocks {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    public static SafeFileHandle HoldWithoutDeleteSharing(string path, bool directory) {
        // GENERIC_READ (not metadata-only READ_ATTRIBUTES), SHARE_READ|SHARE_WRITE,
        // OPEN_EXISTING. Attribute-only handles do not enforce the needed share
        // denial; this must model a real open file/directory without SHARE_DELETE.
        var handle = CreateFileW(path, 0x80000000, 3, IntPtr.Zero, 3,
            directory ? 0x02000000u : 0x80u, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }
    public static void AssertDeleteAccessBlocked(string path, bool directory) {
        // Probe DELETE access without renaming/deleting anything. This verifies
        // that the fixture really holds a Windows sharing violation, not merely
        // a handle which would permit the operation being tested.
        using (var probe = CreateFileW(path, 0x10000, 7, IntPtr.Zero, 3,
            directory ? 0x02000000u : 0x80u, IntPtr.Zero)) {
            int error = Marshal.GetLastWin32Error();
            if (!probe.IsInvalid) throw new InvalidOperationException("Fixture did not deny DELETE access");
            if (error != 32) throw new Win32Exception(error, "Expected sharing violation from fixture handle");
        }
    }
}

// Only drive controls owned by the installer child of the isolated CI harness.
// No foreground activation, desktop input or assumptions about the OS language.
public static class InstallerRegressionWizard {
    private delegate bool EnumCallback(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback callback, IntPtr state);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    private static void Click(Process child, int id, int companion) {
        var timer = Stopwatch.StartNew();
        while (!child.HasExited && timer.ElapsedMilliseconds < 15000) {
            IntPtr button = IntPtr.Zero;
            EnumWindows((dialog, state) => {
                uint pid;
                GetWindowThreadProcessId(dialog, out pid);
                if (pid != child.Id || !IsWindowVisible(dialog) || !IsWindowEnabled(dialog)) return true;
                var target = GetDlgItem(dialog, id);
                if (target == IntPtr.Zero || !IsWindowVisible(target) || !IsWindowEnabled(target)
                    || GetDlgItem(dialog, companion) == IntPtr.Zero) return true;
                button = target;
                return false;
            }, IntPtr.Zero);
            if (button != IntPtr.Zero) {
                const uint BM_CLICK = 0x00F5;
                if (!PostMessageW(button, BM_CLICK, IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return;
            }
            Thread.Sleep(25);
        }
        throw new InvalidOperationException("Missing visible installer button " + id + " for child " + child.Id);
    }

    public static void Cancel(Process child, bool update) {
        const int Next = 1, CancelButton = 2, Yes = 6, No = 7;
        if (update) Click(child, Yes, No);  // Agree to open the update wizard.
        Click(child, CancelButton, Next);
        Click(child, No, Yes);             // Declining the abort must return to the wizard.
        Click(child, CancelButton, Next);
        Click(child, Yes, No);
    }
}
