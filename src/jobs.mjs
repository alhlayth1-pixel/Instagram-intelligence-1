// Search runs: keyword x location queries are executed in the browser one profile at a time.
// Every account is written to the database the moment it is processed (status DISCOVERED), so a crash,
// restart or timeout never loses what was already found. Delivery is a separate, later step.
import { q, recordEvent } from './db.mjs';
import { cfg } from './config.mjs';
import * as bm from './browser/manager.mjs';
import * as ig from './browser/instagram.mjs';
import { ensureLoggedIn, loginHint } from './browser/session.mjs';
import { normKeyword, clampInt, normPhone } from './normalize.mjs';
import { extractContacts, mergeContacts } from './contacts.mjs';
import { getKnownLeads, saveLead, touchSeen } from './leads.mjs';
import { info, warn, error } from './log.mjs';

// ---- pure analysis (unit-tested offline) --------------------------------------------------------------
const STOP = new Set(['the', 'and', 'for', 'with', 'near', 'best', 'top', 'from', 'that', 'this', 'your', 'our', 'all', 'new']);
const ALIASES = {
  dubai: ['dubai', 'دبي', 'dxb'], uae: ['uae', 'united arab emirates', 'emirates', 'الإمارات', 'الامارات'], 'abu dhabi': ['abu dhabi', 'abudhabi', 'أبوظبي', 'ابوظبي'],
  sharjah: ['sharjah', 'الشارقة'], ajman: ['ajman', 'عجمان'], 'ras al khaimah': ['ras al khaimah', 'رأس الخيمة'], fujairah: ['fujairah', 'الفجيرة'],
  riyadh: ['riyadh', 'الرياض'], doha: ['doha', 'الدوحة'], london: ['london'],
};
export const locationTerms = (loc) => { const l = normKeyword(loc); return [...new Set([l, ...(ALIASES[l] || [])])]; };
const stem = (t) => t.replace(/ies$/, 'y').replace(/s$/, '');
const hasWord = (text, w) => new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').test(text);

export function keywordTokens(keyword, location) {
  const locTokens = new Set(locationTerms(location || '').flatMap((t) => t.split(' ')));
  return [...new Set(normKeyword(keyword).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !STOP.has(t) && !locTokens.has(t)).map(stem))];
}

export function buildQuery(keyword, location) {
  const k = normKeyword(keyword);
  if (!location) return k;
  return locationTerms(location).some((t) => k.includes(t)) ? k : `${k} ${normKeyword(location)}`;
}

/** Turns a raw extracted profile into a lead + contacts, decides relevance and location evidence. Never invents data. */
export function analyzeProfile(prof, { keyword = null, location = null, locationMatch = 'prefer' } = {}) {
  const fields = { username: prof.username, name: prof.full_name, category: prof.category, bio: prof.biography, 'business address': prof.address };
  const tokens = keyword ? keywordTokens(keyword, location) : [];
  const hits = [];
  for (const [label, text] of Object.entries(fields)) {
    if (!text) continue;
    const m = tokens.filter((t) => hasWord(String(text), t));
    if (m.length) hits.push(`${label} (${m.join(', ')})`);
  }
  const captionText = (prof.posts || []).map((p) => p.caption || '').join('\n');
  if (!hits.length && tokens.length) {
    const m = tokens.filter((t) => hasWord(captionText, t));
    if (m.length) hits.push(`recent posts (${m.join(', ')})`);
  }
  const relevant = !keyword || tokens.length === 0 || hits.length > 0;

  let locationConfirmed = null, locationEvidence = null, locationText = prof.address || null;
  if (location) {
    const terms = locationTerms(location);
    const probes = [['business address', prof.address], ['bio', prof.biography], ['name', prof.full_name], ['username', prof.username]];
    for (const [label, text] of probes) { if (text && terms.some((t) => hasWord(String(text), t))) { locationConfirmed = true; locationEvidence = label; break; } }
    if (!locationConfirmed) {
      const tag = (prof.posts || []).map((p) => p.location).find((l) => l && terms.some((t) => hasWord(l, t)));
      if (tag) { locationConfirmed = true; locationEvidence = 'post location tag'; locationText ||= tag; }
      else if (terms.some((t) => hasWord(captionText, t))) { locationConfirmed = true; locationEvidence = 'post captions'; }
      else locationConfirmed = false;
    }
    if (locationConfirmed && !locationText) locationText = location;
  }
  const locationOk = !location || locationMatch !== 'strict' || locationConfirmed === true;

  const contacts = [];
  if (prof.business_email) contacts.push(...extractContacts(prof.business_email, { source: 'business_email' }));
  if (prof.business_phone) { const n = normPhone(prof.business_phone); if (n) contacts.push({ kind: 'phone', value: prof.business_phone, value_norm: n, source: 'business_phone', source_ref: null }); }
  contacts.push(...extractContacts(prof.biography || '', { source: 'bio' }));
  contacts.push(...extractContacts([prof.external_url, ...(prof.bio_links || [])].filter(Boolean).join(' '), { source: 'profile_link' }));
  for (const p of prof.posts || []) contacts.push(...extractContacts(p.caption || '', { source: 'post_caption', sourceRef: p.url }));
  const merged = mergeContacts(contacts);
  const complete = prof.postsComplete === true;

  const businessInfo = [prof.is_business ? 'Business account' : prof.is_professional ? 'Professional account' : null, prof.is_verified ? 'Verified' : null, prof.address ? `Address: ${prof.address}` : null].filter(Boolean).join('; ');
  const reason = keyword ? (hits.length ? `Matched "${normKeyword(keyword)}": ${hits.join('; ')}` : tokens.length ? 'No keyword text found on the profile' : `Searched "${normKeyword(keyword)}"`) : null;
  const lead = {
    username_norm: prof.username, username: prof.username, full_name: prof.full_name, category: prof.category, biography: prof.biography,
    website: prof.external_url, location: locationText, followers: prof.followers, following: prof.following, posts_count: prof.posts_count,
    is_business: prof.is_business, is_verified: prof.is_verified, business_info: businessInfo || null,
    match_reason: reason ? `${reason}${locationConfirmed === true ? `; location "${normKeyword(location)}" seen in ${locationEvidence}` : ''}` : null,
    location_confirmed: location ? locationConfirmed : null,
    extra: { sources: prof.sources, location_evidence: locationEvidence, posts_scanned: prof.postsScanned },
  };
  return { lead, contacts: merged, complete, relevant, locationOk, locationConfirmed };
}

