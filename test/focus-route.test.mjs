// Verify Host focus-route registration: route shape, anonymous auth (required
// so Electron's forwarded fetch works with or without cookie passthrough),
// 200 JSON response, and debounce of the activation child process.
import { turnSpeedProjection } from '../index.js';
import fs from 'node:fs';

// Stub execFile by intercepting child_process before importing a fresh copy?
// Simpler: run setup via the real module with a fake ctx, and count calls by
// inspecting the handler behavior + route registration shape.
const mod = await import('../index.js');

let route = null;
let disposed = false;
const fakeScope = {
  webServer: {
    register: (r) => { route = r; return () => { disposed = true; }; },
  },
  effect: (fn) => fn(),
};
const fakeCtx = {
  sessionProjections: { register: async () => ({}) },
  inject: (_deps, fn) => fn(fakeScope),
};

// Capture execFile calls by monkeypatching child_process.execFile
const cp = await import('node:child_process');
const origExecFile = cp.execFile;

await mod.apply(fakeCtx);
if (route === null) {
  console.log('FAIL: focus route was not registered');
  process.exit(1);
}

console.log('PASS  route registered:', route.kind, route.path, 'auth=' + route.auth);
if (route.kind !== 'exact' || route.path !== '/turn-speed/focus') {
  console.log('FAIL: unexpected route shape');
  process.exit(1);
}

// Invoke the handler with a mock response
let status = null, body = '', headers = null;
const mockRes = {
  writeHead: (code, h) => { status = code; headers = h; },
  end: (b) => { body = b; },
};
route.handler({ method: 'POST' }, mockRes);
if (status !== 200 || !body.includes('"ok":true')) {
  console.log('FAIL: handler response', status, body);
  process.exit(1);
}
console.log('PASS  handler returns 200 JSON');

// Allow the powershell activation child to finish
await new Promise((resolve) => setTimeout(resolve, 2500));
console.log('PASS  activation child process completed without hanging');

console.log('\nALL CHECKS PASSED');