// Verify Host native notification routes: registration, focus helper compile,
// and POST /turn-speed/notify returning ok.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mod = await import('../index.js');

const routes = [];
const fakeScope = {
  webServer: {
    register: (r) => { routes.push(r); return () => {}; },
  },
  effect: (fn) => fn(),
};
const fakeCtx = {
  sessionProjections: { register: async () => ({}) },
  inject: (_deps, fn) => fn(fakeScope),
};

// Ensure local host helper compiles (same as apply())
mod.apply(fakeCtx);
await new Promise((r) => setTimeout(r, 100));

if (routes.length !== 2) {
  console.log('FAIL: expected 2 routes, got', routes.length);
  process.exit(1);
}
const paths = routes.map((r) => r.path).sort();
console.log('PASS routes registered:', paths.join(', '));

// Check native focus helper exe compiled and protocol points to it
const exePath = path.join(process.env.LOCALAPPDATA, 'dsh-turn-speed', 'DshTurnSpeedFocus.exe');
if (!fs.existsSync(exePath)) {
  console.log('FAIL: focus helper exe was not compiled at', exePath);
  process.exit(1);
}
console.log('PASS native focus exe ready:', fs.statSync(exePath).size, 'bytes');

// Invoke notify handler with mock POST body
const notifyRoute = routes.find((r) => r.path === '/turn-speed/notify');
const { EventEmitter } = await import('node:events');
const req = new EventEmitter();
const result = await new Promise((resolve) => {
  const res = { writeHead: () => {}, end: (b) => resolve(JSON.parse(b)) };
  notifyRoute.handler(req, res);
  req.emit('data', Buffer.from(JSON.stringify({ title: 'DSH · 回合完成', body: '测试 123 tok/s · 来自 k3.2-flash' })));
  req.emit('end');
});
if (!result.ok) {
  console.log('FAIL native toast send:', result);
  process.exit(1);
}
console.log('PASS native toast route dispatched ok');

console.log('\nALL CHECKS PASSED');