// ---- run management ------------------------------------------------------------------------------------
let current = null;
const sleep = ig.sleep;

async function updateRun(id, c, extra = {}) {
  await q('update search_runs set profiles_visited=$2, accounts_found=$3, leads_new=$4, leads_seen_before=$5, progress=$6::jsonb where id=$1::uuid',
    [id, c.visited, c.found, c.newLeads, c.seenBefore, JSON.stringify({ ...c.progress, ...extra })]);
}
async function finish(id, status, c, error = null) {
  await q('update search_runs set status=$2, finished_at=now(), profiles_visited=$3, accounts_found=$4, leads_new=$5, leads_seen_before=$6, progress=$7::jsonb, error=$8 where id=$1::uuid',
    [id, status, c.visited, c.found, c.newLeads, c.seenBefore, JSON.stringify(c.progress), error]);
}
async function isCancelRequested(id) {
  return (await q('select cancel_requested from search_runs where id = $1::uuid', [id])).rows[0]?.cancel_requested === true;
}
async function dailyVisits() {
  return (await q("select coalesce(sum(profiles_visited),0)::int as n from search_runs where coalesce(started_at, created_at) >= now() - interval '24 hours'")).rows[0].n;
}

async function execute(runId, params, state) {
  const c = { visited: 0, found: 0, newLeads: 0, seenBefore: 0, progress: { phase: 'starting', skipped: [], queries: [] } };
  let keepAlive = null;
  try {
    await q("update search_runs set status='RUNNING', started_at=now() where id=$1::uuid", [runId]);
    if (/^https:/.test(cfg.publicUrl)) keepAlive = setInterval(() => fetch(`${cfg.publicUrl}/healthz`).catch(() => {}), 4 * 60 * 1000).unref();
    const seenThisRun = new Set();
    let ending = 'COMPLETED', endNote = null;
    await bm.withBrowser(async (page) => {
      c.progress.phase = cfg.headed ? 'checking Instagram session (log in in the Chrome window if asked)' : 'checking Instagram session';
      await updateRun(runId, c);
      const sess = await ensureLoggedIn(page);
      if (!sess.ok) {
        ending = 'NEEDS_HUMAN';
        endNote = `Instagram session not usable: ${sess.state}. ${loginHint()}`;
        return;
      }
      const budgetLeft = Math.max(0, cfg.limits.dailyProfileBudget - (await dailyVisits()));
      const cap = Math.min(params.maxProfiles, budgetLeft);
      if (cap < params.maxProfiles) c.progress.note = `Daily safety budget leaves ${budgetLeft} profile visits (limit ${cfg.limits.dailyProfileBudget}/24h).`;
      const stop = async () => state.cancel || c.visited >= cap || (await isCancelRequested(runId));
      for (const combo of params.combos) {
        if (await stop()) break;
        const query = buildQuery(combo.keyword, combo.location);
        c.progress.phase = `searching Instagram for "${query}"`;
        c.progress.queries.push(query);
        await updateRun(runId, c);
        let cands = [];
        try { cands = await ig.searchAccounts(page, query, { max: Math.max(20, params.maxProfiles * 2), exclude: [cfg.ig.username] }); }
        catch (e) {
          const cls = await ig.classify(page);
          warn('search_failed', { query, message: e.message, state: cls.state });
          if (cls.state === 'challenge' || cls.state === 'login_wall' || cls.state === 'rate_limited') { ending = cls.state === 'rate_limited' ? 'FAILED' : 'NEEDS_HUMAN'; endNote = `Instagram showed "${cls.state}" while searching.`; break; }
          c.progress.skipped.push({ query, reason: `search failed: ${e.message.slice(0, 120)}` });
          continue;
        }
        if (!cands.length) { c.progress.skipped.push({ query, reason: 'Instagram returned no account results' }); continue; }
        const fresh = cands.filter((x) => !seenThisRun.has(x.username));
        fresh.forEach((x) => seenThisRun.add(x.username));
        c.found += fresh.length;
        const known = await getKnownLeads(fresh.map((x) => x.username));
        for (const cand of fresh) {
          if (await stop()) break;
          const k = known.get(cand.username);
          if (k && (k.status === 'DELIVERED' || k.contact_status === 'FOUND' || k.contact_status === 'NOT_FOUND')) {
            await touchSeen({ runId, keyword: combo.keyword, location: combo.location, username: cand.username });
            c.seenBefore++;
            continue;
          }
          c.progress.phase = `reading @${cand.username}`;
          const prof = await ig.openProfile(page, cand.username, { postsToScan: params.postsToScan });
          c.visited++;
          if (['challenge', 'login_wall', 'rate_limited'].includes(prof.state)) {
            ending = prof.state === 'rate_limited' ? 'FAILED' : 'NEEDS_HUMAN';
            endNote = `Instagram showed "${prof.state}" on @${cand.username}. Stopped to protect the account; wait or use the assist page.`;
            await bm.setSessionStatus(prof.state === 'challenge' ? 'CHALLENGE' : prof.state === 'rate_limited' ? 'BLOCKED' : 'EXPIRED', endNote);
            break;
          }
          if (!['ok', 'unknown'].includes(prof.state) || prof.is_private) {
            c.progress.skipped.push({ username: cand.username, reason: prof.is_private ? 'private account' : prof.state });
          } else {
            const a = analyzeProfile(prof, { keyword: combo.keyword, location: combo.location, locationMatch: params.locationMatch });
            if (!a.relevant) c.progress.skipped.push({ username: cand.username, reason: 'not relevant to keyword' });
            else if (!a.locationOk) c.progress.skipped.push({ username: cand.username, reason: `no evidence of location "${combo.location}"` });
            else {
              const r = await saveLead({ runId, keyword: combo.keyword, location: combo.location, lead: a.lead, contacts: a.contacts, complete: a.complete, postsScanned: prof.postsScanned });
              if (r.isNew) c.newLeads++; else c.seenBefore++;
              c.progress.last = { username: cand.username, contact_status: r.contactStatus };
            }
          }
          await updateRun(runId, c);
          if (c.visited % cfg.limits.batchEvery === 0) { c.progress.phase = 'resting between batches'; await updateRun(runId, c); await sleep(ig.jitter(...cfg.limits.batchPauseMs)); }
          else await sleep(ig.jitter(cfg.limits.minDelayMs, cfg.limits.maxDelayMs));
        }
        if (ending !== 'COMPLETED') break;
      }
      if (ending === 'COMPLETED' && (state.cancel || (await isCancelRequested(runId)))) ending = 'CANCELLED';
      await bm.saveSession('VALID', 'session ok after run');
    });
    c.progress.phase = 'finished';
    await finish(runId, ending, c, endNote);
    info('run_finished', { runId, status: ending, visited: c.visited, newLeads: c.newLeads, seenBefore: c.seenBefore });
    await recordEvent('info', 'run_finished', { runId, status: ending, visited: c.visited, newLeads: c.newLeads });
  } catch (e) {
    error('run_failed', { runId, message: e.message });
    await finish(runId, 'FAILED', c, String(e.message).slice(0, 500)).catch(() => {});
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    current = null;
  }
}

