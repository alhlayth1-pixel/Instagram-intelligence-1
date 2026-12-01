import './setup.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.mjs';
import { createOAuth } from '../src/oauth.mjs';
import { createMcp } from '../src/mcp.mjs';
import { handleAssist } from '../src/browser/assist.mjs';
import * as bm from '../src/browser/manager.mjs';

let server, base, cookie;
before(async () => {
  const app = createApp({ oauth: createOAuth({}), mcp: createMcp({ tools: [] }), assist: handleAssist, query: async () => ({ rows: [] }) });
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await bm.close(); });

test('assist requires the passphrase, then serves viewer, state and a JPEG screenshot', async () => {
  assert.equal((await fetch(base + '/assist/shot')).status, 401);
  const bad = await fetch(base + '/assist/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'passphrase=wrong', redirect: 'manual' });
  assert.equal(bad.status, 401);
  const ok = await fetch(base + '/assist/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'passphrase=' + encodeURIComponent('correct horse battery staple'), redirect: 'manual' });
  assert.equal(ok.status, 302); cookie = ok.headers.get('set-cookie').split(';')[0];
  const page = await (await fetch(base + '/assist', { headers: { cookie } })).text();
  assert.ok(page.includes('Live browser') && page.includes('assist/state') && page.includes('Refresh'));
  const state = await (await fetch(base + '/assist/state', { headers: { cookie } })).json();
  assert.ok(state.url !== undefined && state.state, JSON.stringify(state));
  const shot = await fetch(base + '/assist/shot', { headers: { cookie } });
  assert.equal(shot.status, 200); assert.equal(shot.headers.get('content-type'), 'image/jpeg');
  assert.ok((await shot.arrayBuffer()).byteLength > 500);
  const act = await fetch(base + '/assist/act', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'click', x: 5, y: 5 }) });
  assert.equal(act.status, 403); // CSRF header required
  const head = await fetch(base + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
});
