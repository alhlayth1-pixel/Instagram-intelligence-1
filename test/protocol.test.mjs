import './setup.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { createOAuth } from '../src/oauth.mjs';
import { createMcp } from '../src/mcp.mjs';

// in-memory store with the same interface as pgStore
const mem = { clients: new Map(), codes: new Map(), refresh: new Map() };
const store = {
  putClient: async (c) => mem.clients.set(c.client_id, c), getClient: async (id) => mem.clients.get(id) || null,
  putCode: async (c) => mem.codes.set(c.code_hash, { ...c, used: false }), takeCode: async (h) => { const c = mem.codes.get(h); if (!c || c.used) return null; c.used = true; return c; },
  putRefresh: async (t) => mem.refresh.set(t.token_hash, { ...t, used: false, revoked: false }),
  takeRefresh: async (h) => { const r = mem.refresh.get(h); if (!r) return null; if (r.used || r.revoked) return { ...r, reused: true }; r.used = true; return { ...r, reused: false }; },
  revokeFamily: async (f) => { for (const r of mem.refresh.values()) if (r.family === f) r.revoked = true; },
};
const tools = [{ name: 'echo', title: 'Echo', description: 'echo', inputSchema: { type: 'object', properties: { msg: { type: 'string' }, n: { type: 'integer', minimum: 1, maximum: 5 } }, required: ['msg'], additionalProperties: false }, annotations: { readOnlyHint: true }, handler: async (a) => ({ text: `echo ${a.msg}`, data: { msg: a.msg } }) },
  { name: 'boom', title: 'Boom', description: 'fails', inputSchema: { type: 'object', properties: {} }, handler: async () => { throw new Error('kaput'); } }];

let server, base;
before(async () => {
  const app = createApp({ oauth: createOAuth(store), mcp: createMcp({ tools }), query: async () => ({ rows: [{ now: 'x' }] }) });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const b64u = (b) => Buffer.from(b).toString('base64url');
const req = (path, { method = 'GET', headers = {}, body } = {}) => fetch(base + path, { method, headers, body, redirect: 'manual' });
const rpc = (msg, token, extra = {}) => req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...extra }, body: JSON.stringify(msg) });

const verifier = b64u(crypto.randomBytes(48));
const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
let clientId, accessToken, refreshToken;

