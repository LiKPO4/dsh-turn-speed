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
          res.end('{"ok":true}');
        } catch { /* response already closed */ }
      },
    });
    scope.effect(() => () => { dispose(); }, 'turn-speed: window-focus route');
  });
}

/**
 * Activate DeepSeek Harness's main window on Windows: restore if minimized,
 * then use AttachThreadInput + SetForegroundWindow to beat Windows' foreground
 * lock (plain window.focus() from the renderer does neither).
 */
function bringMainWindowToFront(done) {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class DshFocusWin32 {",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
    "  [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
    "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);",
    "  [DllImport(\"user32.dll\")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);",
    "  [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId();",
    "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
    "}",
    "\"@",
    "$p = Get-Process -Name 'DeepSeek Harness' | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1",
    "if ($null -eq $p) { exit 2 }",
    "$h = $p.MainWindowHandle",
    "$cur = [DshFocusWin32]::GetCurrentThreadId()",
    "$fgWin = [DshFocusWin32]::GetForegroundWindow()",
    "$fgPid = [uint32]0",
    "$fgThread = [DshFocusWin32]::GetWindowThreadProcessId($fgWin, [ref]$fgPid)",
    "$tgtPid = [uint32]0",
    "$tgtThread = [DshFocusWin32]::GetWindowThreadProcessId($h, [ref]$tgtPid)",
    "[DshFocusWin32]::AttachThreadInput($cur, $tgtThread, $true) | Out-Null",
    "if ($fgThread -ne 0 -and $fgThread -ne $cur) { [DshFocusWin32]::AttachThreadInput($cur, $fgThread, $true) | Out-Null }",
    "if ([DshFocusWin32]::IsIconic($h)) { [DshFocusWin32]::ShowWindow($h, 9) | Out-Null } else { [DshFocusWin32]::ShowWindow($h, 5) | Out-Null }",
    "[DshFocusWin32]::BringWindowToTop($h) | Out-Null",
    "[DshFocusWin32]::SetForegroundWindow($h) | Out-Null",
    "[DshFocusWin32]::AttachThreadInput($cur, $tgtThread, $false) | Out-Null",
    "if ($fgThread -ne 0 -and $fgThread -ne $cur) { [DshFocusWin32]::AttachThreadInput($cur, $fgThread, $false) | Out-Null }",
  ].join('\n');
  execFile(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout: 10000, windowsHide: true },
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
