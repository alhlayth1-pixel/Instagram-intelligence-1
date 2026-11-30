// Lead persistence layer. Deduplication, delivery state and permanence rules live in the database
// (see db/schema.sql); this module is the thin, parameterised access layer on top.
import { q, tx } from './db.mjs';
import { cfg } from './config.mjs';
import { toCsv, toXlsx } from './export.mjs';
import { normKeyword, normUsername, clampInt } from './normalize.mjs';

const SORTS = { discovered_at: 'l.discovered_at', followers: 'l.followers', full_name: 'l.full_name', username: 'l.username_norm', times_seen: 'l.times_seen', last_seen_at: 'l.last_seen_at' };
const SELECT = `select l.*, (select string_agg(c.kind || ': ' || c.source || coalesce(' ' || c.source_ref, ''), '; ' order by c.id) from lead_contacts c where c.lead_id = l.id) as contact_sources from leads l`;
const like = (s) => `%${String(s).trim().replace(/[\\%_]/g, '\\$&')}%`;

/** Builds a parameterised WHERE clause list from user filters. */
export function buildWhere(f = {}, params = []) {
  const w = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (f.status && String(f.status).toLowerCase() !== 'all') w.push(`l.status = ${p(String(f.status).toUpperCase())}`);
  if (f.q) { const t = p(like(f.q)); w.push(`(l.username_norm ilike ${t} or l.full_name ilike ${t} or l.biography ilike ${t} or l.category ilike ${t} or l.business_info ilike ${t} or l.email ilike ${t})`); }
  if (f.keyword) w.push(`exists (select 1 from unnest(l.keywords) k where k ilike ${p(like(normKeyword(f.keyword)))})`);
  if (f.location) { const t = p(like(normKeyword(f.location))); w.push(`(l.location ilike ${t} or exists (select 1 from unnest(l.locations) k where k ilike ${t}))`); }
  if (f.category) w.push(`l.category ilike ${p(like(f.category))}`);
  if (f.has_email) w.push('l.email is not null');
  if (f.has_phone) w.push('l.phone is not null');
  if (f.has_whatsapp) w.push('l.whatsapp is not null');
  if (f.has_any_contact) w.push("l.contact_status = 'FOUND'");
  if (f.contact_status) w.push(`l.contact_status = ${p(String(f.contact_status).toUpperCase())}`);
  if (f.min_followers != null && Number.isFinite(Number(f.min_followers))) w.push(`l.followers >= ${p(Number(f.min_followers))}`);
  if (f.since) { const d = new Date(f.since); if (!Number.isNaN(d.getTime())) w.push(`l.discovered_at >= ${p(d)}`); }
  if (f.run_id) w.push(`l.id in (select lead_id from search_run_leads where run_id = ${p(f.run_id)}::uuid)`);
  if (Array.isArray(f.usernames) && f.usernames.length) w.push(`l.username_norm = any(${p(f.usernames.map(normUsername).filter(Boolean))}::text[])`);
  if (Array.isArray(f.lead_ids) && f.lead_ids.length) w.push(`l.id = any(${p(f.lead_ids.map(Number).filter(Number.isFinite))}::bigint[])`);
  return w;
}

export async function listLeads({ filters = {}, sort = 'discovered_at', order = 'desc', limit = 50, offset = 0 } = {}) {
  const params = [];
  const w = buildWhere(filters, params);
  const where = w.length ? 'where ' + w.join(' and ') : '';
  const lim = clampInt(limit, 1, 500, 50);
  const off = clampInt(offset, 0, 1e9, 0);
  const col = SORTS[sort] || SORTS.discovered_at;
  const dir = String(order).toLowerCase() === 'asc' ? 'asc' : 'desc';
  const total = (await q(`select count(*)::int as n from leads l ${where}`, params)).rows[0].n;
  const { rows } = await q(`${SELECT} ${where} order by ${col} ${dir} nulls last, l.id ${dir} limit ${lim} offset ${off}`, params);
  return { total, rows, limit: lim, offset: off };
}

export async function getKnownLeads(usernames) {
  if (!usernames.length) return new Map();
  const { rows } = await q('select id, username_norm, status, contact_status from leads where username_norm = any($1::text[])', [usernames]);
  return new Map(rows.map((r) => [r.username_norm, r]));
}

