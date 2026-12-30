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
import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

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
    const csPath = join(dir, 'DshFocus.cs');
    const exePath = join(dir, 'DshTurnSpeedFocus.exe');
    const oldCs = existsSync(csPath) ? readFileSync(csPath, 'utf8') : null;

    if (oldCs !== FOCUS_CS_SOURCE || !existsSync(exePath)) {
      writeFileSync(csPath, FOCUS_CS_SOURCE, 'utf8');
      const csc = join('C:', 'Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
      const cscPath = existsSync(csc) ? csc : 'csc.exe';
      try {
        execFileSync(cscPath, ['/nologo', '/target:winexe', '/optimize+', '/out:' + exePath, csPath], {
          stdio: 'ignore', timeout: 30000, windowsHide: true,
        });
      } catch { /* fallback below */ }
    }

    let activatorCmd;
    if (existsSync(exePath)) {
      activatorCmd = '"' + exePath + '" "%1"';
    } else {
      const psPath = join(dir, 'focus.ps1');
      writeFileSync(psPath, buildFocusPs1(), 'utf8');
      const vbsPath = join(dir, 'focus.vbs');
      writeFileSync(vbsPath, buildVbsRunner(psPath), 'ascii');
      const wscript = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      activatorCmd = '"' + wscript + '" //B //Nologo "' + vbsPath + '"';
    }

    // Write our notification icon (.ico) and register AppID display name + icon
    const icoPath = join(dir, 'icon.ico');
    writeFileSync(icoPath, Buffer.from(ICON_PNG_B64, 'base64'));
    regAdd(['add', APPID_REG_KEY, '/ve', '/d', '本轮速度', '/f']);
    regAdd(['add', APPID_REG_KEY, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', '本轮速度', '/f']);
    regAdd(['add', APPID_REG_KEY, '/v', 'IconUri', '/t', 'REG_SZ', '/d', icoPath, '/f']);
    regAdd(['add', PROTOCOL_KEY, '/ve', '/d', 'URL:DshTurnSpeed Protocol', '/f']);
    regAdd(['add', PROTOCOL_KEY, '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f']);
    regAdd(['add', PROTOCOL_KEY + '\\shell\\open\\command', '/ve', '/d', activatorCmd, '/f']);
  } catch { /* non-Windows or locked registry */ }
}

function buildVbsRunner(psPath) {
  return 'CreateObject("WScript.Shell").Run "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File """ & "'
    + psPath + '" & """", 0, True\r\n';
}

function runFocusHelper(done) {
  const dir = helperDir();
  const exePath = join(dir, 'DshTurnSpeedFocus.exe');
  if (existsSync(exePath)) {
    execFile(exePath, [], { timeout: 10000, windowsHide: true }, () => done());
    return;
  }
  const vbsPath = join(dir, 'focus.vbs');
  execFile('wscript.exe', ['//B', '//Nologo', vbsPath], { timeout: 15000, windowsHide: true }, () => done());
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
    const vbsPath = join(dir, 'notify-' + stamp + '.vbs');
    const xmlStr = '<toast launch="dsh-turn-speed://focus" activationType="protocol"><visual><binding template="ToastGeneric"><text>'
      + xmlEscape(title) + '</text><text>' + xmlEscape(body) + '</text></binding></visual></toast>';
    // Base64-encode the XML so the .ps1 contains ONLY pure ASCII: Windows
    // PowerShell 5.1 reads BOM-less .ps1 files as GBK (ANSI), which mangles UTF-8.
    const xmlB64 = Buffer.from(xmlStr, 'utf8').toString('base64');
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null',
      '$xmlStr = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + xmlB64 + '"))',
      '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
      '$xml.LoadXml($xmlStr)',
      '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + DSH_APP_ID + "').Show($toast)",
    ].join('\r\n');
    writeFileSync(psPath, ps, 'utf8');
    writeFileSync(vbsPath, buildVbsRunner(psPath), 'ascii');

    execFile('wscript.exe', ['//B', '//Nologo', vbsPath], { timeout: 20000, windowsHide: true }, (error) => {
      try { unlinkSync(psPath); unlinkSync(vbsPath); } catch { /* ignore */ }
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


// --- Temporary click-diagnostic beacon (writes %TEMP%/dsh-beacon.log) ---
function writeBeacon(tag) {
  try {
    const line = new Date().toISOString() + ' ' + tag + '\n';
    appendFileSync(join(process.env.TEMP || tmpdir(), 'dsh-beacon.log'), line, 'utf8');
  } catch {}
}

// Pure in-process Win32 activation via DSH's own bundled koffi (no child process)
function koffiFocusInProcess() {
  try {
    const mod = require('module');
    const req = createRequire(process.resourcesPath ? join(process.resourcesPath, 'app.asar', 'dsh', 'package.json') : process.cwd());
    const koffiPath = join(process.resourcesPath || '', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi');
    const koffi = req(existsSync(join(koffiPath, 'package.json')) ? koffiPath : 'koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const FindWindowExW = user32.func('FindWindowExW', 'intptr', ['intptr', 'intptr', 'intptr', 'intptr']);
    const GetWindowThreadProcessId = user32.func('GetWindowThreadProcessId', 'uint32', ['intptr', 'void*']);
    const GetWindowTextLengthW = user32.func('GetWindowTextLengthW', 'int', ['intptr']);
    const SetWindowPos = user32.func('SetWindowPos', 'bool', ['intptr', 'intptr', 'int', 'int', 'int', 'int', 'uint32']);
    const BringWindowToTop = user32.func('BringWindowToTop', 'bool', ['intptr']);
    const SetForegroundWindow = user32.func('SetForegroundWindow', 'bool', ['intptr']);
    const GetForegroundWindow = user32.func('GetForegroundWindow', 'intptr', []);
    const AttachThreadInput = user32.func('AttachThreadInput', 'bool', ['uint32', 'uint32', 'bool']);
    const GetCurrentThreadId = kernel32.func('GetCurrentThreadId', 'uint32', []);
    const SystemParametersInfoW = user32.func('SystemParametersInfoW', 'bool', ['uint32', 'uint32', 'void*', 'uint32']);

    // Collect DSH pids via tasklist? Use koffi kernel32? Simpler: check against all non-null windows with 'DeepSeek Harness' in title? Use GetWindowTextW.
    const GetWindowTextW = user32.func('GetWindowTextW', 'int', ['intptr', 'void*', 'int']);
    const title = Buffer.alloc(512);
    let prev = 0, h = 0;
    for (let i = 0; i < 1000; i++) {
      const w = FindWindowExW(0, prev, 0, 0);
      if (!w || Number(w) === 0) break;
      prev = Number(w);
      GetWindowTextW(prev, title, 256);
      const str = title.toString('utf16le').replace(/\0.*$/, '');
      if (str.endsWith('DeepSeek Harness') && GetWindowTextLengthW(prev) > 4) { h = prev; break; }
    }
    if (!h) { writeBeacon('koffi-no-hwnd'); return false; }
    const oldT = Buffer.alloc(4), zeroT = Buffer.alloc(4);
    SystemParametersInfoW(0x2000, 0, oldT, 0);
    SystemParametersInfoW(0x2001, 0, zeroT, 0);
    SetWindowPos(h, 0, 0, 0, 0, 0, 0x43);
    const curT = GetCurrentThreadId();
    const fgT = GetWindowThreadProcessId(GetForegroundWindow(), null);
    const tgtT = GetWindowThreadProcessId(h, null);
    AttachThreadInput(curT, tgtT, true);
    if (fgT && fgT !== curT) AttachThreadInput(curT, fgT, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    AttachThreadInput(curT, tgtT, false);
    if (fgT && fgT !== curT) AttachThreadInput(curT, fgT, false);
    SystemParametersInfoW(0x2001, 0, oldT, 0);
    writeBeacon('koffi-focused h=' + h);
    return true;
  } catch (e) {
    writeBeacon('koffi-err ' + (e && e.message));
    return false;
  }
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
        koffiFocusInProcess();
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

    const disposeBeacon = server.register({ kind: 'exact', path: '/turn-speed/beacon', auth: 'anonymous', handler: (req, res) => { const u = new URL(req.url, 'http://localhost'); writeBeacon('beacon ' + u.search + ' remote=' + (req.headers['user-agent'] || '').slice(0, 40)); sendJson(res, { ok: true }); } });
    scope.effect(() => () => { disposeFocus(); disposeNotify(); disposeBeacon(); }, 'turn-speed: native notify routes');
  });
}

function buildFocusPs1() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class FWin {",
    "  public delegate bool EnumProc(System.IntPtr h, System.IntPtr p);",
    "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, System.IntPtr lp);",
    "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);",
    "  [DllImport(\"user32.dll\")] public static extern int GetWindowTextLength(System.IntPtr h);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr a, int x, int y, int cx, int cy, uint f);",
    "  [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(System.IntPtr h);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(System.IntPtr h);",
    "}",
    "\"@",
    "$script:c = New-Object System.Collections.ArrayList",
    "$cb = [FWin+EnumProc]{",
    "  param($h, $l)",
    "  $pr = [uint32]0",
    "  [FWin]::GetWindowThreadProcessId($h, [ref]$pr) | Out-Null",
    "  $p = Get-Process -Id $pr -ErrorAction SilentlyContinue",
    "  if ($p -and $p.ProcessName -eq 'DeepSeek Harness' -and [FWin]::GetWindowTextLength($h) -gt 4) { [void]$script:c.Add($h) }",
    "  return $true",
    "}",
    "[FWin]::EnumWindows($cb, [System.IntPtr]::Zero) | Out-Null",
    "if ($script:c.Count -gt 0) {",
    "  $h = $script:c[0]",
    "  [FWin]::SetWindowPos($h, [System.IntPtr]::Zero, 0, 0, 0, 0, 0x43) | Out-Null",
    "  [FWin]::BringWindowToTop($h) | Out-Null",
    "  [FWin]::SetForegroundWindow($h) | Out-Null",
    "}",
  ].join('\r\n');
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
