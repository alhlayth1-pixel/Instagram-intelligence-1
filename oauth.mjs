// Minimal single-owner OAuth 2.1 authorization server for the remote MCP endpoint.
// Implements what Claude's custom-connector client requires: RFC 9728 protected-resource metadata,
// RFC 8414 server metadata, RFC 7591 dynamic client registration, authorization-code + PKCE (S256 only),
// rotating refresh tokens, and a 401 + WWW-Authenticate challenge. The "login" is the owner passphrase.
import crypto from 'node:crypto';
import { cfg } from './config.mjs';
import { q } from './db.mjs';
import { info, warn } from './log.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
export function safeEq(a, b) {
  const A = crypto.createHash('sha256').update(String(a)).digest();
  const B = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(A, B);
}
const hmac = (s) => b64u(crypto.createHmac('sha256', cfg.appSecret).update(s).digest());
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 300;
const SCOPES = 'mcp offline_access';

export const resourceUrl = () => cfg.publicUrl + '/mcp';
export const metadataUrl = () => cfg.publicUrl + '/.well-known/oauth-protected-resource/mcp';

export function signAccessToken(clientId, now = Date.now()) {
  const payload = b64u(JSON.stringify({ sub: 'owner', cid: clientId, aud: resourceUrl(), iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + ACCESS_TTL_S, scope: SCOPES, jti: rand(8) }));
  return `v1.${payload}.${hmac('v1.' + payload)}`;
}
export function verifyAccessToken(tok, now = Date.now()) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  if (!safeEq(hmac(`v1.${parts[1]}`), parts[2])) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (p.aud !== resourceUrl() || p.exp * 1000 < now) return null;
    return p;
  } catch { return null; }
}

/** Authorization: Bearer <OAuth access token | static owner token>. */
export function verifyBearer(headerValue) {
  const m = /^Bearer\s+(\S+)$/i.exec(headerValue || '');
  if (!m) return { ok: false, reason: 'missing' };
  if (cfg.staticToken && safeEq(m[1], cfg.staticToken)) return { ok: true, kind: 'static' };
  const p = verifyAccessToken(m[1]);
  return p ? { ok: true, kind: 'oauth', client: p.cid } : { ok: false, reason: 'invalid_token' };
}
export function challengeHeader(reason) {
  const err = reason === 'invalid_token' ? ', error="invalid_token"' : '';
  return `Bearer resource_metadata="${metadataUrl()}", scope="mcp"${err}`;
}

export const pgStore = {
  putClient: (c) => q('insert into oauth_clients (client_id, client_name, redirect_uris) values ($1,$2,$3)', [c.client_id, c.client_name, c.redirect_uris]),
  getClient: async (id) => (await q('select * from oauth_clients where client_id = $1', [id])).rows[0] || null,
  putCode: (c) => q('insert into oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at) values ($1,$2,$3,$4,$5, now() + ($6 || \' seconds\')::interval)', [c.code_hash, c.client_id, c.redirect_uri, c.code_challenge, c.scope, String(CODE_TTL_S)]),
  takeCode: async (h) => (await q('update oauth_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning *', [h])).rows[0] || null,
  putRefresh: (t) => q('insert into oauth_refresh (token_hash, family, client_id, scope, expires_at) values ($1,$2,$3,$4, now() + ($5 || \' seconds\')::interval)', [t.token_hash, t.family, t.client_id, t.scope, String(REFRESH_TTL_S)]),
  takeRefresh: async (h) => {
    const r = (await q('update oauth_refresh set used_at = now() where token_hash = $1 and used_at is null and revoked_at is null and expires_at > now() returning *', [h])).rows[0];
    if (r) return { ...r, reused: false };
    const e = (await q('select * from oauth_refresh where token_hash = $1', [h])).rows[0];
    return e ? { ...e, reused: true } : null;
  },
  revokeFamily: (f) => q('update oauth_refresh set revoked_at = now() where family = $1 and revoked_at is null', [f]),
  cleanup: () => Promise.all([q("delete from oauth_codes where expires_at < now() - interval '1 day'"), q("delete from oauth_refresh where expires_at < now() - interval '1 day'")]),
};

// ---- tiny in-memory rate limiter -------------------------------------------------------------
const hits = new Map();
export function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return arr.length > max;
}

