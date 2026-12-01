// Owns the single Chromium instance (512 MB free tier => one browser, one context, one page, exclusive use).
// The logged-in session (cookies/storage) is encrypted with AES-256-GCM and kept in Postgres, so it survives
// redeploys; nothing about the session is ever written to the container filesystem.
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { cfg } from '../config.mjs';
import { q } from '../db.mjs';
import { info, warn } from '../log.mjs';

const SESSION = 'primary';
const key = () => crypto.createHash('sha256').update('browser-session|' + cfg.appSecret).digest();
export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decrypt(b64) {
  const b = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

const st = { browser: null, ctx: null, page: null, launching: null, lastUse: 0, busy: false, chain: Promise.resolve(), idleTimer: null, allowImages: false, url: '', launchedAt: 0, version: '' };

async function loadState() {
  try {
    const r = (await q('select storage_state_enc from browser_sessions where name = $1', [SESSION])).rows[0];
    return r?.storage_state_enc ? JSON.parse(decrypt(r.storage_state_enc)) : null;
  } catch (e) {
    warn('session_load_failed', { message: e.message });
    return null;
  }
}

async function launch() {
  const t0 = Date.now();
  // Container (headless) needs sandbox/memory flags; a visible laptop browser uses normal Chrome defaults.
  const args = cfg.headed ? [] : ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-default-apps', '--mute-audio', '--no-first-run', '--renderer-process-limit=1', '--disable-site-isolation-trials', '--disable-features=site-per-process,IsolateOrigins,Translate,BackForwardCache', '--js-flags=--max-old-space-size=192'];
  const opts = { headless: !cfg.headed, args };
  let browser = null;
  if (cfg.browserChannel) {
    try { browser = await chromium.launch({ ...opts, channel: cfg.browserChannel }); } catch (e) { warn('channel_launch_failed', { channel: cfg.browserChannel, message: String(e.message).slice(0, 200) }); }
  }
  if (!browser) browser = await chromium.launch(opts);
  const version = browser.version();
  const storageState = await loadState();
  const ctxOpts = cfg.headed
    ? { viewport: null, ...(storageState ? { storageState } : {}) } // real window, real locale/timezone/user agent
    : { userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`, viewport: { width: 1280, height: 900 }, locale: cfg.ig.locale, timezoneId: cfg.ig.timezone, ...(storageState ? { storageState } : {}) };
  const ctx = await browser.newContext(ctxOpts);
  ctx.setDefaultTimeout(cfg.headed ? 30000 : 20000);
  ctx.setDefaultNavigationTimeout(cfg.headed ? 45000 : 35000);
  st.allowImages = cfg.headed;
  // Headless on a small server: skip images/video/fonts to save RAM/CPU (assist mode can re-enable images).
  await ctx.route('**/*', (route) => {
    const t = route.request().resourceType();
    if (!st.allowImages && (t === 'image' || t === 'media' || t === 'font')) return route.abort();
    return route.continue();
  });
  const page = await ctx.newPage();
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) st.url = f.url(); });
  browser.on('disconnected', () => { warn('browser_disconnected'); Object.assign(st, { browser: null, ctx: null, page: null }); });
  Object.assign(st, { browser, ctx, page, launchedAt: Date.now(), version, lastUse: Date.now() });
  info('browser_launched', { version, ms: Date.now() - t0, headed: cfg.headed, channel: cfg.browserChannel || 'bundled', sessionRestored: !!storageState, rssMb: Math.round(process.memoryUsage().rss / 1048576) });
  if (!st.idleTimer) st.idleTimer = setInterval(idleCheck, 30000).unref();
  return page;
}

async function idleCheck() {
  if (!st.browser || st.busy) return;
  if (Date.now() - st.lastUse > cfg.browserIdleMs) {
    info('browser_idle_close', { idleSeconds: Math.round((Date.now() - st.lastUse) / 1000) });
    await close();
  }
}

export async function getPage() {
  st.lastUse = Date.now();
  if (st.page && !st.page.isClosed()) return st.page;
  if (!st.launching) st.launching = launch().finally(() => { st.launching = null; });
  return st.launching;
}

/** Run fn exclusively (jobs and live tools never drive the browser at the same time). */
export function withBrowser(fn) {
  const run = async () => {
    st.busy = true;
    try {
      const page = await getPage();
      return await fn(page);
    } finally {
      st.busy = false;
      st.lastUse = Date.now();
    }
  };
  const p = st.chain.then(run, run);
  st.chain = p.catch(() => {});
  return p;
}

export async function saveSession(status, note) {
  if (!st.ctx) return false;
  try {
    const enc = encrypt(JSON.stringify(await st.ctx.storageState()));
    await q(`insert into browser_sessions (name, storage_state_enc, status, username, updated_at, last_ok_at, note)
             values ($1,$2,$3,$4, now(), case when $3 = 'VALID' then now() end, $5)
             on conflict (name) do update set storage_state_enc = excluded.storage_state_enc, status = excluded.status,
               username = coalesce(excluded.username, browser_sessions.username), updated_at = now(),
               last_ok_at = case when excluded.status = 'VALID' then now() else browser_sessions.last_ok_at end, note = excluded.note`,
      [SESSION, enc, status, cfg.ig.username || null, note || null]);
    return true;
  } catch (e) {
    warn('session_save_failed', { message: e.message });
    return false;
  }
}

export async function setSessionStatus(status, note) {
  await q(`insert into browser_sessions (name, status, note, updated_at) values ($1,$2,$3, now())
           on conflict (name) do update set status = excluded.status, note = excluded.note, updated_at = now()`, [SESSION, status, note || null]);
}
export async function sessionRow() {
  return (await q('select name, status, username, updated_at, last_ok_at, note, (storage_state_enc is not null) as has_state from browser_sessions where name = $1', [SESSION])).rows[0] || null;
}

export function setAllowImages(v) { st.allowImages = !!v; }

export async function close() {
  const { browser, page } = st;
  if (!browser) return;
  try { if (page && !page.isClosed()) await saveSession('VALID', 'saved on close').catch(() => {}); } catch { /* ignore */ }
  Object.assign(st, { browser: null, ctx: null, page: null });
  try { await browser.close(); } catch { /* ignore */ }
  info('browser_closed');
}

export function status() {
  return {
    running: !!st.browser, busy: st.busy, url: st.url || null, browserVersion: st.version || null,
    uptimeSeconds: st.browser ? Math.round((Date.now() - st.launchedAt) / 1000) : 0,
    idleSeconds: st.browser ? Math.round((Date.now() - st.lastUse) / 1000) : null,
    processRssMb: Math.round(process.memoryUsage().rss / 1048576),
  };
}

export async function screenshot() {
  const page = await getPage();
  return page.screenshot({ type: 'jpeg', quality: 55 });
}
