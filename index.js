/**
 * Host half of dsh-turn-speed.
 *
 * Registers the `turnSpeed` session projection: a pure fold of the durable
 * session log into per-turn decode windows (first non-empty stream delta ->
 * assembled assistant/message, summed per turn) plus the model route that
 * produced each turn. The fold semantics mirror the host's own
 * `sessionStats` projection field by field; only the aggregation grain
 * differs (per turn instead of pooled). Values reach the Client through the
 * projection wire view — the Client never folds session events itself
 * (Harness plugin practice: the framework drives, the plugin computes).
 *
 * Schema validation uses a vendored zod copy. A `dependencies` entry would
 * not be installed for every install route (a `link:`-ed local directory and
 * a pnpm git package both leave the package's own node_modules unresolved),
 * so shipping the runtime keeps this half self-contained.
 */
import { z } from './vendored/zod/index.js';
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The `turnSpeed` unit registered on `ctx.sessionProjections`. */
export const turnSpeedProjection = turnSpeedProjectionDefinition();

export const name = 'turn-speed';
export const inject = ['sessionProjections'];

export async function apply(ctx) {
  await ctx.sessionProjections.register(turnSpeedProjection);
  prepareNativeFocusHelper();
  setupWindowFocusRoute(ctx);
}

// ---------------------------------------------------------------------------
// Native desktop notifications with a system-level click action
// ---------------------------------------------------------------------------
// Electron's HTML5 Notification (window.Notification) does not deliver click
// callbacks reliably from Windows notifications (clicking only closes the
// toast). Instead, the Host posts a native WinRT Toast with
//   launch="dsh-turn-speed://focus" activationType="protocol"
// registered to a tiny GUI-subsystem focus helper executable. Clicking the toast
// runs that helper directly via Explorer with NO PowerShell window flash and NO
// dependency on renderer JS.

const FOCUS_ROUTE_PATH = '/turn-speed/focus';
const NOTIFY_ROUTE_PATH = '/turn-speed/notify';
const PROTOCOL_KEY = 'HKCU\\Software\\Classes\\dsh-turn-speed';
// Windows only permits a toast's protocol `launch` when sent under a system-registered
// AppID. Electron's unpackaged AUMID gets its launch protocol silently dropped by
// the shell, whereas PowerShell's built-in AUMID is allowed. Only the toast banner
// and title/body come from here — clicking runs our native .exe (no PowerShell).
// Our own AppUserModelID, registered in HKCU with custom DisplayName + IconUri.
// Unlike electron.app.DeepSeek Harness (whose protocol launch is ignored by Windows
// for non-Electron-Notification toasts), this registered Win32 AUMID is allowed
// to launch dsh-turn-speed://focus on click AND renders our icon and label.
const DSH_APP_ID = 'LiKPO4.DshTurnSpeed';
const APPID_REG_KEY = 'HKCU\\Software\\Classes\\AppUserModelId\\LiKPO4.DshTurnSpeed';
const ICON_PNG_B64 = 'AAABAAEAQEAAAAEAIABHAQAAFgAAAIlQTkcNChoKAAAADUlIRFIAAABAAAAAQAgGAAAAqmlx3gAAAQ5JREFUeJzt2zEOwjAQRNEchltyOI4GEqJIYYKNvPvH61mJmvkvlOE4Bu92fzyVP6M9yweHgdDDUQh6LIpAj0QR6HEoAj0KR6AHoQD0GByBHmKAz+d8BsgCoKNb8VkAbwQ63ACN+K0Avt3WAJnfjwLQT98AJMDVlQf4dQaoDKAUb4BsgJ4rC9B7BqgIMPsMsBKAcnw4gHq8ASIBVohfBiDyVxoCMPuWA5gJFL1FGiBjiyxA1hYDKAJkbpEDyN5igJ3jpQCIeAOoAFDxEgBkPA5Ax6cDqD19FIAORwHoaAOcATLfFZSMV3pZ0gAGgAB2RPA/Rnb+31AzfheEy/jqCF3xVRGG4itB/B2+Kshozwt9x3wOcBV09wAAAABJRU5ErkJggg==';

const FOCUS_CS_SOURCE = `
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
`;