export const jobs = {
  current: () => (current ? { id: current.id } : null),

  async start({ keywords, locations = [], maxProfiles, postsToScan, locationMatch = 'prefer' }) {
    if (current) throw new Error(`A search is already running (run ${current.id}). Check it with instagram_get_run or stop it with instagram_cancel_run.`);
    const busy = (await q("select id from search_runs where status in ('QUEUED','RUNNING') and created_at > now() - interval '12 hours' limit 1")).rows[0];
    if (busy) throw new Error(`A search is already queued or running (run ${busy.id}). Check it with instagram_get_run or stop it with instagram_cancel_run.`);
    const kws = [...new Set(keywords.map(normKeyword).filter(Boolean))];
    const locs = [...new Set(locations.map(normKeyword).filter(Boolean))];
    if (!kws.length) throw new Error('Provide at least one keyword.');
    const combos = kws.flatMap((keyword) => (locs.length ? locs.map((location) => ({ keyword, location })) : [{ keyword, location: null }]));
    if (combos.length > cfg.limits.maxQueryCombos) throw new Error(`Too many keyword x location combinations (${combos.length}); the limit is ${cfg.limits.maxQueryCombos}.`);
    const params = { keywords: kws, locations: locs, combos, maxProfiles: clampInt(maxProfiles, 1, cfg.limits.maxProfilesPerRun, cfg.limits.defaultProfiles), postsToScan: clampInt(postsToScan, 1, 24, cfg.limits.postsToScan), locationMatch };
    const row = (await q('insert into search_runs (keywords, params) values ($1,$2::jsonb) returning id', [kws, JSON.stringify(params)])).rows[0];
    if (cfg.browserMode === 'remote') return { id: row.id, params, queued: true }; // the laptop worker picks it up
    const state = { id: row.id, cancel: false };
    current = state;
    execute(row.id, params, state).catch((e) => error('run_unhandled', { message: e.message }));
    return { id: row.id, params };
  },

  /** Cancel by flag in the database (works for a run on this server and for one on the laptop worker). */
  async cancel(id) {
    const r = id
      ? await q("update search_runs set cancel_requested = true where id = $1::uuid and status in ('QUEUED','RUNNING')", [id])
      : await q("update search_runs set cancel_requested = true where status in ('QUEUED','RUNNING')");
    if (current && (!id || current.id === id)) current.cancel = true;
    await q("update search_runs set status='CANCELLED', finished_at=now() where status='QUEUED' and cancel_requested");
    return r.rowCount > 0;
  },

  async get(id) {
    const run = id
      ? (await q('select * from search_runs where id = $1::uuid', [id])).rows[0]
      : (await q('select * from search_runs order by created_at desc limit 1')).rows[0];
    if (!run) return null;
    const sample = (await q(`select l.username_norm as username, l.full_name, l.category, l.contact_status, l.email, l.phone, l.whatsapp, l.status, srl.was_new, srl.keyword
        from search_run_leads srl join leads l on l.id = srl.lead_id where srl.run_id = $1::uuid order by srl.seen_at desc limit 25`, [run.id])).rows;
    return { run, leads: sample, active: ['QUEUED', 'RUNNING'].includes(run.status) };
  },

  /** Laptop worker: take the oldest queued run (never the same run twice). */
  async claimQueuedRun() {
    await q("update search_runs set status='CANCELLED', finished_at=now() where status='QUEUED' and cancel_requested");
    const r = await q("update search_runs set status='RUNNING', started_at=now() where id = (select id from search_runs where status='QUEUED' order by created_at limit 1 for update skip locked) returning id, params");
    return r.rows[0] || null;
  },
  async executeClaimed(run) {
    const state = { id: run.id, cancel: false };
    current = state;
    await execute(run.id, run.params, state);
  },

  async recoverOnStart() {
    const r = await q("update search_runs set status='INTERRUPTED', finished_at=now(), error='The process running this search stopped; accounts already found were kept.' where status = 'RUNNING' returning id");
    if (r.rowCount) warn('runs_marked_interrupted', { count: r.rowCount });
    return r.rowCount;
  },

  async shutdown() {
    if (!current) return;
    const id = current.id;
    current.cancel = true;
    await q("update search_runs set status='INTERRUPTED', finished_at=now(), error='Shutting down; accounts already found were kept.' where id=$1::uuid and status in ('RUNNING','QUEUED')", [id]).catch(() => {});
  },
};
