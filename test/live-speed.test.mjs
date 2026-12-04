// Regression: the live estimate must never explode.
// Extracts the real helpers out of lib/client.js and exercises liveSpeed with
// the shapes seen in production: a healthy settled window, a zeroed window
// (the failure mode), a raw fold-state carrier, and no partial at all.
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

/** Pull one `function name(...) { ... }` body out by brace matching. */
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

const parts = [
  extractConst('ASSUMED_TOKENS_PER_CHAR'),
  extractConst('STREAM_WINDOW_MIN_MS'),
  extractConst('LIVE_MAX_RATIO'),
  extractConst('STREAM_WINDOW_SOLO_MS'),
  extractConst('LIVE_CEILING'),
  extractFn('finiteOr'),
  extractFn('assistantCharCount'),
  extractFn('usageOutputTokens'),
  extractFn('calibratedTokensPerChar'),
  extractFn('liveSpeed'),
];

const api = new Function(`${parts.join('\n')}\nreturn { liveSpeed };`)();
const { liveSpeed } = api;

// --- fixtures -------------------------------------------------------------
const now = 1_800_000_000_000;
// One settled step sample so the char->token ratio calibrates at ~0.34.
const nodes = [{ kind: 'assistant', turn: 11, usage: { outputTokens: 340 }, blocks: [{ kind: 'text', text: 'x'.repeat(1000) }] }];
const partialText = [{ kind: 'text', text: 'y'.repeat(40000) }];
const partial = { turn: 11, step: 32, blocks: partialText };

function show(label, value) {
  console.log(`${label.padEnd(58)} -> ${value === null ? 'null (hidden)' : value.toFixed(1) + ' tok/s'}`);
  return value;
}

let failures = 0;
function expect(label, value, check) {
  show(label, value);
  if (!check(value)) { console.log(`   FAIL: ${label}`); failures++; }
}

console.log('=== healthy settled window (production values) ===');
const healthy = { turn: 11, decodeMs: 196757, decodeTokens: 33697 };
expect('settled only (no streaming)', liveSpeed(healthy, null, nodes, null, now),
  v => v !== null && v > 160 && v < 180);
expect('healthy + 1s streaming window', liveSpeed(healthy, partial, nodes, now - 1000, now),
  v => v !== null && v < 300);
expect('healthy + 30s streaming window', liveSpeed(healthy, partial, nodes, now - 30000, now),
  v => v !== null && v < 300);

console.log('\n=== the failure mode: decode window reads as zero ===');
const zeroed = { turn: 11, decodeMs: 0, decodeTokens: 0 };
expect('zeroed + 1s window (must stay hidden)', liveSpeed(zeroed, partial, nodes, now - 1000, now), v => v === null);
expect('zeroed + 2.5s window (still hidden)', liveSpeed(zeroed, partial, nodes, now - 2500, now), v => v === null);
expect('zeroed + 5s window (capped, never 4 digits)',
  liveSpeed(zeroed, partial, nodes, now - 5000, now), v => v === null || v <= 600);
expect('zeroed + 60s window (capped)',
  liveSpeed(zeroed, partial, nodes, now - 60000, now), v => v === null || v <= 600);

console.log('\n=== malformed carriers ===');
expect('undefined window with zeroed totals', liveSpeed(zeroed, partial, nodes, undefined, now), v => v === null);
expect('NaN decodeMs', liveSpeed({ turn: 11, decodeMs: NaN, decodeTokens: 33697 }, partial, nodes, now - 5000, now),
  v => v === null || (Number.isFinite(v) && v < 1000));
expect('undefined decode fields', liveSpeed({ turn: 11 }, partial, nodes, now - 5000, now),
  v => v === null || (Number.isFinite(v) && v <= 600));
expect('partial from another turn', liveSpeed(healthy, { turn: 99, step: 1, blocks: partialText }, nodes, now - 5000, now),
  v => v !== null && v > 160 && v < 180);

console.log('\n=== realistic standalone estimate (turn just started) ===');
// ~2000 chars in 5 s at 0.34 tok/char = 680 tok / 5 s = 136 tok/s: plausible.
const smallPartial = { turn: 11, step: 1, blocks: [{ kind: 'text', text: 'z'.repeat(2000) }] };
expect('standalone 5s, 2000 chars', liveSpeed({ turn: 11, decodeMs: 0, decodeTokens: 0 }, smallPartial, nodes, now - 5000, now),
  v => v !== null && v > 100 && v < 200);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);