/** Persist (or merge) one lead immediately, as DISCOVERED. Safe to call repeatedly. */
export async function saveLead({ runId = null, keyword = null, location = null, lead, contacts = null, complete = false, postsScanned = 0 }) {
  return tx(async (c) => {
    const r = (await c.query('select * from ingest_lead($1::jsonb, $2::uuid, $3)', [JSON.stringify(lead), runId, keyword])).rows[0];
    if (location) await c.query('select tag_location($1, $2, $3)', [r.lead_id, location, lead.location_confirmed ?? null]);
    let contactStatus = null;
    if (contacts) contactStatus = (await c.query('select record_contacts($1, $2::jsonb, $3, $4) as s', [r.lead_id, JSON.stringify(contacts), complete, postsScanned])).rows[0].s;
    return { leadId: Number(r.lead_id), isNew: r.is_new, status: r.lead_status, contactStatus };
  });
}

/** Known lead met again (no browsing needed): remember keyword/location sighting, never change delivery state. */
export async function touchSeen({ runId, keyword, location, username }) {
  return saveLead({ runId, keyword, location, lead: { username_norm: username } });
}

export async function statistics() {
  const one = async (sql, params) => (await q(sql, params)).rows;
  const [totals] = await one(`select count(*)::int as total, count(*) filter (where status='DISCOVERED')::int as discovered, count(*) filter (where status='DELIVERED')::int as delivered,
      count(*) filter (where contact_status='FOUND')::int as contact_found, count(*) filter (where contact_status='NOT_FOUND')::int as contact_not_found,
      count(*) filter (where contact_status='SCAN_INCOMPLETE')::int as scan_incomplete, count(*) filter (where contact_status='NOT_SCANNED')::int as not_scanned,
      count(*) filter (where email is not null)::int as with_email, count(*) filter (where phone is not null)::int as with_phone, count(*) filter (where whatsapp is not null)::int as with_whatsapp,
      count(*) filter (where status='DISCOVERED' and reserved_export_id is not null)::int as reserved_in_pending_export from leads`);
  const byKeyword = await one(`select k as keyword, count(*)::int as leads from leads, unnest(keywords) k group by k order by leads desc limit 20`);
  const byLocation = await one(`select k as location, count(*)::int as leads from leads, unnest(locations) k group by k order by leads desc limit 20`);
  const [runs] = await one(`select count(*)::int as total, max(created_at) as last_run from search_runs`);
  const [exports] = await one(`select count(*)::int as total, count(*) filter (where status='DELIVERED')::int as delivered, count(*) filter (where status='CREATED' and scope='new')::int as pending from exports`);
  return { leads: totals, by_keyword: byKeyword, by_location: byLocation, search_runs: runs, exports };
}

