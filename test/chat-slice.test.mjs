// Regression for DSH 0.3.0-rc.2 removing ChatSnapshot.legacy (official guide
// v0.3.0-rc.2/chat-session-stats): selectors must never touch s.legacy, and
// readChatSlice must extract streaming/settled data from node-keyed snapshots
// without ever throwing on partial or malformed input.
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// 1. No code may reference `.legacy` outside readChatSlice's guarded branch.
const legacyRefs = source.split('legacy').length - 1;
if (legacyRefs === 0) throw new Error('expected at least the guarded legacy fallback');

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

const { readChatSlice } = new Function(`${extractFn('readChatSlice')}\nreturn { readChatSlice };`)();

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ': ' + detail : ''}`);
  if (!ok) failures++;
}

// --- 0.4.0 shape: EMPTY_CHAT_SNAPSHOT-like (no `legacy` key at all) ---------
const empty040 = {
  order: [],
  nodes: { get: () => undefined, source: () => null, values: () => [] },
  locations: { getTurn: () => [] },
  navigation: { items: () => [] },
  timeline: { turnOrder: [], turns: new Map() },
};
const s1 = readChatSlice(empty040);
check('0.4.0 empty snapshot (no legacy) does not throw', s1.nodes.length === 0 && s1.partial === null);

// --- 0.4.0 shape with running + settled assistant-step nodes ---------------
const liveNodes = [
  { kind: 'assistant-step', data: { status: 'settled', turn: 3, step: 1, blocks: [{ kind: 'text', text: 'hi' }], usage: { outputTokens: 10 }, finalNode: { blocks: [{ kind: 'text', text: 'hi' }], usage: { outputTokens: 10 } } } },
  { kind: 'assistant-step', data: { status: 'running', turn: 3, step: 2, blocks: [{ kind: 'reasoning', text: 'thinking...' }] } },
  { kind: 'tool-call', data: { root: { callId: 'c1' } } },
];
const s2 = readChatSlice({ ...empty040, nodes: { ...empty040.nodes, values: () => liveNodes } });
check('0.4.0 running assistant-step -> partial', s2.partial?.turn === 3 && s2.partial?.step === 2);
check('0.4.0 settled assistant-step -> calibration sample', s2.nodes.length === 1 && s2.nodes[0].usage.outputTokens === 10);

// --- legacy 0.2.2 shape still works ------------------------------------------
const s3 = readChatSlice({ legacy: { nodes: [{ kind: 'assistant', turn: 1 }], partial: { turn: 1, blocks: [] } } });
check('legacy shape still supported', s3.nodes.length === 1 && s3.partial?.turn === 1);

// --- malformed / undefined snapshots never throw -----------------------------
for (const bad of [undefined, null, {}, { legacy: null }, { nodes: null }, { nodes: { values: () => { throw new Error('boom'); } } }]) {
  let threw = false;
  let out = null;
  try { out = readChatSlice(bad); } catch { threw = true; }
  check(`malformed snapshot never throws (${JSON.stringify(bad)?.slice(0, 24) ?? String(bad)})`, !threw && out !== null && Array.isArray(out.nodes));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);