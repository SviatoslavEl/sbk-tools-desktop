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
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    private static bool OwnedBy(IntPtr window, Process child) {
        uint pid;
        return IsWindow(window) && GetWindowThreadProcessId(window, out pid) != 0 && pid == child.Id;
    }

    private static void Click(Process child, int id, int companion, string step, bool closesDialog) {
        var timer = Stopwatch.StartNew();
        while (!child.HasExited && timer.ElapsedMilliseconds < 15000) {
            IntPtr owner = IntPtr.Zero, button = IntPtr.Zero;
            EnumWindows((dialog, state) => {
                if (!OwnedBy(dialog, child) || !IsWindowVisible(dialog) || !IsWindowEnabled(dialog)) return true;
                var target = GetDlgItem(dialog, id);
                var other = GetDlgItem(dialog, companion);
                if (target == IntPtr.Zero || !IsWindowVisible(target) || !IsWindowEnabled(target)
                    || other == IntPtr.Zero || !IsWindowVisible(other)) return true;
                owner = dialog;
                button = target;
                return false;
            }, IntPtr.Zero);
            if (button != IntPtr.Zero && OwnedBy(owner, child) && OwnedBy(button, child)
                && IsWindowEnabled(owner) && GetDlgItem(owner, id) == button) {
                // BM_CLICK can fail in an inactive desktop. Deliver the same
                // BN_CLICKED notification to the owning dialog, asynchronously:
                // the wizard handles IDCANCEL by entering a modal message loop.
                const uint WM_COMMAND = 0x0111;
                Console.WriteLine("Wizard {0}: PID={1} dialog={2} button={3}", step, child.Id, owner, id);
                if (!PostMessageW(owner, WM_COMMAND, new IntPtr(id), button))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                // Windows re-enables the owner before destroying the message box.
                // Do not mistake the previous Yes/No for the next confirmation.
                if (closesDialog) {
                    timer.Restart();
                    while (!child.HasExited && OwnedBy(owner, child)) {
                        if (timer.ElapsedMilliseconds >= 15000)
                            throw new InvalidOperationException("Wizard dialog did not close: " + step);
                        Thread.Sleep(25);
                    }
                }
                return;
            }
            Thread.Sleep(25);
        }
        throw new InvalidOperationException("Missing installer button " + id + " at " + step + " for child " + child.Id);
    }

    public static void Cancel(Process child, bool update) {
        const int Next = 1, CancelButton = 2, Yes = 6, No = 7;
        if (update) Click(child, Yes, No, "accept-update", true);
        Click(child, CancelButton, Next, "request-cancel", false);
        Click(child, No, Yes, "keep-wizard-open", true);
        Click(child, CancelButton, Next, "request-cancel-again", false);
        Click(child, Yes, No, "confirm-cancel", true);
        if (!child.WaitForExit(15000))
            throw new InvalidOperationException("Installer still active after confirming cancellation");
    }
}
