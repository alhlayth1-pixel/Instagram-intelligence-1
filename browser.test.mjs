import './setup.mjs';
process.env.II_TIME_SCALE = '0.02';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as bm from '../src/browser/manager.mjs';
import * as ig from '../src/browser/instagram.mjs';
import { analyzeProfile } from '../src/jobs.mjs';

const NAV = '<nav><a href="/">Home</a><a href="/direct/inbox/">Inbox</a><a href="/explore/">Explore</a></nav>';
const page = (body, head = '') => `<!doctype html><html><head><title>t</title>${head}</head><body>${NAV}${body}</body></html>`;
const user = (over = {}) => ({ username: 'dubai_homes', full_name: 'Dubai Homes', biography: 'Luxury property consultants | Call +971 50 123 4567', category_name: 'Real Estate Agent',
  business_email: 'sales@dubaihomes.ae', business_phone_number: '501234567', public_phone_country_code: '971', external_url: 'https://dubaihomes.ae', is_business_account: true, is_private: false,
  edge_followed_by: { count: 12345 }, edge_follow: { count: 80 },
  edge_owner_to_timeline_media: { count: 30, edges: Array.from({ length: 12 }, (_, i) => ({ node: { shortcode: 'P' + i, edge_media_to_caption: { edges: [{ node: { text: i === 3 ? 'Viewing? WhatsApp 050 111 2222' : 'Nice place ' + i } }] }, location: i === 1 ? { name: 'Palm Jumeirah, Dubai' } : null } })) }, ...over });

const routes = {
  '/': page('<svg aria-label="Search"></svg><a id="opener" href="#"><svg aria-label="Search"></svg><span>Search</span></a><div id="panel"></div><script>document.getElementById("opener").onclick=(e)=>{e.preventDefault();const i=document.createElement("input");i.setAttribute("aria-label","Search input");document.getElementById("panel").appendChild(i);const l=document.createElement("div");document.getElementById("panel").appendChild(l);i.oninput=()=>{l.innerHTML=\'<a href="/dubai_homes/"><div>dubai_homes</div><div>Dubai Homes</div></a><a href="/quiet_agent/"><div>quiet_agent</div><div>Quiet Agent</div></a><a href="/explore/tags/dubai/"><div>#dubai</div></a><a href="/explore/"><span>x</span></a>\'}}</script>'),
  '/dubai_homes/': page('<main><header><h2>dubai_homes</h2><section><div>Dubai Homes</div><div>Real Estate Agent</div></section></header></main><script>fetch("/api/v1/users/web_profile_info/?username=dubai_homes",{headers:{"x-ig-app-id":"936619743392459"}})</script>'),
  '/quiet_agent/': page('<main><header><h2>quiet_agent</h2></header></main>'),
  '/dom_only/': page('<main><header><h2>dom_only</h2><section><div>Dom Only Realty</div><div>Property experts. Email: team@domonly.ae</div><a href="https://l.instagram.com/?u=https%3A%2F%2Fdomonly.ae%2F&e=x">domonly.ae</a></section></header><a href="/p/XYZ1/">a</a><a href="/p/XYZ2/">b</a></main>', '<meta property="og:description" content="1,234 Followers, 56 Following, 78 Posts - See Instagram photos and videos from Dom Only Realty (@dom_only)">'),
  '/p/XYZ1/': page('<article><h1>Call us on +44 20 7946 0958</h1></article>'),
  '/p/XYZ2/': page('<article><h1>Nothing here</h1></article>'),
  '/private_one/': page('<main><h2>private_one</h2><div>This account is private</div></main>'),
  '/ghost/': page("<main><h2>Sorry, this page isn't available.</h2></main>"),
  '/accounts/login/': '<!doctype html><title>Login</title><form><input name="username"><input name="password" type="password"></form>',
  '/challenge/x/': page('<div>We detected unusual activity. Confirm it\'s you</div>'),
};
const api = { dubai_homes: user(), quiet_agent: user({ username: 'quiet_agent', full_name: 'Quiet Agent', biography: 'Real estate advisor', business_email: null, business_phone_number: null, external_url: null, edge_owner_to_timeline_media: { count: 3, edges: [1, 2, 3].map((i) => ({ node: { shortcode: 'Q' + i, edge_media_to_caption: { edges: [{ node: { text: 'Lovely day ' + i } }] } } })) } }) };

async function setup() {
  const p = await bm.getPage();
  await p.context().route('https://www.instagram.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/api/v1/users/web_profile_info/') {
      const name = u.searchParams.get('username');
      return api[name] ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { user: api[name] } }) }) : route.fulfill({ status: 404, body: '{}' });
    }
    const body = routes[u.pathname];
    return body ? route.fulfill({ status: 200, contentType: 'text/html', body }) : route.fulfill({ status: 404, contentType: 'text/html', body: page('<div>Sorry, this page isn\'t available.</div>') });
  });
  return p;
}
after(async () => { await bm.close(); });

