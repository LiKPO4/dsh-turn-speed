using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Program
{
    private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr lp);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint procId);
    [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SystemParametersInfo(uint action, uint param, ref uint vparam, uint winIni);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private static readonly List<IntPtr> Candidates = new List<IntPtr>();

    private static bool OnWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint procId = 0;
        GetWindowThreadProcessId(hWnd, out procId);
        try
        {
            var p = System.Diagnostics.Process.GetProcessById((int)procId);
            if (p.ProcessName == "DeepSeek Harness" && GetWindowTextLength(hWnd) > 4) Candidates.Add(hWnd);
        }
        catch { }
        return true;
    }

    public static int Main(string[] args)
    {
        EnumWindows(OnWindow, IntPtr.Zero);
        if (Candidates.Count == 0) return 2;
        IntPtr h = Candidates[0];
        uint oldTimeout = 0, zero = 0;

        SystemParametersInfo(0x2000, 0, ref oldTimeout, 0);
        SystemParametersInfo(0x2001, 0, ref zero, 0);

        // SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE = 0x43: un-hide tray-hidden windows
        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x43);

        uint curThread = GetCurrentThreadId(), fgPid, tgtPid;
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
        uint tgtThread = GetWindowThreadProcessId(h, out tgtPid);
        AttachThreadInput(curThread, tgtThread, true);
        if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, true);

        BringWindowToTop(h);
        bool ok = SetForegroundWindow(h);
        System.Threading.Thread.Sleep(150);
        SetForegroundWindow(h);

        AttachThreadInput(curThread, tgtThread, false);
        if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
        SystemParametersInfo(0x2001, 0, ref oldTimeout, 0);
        return ok ? 0 : 1;
    }
}