const isLoopback = (h) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(h);
export function validRedirectUri(u) {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    return x.protocol === 'https:' || (x.protocol === 'http:' && isLoopback(x.hostname));
  } catch { return false; }
}
const sameResource = (r) => !r || String(r).replace(/\/+$/, '') === resourceUrl();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createOAuth(store = pgStore) {
  const json = (res, status, obj, extra = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', ...extra });
    res.end(JSON.stringify(obj));
  };
  const oauthErr = (res, error, description, status = 400) => json(res, status, { error, error_description: description });

  const protectedResource = () => ({ resource: resourceUrl(), authorization_servers: [cfg.publicUrl], scopes_supported: SCOPES.split(' '), bearer_methods_supported: ['header'], resource_name: 'Instagram Intelligence' });
  const serverMetadata = () => ({
    issuer: cfg.publicUrl, authorization_endpoint: cfg.publicUrl + '/authorize', token_endpoint: cfg.publicUrl + '/token', registration_endpoint: cfg.publicUrl + '/register',
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'], scopes_supported: SCOPES.split(' '), authorization_response_iss_parameter_supported: true,
  });

  async function validateAuthRequest(p) {
    if (!p.client_id) return { error: 'Missing client_id' };
    const client = await store.getClient(p.client_id);
    if (!client) return { error: 'Unknown client_id' };
    if (!p.redirect_uri || !client.redirect_uris.includes(p.redirect_uri)) return { error: 'redirect_uri is not registered for this client' };
    // From here on errors may be returned to the (verified) redirect_uri.
    if (p.response_type !== 'code') return { client, redirectError: 'unsupported_response_type' };
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return { client, redirectError: 'invalid_request', redirectDesc: 'PKCE with S256 is required' };
    if (!sameResource(p.resource)) return { client, redirectError: 'invalid_target', redirectDesc: 'Unknown resource' };
    return { client };
  }
  const redirectWith = (res, uri, params) => {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
    res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
    res.end();
  };

  function consentPage(p, client, message = '') {
    const host = new URL(p.redirect_uri).host;
    const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k] ?? '')}">`).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Instagram Intelligence</title>
