// End-to-end test of the turn-end desktop notification: exact body text,
// deduplication per turn, and the on/off switch.
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

function extractFn(name) {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`fn not found: ${name}`);
  let depth = 0, i = source.indexOf('{', start);
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) break; }
  }
  return source.slice(start, i + 1);
}
function extractConst(name) {
  const m = source.match(new RegExp(`const ${name} = [^;]+;`));
  if (!m) throw new Error(`const not found: ${name}`);
  return m[0];
}

const zh = {
  'speed.pill': '{tps} tok/s',
  'speed.from': '来自 {model}',
  'notify.doneTitle': 'DSH · 回合完成',
};

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ': ' + detail : ''}`);
  if (!ok) failures++;
}

// --- helpers ----------------------------------------------------------------
const helpers = new Function(`
  const zh = ${JSON.stringify(zh)};
  ${extractFn('finiteOr')}
  ${extractFn('settledSpeed')}
  ${extractFn('routeLabel')}
  ${extractFn('formatTps')}
  ${extractFn('formatTurnNotifyLine')}
  return { formatTurnNotifyLine };
`)();

const t = (key, vars) => {
  let s = zh[key] ?? key;
  for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
  return s;
};

const line = helpers.formatTurnNotifyLine({
  turn: 17,
  decodeTokens: 18300,
  decodeMs: 100000,
  route: { provider: 'kimi-coding', model: 'k3.2-flash' },
}, t);
check('body has no bolt prefix: "183 tok/s · 来自 k3.2-flash"', line === '183 tok/s · 来自 k3.2-flash', line);

// --- simulated end-to-end watcher -------------------------------------------
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const sent = [];
function FakeNotification(title, opts) {
  sent.push({ title, body: opts.body });
}
FakeNotification.permission = 'granted';
globalThis.Notification = FakeNotification;

const notifyFns = new Function(`
  ${extractConst('NOTIFY_STORAGE_KEY')}
  ${extractConst('NOTIFY_BG_ONLY_KEY')}
  const zh = ${JSON.stringify({ 'speed.pill': '{tps} tok/s', 'speed.from': '来自 {model}' })};
  ${extractFn('finiteOr')}
  ${extractFn('settledSpeed')}
  ${extractFn('routeLabel')}
  ${extractFn('formatTps')}
  ${extractFn('formatTurnNotifyLine')}
  const notifyListeners = new Set();
  ${extractFn('getNotifyEnabled')}
  ${extractFn('setNotifyEnabled')}
  ${extractFn('getNotifyBackgroundOnly')}
  ${extractFn('setNotifyBackgroundOnly')}
  ${extractFn('isWindowForeground')}
  ${extractFn('sendDesktopNotification')}
  ${extractFn('tryFallbackHtmlNotification')}
  ${extractFn('setupTurnEndNotify')}
  return { getNotifyEnabled, setNotifyEnabled, getNotifyBackgroundOnly, setNotifyBackgroundOnly, setupTurnEndNotify };
