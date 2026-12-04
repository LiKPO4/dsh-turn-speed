// Regression: the turn-tail pill must append "· from <model>" iff the turn
// recorded a route, and never print an empty or duplicate label.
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

const { routeLabel } = new Function(`${extractFn('routeLabel')}\nreturn { routeLabel };`)();

let failures = 0;
function expect(label, actual, want) {
  const ok = actual === want;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${JSON.stringify(actual)}`);
  if (!ok) failures++;
}

expect('kimi route', routeLabel({ provider: 'kimi-coding', model: 'kimi-for-coding' }), 'kimi-for-coding');
expect('qwen route', routeLabel({ provider: 'qwen', model: 'deepseek-v4.1-flash-1017' }), 'deepseek-v4.1-flash-1017');
expect('glm route', routeLabel({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }), 'glm-5.3-flash');
expect('null route', routeLabel(null), null);
expect('undefined route', routeLabel(undefined), null);
expect('empty model', routeLabel({ provider: 'x', model: '' }), null);
expect('missing model', routeLabel({ provider: 'x' }), null);
expect('model only', routeLabel({ model: 'glm-5.3' }), 'glm-5.3');

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
