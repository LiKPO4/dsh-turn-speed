// End-to-end test of the turn-end desktop notification trigger:
// driven by new committed `turn/end` entries in turnSpeed.turns, main sessions only.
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

const zh = { 'speed.pill': '{tps} tok/s', 'speed.from': '来自 {model}', 'notify.doneTitle': 'DSH · 回合完成' };
const t = (key, vars) => {
  let s = zh[key] ?? key;
  for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
  return s;
};

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ': ' + detail : ''}`);
  if (!ok) failures++;
}

const helpers = new Function(`
  const zh = ${JSON.stringify(zh)};
  ${extractFn('finiteOr')}${extractFn('settledSpeed')}${extractFn('routeLabel')}${extractFn('formatTps')}${extractFn('formatTurnNotifyLine')}
  return { formatTurnNotifyLine };
`)();
const line = helpers.formatTurnNotifyLine({ decodeTokens: 18300, decodeMs: 100000, route: { provider: 'k', model: 'k3.2-flash' } }, t);
check('body format clean (no bolt, no mojibake)', line === '183 tok/s · 来自 k3.2-flash', line);

// Mock browser env
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.document = { visibilityState: 'visible', hasFocus: () => foreground };
let foreground = false;

const sent = [];
globalThis.fetch = (url, opts) => {
  const b = JSON.parse(opts.body);
  sent.push({ url, title: b.title, body: b.body });
  return Promise.resolve({ json: () => Promise.resolve({ ok: true }) });
};

const fns = new Function(`
  ${extractConst('NOTIFY_STORAGE_KEY')}${extractConst('NOTIFY_BG_ONLY_KEY')}
  const zh = ${JSON.stringify(zh)};
  ${extractFn('finiteOr')}${extractFn('settledSpeed')}${extractFn('routeLabel')}${extractFn('formatTps')}${extractFn('formatTurnNotifyLine')}
  const notifyListeners = new Set();
  ${extractFn('getNotifyEnabled')}${extractFn('setNotifyEnabled')}${extractFn('getNotifyBackgroundOnly')}${extractFn('setNotifyBackgroundOnly')}${extractFn('isWindowForeground')}
  ${extractFn('sendDesktopNotification')}${extractFn('tryFallbackHtmlNotification')}${extractFn('setupTurnEndNotify')}
  return { getNotifyEnabled, setNotifyEnabled, getNotifyBackgroundOnly, setNotifyBackgroundOnly, setupTurnEndNotify };
`)();

let byId = {
  sMain: { running: true, projectionValues: { turnSpeed: { turns: [{ turn: 1, decodeTokens: 1000, decodeMs: 10000 }] } } },
};
const listeners = new Set();
const sessions = { list: { getSnapshot: () => ({ byId }), subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } }, refreshProjections: () => Promise.resolve() };
const push = (nextById) => { byId = nextById; for (const fn of listeners) fn(); };
const turnRow = (running, turns) => ({ running, projectionValues: { turnSpeed: { turns } } });
const entry = (turn, tok) => ({ turn, decodeTokens: tok, decodeMs: 100000, route: { provider: 'k', model: 'm' + turn } });

// mount plugin watcher (turn 1 already settled, main session currently running turn 2)
fns.setNotifyEnabled(true);
fns.setupTurnEndNotify({ inject: (_d, fn) => fn({ sessions, effect: (f) => f() }) }, t);

// 1. running flips false mid-turn (e.g. waiting for approval) WITHOUT turn/end -> NO notification
push({ sMain: turnRow(false, [entry(1, 1000)]) });
check('running dip during approval (no turn/end) does NOT notify', sent.length === 0, `sent=${sent.length}`);
push({ sMain: turnRow(true, [entry(1, 1000)]) });
check('resume from approval still does NOT notify', sent.length === 0);

// 2. Subagent finishes a turn while main session is still running -> NO notification
push({
  sMain: turnRow(true, [entry(1, 1000)]),
  sChild: { ...turnRow(false, [entry(1, 5000)]), origin: 'subagent', parentId: 'sMain' },
});
push({
  sMain: turnRow(true, [entry(1, 1000)]),
  sChild: { ...turnRow(false, [entry(1, 5000), entry(2, 8000)]), origin: 'subagent', parentId: 'sMain' },
});
check('subagent turn completions NEVER trigger notification', sent.length === 0, `sent=${sent.length}`);

// 3. Main session turn 2 commits turn/end (appended to turns) -> EXACTLY 1 notification with turn 2's speed
push({
  sMain: turnRow(false, [entry(1, 1000), entry(2, 19000)]),
  sChild: { ...turnRow(false, [entry(1, 5000), entry(2, 8000)]), origin: 'subagent', parentId: 'sMain' },
});
check('committed turn/end on main session fires exactly one toast', sent.length === 1 && sent[0].body === '190 tok/s · 来自 m2', JSON.stringify(sent[0]));

// 4. Repeated state updates on idle do not re-notify
push({ sMain: turnRow(false, [entry(1, 1000), entry(2, 19000)]) });
check('idle repeats do not duplicate toast', sent.length === 1);

// 5. Switch OFF during turn 3 -> completes silently; turning switch back ON never replays turn 3
fns.setNotifyEnabled(false);
push({ sMain: turnRow(true, [entry(1, 1000), entry(2, 19000)]) });
push({ sMain: turnRow(false, [entry(1, 1000), entry(2, 19000), entry(3, 22000)]) });
fns.setNotifyEnabled(true);
push({ sMain: turnRow(false, [entry(1, 1000), entry(2, 19000), entry(3, 22000)]) });
check('turns finished while muted are never replayed when unmuted', sent.length === 1, `sent=${sent.length}`);

// 6. background-only switch: foreground mutes turn/end, background lets turn 4 through
fns.setNotifyBackgroundOnly(true);
foreground = true;
push({ sMain: turnRow(true, [entry(1, 1000), entry(2, 19000), entry(3, 22000)]) });
push({ sMain: turnRow(false, [entry(1, 1000), entry(2, 19000), entry(3, 22000), entry(4, 25000)]) });
check('foreground mute suppresses turn/end alert', sent.length === 1, `sent=${sent.length}`);
foreground = false;
push({ sMain: turnRow(true, [entry(1, 1000), entry(2, 19000), entry(3, 22000), entry(4, 25000)]) });
push({ sMain: turnRow(false, [entry(1, 1000), entry(2, 19000), entry(3, 22000), entry(4, 25000), entry(5, 19000)]) });
check('background turn/end fires again', sent.length === 2 && sent[1].body === '190 tok/s · 来自 m5', JSON.stringify(sent[1]));

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);