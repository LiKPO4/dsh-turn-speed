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
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The `turnSpeed` unit registered on `ctx.sessionProjections`. */
export const turnSpeedProjection = turnSpeedProjectionDefinition();

export const name = 'turn-speed';
export const inject = ['sessionProjections'];

export async function apply(ctx) {
  // Await registration: DSH 0.4+ returns a Promise<ProjectionHandle>, and a
  // client that reads before registration settles sees no `turnSpeed` value.
  await ctx.sessionProjections.register(turnSpeedProjection);
  setupWindowFocusRoute(ctx);
}

const FOCUS_ROUTE_PATH = '/turn-speed/focus';

/**
 * Expose a loopback-only POST endpoint so a clicked desktop notification can
 * bring the Electron window to the foreground. In desktop, `dsh-app://app/...`
 * requests (anything other than the shell assets) are proxied by the main
 * process to this HTTP server with the auth cookie attached, so the Client
 * reaches it with a plain same-origin `fetch` and no extra IPC surface.
 */
function setupWindowFocusRoute(ctx) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer;
    if (server == null || typeof server.register !== 'function') return undefined;
    let lastRun = 0;
    let running = false;
    const dispose = server.register({
      kind: 'exact',
      path: FOCUS_ROUTE_PATH,
      auth: 'anonymous',
      handler: (req, res) => {
        const now = Date.now();
        if (!running && now - lastRun > 800) {
          running = true;
          lastRun = now;
          bringMainWindowToFront(() => { running = false; });
        }
        try {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end('{"ok":true,"v":"1.3.9"}');
        } catch { /* response already closed */ }
      },
    });
    scope.effect(() => () => { dispose(); }, 'turn-speed: window-focus route');
  });
}

/**
 * Activate DeepSeek Harness's main window on Windows.
 *
 * Two Windows traps this handles (both reproduced on the target machine):
 *  1. `.NET Process.MainWindowHandle` returns 0 for a hidden window — when DSH is
 *     hidden to the tray, MainWindowHandle is 0 even though the window exists.
 *     So we enumerate top-level windows (`EnumWindows`) and pick the one with a
 *     non-empty title belonging to a `DeepSeek Harness` process.
 *  2. Windows' foreground lock (`ForegroundLockTimeout`, non-zero on this
 *     machine) blocks `SetForegroundWindow` from background processes. We
 *     temporarily set SPI_SETFOREGROUNDLOCKTIMEOUT (0x2001) to 0, focus, then
 *     restore the user's original timeout read via SPI_GETFOREGROUNDLOCKTIMEOUT.
 *
 * Also hides the spawned PowerShell's own console window so the console itself
 * cannot steal focus, and calls ShowWindow SW_SHOW (5) to un-hide, plus
 * SW_RESTORE (9) to un-minimize.
 */
function bringMainWindowToFront(done) {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class DshFocusWin32 {",
    "  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);",
    "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);",
    "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint procId);",
    "  [DllImport(\"user32.dll\")] public static extern int GetWindowTextLength(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);",
    "  [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern IntPtr GetConsoleWindow();",
    "  [DllImport(\"user32.dll\")] public static extern bool SystemParametersInfo(uint action, uint param, IntPtr vparam, uint winIni);",
    "}",
    "\"@",
    "$con = [DshFocusWin32]::GetConsoleWindow()",
    "if ($con -ne [IntPtr]::Zero) { [DshFocusWin32]::ShowWindow($con, 0) | Out-Null }",
    "$script:cands = New-Object System.Collections.ArrayList",
    "$cb = [DshFocusWin32+EnumProc]{",
    "  param($hWnd, $lParam)",
    "  $procId = [uint32]0",
    "  [DshFocusWin32]::GetWindowThreadProcessId($hWnd, [ref]$procId) | Out-Null",
    "  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue",
    "  if ($p -and $p.ProcessName -eq 'DeepSeek Harness' -and [DshFocusWin32]::GetWindowTextLength($hWnd) -gt 4) { [void]$script:cands.Add($hWnd) }",
    "  return $true",
    "}",
    "[DshFocusWin32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null",
    "if ($script:cands.Count -eq 0) { exit 2 }",
    "$h = $script:cands[0]",
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SystemParametersInfo(uint action, uint param, ref uint vparam, uint winIni);' -Name Spi -Namespace DshFocus",
    "$oldVal = [uint32]0",
    "$zeroVal = [uint32]0",
    "[DshFocus.Spi]::SystemParametersInfo(0x2000, 0, [ref]$oldVal, 0) | Out-Null",
    "[DshFocus.Spi]::SystemParametersInfo(0x2001, 0, [ref]$zeroVal, 0) | Out-Null",
    "# SWP_NOSIZE(1) | SWP_NOMOVE(2) | SWP_NOZORDER(4) | SWP_SHOWWINDOW(0x40) = 0x47:",
    "# Electron ignores plain ShowWindow on tray-hidden windows (WS_VISIBLE cleared),",
    "# whereas SetWindowPos with SWP_SHOWWINDOW directly sets WS_VISIBLE.",
    "[DshFocusWin32]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x0047) | Out-Null",
    "[DshFocusWin32]::BringWindowToTop($h) | Out-Null",
    "[DshFocusWin32]::SetForegroundWindow($h) | Out-Null",
    "Start-Sleep -Milliseconds 400",
    "[DshFocus.Spi]::SystemParametersInfo(0x2001, 0, [ref]$oldVal, 0) | Out-Null",
  ].join('\r\n');
  // Write to a .ps1 file and invoke with -File: passing a 40-line multi-quote
  // script through `-Command` via CreateProcess mangles quoting and skips parts
  // of the script.
  const scriptPath = join(tmpdir(), 'dsh-turn-speed-focus.ps1');
  writeFileSync(scriptPath, script, 'utf8');
  execFile(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    { timeout: 15000, windowsHide: true },
    () => done(),
  );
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