test('discovery documents', async () => {
  const prm = await (await req('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, 'https://ii.example.test/mcp'); assert.deepEqual(prm.authorization_servers, ['https://ii.example.test']);
  const as = await (await req('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']); assert.ok(as.registration_endpoint.endsWith('/register'));
});
test('unauthenticated /mcp => 401 with resource_metadata challenge', async () => {
  const r = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate'), /resource_metadata="https:\/\/ii\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
});
test('dynamic client registration validates redirect URIs', async () => {
  const bad = await req('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) });
  assert.equal(bad.status, 400);
  const ok = await req('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude' }) });
  assert.equal(ok.status, 201); clientId = (await ok.json()).client_id; assert.ok(clientId);
});
const authQuery = (over = {}) => new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st123', resource: 'https://ii.example.test/mcp', ...over }).toString();
test('authorize: consent page, unregistered redirect refused, wrong passphrase refused', async () => {
  assert.equal((await req('/authorize?' + authQuery())).status, 200);
  assert.equal((await req('/authorize?' + authQuery({ redirect_uri: 'https://evil.example/cb' }))).status, 400);
  const wrong = await req('/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: authQuery() + '&passphrase=nope&decision=approve' });
  assert.equal(wrong.status, 401);
});
test('authorize without PKCE is rejected via redirect error', async () => {
  const r = await req('/authorize?' + authQuery({ code_challenge: '' }));
  assert.equal(r.status, 302); assert.match(r.headers.get('location'), /error=invalid_request/);
});
let code;
test('authorize with the right passphrase returns a code + state + iss', async () => {
  const r = await req('/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: authQuery() + '&passphrase=' + encodeURIComponent('correct horse battery staple') + '&decision=approve' });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, REDIRECT); assert.equal(loc.searchParams.get('state'), 'st123'); assert.equal(loc.searchParams.get('iss'), 'https://ii.example.test');
  code = loc.searchParams.get('code'); assert.ok(code);
});
const tokenReq = (params) => req('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
test('token: wrong PKCE verifier fails, correct succeeds once, code cannot be reused', async () => {
  const wrong = await tokenReq({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: b64u(crypto.randomBytes(48)) });
  assert.equal(wrong.status, 400); // the code was consumed by the failed attempt (single use)
  // get a fresh code
  const r = await req('/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: authQuery() + '&passphrase=' + encodeURIComponent('correct horse battery staple') + '&decision=approve' });
  code = new URL(r.headers.get('location')).searchParams.get('code');
  const good = await tokenReq({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier });
  assert.equal(good.status, 200);
  const t = await good.json(); accessToken = t.access_token; refreshToken = t.refresh_token;
  assert.equal(t.token_type, 'Bearer'); assert.ok(accessToken && refreshToken && t.expires_in === 3600);
  assert.equal((await tokenReq({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier })).status, 400);
});
test('MCP legacy handshake (2025-11-25): initialize, initialized, tools/list, tools/call, validation, errors', async () => {
  const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude', version: '1' } } }, accessToken)).json();
  assert.equal(init.result.protocolVersion, '2025-11-25'); assert.ok(init.result.capabilities.tools); assert.equal(init.result.serverInfo.name, 'instagram-intelligence');
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, accessToken)).status, 202);
  const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, accessToken, { 'MCP-Protocol-Version': '2025-11-25' })).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ['echo', 'boom']); assert.equal(list.result.tools[0].handler, undefined);
  const call = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { msg: 'hi' } } }, accessToken, { 'MCP-Protocol-Version': '2025-11-25' })).json();
  assert.equal(call.result.content[0].text, 'echo hi'); assert.deepEqual(call.result.structuredContent, { msg: 'hi' });
  const inv = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { n: 9 } } }, accessToken)).json();
  assert.equal(inv.result.isError, true); assert.match(inv.result.content[0].text, /msg is required.*n must be <= 5|n must be <= 5.*msg is required/);
  const boom = await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'boom', arguments: {} } }, accessToken)).json();
  assert.equal(boom.result.isError, true); assert.match(boom.result.content[0].text, /kaput/);
  const unk = await (await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } }, accessToken)).json();
  assert.equal(unk.error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, accessToken)).status, 200);
  assert.equal((await req('/mcp', { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } })).status, 405);
});
test('MCP modern stateless era (2026-07-28): discover, list, call, header validation', async () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  const H = (m, extra = {}) => ({ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': m, ...extra });
  const d = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }, accessToken, H('server/discover'))).json();
  assert.equal(d.result.resultType, 'complete'); assert.ok(d.result.supportedVersions.includes('2026-07-28')); assert.ok(d.result.capabilities.tools);
  const l = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta } }, accessToken, H('tools/list'))).json();
  assert.equal(l.result.resultType, 'complete'); assert.equal(l.result.tools.length, 2);
  const c = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { _meta: meta, name: 'echo', arguments: { msg: 'yo' } } }, accessToken, H('tools/call', { 'Mcp-Name': 'echo' }))).json();
  assert.equal(c.result.resultType, 'complete'); assert.equal(c.result.content[0].text, 'echo yo');
  const mm = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: meta } }, accessToken, H('tools/call'));
  assert.equal(mm.status, 400); assert.equal((await mm.json()).error.code, -32020);
  const nm = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { _meta: meta, name: 'echo', arguments: { msg: 'x' } } }, accessToken, H('tools/call', { 'Mcp-Name': 'other' }));
  assert.equal(nm.status, 400);
  const old = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }, accessToken, { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' });
  assert.equal(old.status, 400); assert.equal((await old.json()).error.code, -32022);
});
test('refresh token rotates; replaying the old one revokes the session', async () => {
  const r1 = await tokenReq({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
  assert.equal(r1.status, 200); const t1 = await r1.json(); assert.notEqual(t1.refresh_token, refreshToken);
  assert.equal((await tokenReq({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken })).status, 400);
  assert.equal((await tokenReq({ grant_type: 'refresh_token', client_id: clientId, refresh_token: t1.refresh_token })).status, 400); // family revoked
});
test('static owner token, forged/expired tokens, origin check', async () => {
  const s = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'static-owner-token-for-tests-0123456789');
  assert.equal(s.status, 200);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, accessToken.slice(0, -2) + 'xx')).status, 401);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, accessToken, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, accessToken, { Origin: 'https://claude.ai' })).status, 200);
  const batch = await (await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]) })).json();
  assert.equal(batch.length, 2);
});
test('healthz is shallow and unauthenticated; deep needs a token', async () => {
  assert.equal((await req('/healthz')).status, 200);
  assert.equal((await req('/healthz?deep=1')).status, 401);
  assert.equal((await req('/healthz?deep=1', { headers: { Authorization: 'Bearer static-owner-token-for-tests-0123456789' } })).status, 200);
});