const WIN32_HELPER_CS_SOURCE = `using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public class Win32Act {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint p);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint a, uint p, ref uint v, uint w);

  public static IntPtr MainHwnd() {
    var pids = new HashSet<uint>();
    foreach (var p in System.Diagnostics.Process.GetProcessesByName("DeepSeek Harness")) pids.Add((uint)p.Id);
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint pr; GetWindowThreadProcessId(h, out pr); if (pids.Contains(pr) && GetWindowTextLength(h) > 4) list.Add(h); return true; }, IntPtr.Zero);
    foreach (var c in list) if (IsWindowVisible(c)) return c;
    return list.Count > 0 ? list[0] : IntPtr.Zero;
  }

  public static bool Focus() {
    IntPtr h = MainHwnd(); if (h == IntPtr.Zero) return false;
    uint oldT = 0, zero = 0; SystemParametersInfo(0x2000, 0, ref oldT, 0); SystemParametersInfo(0x2001, 0, ref zero, 0);
    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x43);
    uint cur = GetCurrentThreadId(); uint fp, tp;
    uint ft = GetWindowThreadProcessId(GetForegroundWindow(), out fp); uint tt = GetWindowThreadProcessId(h, out tp);
    AttachThreadInput(cur, tt, true); if (ft != 0 && ft != cur) AttachThreadInput(cur, ft, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(cur, tt, false); if (ft != 0 && ft != cur) AttachThreadInput(cur, ft, false);
    SystemParametersInfo(0x2001, 0, ref oldT, 0); return true;
  }
}`;

function helperDir() {
  const base = process.env.LOCALAPPDATA || tmpdir();
  return join(base, 'dsh-turn-speed');
}

