// MCP tool surface. Every tool is a thin, validated wrapper over the stores, the job runner and the browser layer.
import { cfg } from './config.mjs';
import { q } from './db.mjs';
import * as bm from './browser/manager.mjs';
import * as ig from './browser/instagram.mjs';
import { jobs, analyzeProfile, buildQuery } from './jobs.mjs';
import { listLeads, saveLead, getKnownLeads, statistics, searchHistory, createExport, deliverExport, cancelExport, exportInfo } from './leads.mjs';
import { contactCell } from './export.mjs';
import { signedUrl } from './links.mjs';
import { normUsername, normKeyword } from './normalize.mjs';
import { runSelfTest } from './selftest.mjs';
import { runBrowserAction, workerStatus } from './remote.mjs';
import { loginHint } from './browser/session.mjs';

const ok = (text, data) => ({ text, data });
const bad = (text, data) => ({ text, data, isError: true });
const RO = { readOnlyHint: true, openWorldHint: false };
const RO_WEB = { readOnlyHint: true, openWorldHint: true };
const RW_DB = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const RW_WEB = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const FILTERS = {
  q: { type: 'string', maxLength: 200, description: 'Free text over username, name, bio, category, business info, email.' },
  keyword: { type: 'string', maxLength: 200, description: 'Only leads found with this keyword (substring match).' },
  location: { type: 'string', maxLength: 120, description: 'Search location or profile location contains this text (e.g. "Dubai").' },
  category: { type: 'string', maxLength: 120, description: 'Business/professional category contains this text.' },
  has_email: { type: 'boolean', description: 'Only leads with a public email.' },
  has_phone: { type: 'boolean', description: 'Only leads with a public phone number.' },
  has_whatsapp: { type: 'boolean', description: 'Only leads with a public WhatsApp contact.' },
  has_any_contact: { type: 'boolean', description: 'Only leads where at least one contact was found.' },
  contact_status: { type: 'string', enum: ['FOUND', 'NOT_FOUND', 'SCAN_INCOMPLETE', 'NOT_SCANNED'] },
  min_followers: { type: 'integer', minimum: 0 },
  since: { type: 'string', maxLength: 40, description: 'ISO date; only leads discovered on/after it.' },
  run_id: { type: 'string', maxLength: 64, description: 'Only leads touched by this search run.' },
  usernames: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 500, description: 'Select specific accounts.' },
};
const pickFilters = (a) => Object.fromEntries(Object.keys(FILTERS).filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const shortDate = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : null);

function leadView(l) {
  return {
    username: l.username_norm, profile_url: l.profile_url, full_name: l.full_name, category: l.category,
    email: contactCell(l, 'email'), phone: contactCell(l, 'phone'), whatsapp: contactCell(l, 'whatsapp'), contact_scan: l.contact_status,
    contact_sources: l.contact_sources || null, website: l.website, location: l.location, search_locations: l.locations, location_confirmed: l.location_confirmed,
    followers: l.followers === null ? null : Number(l.followers), keywords: l.keywords, match_reason: l.match_reason, status: l.status,
    discovered_at: shortDate(l.discovered_at), times_seen: l.times_seen, biography: l.biography ? l.biography.slice(0, 280) : null,
  };
}

function runText(r, assistUrl) {
  const { run, leads } = r;
  const p = run.progress || {};
  const lines = [
    `Run ${run.id}: ${run.status}${r.active ? ' (still running)' : ''}`,
    `Keywords: ${(run.keywords || []).join(', ')}${run.params?.locations?.length ? ` | Locations: ${run.params.locations.join(', ')}` : ''}`,
    `Profiles opened: ${run.profiles_visited} | accounts seen in search: ${run.accounts_found} | NEW leads saved: ${run.leads_new} | already known: ${run.leads_seen_before}`,
  ];
  if (p.phase && r.active) lines.push(`Now: ${p.phase}`);
  if (p.note) lines.push(`Note: ${p.note}`);
  if (run.error) lines.push(`Problem: ${run.error}`);
  if (p.skipped?.length) lines.push(`Skipped ${p.skipped.length} (e.g. ${p.skipped.slice(0, 3).map((s) => `${s.username ? '@' + s.username : s.query}: ${s.reason}`).join('; ')})`);
  const fresh = leads.filter((l) => l.was_new);
  if (fresh.length) lines.push('New leads: ' + fresh.slice(0, 10).map((l) => `@${l.username} [${l.contact_status === 'FOUND' ? [l.email, l.phone, l.whatsapp].filter(Boolean).join(' / ') : l.contact_status === 'NOT_FOUND' ? 'contact: not found' : 'contact: scan incomplete'}]`).join('; '));
  if (run.status === 'NEEDS_HUMAN') lines.push(`Action needed: ${loginHint()} Then start the search again.`);
  else if (r.active) lines.push('Still working — call instagram_get_run again in ~30-60 seconds.');
  else if (run.status === 'COMPLETED') lines.push('Next: instagram_export to get the Excel/CSV of the new leads.');
  return lines.join('\n');
}