export async function searchHistory(limit = 20) {
  const runs = (await q(`select id, keywords, status, params, created_at, started_at, finished_at, profiles_visited, accounts_found, leads_new, leads_seen_before, error from search_runs order by created_at desc limit $1`, [clampInt(limit, 1, 100, 20)])).rows;
  const keywords = (await q('select keyword, times_used, first_used_at, last_used_at from keywords order by last_used_at desc limit 50')).rows;
  return { runs, keywords };
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');

/**
 * scope "new": reserves the not-yet-delivered leads matching the filters for this export (so a parallel export can't
 *   hand out the same lead). They only become DELIVERED when the file is really downloaded or delivery is confirmed.
 * scope "history": read-only snapshot of already collected leads; never changes any status.
 */
export async function createExport({ scope = 'new', formats = ['xlsx', 'csv'], filters = {}, limit = 500, includeIncomplete = false }) {
  const fm = [...new Set(formats.filter((f) => f === 'xlsx' || f === 'csv'))];
  if (!fm.length) throw new Error('formats must include xlsx and/or csv');
  const lim = clampInt(limit, 1, 5000, 500);
  const ttl = `${cfg.exportTtlHours} hours`;
  return tx(async (c) => {
    await c.query('select release_stale_exports()');
    const params = [];
    let ids;
    if (scope === 'new') {
      const w = buildWhere({ ...filters, status: 'DISCOVERED' }, params);
      w.push('l.reserved_export_id is null');
      if (!includeIncomplete) w.push("l.contact_status in ('FOUND','NOT_FOUND')");
      ids = (await c.query(`select l.id from leads l where ${w.join(' and ')} order by l.discovered_at, l.id limit ${lim} for update skip locked`, params)).rows.map((r) => Number(r.id));
    } else {
      const w = buildWhere(filters, params);
      ids = (await c.query(`select l.id from leads l ${w.length ? 'where ' + w.join(' and ') : ''} order by l.discovered_at, l.id limit ${lim}`, params)).rows.map((r) => Number(r.id));
    }
    if (!ids.length) return { count: 0 };
    const base = `${scope === 'history' ? 'history' : 'leads'}-${stamp()}`;
    const ex = (await c.query(`insert into exports (scope, formats, filters, lead_count, filename_base, expires_at) values ($1,$2,$3::jsonb,$4,$5, now() + $6::interval) returning id, expires_at`, [scope, fm, JSON.stringify(filters), ids.length, base, ttl])).rows[0];
    if (scope === 'new') {
      await c.query('insert into export_leads (export_id, lead_id) select $1::uuid, unnest($2::bigint[])', [ex.id, ids]);
      await c.query('update leads set reserved_export_id = $1::uuid where id = any($2::bigint[])', [ex.id, ids]);
    }
    const rows = (await c.query(`${SELECT} where l.id = any($1::bigint[]) order by l.discovered_at, l.id`, [ids])).rows;
    const meta = { exportId: ex.id, scope, filters, createdAt: new Date().toISOString() };
    const xlsx = fm.includes('xlsx') ? toXlsx(rows, meta) : null;
    const csv = fm.includes('csv') ? toCsv(rows) : null;
    await c.query('update exports set xlsx_bytes = $2, csv_bytes = $3 where id = $1::uuid', [ex.id, xlsx, csv]);
    return { id: ex.id, count: ids.length, formats: fm, expiresAt: ex.expires_at, filenameBase: base, scope, summary: summarize(rows) };
  });
}

function summarize(rows) {
  const s = { with_email: 0, with_phone: 0, with_whatsapp: 0, contact_found: 0, contact_not_found: 0, scan_incomplete: 0 };
  for (const r of rows) {
    if (r.email) s.with_email++;
    if (r.phone) s.with_phone++;
    if (r.whatsapp) s.with_whatsapp++;
    if (r.contact_status === 'FOUND') s.contact_found++;
    else if (r.contact_status === 'NOT_FOUND') s.contact_not_found++;
    else s.scan_incomplete++;
  }
  return s;
}

export async function getExportFile(id, ext) {
  const col = ext === 'xlsx' ? 'xlsx_bytes' : ext === 'csv' ? 'csv_bytes' : null;
  if (!col) return null;
  const { rows } = await q(`select id, scope, status, filename_base, expires_at, ${col} as bytes from exports where id = $1::uuid`, [id]);
  const r = rows[0];
  if (!r || !r.bytes) return null;
  return { id: r.id, scope: r.scope, status: r.status, expired: new Date(r.expires_at) < new Date() && r.status === 'CREATED', bytes: r.bytes, filename: `${r.filename_base}.${ext}`,
    mime: ext === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8' };
}

export async function deliverExport(id, method) {
  const { rows } = await q('select deliver_export($1::uuid, $2) as n', [id, method]);
  return rows[0].n;
}

export async function cancelExport(id) {
  const { rows } = await q('select release_stale_exports($1::uuid) as n', [id]);
  return rows[0].n;
}

export async function exportInfo(id) {
  const { rows } = await q('select id, scope, status, formats, lead_count, created_at, expires_at, delivered_at, delivery_method from exports where id = $1::uuid', [id]);
  return rows[0] || null;
}

/** Full JSON snapshot of every table that matters, for off-site backup (Neon free keeps only a few hours of history). */
export async function backupSnapshot() {
  const tables = ['leads', 'lead_contacts', 'keywords', 'search_runs', 'search_run_leads', 'exports', 'export_leads'];
  const out = { created_at: new Date().toISOString(), version: cfg.version, tables: {} };
  for (const t of tables) {
    const cols = t === 'exports' ? 'id, scope, formats, status, filters, lead_count, filename_base, created_at, expires_at, delivered_at, delivery_method' : '*';
    out.tables[t] = (await q(`select ${cols} from ${t}`)).rows;
  }
  return out;
}
