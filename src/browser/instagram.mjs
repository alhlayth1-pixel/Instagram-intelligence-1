// Direct Instagram browsing with a real browser: open Instagram, use its own search UI, open public profiles,
// read what the profile page itself loads. No search engines are involved at any point.
import { normUsername } from '../normalize.mjs';
import { warn } from '../log.mjs';

export const IG = 'https://www.instagram.com';
const TIME_SCALE = Number(process.env.II_TIME_SCALE || 1); // tests set a small value; production is 1
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms * TIME_SCALE));
export const jitter = (a, b) => Math.floor(a + Math.random() * (b - a));
export const pause = (a = 700, b = 1800) => sleep(jitter(a, b));

const SEARCH_INPUT = 'input[aria-label="Search input"], input[placeholder="Search"], input[type="text"][aria-label*="earch"]';

async function bodyText(page, n = 2500) {
  try { return await page.evaluate((k) => (document.body ? document.body.innerText.slice(0, k) : ''), n); } catch { return ''; }
}

/** What kind of page are we on? challenge / rate_limited / login_wall / not_found / private / ok / unknown */
export async function classify(page) {
  const url = page.url();
  const text = await bodyText(page);
  const exists = (sel) => page.$(sel).then(Boolean).catch(() => false);
  let state = 'unknown';
  if (/\/challenge\/|\/accounts\/suspended/i.test(url) || /confirm (it'?s|that it'?s) you|we detected|suspicious (login|activity)|enter the (6-digit )?(security )?code|security code|verify (your )?(identity|account)|unusual (login )?activity/i.test(text)) state = 'challenge';
  else if (/try again later|please wait a few minutes|we restrict certain activity|action blocked|temporarily blocked|too many requests/i.test(text)) state = 'rate_limited';
  else if (/\/accounts\/login/i.test(url) || (await exists('input[name="password"]'))) state = 'login_wall';
  else if (/sorry, this page isn'?t available|the link you followed may be broken|page isn'?t available/i.test(text)) state = 'not_found';
  else if (/this account is private/i.test(text)) state = 'private';
  else if ((await exists('a[href="/direct/inbox/"], svg[aria-label="Home"], svg[aria-label="Search"], a[href="/explore/"]'))) state = 'ok';
  return { state, url, snippet: text.replace(/\s+/g, ' ').slice(0, 220) };
}

export async function dismissDialogs(page) {
  for (const name of [/^(not now)$/i, /^(decline optional cookies)$/i, /^(allow all cookies|allow essential and optional cookies)$/i]) {
    try { await page.getByRole('button', { name }).first().click({ timeout: 1500 }); await pause(500, 1000); } catch { /* not present */ }
  }
}

export async function login(page, { username, password }) {
  await page.goto(`${IG}/accounts/login/`, { waitUntil: 'domcontentloaded' });
  await dismissDialogs(page);
  await pause(1200, 2500);
  const u = page.locator('input[name="username"]');
  await u.waitFor({ timeout: 15000 });
  await u.click();
  await page.keyboard.type(username, { delay: jitter(60, 130) });
  await pause(400, 900);
  await page.locator('input[name="password"]').click();
  await page.keyboard.type(password, { delay: jitter(60, 130) });
  await pause(500, 1200);
  await page.keyboard.press('Enter');
  await Promise.race([page.waitForURL((x) => !/\/accounts\/login/.test(x.toString()), { timeout: 25000 }).catch(() => {}), sleep(25000)]);
  await pause(2500, 4000);
  await dismissDialogs(page);
  const c = await classify(page);
  if (c.state === 'login_wall' && /incorrect|wrong password|sorry, your password/i.test(c.snippet)) return { ...c, state: 'bad_credentials' };
  return c;
}