`)();

// Stub host /turn-speed/notify fetch so calls go through FakeNotification
globalThis.fetch = (url, opts) => {
  const body = JSON.parse(opts.body);
  FakeNotification(body.title, { body: body.body });
  return Promise.resolve({ json: () => Promise.resolve({ ok: true }) });
};

let foreground = true;
globalThis.document = {
  visibilityState: 'visible',
  hasFocus: () => foreground,
};

check('switch defaults to off', notifyFns.getNotifyEnabled() === false);
notifyFns.setNotifyEnabled(false);
check('switch persists off', notifyFns.getNotifyEnabled() === false);
notifyFns.setNotifyEnabled(true);

// fake sessions list store
let state = { byId: { s1: { running: true, displayTitle: '测试会话', projectionValues: { turnSpeed: { turns: [{ turn: 16, decodeTokens: 100, decodeMs: 2000 }] } } } } };
const listeners = new Set();
const sessions = {
  list: { getSnapshot: () => state, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } },
  refreshProjections: () => Promise.resolve(),
};
const push = (byId) => { state = { byId }; for (const fn of listeners) fn(); };

const effects = [];
const fakeCtx = {
  inject: (deps, fn) => fn({ sessions, effect: (f) => { const d = f(); if (d) effects.push(d); } }),
};
notifyFns.setupTurnEndNotify(fakeCtx, t);

// turn 17 finishes: projection already has the settled row
push({ s1: { running: false, displayTitle: '测试会话', projectionValues: { turnSpeed: { turns: [
  { turn: 16, decodeTokens: 100, decodeMs: 2000 },
  { turn: 17, decodeTokens: 18300, decodeMs: 100000, route: { provider: 'kimi', model: 'k3.2-flash' } },
] } } } });

check('one desktop notification fired on running -> idle', sent.length === 1, JSON.stringify(sent[0]));
check('notification title is turn-complete', sent[0]?.title === 'DSH · 回合完成');
check('notification body is speed + model', sent[0]?.body === '183 tok/s · 来自 k3.2-flash');

// repeated idle snapshots must not re-notify
push({ s1: { running: false, projectionValues: state.byId.s1.projectionValues } });
check('no duplicate on subsequent idle updates', sent.length === 1);

// switch off -> next turn completes silently
notifyFns.setNotifyEnabled(false);
push({ s1: { running: true, projectionValues: state.byId.s1.projectionValues } });
push({ s1: { running: false, projectionValues: { turnSpeed: { turns: [
  { turn: 16, decodeTokens: 100, decodeMs: 2000 },
  { turn: 17, decodeTokens: 18300, decodeMs: 100000, route: { provider: 'kimi', model: 'k3.2-flash' } },
  { turn: 18, decodeTokens: 20000, decodeMs: 100000, route: { provider: 'kimi', model: 'k3.2-flash' } },
] } } } });
check('switch off suppresses notification', sent.length === 1);

// switch back on -> next turn notifies again
notifyFns.setNotifyEnabled(true);
push({ s1: { running: true, projectionValues: state.byId.s1.projectionValues } });
push({ s1: { running: false, projectionValues: { turnSpeed: { turns: [
  { turn: 18, decodeTokens: 20000, decodeMs: 100000, route: { provider: 'kimi', model: 'k3.2-flash' } },
  { turn: 19, decodeTokens: 10800, decodeMs: 60000, route: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
] } } } });
check('switch on resumes notifications for new turns', sent.length === 2 && sent[1]?.body === '180 tok/s · 来自 deepseek-v4.1-flash', JSON.stringify(sent[1]));

// --- background-only switch: foreground suppresses, background notifies -----
function turnPair(n, tok) {
  return { turn: n, decodeTokens: tok, decodeMs: 100000, route: { provider: 'kimi', model: 'k3.2-flash' } };
}
notifyFns.setNotifyBackgroundOnly(true);

// (a) foreground=true -> suppressed
foreground = true;
push({ s1: { running: true, projectionValues: { turnSpeed: { turns: [turnPair(19, 10800)] } } } });
push({ s1: { running: false, projectionValues: { turnSpeed: { turns: [turnPair(19, 10800), turnPair(20, 19000)] } } } });
check('bg-only ON + foreground -> suppressed', sent.length === 2, `sent=${sent.length}`);

// (b) foreground=false (minimized / unfocused) -> notifies
foreground = false;
push({ s1: { running: true, projectionValues: { turnSpeed: { turns: [turnPair(19, 10800), turnPair(20, 19000)] } } } });
push({ s1: { running: false, projectionValues: { turnSpeed: { turns: [turnPair(19, 10800), turnPair(20, 19000), turnPair(21, 19000)] } } } });
check('bg-only ON + background -> notifies', sent.length === 3, `sent=${sent.length}`);

// restore so no interference
notifyFns.setNotifyBackgroundOnly(false);

for (const d of effects) d();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);