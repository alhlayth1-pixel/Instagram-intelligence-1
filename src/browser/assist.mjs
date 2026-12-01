// Human-in-the-loop mechanism: when Instagram wants a login, a verification code or a "confirm it's you" step,
// the owner opens /assist (protected by the owner passphrase), sees the server's browser live and completes it by hand.
// The resulting session is saved encrypted in Postgres, so it survives restarts and redeploys.
import crypto from 'node:crypto';
import { cfg } from '../config.mjs';
import { safeEq, rateLimited } from '../oauth.mjs';
import * as bm from './manager.mjs';
import * as ig from './instagram.mjs';
import { jobs } from '../jobs.mjs';
import { info, warn } from '../log.mjs';

const COOKIE = 'ii_assist';
const sign = (exp) => crypto.createHmac('sha256', cfg.appSecret).update('assist|' + exp).digest('base64url');
const mint = (ttl = 1800) => { const exp = Math.floor(Date.now() / 1000) + ttl; return `${exp}.${sign(exp)}`; };
function authed(req) {
  const m = /(?:^|;\s*)ii_assist=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [exp, s] = m[1].split('.');
  return !!s && Number(exp) > Date.now() / 1000 && safeEq(sign(exp), s);
}
const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<style>:root{color-scheme:light dark;--bg:#f6f7f6;--card:#fff;--fg:#17211b;--mut:#5b665f;--acc:#1f4e3d;--bd:#d9ded9}@media(prefers-color-scheme:dark){:root{--bg:#101512;--card:#18201b;--fg:#e8efe9;--mut:#9aa89f;--acc:#6fcf9f;--bd:#2c3a31}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,sans-serif}main{max-width:1000px;margin:0 auto;padding:16px}h1{font-size:19px;margin:4px 0 8px}p{color:var(--mut);margin:6px 0}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:14px;margin:10px 0}button,input{font:inherit;padding:8px 12px;border-radius:8px;border:1px solid var(--bd);background:var(--card);color:var(--fg)}button{cursor:pointer}button.go{background:var(--acc);color:#fff;border-color:var(--acc)}@media(prefers-color-scheme:dark){button.go{color:#0b1510}}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}#shot{width:100%;border:1px solid var(--bd);border-radius:10px;cursor:crosshair;display:block;background:#000}#msg{min-height:1.4em;color:var(--mut)}</style>`;

const loginPage = (err = '') => `<!doctype html><html lang="en"><head>${HEAD}<title>Assist</title></head><body><main><h1>Instagram Intelligence - assist</h1><div class="card"><form method="post" action="/assist/login"><p>Enter the owner passphrase.</p>${err ? `<p style="color:#c0392b">${err}</p>` : ''}<div class="row"><input type="password" name="passphrase" autofocus required autocomplete="current-password"><button class="go">Open</button></div></form></div></main></body></html>`;

const viewer = `<!doctype html><html lang="en"><head>${HEAD}<title>Assist</title></head><body><main>
<h1>Live browser</h1><p>Click on the picture to click in the browser. Use the box to type (passwords too), then press the key buttons. When Instagram shows your feed, press <b>Save session</b>.</p>
<div class="card"><p id="hint">The free server is slow: after pressing a button wait up to a minute for the page to draw. The picture refreshes every few seconds; use Refresh if needed.</p><img id="shot" alt="browser view"><div id="msg"></div><div id="state" style="font-size:12px;color:var(--mut);word-break:break-all;margin-top:6px"></div>
<div class="row"><input id="txt" placeholder="Type here" size="28" autocomplete="off"><button onclick="act({action:'type',text:txt.value}).then(()=>txt.value='')">Type</button>
<button onclick="act({action:'key',key:'Tab'})">Tab</button><button onclick="act({action:'key',key:'Enter'})">Enter</button><button onclick="act({action:'key',key:'Backspace'})">Backspace</button></div>
<div class="row"><button onclick="act({action:'goto',url:'https://www.instagram.com/accounts/login/'})">Login page</button><button onclick="act({action:'goto',url:'https://www.instagram.com/'})">Instagram home</button>
<button onclick="act({action:'images',on:true})">Show pictures</button><button onclick="refresh(true)">Refresh</button><button class="go" onclick="act({action:'save'})">Save session</button></div></div></main>
<script>
const img=document.getElementById('shot'),msg=document.getElementById('msg'),txt=document.getElementById('txt');
async function act(b){try{const r=await fetch('/assist/act',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'assist'},body:JSON.stringify(b)});const j=await r.json();msg.textContent=j.message||j.error||'';refresh()}catch(e){msg.textContent='Request failed: '+e.message}}
img.addEventListener('click',e=>{const r=img.getBoundingClientRect();act({action:'click',x:Math.round((e.clientX-r.left)*(img.naturalWidth/r.width)),y:Math.round((e.clientY-r.top)*(img.naturalHeight/r.height))})});
txt.addEventListener('keydown',e=>{if(e.key==='Enter'){act({action:'type',text:txt.value}).then(()=>txt.value='')}});
const st=document.getElementById('state');
async function refreshState(){try{const r=await fetch('/assist/state');const j=await r.json();st.textContent=j.error?('browser: '+j.error):('page: '+j.state+' | '+j.url+' | title: '+(j.title||'(none)')+' | text: '+(j.snippet||'(empty)'))}catch(e){st.textContent='state failed: '+e.message}}
img.onerror=()=>{msg.textContent='Could not get a picture yet (browser starting?). Press Refresh in a few seconds.'};
function refresh(force){if(force||!document.hidden){img.src='/assist/shot?t='+Date.now();refreshState()}}
setInterval(refresh,5000);refresh();
</script></body></html>`;

export async function handleAssist(req, res, url, bodyText, ip) {
  const path = url.pathname;
  if (!path.startsWith('/assist')) return false;
  const html = (status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'", ...extra }); res.end(body); };
  const json = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };

  if (cfg.browserMode === 'remote') {
    html(200, `<!doctype html><html lang="en"><head>${HEAD}<title>Assist</title></head><body><main><h1>The browser runs on your laptop</h1><div class="card"><p>In this setup Instagram is opened by the laptop worker in a normal Chrome window. Start the worker (start-worker), log in to Instagram in that window and finish any verification there. Nothing needs to be done on this page.</p></div></main></body></html>`);
    return true;
  }

  if (path === '/assist/login' && req.method === 'POST') {
    if (rateLimited('assistlogin:' + ip, 8, 600e3)) return html(429, loginPage('Too many attempts. Wait a few minutes.')), true;
    const p = Object.fromEntries(new URLSearchParams(bodyText || ''));
    if (cfg.ownerPassphrase && safeEq(p.passphrase || '', cfg.ownerPassphrase)) {
      res.writeHead(302, { Location: '/assist', 'Set-Cookie': `${COOKIE}=${mint()}; HttpOnly; Secure; SameSite=Strict; Path=/assist; Max-Age=1800`, 'Cache-Control': 'no-store' });
      res.end();
      info('assist_login_ok');
      return true;
    }
    warn('assist_login_failed', { ip });
    return html(401, loginPage('Incorrect passphrase.')), true;
  }
  if (path === '/assist' && req.method === 'GET') return html(200, authed(req) ? viewer : loginPage()), true;
  if (!authed(req)) { json(401, { error: 'not authorised' }); return true; }

  if (path === '/assist/state' && req.method === 'GET') {
    try { json(200, await ig.pageDiagnostics(await bm.getPage())); } catch (e) { json(200, { error: e.message }); }
    return true;
  }

  if (path === '/assist/shot' && req.method === 'GET') {
    try {
      const buf = await bm.screenshot();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
      res.end(buf);
    } catch (e) { json(503, { error: 'browser not available: ' + e.message }); }
    return true;
  }

  if (path === '/assist/act' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'assist') { json(403, { error: 'missing header' }); return true; }
    if (jobs.current()) { json(409, { error: 'A search run is using the browser. Wait for it to finish or cancel it first.' }); return true; }
    let b; try { b = JSON.parse(bodyText || '{}'); } catch { json(400, { error: 'bad json' }); return true; }
    try {
      const page = await bm.getPage();
      switch (b.action) {
        case 'click': await page.mouse.click(Math.max(0, Math.min(1280, +b.x || 0)), Math.max(0, Math.min(900, +b.y || 0))); return json(200, { message: 'clicked' }), true;
        case 'type': await page.keyboard.type(String(b.text || '').slice(0, 200), { delay: ig.jitter(40, 110) }); return json(200, { message: 'typed' }), true;
        case 'key': if (!['Enter', 'Tab', 'Backspace', 'Escape'].includes(b.key)) return json(400, { error: 'key not allowed' }), true; await page.keyboard.press(b.key); return json(200, { message: b.key }), true;
        case 'goto': { const u = new URL(String(b.url)); if (u.hostname !== 'www.instagram.com') return json(400, { error: 'only instagram.com allowed' }), true; await page.goto(u.toString(), { waitUntil: 'domcontentloaded' }); return json(200, { message: 'opened' }), true; }
        case 'images': bm.setAllowImages(!!b.on); await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); return json(200, { message: 'pictures enabled' }), true;
        case 'save': {
          const c = await ig.classify(page);
          if (c.state === 'ok') { await bm.saveSession('VALID', 'saved from assist page'); bm.setAllowImages(false); return json(200, { message: 'Session saved. Instagram is logged in - you can close this page.' }), true; }
          return json(200, { message: `Not logged in yet (${c.state}). ${c.snippet}` }), true;
        }
        default: return json(400, { error: 'unknown action' }), true;
      }
    } catch (e) { json(500, { error: e.message }); return true; }
  }
  json(404, { error: 'not found' });
  return true;
}
