// Windows installer tests only. Hold open a real file or directory while
// allowing the installer to read its contents and denying DELETE access.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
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