async function waitForRun(id, seconds) {
  const until = Date.now() + seconds * 1000;
  let r;
  do {
    await new Promise((x) => setTimeout(x, 2000));
    r = await jobs.get(id);
  } while (r && r.active && Date.now() < until);
  return r;
}

export function buildTools() {
  const assistUrl = `${cfg.publicUrl}/assist`;
  const T = [];
  const add = (name, title, description, inputSchema, annotations, handler) => T.push({ name, title, description, inputSchema, annotations, handler });

  add('instagram_check_connection', 'Check connection', 'Checks the database, the browser (or the laptop worker) and the saved Instagram session. Use deep=true to actually open Instagram in the browser and verify the login (slower, uses the browser).',
    obj({ deep: { type: 'boolean', description: 'Open Instagram and verify login. Default false.' } }), RO_WEB, async (a) => {
      const remote = cfg.browserMode === 'remote';
      const out = { server: { version: cfg.version, public_url: cfg.publicUrl, node: process.version, browser_mode: cfg.browserMode }, database: {}, browser: remote ? await workerStatus().catch(() => ({ online: false })) : bm.status(), instagram: {} };
      try {
        const r = (await q('select now() as now, (select max(version) from schema_migrations) as schema_version, (select count(*)::int from leads) as leads')).rows[0];
        out.database = { ok: true, schema_version: r.schema_version, leads_stored: r.leads };
      } catch (e) { out.database = { ok: false, error: e.message }; }
      const s = await bm.sessionRow().catch(() => null);
      out.instagram = { credentials_in_env: !!(cfg.ig.username && cfg.ig.password), saved_session: s ? { status: s.status, has_state: s.has_state, last_ok_at: shortDate(s.last_ok_at), note: s.note } : { status: 'NONE' } };
      if (a.deep) {
        const r = await runBrowserAction('deep_check', {});
        out.instagram.deep_check = r.isError ? { ok: false, state: r.text } : r.data;
        if (remote) out.browser = await workerStatus().catch(() => out.browser); else out.browser = bm.status();
      }
      const dc = out.instagram.deep_check;
      const b = out.browser;
      const text = [`Database: ${out.database.ok ? `OK (schema v${out.database.schema_version}, ${out.database.leads_stored} leads stored)` : 'FAILED - ' + out.database.error}`,
        remote ? `Laptop worker: ${b.online ? `ONLINE (seen ${b.last_seen_s_ago}s ago)` : 'OFFLINE - start it on your laptop (start-worker)'}` : `Browser: ${b.running ? 'running' : 'not running (starts on demand)'}`,
        `Instagram session: ${dc ? (dc.ok ? 'LOGGED IN (verified live)' : `NOT usable: ${dc.state}`) : out.instagram.saved_session.status + (a.deep ? '' : ' (not verified live; pass deep=true)')}`,
        (!dc?.ok) ? loginHint() : null].filter(Boolean).join('\n');
      return ok(text, out);
    });

  add('instagram_get_browser_status', 'Browser status', 'Reports the browser process (or laptop worker), saved session, current run and daily safety budget.', obj(), RO, async () => {
    const used = (await q("select coalesce(sum(profiles_visited),0)::int as n from search_runs where coalesce(started_at, created_at) >= now() - interval '24 hours'")).rows[0].n;
    const active = (await q("select id, status from search_runs where status in ('QUEUED','RUNNING') order by created_at desc limit 1")).rows[0] || null;
    const remote = cfg.browserMode === 'remote';
    const data = { mode: cfg.browserMode, browser: remote ? await workerStatus() : bm.status(), session: await bm.sessionRow(), active_run: active, profile_visits_last_24h: used, daily_budget: cfg.limits.dailyProfileBudget };
    const where = remote ? `Laptop worker ${data.browser.online ? 'online' : 'OFFLINE'}` : `Browser ${data.browser.running ? 'running' : 'idle (closed to save memory)'}`;
    return ok(`${where}; session ${data.session?.status || 'NONE'}; ${used}/${cfg.limits.dailyProfileBudget} profile visits in the last 24h; active run: ${active ? `${active.id} (${active.status})` : 'none'}.`, data);
  });

  add('instagram_assist_link', 'Login help', 'Explains how the owner logs in to Instagram or passes a verification check by hand.', obj(), RO, async () => {
    const remote = cfg.browserMode === 'remote';
    return ok(remote ? 'The browser runs on your laptop. Start the laptop worker (start-worker), log in to Instagram in the Chrome window it opens, and finish any verification there.' : `Open ${assistUrl} and enter the owner passphrase. You will see the server browser live: type the Instagram login, complete any verification, then press "Save session".`, { mode: cfg.browserMode, url: remote ? null : assistUrl });
  });

  add('instagram_search_leads', 'Search Instagram for leads', 'Searches Instagram directly (real browser) for each keyword, optionally combined with each location, opens the matching public profiles, scans bio and recent posts for public emails/phone numbers, and stores every account (status DISCOVERED). Already-known accounts are never duplicated. Returns quickly with the run status; poll with instagram_get_run.',
    obj({
      keywords: { type: 'array', items: { type: 'string', minLength: 2, maxLength: 120 }, minItems: 1, maxItems: 6, description: 'One or more search keywords, e.g. ["real estate agents","luxury property consultants"].' },
      locations: { type: 'array', items: { type: 'string', minLength: 2, maxLength: 80 }, maxItems: 4, description: 'Optional locations combined with every keyword, e.g. ["Dubai","Abu Dhabi"].' },
      location_match: { type: 'string', enum: ['prefer', 'strict'], description: 'strict = keep only accounts that mention the location (bio, name, business address, post location tags/captions). prefer (default) = keep all and flag Location Confirmed yes/no.' },
      max_profiles: { type: 'integer', minimum: 1, maximum: 40, description: `Max NEW profiles to open in this run (default ${cfg.limits.defaultProfiles}, kept low to protect the Instagram account).` },
      posts_to_scan: { type: 'integer', minimum: 1, maximum: 24, description: `Recent posts whose captions are scanned for contacts (default ${cfg.limits.postsToScan}).` },
      wait_seconds: { type: 'integer', minimum: 0, maximum: 45, description: 'How long to wait for progress before answering (default 20).' },
    }, ['keywords']), RW_WEB, async (a) => {
      const { id } = await jobs.start({ keywords: a.keywords, locations: a.locations || [], maxProfiles: a.max_profiles, postsToScan: a.posts_to_scan, locationMatch: a.location_match || 'prefer' });
      const r = await waitForRun(id, a.wait_seconds ?? 20);
      const w = cfg.browserMode === 'remote' ? await workerStatus().catch(() => null) : null;
      const offline = w && !w.online && r.active ? '\nThe laptop worker is OFFLINE: the search is queued and starts when you run start-worker on your laptop.' : '';
      return ok(runText(r, assistUrl) + offline, { run_id: id, status: r.run.status, progress: r.run.progress, counts: { opened: r.run.profiles_visited, new_leads: r.run.leads_new, already_known: r.run.leads_seen_before } });
    });

  add('instagram_get_run', 'Get search run', 'Status and results of a search run (latest run if run_id is omitted).', obj({ run_id: { type: 'string', maxLength: 64 } }), RO, async (a) => {
    const r = await jobs.get(a.run_id);
    return r ? ok(runText(r, assistUrl), { run: r.run, sample_leads: r.leads }) : bad('No such run.');
  });

  add('instagram_cancel_run', 'Cancel search run', 'Stops the running search after the profile it is currently reading. Leads already found are kept.', obj({ run_id: { type: 'string', maxLength: 64 } }), RW_DB, async (a) =>
    (await jobs.cancel(a.run_id)) ? ok('Cancel requested; the run stops after the current profile. Everything found so far is kept.') : bad('No matching active run.'));

  add('instagram_search_accounts', 'Search accounts (preview)', 'Uses the Instagram search box and lists the matching accounts WITHOUT opening profiles or saving anything. Shows whether each is new, already discovered, or already delivered.',
    obj({ keyword: { type: 'string', minLength: 2, maxLength: 120 }, location: { type: 'string', maxLength: 80 }, max_results: { type: 'integer', minimum: 1, maximum: 50 } }, ['keyword']), RO_WEB, (a) => runBrowserAction('search_accounts', a));

  const profileTool = (name, title, description) => add(name, title, description,
    obj({ username: { type: 'string', minLength: 1, maxLength: 200, description: 'Instagram username, @handle or profile URL.' }, keyword: { type: 'string', maxLength: 120 }, location: { type: 'string', maxLength: 80 }, posts_to_scan: { type: 'integer', minimum: 1, maximum: 24 }, save: { type: 'boolean', description: 'Store the account and its contacts in the database (default true).' } }, ['username']), RW_WEB, (a) => runBrowserAction('browse_profile', a));
  profileTool('instagram_browse_profile', 'Browse a profile', 'Opens one public profile in the browser, extracts its details and scans bio + recent posts for public contacts. Saves it as a lead unless save=false.');
  profileTool('instagram_extract_contacts', 'Scan profile for contacts', 'Re-scans one profile (bio, business contact fields, recent post captions) for public emails/phones/WhatsApp and stores the result. Says "not found" only after a complete scan.');

  add('instagram_list_leads', 'List collected leads', 'Read-only view of everything collected (any status). Never marks anything as delivered. Supports search, keyword/location/category/contact filters, sorting and paging.',
    obj({ ...FILTERS, status: { type: 'string', enum: ['all', 'DISCOVERED', 'DELIVERED'], description: 'Default all.' }, sort: { type: 'string', enum: ['discovered_at', 'followers', 'full_name', 'username', 'times_seen', 'last_seen_at'] }, order: { type: 'string', enum: ['asc', 'desc'] }, limit: { type: 'integer', minimum: 1, maximum: 200 }, offset: { type: 'integer', minimum: 0 } }), RO, async (a) => {
      const r = await listLeads({ filters: { ...pickFilters(a), status: a.status }, sort: a.sort, order: a.order, limit: a.limit ?? 25, offset: a.offset ?? 0 });
      const rows = r.rows.map(leadView);
      return ok(`${r.total} matching leads (showing ${rows.length} from offset ${r.offset}).\n` + rows.map((l) => `@${l.username} | ${l.full_name || ''} | ${l.email} | ${l.phone} | ${l.status}`).join('\n'), { total: r.total, leads: rows });
    });

  add('instagram_search_history', 'Search history', 'Recent search runs and every keyword used so far.', obj({ limit: { type: 'integer', minimum: 1, maximum: 100 } }), RO, async (a) => {
    const h = await searchHistory(a.limit ?? 20);
    return ok(`${h.runs.length} recent runs, ${h.keywords.length} keywords.\n` + h.runs.map((r) => `${shortDate(r.created_at)} ${r.status} [${r.keywords.join(', ')}] new=${r.leads_new} known=${r.leads_seen_before} (${r.id})`).join('\n'), h);
  });

  add('instagram_export', 'Export leads (Excel / CSV)', 'Creates a downloadable Excel and/or CSV. scope "new" (default) contains ONLY leads never delivered before; they become DELIVERED when the file is downloaded (or confirmed). scope "history" is a read-only copy of previously collected leads and changes nothing. Filters let you export selected leads (keyword, location, category, contact info, specific usernames).',
    obj({ ...FILTERS, scope: { type: 'string', enum: ['new', 'history'] }, formats: { type: 'array', items: { type: 'string', enum: ['xlsx', 'csv'] }, minItems: 1, maxItems: 2 }, limit: { type: 'integer', minimum: 1, maximum: 5000 }, include_incomplete: { type: 'boolean', description: 'Also export leads whose contact scan is incomplete (default false: they stay undelivered until rescanned).' } }), RW_DB, async (a) => {
      const r = await createExport({ scope: a.scope || 'new', formats: a.formats || ['xlsx', 'csv'], filters: pickFilters(a), limit: a.limit ?? 500, includeIncomplete: !!a.include_incomplete });
      if (!r.count) return ok(a.scope === 'history' ? 'No collected leads match those filters.' : 'No new (undelivered) leads match. Everything matching was already delivered, is waiting in a pending export, or has an incomplete contact scan (use include_incomplete=true to include those).', { count: 0 });
      const links = Object.fromEntries(r.formats.map((f) => [f, signedUrl(`/dl/${r.id}.${f}`, 'dl', `${r.id}.${f}`)]));
      const rule = r.scope === 'new' ? `These ${r.count} leads become permanently DELIVERED when a file is downloaded. If you get the data another way, call instagram_confirm_delivery with export_id ${r.id}. Unused exports expire after ${cfg.exportTtlHours}h and release the leads.` : 'History copy: no lead status was changed.';
      return ok(`Export ${r.id} (${r.scope}): ${r.count} leads - ${r.summary.with_email} with email, ${r.summary.with_phone} with phone, ${r.summary.with_whatsapp} with WhatsApp, ${r.summary.contact_not_found} "not found".\n${Object.entries(links).map(([f, u]) => `${f.toUpperCase()}: ${u}`).join('\n')}\n${rule}`, { export_id: r.id, scope: r.scope, count: r.count, links, summary: r.summary, expires_at: r.expiresAt });
    });

  add('instagram_confirm_delivery', 'Confirm delivery', 'Marks an export\'s leads as DELIVERED (permanent) when you received the data without downloading the file. Idempotent.', obj({ export_id: { type: 'string', minLength: 36, maxLength: 36 } }, ['export_id']), RW_DB, async (a) => {
    const info = await exportInfo(a.export_id);
    if (!info) return bad('Unknown export.');
    if (info.scope !== 'new') return bad('History exports do not deliver leads.');
    const n = await deliverExport(a.export_id, 'confirmed');
    return ok(n ? `${n} leads are now permanently DELIVERED and will never be exported as new again.` : 'Already delivered; nothing changed.');
  });

  add('instagram_cancel_export', 'Cancel export', 'Cancels a not-yet-delivered export and releases its leads so they can be exported again.', obj({ export_id: { type: 'string', minLength: 36, maxLength: 36 } }, ['export_id']), RW_DB, async (a) => {
    const info = await exportInfo(a.export_id);
    if (!info) return bad('Unknown export.');
    if (info.status === 'DELIVERED') return bad('That export was already delivered and cannot be cancelled.');
    const n = await cancelExport(a.export_id);
    return ok(`Export cancelled; ${n} leads released.`);
  });

  add('instagram_get_statistics', 'Statistics', 'Totals by status and contact result, top keywords and locations, runs and exports.', obj(), RO, async () => {
    const s = await statistics();
    const L = s.leads;
    return ok(`Leads: ${L.total} (discovered ${L.discovered}, delivered ${L.delivered}). Contacts: ${L.contact_found} found, ${L.contact_not_found} not found, ${L.scan_incomplete} scan incomplete. With email ${L.with_email}, phone ${L.with_phone}, WhatsApp ${L.with_whatsapp}. Runs: ${s.search_runs.total}. Exports: ${s.exports.total} (${s.exports.delivered} delivered, ${s.exports.pending} pending).`, s);
  });

  add('instagram_backup', 'Backup database', 'Creates a one-hour download link for a full JSON backup of all leads, contacts, runs and exports (keep it off-site; the free database only keeps a few hours of point-in-time history).', obj(), RO, async () =>
    ok(`Backup link (valid 1 hour): ${signedUrl('/backup.json', 'dl', 'backup', 3600)}`));

  add('instagram_self_test', 'Run self-test', 'Runs the built-in checks against the live database (deduplication, delivery rules, permanence guards, contact statuses, location tagging) inside a transaction that is rolled back, plus export-format and extractor checks. Does not use Instagram.', obj(), RO, async () => {
    const r = await runSelfTest();
    const failed = r.filter((x) => !x.ok);
    return { text: `${r.length - failed.length}/${r.length} checks passed.\n` + r.map((x) => `${x.ok ? 'PASS' : 'FAIL'} ${x.name}${x.detail ? ' - ' + x.detail : ''}`).join('\n'), data: { checks: r }, isError: failed.length > 0 };
  });

  return T;
}
