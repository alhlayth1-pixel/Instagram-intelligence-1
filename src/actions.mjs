// Live browser actions (used by MCP tools directly when the browser is local, or by the laptop worker when remote).
// Each returns the same shape as a tool result: { text, data?, isError? }.
import { cfg } from './config.mjs';
import * as bm from './browser/manager.mjs';
import * as ig from './browser/instagram.mjs';
import { ensureLoggedIn, loginHint } from './browser/session.mjs';
import { analyzeProfile, buildQuery } from './jobs.mjs';
import { saveLead, getKnownLeads } from './leads.mjs';
import { normUsername } from './normalize.mjs';

const ok = (text, data) => ({ text, data });
const bad = (text, data) => ({ text, data, isError: true });

async function deepCheck(page) {
  const r = await ensureLoggedIn(page);
  return ok(r.ok ? 'Instagram session is logged in.' : `Instagram session not usable: ${r.state}. ${loginHint()}`, { ok: r.ok, state: r.ok ? 'ok' : r.state, page: await ig.pageDiagnostics(page) });
}

async function searchPreview(page, a) {
  const login = await ensureLoggedIn(page);
  if (!login.ok) return bad(`Instagram session is not usable (${login.state}). ${loginHint()}`);
  const query = buildQuery(a.keyword, a.location || null);
  const found = await ig.searchAccounts(page, query, { max: a.max_results ?? 25, exclude: [cfg.ig.username] });
  const known = await getKnownLeads(found.map((f) => f.username));
  const rows = found.map((f) => ({ username: f.username, display: f.display, state: known.get(f.username)?.status === 'DELIVERED' ? 'already delivered' : known.get(f.username) ? 'already discovered' : 'new' }));
  return ok(`Instagram search "${query}": ${rows.length} accounts (${rows.filter((r) => r.state === 'new').length} new).\n` + rows.map((r) => `@${r.username} - ${r.display} [${r.state}]`).join('\n'), { query, accounts: rows });
}

async function browseProfile(page, a) {
  const u = normUsername(a.username);
  if (!u) return bad('That is not a valid Instagram username.');
  const login = await ensureLoggedIn(page);
  if (!login.ok) return bad(`Instagram session is not usable (${login.state}). ${loginHint()}`);
  const prof = await ig.openProfile(page, u, { postsToScan: a.posts_to_scan ?? cfg.limits.postsToScan });
  if (prof.state === 'not_found') return bad(`@${u} does not exist or is not available.`);
  if (prof.state === 'private' || prof.is_private) return bad(`@${u} is a private account; only public information is collected.`);
  if (['challenge', 'login_wall', 'rate_limited'].includes(prof.state)) return bad(`Instagram showed "${prof.state}". ${prof.state === 'rate_limited' ? 'Wait a while before retrying.' : loginHint()}`);
  const an = analyzeProfile(prof, { keyword: a.keyword || null, location: a.location || null });
  let saved = null;
  if (a.save !== false) saved = await saveLead({ keyword: a.keyword || null, location: a.location || null, lead: an.lead, contacts: an.contacts, complete: an.complete, postsScanned: prof.postsScanned });
  const scan = an.contacts.length ? 'FOUND' : an.complete ? 'NOT_FOUND' : 'SCAN_INCOMPLETE';
  const view = { username: u, profile_url: `${ig.IG}/${u}/`, full_name: prof.full_name, category: prof.category, biography: prof.biography, website: prof.external_url, followers: prof.followers, address: prof.address,
    contacts: an.contacts.map((c) => ({ kind: c.kind, value: c.value, source: c.source, post: c.source_ref })),
    contact_scan: scan === 'NOT_FOUND' ? `not found (bio and ${prof.postsScanned} recent posts scanned)` : scan === 'SCAN_INCOMPLETE' ? 'scan incomplete' : 'found',
    posts_scanned: prof.postsScanned, extraction: prof.sources, saved: saved ? { lead_id: saved.leadId, new_lead: saved.isNew, status: saved.status } : null };
  return ok(`@${u}: ${view.full_name || ''} ${view.category ? '(' + view.category + ')' : ''}\nContacts: ${an.contacts.length ? an.contacts.map((c) => `${c.kind} ${c.value} [${c.source}]`).join('; ') : view.contact_scan}\n${saved ? `Saved as ${saved.status}${saved.isNew ? ' (new lead)' : ' (already in database)'}` : 'Not saved.'}`, view);
}

const HANDLERS = { deep_check: deepCheck, search_accounts: searchPreview, browse_profile: browseProfile };
export const KINDS = Object.keys(HANDLERS);
export function run(kind, args) {
  const h = HANDLERS[kind];
  if (!h) throw new Error(`unknown browser action: ${kind}`);
  return bm.withBrowser((page) => h(page, args || {}));
}
