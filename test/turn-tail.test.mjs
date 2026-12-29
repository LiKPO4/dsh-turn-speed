/**
 * Regression test for the browser half's turn lookup.
 *
 * The owner of `conversation.chat.turnTail` passes a `TurnLocation` object as
 * its `turn` prop (the index lives in `.turn`), while the `turnSpeed` wire view
 * is keyed by plain numeric indices. Comparing the two with `===` silently
 * blanks the settled pill, so this test renders both slot components through a
 * stub module loader and asserts the shapes observed on a live Host.
 *
 * Run: node test/turn-tail.test.mjs
 */
const loaded = [];
globalThis.window = {
  __ModuleLoader__: { load: (entry) => loaded.push(entry) },
  localStorage: { setItem() {} },
};
globalThis.Image = class {};

await import(new URL('../lib/client.js', import.meta.url));

const entry = loaded.find((candidate) => candidate.id === 'dsh-turn-speed');
if (entry === undefined) throw new Error('the module did not register its factory');

const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
const React = {
  createElement,
  useRef: (initial) => ({ current: initial ?? null }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  memo: (component) => component,
};

const registrations = [];
const ctx = {
  effect: (factory) => factory(),
  locale: { register: (ns, dict) => registrations.push(['locale', ns, Object.keys(dict).length]) },
  slots: {
    inject: (name, callback) => callback(),
    register: (options, component) => {
      registrations.push(['slot', options.name, options.id, options.order, component]);
      return () => {};
    },
  },
};

const mod = entry.factory((name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require(${name})`);
});
if (!Array.isArray(mod.inject)) throw new Error('the module did not publish its inject list');
if (mod.inject.join(',') !== 'slots,locale') throw new Error(`unexpected inject list: ${mod.inject.join(',')}`);
mod.apply(ctx);

const slots = new Map(registrations.filter((row) => row[0] === 'slot').map((row) => [row[1], row[4]]));
for (const name of ['conversation.chat.turnTail', 'conversation.composer.dock']) {
  if (!slots.has(name)) throw new Error(`no entry registered into ${name}`);
}

const t = (key, params) => {
  const dict = { 'speed.pill': '{tps} tok/s', 'speed.detail': '输出 {tokens} tok · 解码 {seconds} 秒' };
  return String(dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
};

// Shapes taken from a live session: turn 2 settled at 158 tok / 862 ms, turn 3
// still open at 29127 tok / 144123 ms.
const projection = {
  turns: [{ turn: 2, decodeMs: 862, decodeTokens: 158 }],
  open: { turn: 3, decodeMs: 144123, decodeTokens: 29127 },
};
const chat = { legacy: { nodes: [], partial: null } };
const useChat = (selector) => selector(chat);
const useProjection = (key) => (key === 'turnSpeed' ? projection : undefined);

let failures = 0;
const check = (label, actual, expected) => {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
};

const tail = slots.get('conversation.chat.turnTail');

const settled = tail({ turn: { turn: 2, status: 'closed', steps: [] }, t, useChat, useProjection });
check('settled turn (TurnLocation object) renders', settled !== null, true);
check('settled turn pill text', settled?.children?.[1], '183 tok/s');
check('settled turn pill attribute', settled?.props?.['data-turn-speed'], 2);

const numeric = tail({ turn: 2, t, useChat, useProjection });
check('bare numeric turn index still resolves', numeric?.children?.[1], '183 tok/s');

check('turn without decode data stays silent', tail({ turn: { turn: 1 }, t, useChat, useProjection }), null);
check('unknown turn stays silent', tail({ turn: { turn: 9 }, t, useChat, useProjection }), null);

const dock = slots.get('conversation.composer.dock')({ t, useChat, useProjection });
check('dock pill renders between steps', dock !== null, true);
check('dock pill text', dock?.children?.[1], '202 tok/s');

// --- keep-last-speed switch (dock pill after a turn finishes) ----------------
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.get(k) ?? null; },
  setItem(k, v) { this._m.set(k, String(v)); },
};
const dockSlot = slots.get('conversation.composer.dock');
const closedProjection = { turns: [{ turn: 2, decodeMs: 862, decodeTokens: 158 }], open: null };
const idleProjection = (key) => (key === 'turnSpeed' ? closedProjection : undefined);

// default (no key in storage) -> enabled -> shows last turn's exact speed (158/862*1000 = 183)
const keepOn = dockSlot({ t, useChat, useProjection: idleProjection });
check('keep-last default ON: dock keeps showing last turn speed', keepOn?.children?.[1], '183 tok/s');
check('keep-last default ON: marks showing-last', keepOn?.props?.['data-showing-last'], 'true');

// switched off -> returns null when idle
globalThis.localStorage.setItem('dsh-turn-speed:keep-last-speed', '0');
check('keep-last OFF: dock stays silent after turn ends', dockSlot({ t, useChat, useProjection: idleProjection }), null);

// switched on but no settled turn yet -> still null (no invented numbers)
globalThis.localStorage.setItem('dsh-turn-speed:keep-last-speed', '1');
const emptyProj = () => ({ turns: [], open: null });
check('keep-last ON but no settled data yet -> null', dockSlot({ t, useChat, useProjection: emptyProj }), null);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