<style>:root{color-scheme:light dark;--bg:#f6f7f6;--card:#fff;--fg:#17211b;--mut:#5b665f;--acc:#1f4e3d;--bd:#d9ded9}@media(prefers-color-scheme:dark){:root{--bg:#101512;--card:#18201b;--fg:#e8efe9;--mut:#9aa89f;--acc:#6fcf9f;--bd:#2c3a31}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}main{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:28px;max-width:420px;width:calc(100% - 32px)}
h1{font-size:20px;margin:0 0 6px}p{color:var(--mut);margin:6px 0}code{background:var(--bg);padding:1px 6px;border-radius:6px}input[type=password]{width:100%;box-sizing:border-box;padding:11px;border:1px solid var(--bd);border-radius:8px;background:var(--bg);color:var(--fg);margin:12px 0}
button{padding:10px 16px;border-radius:8px;border:1px solid var(--bd);background:var(--card);color:var(--fg);font-size:15px;cursor:pointer}button.go{background:var(--acc);color:#fff;border-color:var(--acc)}@media(prefers-color-scheme:dark){button.go{color:#0b1510}}.err{color:#c0392b}</style></head>
<body><main><h1>Authorize Instagram Intelligence</h1><p><strong>${esc(client.client_name || 'An MCP client')}</strong> wants to use your lead database and browser tools. It will be sent back to <code>${esc(host)}</code>.</p>
${message ? `<p class="err">${esc(message)}</p>` : ''}<form method="post" action="/authorize">${hidden}<label>Owner passphrase<input type="password" name="passphrase" autocomplete="current-password" autofocus required></label>
<button class="go" type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny" formnovalidate>Deny</button></form></main></body></html>`;
  }

  async function issueTokens(clientId, family) {
    const refresh = rand(32);
    await store.putRefresh({ token_hash: sha256hex(refresh), family, client_id: clientId, scope: SCOPES });
    return { access_token: signAccessToken(clientId), token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPES };
  }

  /** @returns {Promise<boolean>} true if the request was an OAuth route and has been answered */
  async function handle(req, res, url, bodyText, ip) {
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) { json(res, 200, protectedResource(), { 'Cache-Control': 'public, max-age=300' }); return true; }
    if (method === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration' || path === '/.well-known/oauth-authorization-server/mcp')) { json(res, 200, serverMetadata(), { 'Cache-Control': 'public, max-age=300' }); return true; }

    if (path === '/register' && method === 'POST') {
      if (rateLimited('reg:' + ip, 20, 3600e3)) { oauthErr(res, 'too_many_requests', 'Slow down', 429); return true; }
      let b; try { b = JSON.parse(bodyText || '{}'); } catch { oauthErr(res, 'invalid_client_metadata', 'Body must be JSON'); return true; }
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      if (!uris.length || uris.length > 10 || !uris.every(validRedirectUri)) { oauthErr(res, 'invalid_redirect_uri', 'redirect_uris must be 1-10 https (or loopback http) URLs'); return true; }
      const client = { client_id: 'ii_' + rand(18), client_name: String(b.client_name || 'MCP client').slice(0, 100), redirect_uris: uris };
      await store.putClient(client);
      info('oauth_client_registered', { client_name: client.client_name, redirects: uris.map((u) => new URL(u).host) });
      json(res, 201, { client_id: client.client_id, client_name: client.client_name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', client_id_issued_at: Math.floor(Date.now() / 1000) });
      return true;
    }

    if (path === '/authorize' && method === 'GET') {
      const p = Object.fromEntries(url.searchParams);
      const v = await validateAuthRequest(p);
      if (v.error) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Authorization error: ' + v.error); return true; }
      if (v.redirectError) { redirectWith(res, p.redirect_uri, { error: v.redirectError, error_description: v.redirectDesc, state: p.state, iss: cfg.publicUrl }); return true; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http:; frame-ancestors 'none'" });
      res.end(consentPage(p, v.client));
      return true;
    }

    if (path === '/authorize' && method === 'POST') {
      const p = Object.fromEntries(new URLSearchParams(bodyText || ''));
      const v = await validateAuthRequest(p);
      if (v.error) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Authorization error: ' + v.error); return true; }
      if (v.redirectError) { redirectWith(res, p.redirect_uri, { error: v.redirectError, error_description: v.redirectDesc, state: p.state, iss: cfg.publicUrl }); return true; }
      if (p.decision === 'deny') { redirectWith(res, p.redirect_uri, { error: 'access_denied', state: p.state, iss: cfg.publicUrl }); return true; }
      if (rateLimited('authfail:' + ip, 8, 600e3)) { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too many attempts. Try again in a few minutes.'); return true; }
      if (!cfg.ownerPassphrase || !safeEq(p.passphrase || '', cfg.ownerPassphrase)) {
        warn('oauth_bad_passphrase', { ip });
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        res.end(consentPage(p, v.client, 'Incorrect passphrase.'));
        return true;
      }
      hits.delete('authfail:' + ip);
      const code = rand(32);
      await store.putCode({ code_hash: sha256hex(code), client_id: p.client_id, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge, scope: SCOPES });
      info('oauth_code_issued', { client: v.client.client_name });
      redirectWith(res, p.redirect_uri, { code, state: p.state, iss: cfg.publicUrl });
      return true;
    }

    if (path === '/token' && method === 'POST') {
      if (rateLimited('tok:' + ip, 60, 60e3)) { oauthErr(res, 'too_many_requests', 'Slow down', 429); return true; }
      const ct = String(req.headers['content-type'] || '');
      let b;
      try { b = ct.includes('json') ? JSON.parse(bodyText || '{}') : Object.fromEntries(new URLSearchParams(bodyText || '')); } catch { oauthErr(res, 'invalid_request', 'Unparseable body'); return true; }
      let clientId = b.client_id;
      const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
      if (!clientId && basic) clientId = Buffer.from(basic[1], 'base64').toString('utf8').split(':')[0];
      const client = clientId ? await store.getClient(clientId) : null;
      if (!client) { oauthErr(res, 'invalid_client', 'Unknown client', 401); return true; }
      if (!sameResource(b.resource)) { oauthErr(res, 'invalid_target', 'Unknown resource'); return true; }

      if (b.grant_type === 'authorization_code') {
        const rec = b.code ? await store.takeCode(sha256hex(b.code)) : null;
        if (!rec || rec.client_id !== clientId) { oauthErr(res, 'invalid_grant', 'Code is invalid, expired or already used'); return true; }
        if (rec.redirect_uri !== b.redirect_uri) { oauthErr(res, 'invalid_grant', 'redirect_uri mismatch'); return true; }
        const ver = String(b.code_verifier || '');
        if (ver.length < 43 || ver.length > 128 || !safeEq(b64u(crypto.createHash('sha256').update(ver).digest()), rec.code_challenge)) { oauthErr(res, 'invalid_grant', 'PKCE verification failed'); return true; }
        json(res, 200, await issueTokens(clientId, rand(12)));
        info('oauth_token_issued', { grant: 'authorization_code', client: client.client_name });
        return true;
      }
      if (b.grant_type === 'refresh_token') {
        const rec = b.refresh_token ? await store.takeRefresh(sha256hex(b.refresh_token)) : null;
        if (!rec || rec.client_id !== clientId) { oauthErr(res, 'invalid_grant', 'Refresh token is invalid or expired'); return true; }
        if (rec.reused) { await store.revokeFamily(rec.family); warn('oauth_refresh_reuse_detected', { client: client.client_name }); oauthErr(res, 'invalid_grant', 'Refresh token was already used; session revoked'); return true; }
        json(res, 200, await issueTokens(clientId, rec.family));
        info('oauth_token_issued', { grant: 'refresh_token', client: client.client_name });
        return true;
      }
      oauthErr(res, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
      return true;
    }
    return false;
  }
  return { handle, protectedResource, serverMetadata };
}
