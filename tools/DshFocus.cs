using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Program
{
    private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr lp);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint procId);
    [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SystemParametersInfo(uint action, uint param, ref uint vparam, uint winIni);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private static readonly HashSet<uint> DshPids = new HashSet<uint>();
    private static readonly List<IntPtr> Candidates = new List<IntPtr>();

    // Fast callback: pure Win32 lookups + HashSet.Contains (microseconds), never
    // calling System.Diagnostics.Process per window handle (that cost ~1s+ before).
    private static bool OnWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint procId;
        GetWindowThreadProcessId(hWnd, out procId);
        if (DshPids.Contains(procId) && GetWindowTextLength(hWnd) > 4)
        {
            Candidates.Add(hWnd);
        }
        return true;
    }

    public static int Main(string[] args)
    {
        // One snapshot of DSH process ids, instead of querying per window handle
        foreach (var p in System.Diagnostics.Process.GetProcessesByName("DeepSeek Harness"))
        {
            DshPids.Add((uint)p.Id);
        }
        if (DshPids.Count == 0) return 2;
        EnumWindows(OnWindow, IntPtr.Zero);
        if (Candidates.Count == 0) return 2;

        IntPtr h = Candidates[0];
        // Prefer an already-visible window if present among candidates
        foreach (var c in Candidates) { if (IsWindowVisible(c)) { h = c; break; } }

        uint oldTimeout = 0, zero = 0;
        SystemParametersInfo(0x2000, 0, ref oldTimeout, 0);
        SystemParametersInfo(0x2001, 0, ref zero, 0);

        // SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE = 0x43
        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x43);

        uint curThread = GetCurrentThreadId(), fgPid, tgtPid;
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
        uint tgtThread = GetWindowThreadProcessId(h, out tgtPid);
        AttachThreadInput(curThread, tgtThread, true);
        if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, true);

        BringWindowToTop(h);
        SetForegroundWindow(h);

        AttachThreadInput(curThread, tgtThread, false);
        if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
        SystemParametersInfo(0x2001, 0, ref oldTimeout, 0);
        return 0;
    }
}