/** Make sure the browser is inside a logged-in Instagram session. */
export async function ensureSession(page, creds) {
  await page.goto(`${IG}/`, { waitUntil: 'domcontentloaded' });
  await pause(1500, 3000);
  await dismissDialogs(page);
  let c = await classify(page);
  if (c.state === 'ok') return { ok: true, state: 'ok' };
  if ((c.state === 'login_wall' || c.state === 'unknown') && creds?.username && creds?.password) {
    c = await login(page, creds);
    if (c.state === 'ok') return { ok: true, state: 'ok', loggedIn: true };
  }
  return { ok: false, state: c.state === 'unknown' ? 'login_required' : c.state === 'login_wall' ? 'login_required' : c.state, detail: c };
}

/** Use Instagram's own search box (as a person would) and read the account results. */
export async function searchAccounts(page, query, { max = 30, exclude = [] } = {}) {
  await page.goto(`${IG}/`, { waitUntil: 'domcontentloaded' });
  await pause(1200, 2400);
  await dismissDialogs(page);
  const opener = page.locator('a:has(svg[aria-label="Search"]), div[role="button"]:has(svg[aria-label="Search"]), span:text-is("Search")').first();
  await opener.click({ timeout: 10000 });
  await pause(700, 1500);
  const input = page.locator(SEARCH_INPUT).first();
  await input.waitFor({ timeout: 10000 });
  await input.click();
  await page.keyboard.type(query, { delay: jitter(70, 150) });
  await sleep(jitter(2500, 4200));
  const skip = new Set(exclude.map((x) => String(x).toLowerCase()));
  const found = new Map();
  const collect = async () => {
    const rows = await page.evaluate((sel) => {
      const input = document.querySelector(sel);
      const out = [];
      for (const a of document.querySelectorAll('a[href^="/"]')) {
        if (input && !(input.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const m = (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9._]{1,30})\/?$/);
        if (!m) continue;
        out.push({ username: m[1], lines: (a.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4) });
      }
      return out;
    }, SEARCH_INPUT);
    for (const r of rows) {
      const u = normUsername(r.username);
      if (u && !skip.has(u) && !found.has(u)) found.set(u, { username: u, display: r.lines[1] || r.lines[0] || '', lines: r.lines });
    }
  };
  await collect();
  for (let i = 0; i < 3 && found.size < max; i++) {
    await page.mouse.move(180, 400);
    await page.mouse.wheel(0, 700);
    await sleep(jitter(900, 1700));
    await collect();
  }
  if (!found.size) warn('search_no_results', { query, page: (await classify(page)) });
  return [...found.values()].slice(0, max);
}

// ---------------------------------------------------------------------------------------------------
const num = (s) => {
  if (s == null) return null;
  const m = String(s).replace(/,/g, '').match(/^([\d.]+)\s*([KkMmBb])?$/);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
};

function findUserObject(node, target, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 7) return null;
  if (!Array.isArray(node) && typeof node.username === 'string' && node.username.toLowerCase() === target && ('biography' in node || 'edge_followed_by' in node || 'follower_count' in node)) return node;
  for (const v of Array.isArray(node) ? node : Object.values(node)) {
    const r = findUserObject(v, target, depth + 1);
    if (r) return r;
  }
  return null;
}