function regAdd(args) {
  try {
    execFileSync('reg.exe', args, { stdio: 'ignore', timeout: 10000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function prepareNativeFocusHelper() {
  try {
    if (process.platform !== 'win32') return;
    const dir = helperDir();
    mkdirSync(dir, { recursive: true });

    // 1. Icon + AppID display name/icon in HKCU
    const icoPath = join(dir, 'icon.ico');
    writeFileSync(icoPath, Buffer.from(ICON_PNG_B64, 'base64'));
    regAdd(['add', APPID_REG_KEY, '/ve', '/d', '本轮速度', '/f']);
    regAdd(['add', APPID_REG_KEY, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', '本轮速度', '/f']);
    regAdd(['add', APPID_REG_KEY, '/v', 'IconUri', '/t', 'REG_SZ', '/d', icoPath, '/f']);

    // 2. Optional tiny native GUI activator (fast 40ms path). Never required for
    //    activation: focus.ps1 falls back to pure Win32 when blocked.
    const csPath = join(dir, 'Win32Helper.cs');
    const dllPath = join(dir, 'Win32Helper.dll');
    const csContent = WIN32_HELPER_CS_SOURCE;
    writeFileSync(csPath, csContent, 'utf8');
    // Compile managed helper DLL once at activation (csc compiles pure library fast)
    const csc = join('C:', 'Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    try {
      if (!existsSync(dllPath)) {
        execFileSync(csc, ['/nologo', '/target:library', '/optimize+', '/out:' + dllPath, csPath], { stdio: 'ignore', timeout: 25000, windowsHide: true });
      }
    } catch { /* DLL optional; fallback code still runs */ }

    // Tiny native GUI exe (optional fast path)
    const exePath = join(dir, 'DshTurnSpeedFocus.exe');
    const exeCs = join(dir, 'DshFocus.cs');
    writeFileSync(exeCs, FOCUS_CS_SOURCE, 'utf8');
    try {
      execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', '/out:' + exePath, exeCs], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    } catch { /* optional */ }

    // 3. Protocol points at System32 conhost --headless (no black window, no wscript).
    const psPath = join(dir, 'focus.ps1');
    writeFileSync(psPath, buildFocusPs1(exePath, dir), 'ascii');
    const conhost = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const activatorCmd = '"' + conhost + '" --headless powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + psPath + '" "%1"';
    regAdd(['add', PROTOCOL_KEY, '/ve', '/d', 'URL:DshTurnSpeed Protocol', '/f']);
    regAdd(['add', PROTOCOL_KEY, '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f']);
    regAdd(['add', PROTOCOL_KEY + '\\shell\\open\\command', '/ve', '/d', activatorCmd, '/f']);
  } catch { /* non-Windows or locked registry */ }
}

function buildFocusPs1(exePath, dir) {
  const exeF = exePath.replace(/\\/g, '/');
  const logF = join(dir, 'diagnostic.log').replace(/\\/g, '/');
  const dllF = join(dir, 'Win32Helper.dll').replace(/\\/g, '/');
  return [
    "$ErrorActionPreference = 'Continue'",
    "$log = '" + logF + "'",
    "function Log($m) { try { Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff') + ' ' + $m) -Encoding ascii } catch {} }",
    "Log 'focus.ps1 start'",
    "try {",
    // Pure system COM AppActivate first (0.05s, zero compile, always allowed): if window visible, brings it up
    // Plus prebuilt DLL LoadFile for unhiding tray-hidden windows (no Add-Type -> no csc child processes)
    "  $loaded = $false",
    "  if (Test-Path '" + dllF + "') { try { [void][System.Reflection.Assembly]::LoadFile('" + dllF + "'); $loaded = $true } catch { Log ('dll load failed: ' + $_.Exception.Message) } }",
    "  if (-not $loaded) { try { Add-Type -TypeDefinition ([IO.File]::ReadAllText('" + join(dir, 'Win32Helper.cs').replace(/\\/g, '/') + "')) ; $loaded = $true } catch { Log ('AddType failed: ' + $_.Exception.Message) } }",
    // Prefer native exe fast path ONLY if it runs quickly and window ends up foregrounded; guard with COM/Win32 direct otherwise
    "  if (Test-Path '" + exeF + "') { $p = Start-Process -FilePath '" + exeF + "' -PassThru -WindowStyle Hidden; if (-not $p.WaitForExit(1200)) { try { $p.Kill() } catch {} } }",
    "  $h = $null",
    "  if ($loaded) { $h = [Win32Act]::MainHwnd() }",
    "  if ($null -ne $h -and $h -ne [IntPtr]::Zero -and [Win32Act]::GetForegroundWindow() -ne $h) {",
    "    Log 'running Win32Act.Focus fallback'",
    "    [void][Win32Act]::Focus()",
    "  }",
    // If DLL blocked by policy, last-ditch pure COM AppActivate:
    "  $ok = ($null -ne $h -and [Win32Act]::GetForegroundWindow() -eq $h)",
    "  if (-not $ok) { try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.AppActivate('DeepSeek Harness') } catch {} }",
    "  Start-Sleep -Milliseconds 120",
    "  if ($null -ne $h) { Log ('done vis=' + [Win32Act]::IsWindowVisible($h) + ' fgIsDsh=' + ([Win32Act]::GetForegroundWindow() -eq $h)) } else { Log 'done (no win32 type)' }",
    "} catch { Log ('EXCEPTION: ' + $_.Exception.ToString()) }",
    "exit 0",
  ].join('\r\n');
}

function runFocusHelper(done) {
  const dir = helperDir();
  const psPath = join(dir, 'focus.ps1');
  const conhost = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
  execFile(conhost, ['--headless', 'powershell.exe', '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], { timeout: 12000, windowsHide: true }, () => done());
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sendNativeToast(title, body, done) {
  try {
    const dir = helperDir();
    mkdirSync(dir, { recursive: true });
    const stamp = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1e6));
    const psPath = join(dir, 'notify-' + stamp + '.ps1');
    const icoPath = join(dir, 'icon.ico').replace(/\\/g, '/');
    const xmlStr = '<toast launch="dsh-turn-speed://focus" activationType="protocol"><visual><binding template="ToastGeneric"><text>'
      + xmlEscape(title) + '</text><text>' + xmlEscape(body) + '</text></binding></visual></toast>';
    const xmlB64 = Buffer.from(xmlStr, 'utf8').toString('base64');
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null',
      '$xmlStr = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + xmlB64 + '"))',
      '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
      '$doc.LoadXml($xmlStr)',
      '$toast = New-Object Windows.UI.Notifications.ToastNotification $doc',
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + DSH_APP_ID + "').Show($toast)",
    ].join('\r\n');
    writeFileSync(psPath, ps, 'utf8');
    // Direct execFile with windowsHide:true (no wscript / .vbs dependency)
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psPath], { timeout: 20000, windowsHide: true }, (error) => {
      try { unlinkSync(psPath); } catch { /* ignore */ }
      done(error ? { ok: false, reason: error.message } : { ok: true });
    });
  } catch (error) {
    done({ ok: false, reason: error instanceof Error ? error.message : String(error) });
  }
}

function readRequestJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.length > 8192) { resolve({}); }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, payload) {
  try {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  } catch { /* response already closed */ }
}

function setupWindowFocusRoute(ctx) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer;
    if (server == null || typeof server.register !== 'function') return undefined;
    let lastRun = 0;
    let running = false;

    const disposeFocus = server.register({
      kind: 'exact',
      path: FOCUS_ROUTE_PATH,
      auth: 'anonymous',
      handler: (req, res) => {
        const now = Date.now();
        if (!running && now - lastRun > 500) {
          running = true;
          lastRun = now;
          runFocusHelper(() => { running = false; });
        }
        sendJson(res, { ok: true });
      },
    });

    const disposeNotify = server.register({
      kind: 'exact',
      path: NOTIFY_ROUTE_PATH,
      auth: 'anonymous',
      handler: async (req, res) => {
        const body = await readRequestJson(req);
        const title = typeof body.title === 'string' && body.title.trim() !== '' ? body.title : 'DSH';
        const text = typeof body.body === 'string' ? body.body : '';
        sendNativeToast(title, text, (result) => sendJson(res, result));
      },
    });

    scope.effect(() => () => { disposeFocus(); disposeNotify(); }, 'turn-speed: native notify routes');
  });
}

