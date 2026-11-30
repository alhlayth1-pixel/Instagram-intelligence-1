import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeProfile, buildQuery, keywordTokens, locationTerms } from '../src/jobs.mjs';

const agent = { username: 'dubai_homes', full_name: 'Dubai Homes', category: 'Real Estate Agent', biography: 'Luxury property consultants\nCall +971 50 123 4567 | info@dubaihomes.ae', followers: 5000, is_business: true, postsComplete: true, postsScanned: 2,
  posts: [{ url: 'https://www.instagram.com/p/a/', caption: 'New villa on Palm Jumeirah. WhatsApp 050 987 6543', location: 'Palm Jumeirah, Dubai' }, { url: 'https://www.instagram.com/p/b/', caption: 'Open house this Saturday' }], sources: { json: true } };

test('relevant lead, location confirmed in bio, contacts from bio + posts', () => {
  const a = analyzeProfile(agent, { keyword: 'real estate agents', location: 'Dubai', locationMatch: 'strict' });
  assert.equal(a.relevant, true); assert.equal(a.locationOk, true); assert.equal(a.locationConfirmed, true);
  assert.equal(a.complete, true);
  const kinds = a.contacts.map((c) => `${c.kind}:${c.source}`);
  assert.ok(kinds.includes('email:bio') && kinds.includes('phone:bio') && kinds.includes('whatsapp:post_caption'));
  assert.equal(a.lead.location_confirmed, true);
  assert.match(a.lead.match_reason, /real estate agents/);
  assert.equal(a.lead.username_norm, 'dubai_homes');
});
test('complete scan with no contact => empty list + complete (DB turns this into NOT_FOUND)', () => {
  const a = analyzeProfile({ username: 'quiet_agent', biography: 'Real estate advisor', posts: [{ caption: 'Nice view' }], postsComplete: true, postsScanned: 1 }, { keyword: 'real estate agents' });
  assert.equal(a.contacts.length, 0); assert.equal(a.complete, true);
});
test('incomplete scan is never reported as complete', () => {
  const a = analyzeProfile({ username: 'x_agent', biography: 'Real estate', posts: [], postsComplete: false }, { keyword: 'real estate' });
  assert.equal(a.complete, false);
});
test('irrelevant account rejected', () => {
  assert.equal(analyzeProfile({ username: 'pizza_place', biography: 'Best pizza in town', postsComplete: true, posts: [] }, { keyword: 'real estate agents' }).relevant, false);
});
test('strict location rejects, prefer keeps and flags', () => {
  const p = { username: 'london_brokers', biography: 'Real estate brokers in London', postsComplete: true, posts: [] };
  assert.equal(analyzeProfile(p, { keyword: 'real estate brokers', location: 'Dubai', locationMatch: 'strict' }).locationOk, false);
  const pref = analyzeProfile(p, { keyword: 'real estate brokers', location: 'Dubai', locationMatch: 'prefer' });
  assert.equal(pref.locationOk, true); assert.equal(pref.locationConfirmed, false); assert.equal(pref.lead.location_confirmed, false);
});
test('arabic alias and post location tag confirm location', () => {
  assert.equal(analyzeProfile({ username: 'a', biography: 'وسيط عقاري في دبي real estate', postsComplete: true, posts: [] }, { keyword: 'real estate', location: 'Dubai' }).locationConfirmed, true);
  const t = analyzeProfile({ username: 'b', biography: 'real estate', postsComplete: true, posts: [{ caption: '', location: 'Business Bay, Dubai' }] }, { keyword: 'real estate', location: 'Dubai' });
  assert.equal(t.locationConfirmed, true); assert.equal(t.lead.extra.location_evidence, 'post location tag');
});
test('business address becomes the profile location', () => {
  const a = analyzeProfile({ username: 'c', biography: 'real estate', address: 'Sheikh Zayed Road, Dubai', postsComplete: true, posts: [] }, { keyword: 'real estate', location: 'Dubai' });
  assert.equal(a.lead.location, 'Sheikh Zayed Road, Dubai');
});
test('query building and tokens', () => {
  assert.equal(buildQuery('real estate agents', 'Dubai'), 'real estate agents dubai');
  assert.equal(buildQuery('real estate agents Dubai', 'Dubai'), 'real estate agents dubai');
  assert.equal(buildQuery('interior design', 'Abu Dhabi'), 'interior design abu dhabi');
  assert.equal(buildQuery('interior design', null), 'interior design');
  assert.deepEqual(keywordTokens('real estate agents Dubai', 'Dubai'), ['real', 'estate', 'agent']);
  assert.ok(locationTerms('UAE').includes('united arab emirates'));
});