export function fromUserJson(u) {
  let address = null;
  try { const a = typeof u.business_address_json === 'string' ? JSON.parse(u.business_address_json) : u.business_address_json; if (a) address = [a.street_address, a.city_name, a.zip_code].filter(Boolean).join(', ') || null; } catch { /* ignore */ }
  const edges = u.edge_owner_to_timeline_media?.edges;
  const posts = Array.isArray(edges) ? edges.map((e) => e.node).filter(Boolean).map((n) => ({
    shortcode: n.shortcode, url: n.shortcode ? `${IG}/p/${n.shortcode}/` : null,
    caption: n.edge_media_to_caption?.edges?.[0]?.node?.text || n.caption?.text || '',
    alt: n.accessibility_caption || '', location: n.location?.name || null, taken_at: n.taken_at_timestamp ? new Date(n.taken_at_timestamp * 1000).toISOString() : null,
  })) : null;
  const phone = u.business_phone_number || u.public_phone_number || null;
  return {
    full_name: u.full_name || null,
    biography: u.biography || u.biography_with_entities?.raw_text || null,
    category: u.category_name || u.business_category_name || u.category || null,
    business_email: u.business_email || u.public_email || null,
    business_phone: phone ? `${u.public_phone_country_code ? '+' + u.public_phone_country_code + ' ' : ''}${phone}` : null,
    external_url: u.external_url || u.bio_links?.[0]?.url || null,
    bio_links: (u.bio_links || []).map((b) => b.url).filter(Boolean),
    followers: u.edge_followed_by?.count ?? u.follower_count ?? null,
    following: u.edge_follow?.count ?? u.following_count ?? null,
    posts_count: u.edge_owner_to_timeline_media?.count ?? u.media_count ?? null,
    is_business: u.is_business_account ?? u.is_business ?? null,
    is_professional: u.is_professional_account ?? null,
    is_verified: u.is_verified ?? null,
    is_private: u.is_private ?? null,
    address, posts,
  };
}

/**
 * Open a public profile exactly like a visitor, and read what the page loaded. Layered extraction:
 * (1) the profile data the page itself fetched, (2) the rendered DOM, (3) the same-origin profile request the page uses.
 */