function turnSpeedProjectionDefinition() {
  /** A route the turn's replies were produced by. */
  const routeSchema = z.object({
    provider: z.string(),
    model: z.string(),
  }).strict();

  const turnEntrySchema = z.object({
    turn: z.number().int().nonnegative(),
    decodeMs: z.number().nonnegative(),
    decodeTokens: z.number().nonnegative(),
    /** Absent when the turn recorded no model route (interrupted before any reply). */
    route: routeSchema.nullable(),
  }).strict();

  // State shape (totals plus in-flight boundaries). The view is a subset.
  const stateSchema = z.object({
    turns: z.array(turnEntrySchema),
    openTurn: z.number().int().nonnegative().nullable(),
    openDecodeMs: z.number().nonnegative(),
    openDecodeTokens: z.number().nonnegative(),
    openStep: z.number().int().nonnegative().nullable(),
    stepFirstToken: z.number().nonnegative().nullable(),
    settledTurn: z.number().int().nonnegative().nullable(),
    settledStep: z.number().int().nonnegative().nullable(),
    /** Route of the newest assistant/message in the open turn, or null. */
    openRoute: routeSchema.nullable(),
  }).strict();

  const viewSchema = z.object({
    turns: z.array(turnEntrySchema),
    open: z.object({
      turn: z.number().int().nonnegative(),
      decodeMs: z.number().nonnegative(),
      decodeTokens: z.number().nonnegative(),
      route: routeSchema.nullable(),
    }).strict().nullable(),
  }).strict();

  return {
    key: 'turnSpeed',
    stateVersion: 2,
    stateSchema,
    init: () => ({
      turns: [],
      openTurn: null,
      openDecodeMs: 0,
      openDecodeTokens: 0,
      openStep: null,
      stepFirstToken: null,
      settledTurn: null,
      settledStep: null,
      openRoute: null,
    }),
    apply: (state, event) => {
      switch (event.type) {
        case 'turn/start': {
          if (state.openTurn === event.data.turn) return state;
          const turns = state.openTurn === null || (state.openDecodeMs === 0 && state.openDecodeTokens === 0)
            ? state.turns
            : [...state.turns, {
                turn: state.openTurn,
                decodeMs: state.openDecodeMs,
                decodeTokens: state.openDecodeTokens,
                route: state.openRoute,
              }];
          return {
            turns,
            openTurn: event.data.turn,
            openDecodeMs: 0,
            openDecodeTokens: 0,
            openStep: null,
            stepFirstToken: null,
            settledTurn: null,
            settledStep: null,
            openRoute: null,
          };
        }
        case 'step/start': {
          if (state.openTurn === null || event.data.turn !== state.openTurn) return state;
          return { ...state, openStep: event.data.step, stepFirstToken: null };
        }
        case 'assistant/attempt': {
          // Attempt events carry the stream of a FAILED attempt; the first
          // one still owns the step's first-token boundary (retry waiting is
          // excluded from the decode window), mirroring sessionStats.
          if (state.openTurn === null
            || event.data.turn !== state.openTurn
            || state.openStep === null
            || event.data.step !== state.openStep
            || state.stepFirstToken !== null) return state;
          const first = firstStreamTokenTime(event.data.stream);
          return first === null ? state : { ...state, stepFirstToken: first };
        }
        case 'assistant/message': {
          if (state.openTurn === null || event.data.turn !== state.openTurn) return state;
          if (state.openStep !== null && event.data.step !== state.openStep) return state;
          // One assembled message per step: a defensive duplicate cannot accrue twice.
          if (state.settledTurn === event.data.turn && state.settledStep === event.data.step) return state;
          const firstToken = state.stepFirstToken ?? firstStreamTokenTime(event.data.stream);
          const route = routeOf(event.data.message) ?? state.openRoute;
          const closed = {
            ...state,
            openStep: null,
            stepFirstToken: null,
            settledTurn: event.data.turn,
            settledStep: event.data.step,
            openRoute: route,
          };
          if (firstToken === null) return closed;
          const outputTokens = usageOutputTokens(event.data.usage);
          if (outputTokens === null) return closed;
          return {
            ...closed,
            openDecodeMs: state.openDecodeMs + Math.max(0, event.time - firstToken),
            openDecodeTokens: state.openDecodeTokens + outputTokens,
          };
        }
        case 'step/end': {
          if (state.openTurn === null || event.data.turn !== state.openTurn) return state;
          return { ...state, openStep: null, stepFirstToken: null };
        }
        case 'turn/end': {
          if (state.openTurn === null || event.data.turn !== state.openTurn) return state;
          const turns = state.openDecodeMs === 0 && state.openDecodeTokens === 0
            ? state.turns
            : [...state.turns, {
                turn: state.openTurn,
                decodeMs: state.openDecodeMs,
                decodeTokens: state.openDecodeTokens,
                route: state.openRoute,
              }];
          return {
            turns,
            openTurn: null,
            openDecodeMs: 0,
            openDecodeTokens: 0,
            openStep: null,
            stepFirstToken: null,
            settledTurn: null,
            settledStep: null,
            openRoute: null,
          };
        }
        default:
          return state;
      }
    },
    wire: {
      viewSchema,
      view: (state) => ({
        turns: state.turns,
        open: state.openTurn === null ? null : {
          turn: state.openTurn,
          decodeMs: state.openDecodeMs,
          decodeTokens: state.openDecodeTokens,
          route: state.openRoute,
        },
      }),
    },
  };
}

