using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public sealed class InstallerShortcutDetails {
    public string TargetPath { get; set; }
    public string WorkingDirectory { get; set; }
    public string Arguments { get; set; }
}

public static class InstallerRegressionShortcuts {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLinkCom { }

    // Preserve the native vtable order, including unused methods between getters.
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW {
        [PreserveSig] int GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity, IntPtr findData, uint flags);
        void GetIDList(out IntPtr itemIdList);
        void SetIDList(IntPtr itemIdList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int capacity);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int capacity);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int capacity);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder iconPath, int capacity, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string iconPath, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    public static InstallerShortcutDetails Read(string shortcutPath) {
        object instance = new ShellLinkCom();
        try {
            // Load only; never Resolve, execute or save/repair the tested shortcut.
            // https://learn.microsoft.com/windows/win32/api/objidl/nf-objidl-ipersistfile-load
            ((IPersistFile)instance).Load(shortcutPath, 0);
            var link = (IShellLinkW)instance;
            var target = new StringBuilder(32768);
            var directory = new StringBuilder(32768);
            var arguments = new StringBuilder(32768);
            const uint SLGP_RAWPATH = 0x4;
            // https://learn.microsoft.com/windows/win32/api/shobjidl_core/nf-shobjidl_core-ishelllinkw-getpath
            int result = link.GetPath(target, target.Capacity, IntPtr.Zero, SLGP_RAWPATH);
            Marshal.ThrowExceptionForHR(result);
            if (result != 0) throw new InvalidOperationException("IShellLinkW.GetPath did not return a valid target (HRESULT " + result + ").");
            link.GetWorkingDirectory(directory, directory.Capacity);
            link.GetArguments(arguments, arguments.Capacity);
            return new InstallerShortcutDetails { TargetPath = target.ToString(), WorkingDirectory = directory.ToString(), Arguments = arguments.ToString() };
        } finally {
            Marshal.FinalReleaseComObject(instance);
        }
    }
}