export async function openProfile(page, username, { postsToScan = 12 } = {}) {
  const target = username.toLowerCase();
  const captured = [];
  let status429 = false;
  const onResp = async (r) => {
    try {
      if (r.status() === 429) status429 = true;
      const u = r.url();
      if (captured.length >= 8 || !/web_profile_info|graphql|\/api\/v1\//.test(u)) return;
      if (!String(r.headers()['content-type'] || '').includes('json')) return;
      captured.push(await r.json());
    } catch { /* body not available */ }
  };
  page.on('response', onResp);
  let navErr = null;
  try {
    await page.goto(`${IG}/${username}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('header', { timeout: 9000 }).catch(() => {});
    await pause(1200, 2600);
    await page.mouse.wheel(0, jitter(200, 500)).catch(() => {});
    // wait (bounded, real time) for the profile data the page itself requests, so slow pages are not misread
    for (let i = 0; i < 24 && !captured.some((j) => findUserObject(j, target)) && !status429; i++) await new Promise((r) => setTimeout(r, 250));
    await pause(500, 1200);
  } catch (e) { navErr = e.message; } finally { page.off('response', onResp); }

  const cls = await classify(page);
  const result = { username: target, state: cls.state, url: page.url(), sources: { json: false, dom: false, inpage: false }, posts: null, postsComplete: false, postsScanned: 0 };
  if (status429) result.state = 'rate_limited';
  if (navErr && !['ok', 'private', 'not_found', 'login_wall'].includes(result.state)) { result.state = 'error'; result.error = navErr; return result; }
  if (['challenge', 'rate_limited', 'not_found', 'error'].includes(result.state)) return result;
  if (result.state === 'private') return { ...result, is_private: true };

  let userJson = null;
  for (const j of captured) { userJson = findUserObject(j, target); if (userJson) break; }
  if (!userJson) {
    try {
      const j = await page.evaluate(async (u) => {
        const r = await fetch(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`, { credentials: 'include', headers: { 'x-ig-app-id': '936619743392459', 'x-requested-with': 'XMLHttpRequest' } });
        return r.ok ? r.json() : { __status: r.status };
      }, target);
      if (j?.__status === 429) result.state = 'rate_limited';
      userJson = findUserObject(j, target);
      if (userJson) result.sources.inpage = true;
    } catch { /* ignore */ }
  } else result.sources.json = true;

  if (userJson) {
    Object.assign(result, fromUserJson(userJson));
    if (result.is_private) return { ...result, state: 'private' };
    result.state = result.state === 'unknown' ? 'ok' : result.state;
  }

  // DOM layer (always read: fills gaps, and is the only source when the data request was unavailable)
  const dom = await page.evaluate(() => {
    const meta = document.querySelector('meta[property="og:description"]')?.content || '';
    const header = document.querySelector('header')?.innerText || '';
    const ext = document.querySelector('header a[href*="l.instagram.com"], header a[rel~="me"]');
    const links = [...document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"]')].map((a) => a.getAttribute('href'));
    return { meta, header, ext: ext ? ext.href : null, extText: ext ? ext.innerText : null, links: [...new Set(links)].slice(0, 30), title: document.title };
  }).catch(() => null);
  if (dom) {
    result.sources.dom = true;
    const m = dom.meta.match(/^([\d.,]+\s?[KkMmBb]?) Followers?, ([\d.,]+\s?[KkMmBb]?) Following, ([\d.,]+\s?[KkMmBb]?) Posts?/);
    if (m) { result.followers ??= num(m[1].replace(/\s/g, '')); result.following ??= num(m[2].replace(/\s/g, '')); result.posts_count ??= num(m[3].replace(/\s/g, '')); }
    const rest = dom.meta.replace(/^.*?Posts?\s*-\s*/i, '').replace(/^See Instagram photos and videos from\s+/i, '');
    const nm = rest.match(/^(.+?)\s+\(@([A-Za-z0-9._]+)\)/);
    if (nm && !result.full_name) result.full_name = nm[1];
    const lines = dom.header.split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((l) => !/^(follow|following|message|contact|edit profile|view archive|\d[\d.,KkMm]*\s*(posts?|followers?|following))$/i.test(l) && l.toLowerCase() !== target && l !== result.full_name);
    result.header_text = lines.join('\n');
    if (!result.biography && result.header_text) result.biography = result.header_text;
    if (dom.ext) {
      let href = dom.ext;
      try { const u = new URL(dom.ext); if (u.hostname === 'l.instagram.com' && u.searchParams.get('u')) href = u.searchParams.get('u'); } catch { /* keep */ }
      result.external_url ??= href;
    }
    result.post_links = dom.links;
  }
  if (!userJson && !dom) result.state = result.state === 'ok' ? 'unknown' : result.state;

  // Posts: captions from the loaded data, or open the first posts one by one (slower, fewer).
  const want = Math.max(0, postsToScan);
  if (want === 0 || result.posts_count === 0) { result.postsComplete = true; result.posts = []; }
  else if (Array.isArray(result.posts) && result.posts.length) {
    result.posts = result.posts.slice(0, want);
    result.postsScanned = result.posts.length;
    result.postsComplete = result.posts.length >= Math.min(want, result.posts_count ?? want);
  } else if (result.post_links?.length) {
    const posts = [];
    for (const href of result.post_links.slice(0, Math.min(want, 6))) {
      try {
        await pause(2000, 4500);
        await page.goto(`${IG}${href}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('article', { timeout: 8000 }).catch(() => {});
        await pause(800, 1600);
        const cap = await page.evaluate(() => {
          const h1 = document.querySelector('article h1')?.innerText;
          const og = document.querySelector('meta[property="og:description"]')?.content || '';
          const quoted = og.match(/:\s*[\u201C"](.*)[\u201D"]\.?$/s);
          return h1 || (quoted ? quoted[1] : '') || '';
        });
        posts.push({ shortcode: href.split('/').filter(Boolean).pop(), url: `${IG}${href}`, caption: cap || '' });
      } catch (e) { warn('post_read_failed', { username: target, message: e.message }); }
    }
    result.posts = posts;
    result.postsScanned = posts.length;
    result.postsComplete = posts.length > 0 && posts.length >= Math.min(want, 6, result.post_links.length);
    await page.goto(`${IG}/${username}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  }
  return result;
}

export async function pageDiagnostics(page) {
  const c = await classify(page);
  return { url: c.url, state: c.state, title: await page.title().catch(() => ''), snippet: c.snippet };
}