/**
 * Provider route an assembled assistant message was produced by.
 * @param message - the `assistant/message` payload's message record.
 * @returns `{ provider, model }`, or null when the record names no route.
 */
function routeOf(message) {
  const source = message?.source;
  if (source === null || typeof source !== 'object') return null;
  const provider = source.provider;
  const model = source.model;
  if (typeof provider !== 'string' || provider === '') return null;
  if (typeof model !== 'string' || model === '') return null;
  return { provider, model };
}

/**
 * First-token boundary of a durable assistant stream: the first non-empty
 * delta, with a packed run's member time reconstructed from its `dt` deltas.
 * Same definition the Host uses for sessionStats (`assistantStreamFirstTokenTime`).
 * @param stream - durable stream frames of one settled message/attempt.
 * @returns the first delta's timestamp, or null when unrecorded.
 */
function firstStreamTokenTime(stream) {
  if (!Array.isArray(stream)) return null;
  for (const record of stream) {
    if (record.type === 'chunk') {
      const chunk = record.chunk;
      const delta = chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta'
        ? chunk.text !== ''
        : chunk?.type === 'tool-call-delta'
          ? chunk.argumentsDelta !== '' || chunk.name !== undefined
          : false;
      if (delta && typeof record.time === 'number') return record.time;
      continue;
    }
    if (record.type === 'tool-call-chunks' && record.name !== undefined) return streamRunMemberTime(record, 0);
    // Packed runs carry their members as `args` for tool-call-chunks and
    // `texts` for text/reasoning runs (the host's own firstRunMemberTime).
    const fragments = record.type === 'tool-call-chunks'
      ? (Array.isArray(record.args) ? record.args : record.arguments ?? [])
      : record.texts ?? [];
    for (let index = 0; index < fragments.length; index += 1) {
      if (fragments[index] === '') continue;
      return streamRunMemberTime(record, index);
    }
  }
  return null;
}

function streamRunMemberTime(run, index) {
  let time = run.time0;
  for (let cursor = 1; cursor <= index; cursor += 1) time += run.dt?.[cursor - 1] ?? 0;
  return typeof time === 'number' ? time : null;
}

/** Provider-reported completion tokens, guarded the way sessionStats guards them. */
function usageOutputTokens(usage) {
  if (typeof usage !== 'object' || usage === null) return null;
  const value = usage.outputTokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