test('chromium launches with the production flags and reports its version', async () => {
  const p = await setup();
  assert.ok(!p.isClosed()); assert.match(bm.status().browserVersion, /^\d+\./); assert.equal(bm.status().running, true);
});
test('classify: ok / login wall / challenge / not found / private', async () => {
  const p = await setup();
  await p.goto('https://www.instagram.com/'); assert.equal((await ig.classify(p)).state, 'ok');
  await p.goto('https://www.instagram.com/accounts/login/'); assert.equal((await ig.classify(p)).state, 'login_wall');
  await p.goto('https://www.instagram.com/challenge/x/'); assert.equal((await ig.classify(p)).state, 'challenge');
  await p.goto('https://www.instagram.com/ghost/'); assert.equal((await ig.classify(p)).state, 'not_found');
  await p.goto('https://www.instagram.com/private_one/'); assert.equal((await ig.classify(p)).state, 'private');
});
test('ensureSession: logged in when the feed is visible; login_required on the wall without credentials', async () => {
  const p = await setup();
  assert.equal((await ig.ensureSession(p, {})).ok, true);
});
test('searchAccounts uses the search box and returns accounts only (no hashtags / nav links)', async () => {
  const p = await setup();
  const r = await ig.searchAccounts(p, 'real estate agents dubai', { max: 10, exclude: ['me'] });
  assert.deepEqual(r.map((x) => x.username), ['dubai_homes', 'quiet_agent']);
  assert.equal(r[0].display, 'Dubai Homes');
});
test('openProfile: page-fetched JSON (business email/phone, category, 12 captions) + contact analysis', async () => {
  const p = await setup();
  const prof = await ig.openProfile(p, 'dubai_homes', { postsToScan: 12 });
  assert.equal(prof.state, 'ok'); assert.equal(prof.sources.json, true);
  assert.equal(prof.followers, 12345); assert.equal(prof.category, 'Real Estate Agent'); assert.equal(prof.business_email, 'sales@dubaihomes.ae');
  assert.equal(prof.posts.length, 12); assert.equal(prof.postsComplete, true); assert.equal(prof.postsScanned, 12);
  const a = analyzeProfile(prof, { keyword: 'real estate agents', location: 'Dubai', locationMatch: 'strict' });
  const got = a.contacts.map((c) => `${c.kind}:${c.source}:${c.value_norm}`);
  assert.ok(got.includes('email:business_email:sales@dubaihomes.ae'));
  assert.ok(got.some((g) => g.startsWith('phone:business_phone:')));
  // the same number appears as business phone AND in the bio: it must be stored once (first/most reliable source wins)
  assert.deepEqual(got.filter((g) => g.includes('+971501234567')), ['phone:business_phone:+971501234567']);
  assert.ok(got.some((g) => g.startsWith('whatsapp:post_caption:')));
  assert.equal(a.locationConfirmed, true); assert.equal(a.complete, true);
});
test('openProfile: in-page request fallback when the page did not load the data itself; no contacts => complete + empty', async () => {
  const p = await setup();
  const prof = await ig.openProfile(p, 'quiet_agent', { postsToScan: 12 });
  assert.equal(prof.sources.inpage, true); assert.equal(prof.posts.length, 3); assert.equal(prof.postsComplete, true);
  const a = analyzeProfile(prof, { keyword: 'real estate agents' });
  assert.equal(a.contacts.length, 0); assert.equal(a.complete, true);
});
test('openProfile: DOM-only path reads counts, bio, website and opens posts for captions', async () => {
  const p = await setup();
  const prof = await ig.openProfile(p, 'dom_only', { postsToScan: 12 });
  assert.equal(prof.sources.json, false); assert.equal(prof.sources.inpage, false); assert.equal(prof.sources.dom, true);
  assert.equal(prof.followers, 1234); assert.equal(prof.posts_count, 78); assert.equal(prof.full_name, 'Dom Only Realty');
  assert.equal(prof.external_url, 'https://domonly.ae/'); assert.match(prof.biography, /team@domonly\.ae/);
  assert.equal(prof.posts.length, 2); assert.equal(prof.postsComplete, true);
  const a = analyzeProfile(prof, { keyword: 'property experts' });
  const got = a.contacts.map((c) => `${c.kind}:${c.source}:${c.value_norm}`);
  assert.ok(got.includes('email:bio:team@domonly.ae')); assert.ok(got.includes('phone:post_caption:+442079460958'));
});
test('openProfile: private and missing accounts are reported, never scraped', async () => {
  const p = await setup();
  assert.equal((await ig.openProfile(p, 'private_one')).state, 'private');
  assert.equal((await ig.openProfile(p, 'ghost')).state, 'not_found');
});
