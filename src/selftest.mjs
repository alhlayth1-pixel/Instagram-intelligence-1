// Self-test run on demand against the live database. All writes happen in a transaction that is ALWAYS rolled
// back, so it leaves no trace; it proves the deployed schema + functions enforce the project rules.
import { pool } from './db.mjs';
import { extractContacts } from './contacts.mjs';
import { toCsv, toXlsx } from './export.mjs';
import { normUsername } from './normalize.mjs';
import { analyzeProfile, buildQuery } from './jobs.mjs';

export async function runSelfTest() {
  const results = [];
  const t = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });

  // pure checks
  t('username normalisation', normUsername('https://www.instagram.com/Example_Agent/?hl=en') === 'example_agent');
  t('contact extraction (email + intl phone)', (() => { const c = extractContacts('info@x.ae | +971 50 123 4567'); return c.length === 2; })());
  t('query builder adds location once', buildQuery('real estate agents', 'Dubai') === 'real estate agents dubai' && buildQuery('real estate agents dubai', 'Dubai') === 'real estate agents dubai');
  t('relevance + location evidence', (() => { const a = analyzeProfile({ username: 'a', biography: 'Luxury real estate broker in Dubai', postsComplete: true, posts: [] }, { keyword: 'real estate agents', location: 'Dubai', locationMatch: 'strict' }); return a.relevant && a.locationOk && a.locationConfirmed; })());
  const sample = [{ username: 'a', profile_url: 'https://www.instagram.com/a/', contact_status: 'NOT_FOUND', keywords: [], locations: [], status: 'DISCOVERED' }];
  t('xlsx export is a valid zip', toXlsx(sample).subarray(0, 2).toString() === 'PK');
  t('csv export says "not found" after a complete scan', toCsv(sample).toString().includes('not found'));

  // database checks (always rolled back)
  const c = await pool.connect();
  const sp = async (name, fn) => { // expect an error (guard) inside a savepoint
    await c.query('savepoint s');
    try { await fn(); await c.query('rollback to savepoint s'); return false; } catch { await c.query('rollback to savepoint s'); return true; }
  };
  try {
    await c.query('begin');
    const ing = async (u, kw, loc) => (await c.query('select * from ingest_lead($1::jsonb, null, $2)', [JSON.stringify({ username_norm: u }), kw])).rows[0];
    const a = await ing('selftest_agent', 'real estate agents');
    t('db: first sighting creates a lead', a.is_new === true);
    const a2 = await ing('selftest_agent', 'property consultants');
    t('db: same account via another keyword is NOT a new lead', a2.is_new === false && a2.lead_id === a.lead_id);
    await c.query('select tag_location($1, $2, $3)', [a.lead_id, 'Dubai', null]);
    await c.query('select tag_location($1, $2, $3)', [a.lead_id, 'Abu Dhabi', true]);
    const loc = (await c.query('select locations, location_confirmed from leads where id = $1', [a.lead_id])).rows[0];
    t('db: several search locations stay on ONE lead', loc.locations.length === 2 && loc.location_confirmed === true);
    t('db: non-normalised username rejected', await sp('norm', () => c.query("select * from ingest_lead('{\"username_norm\":\"Bad_Name\"}', null, 'x')")));

    const ex = (await c.query("insert into exports (formats, filename_base, expires_at, lead_count) values ('{csv}', 't', now() + interval '1 day', 1) returning id")).rows[0].id;
    await c.query('insert into export_leads values ($1, $2)', [ex, a.lead_id]);
    await c.query('update leads set reserved_export_id = $1 where id = $2', [ex, a.lead_id]);
    t('db: delivery marks lead DELIVERED once', (await c.query('select deliver_export($1, $2) as n', [ex, 'selftest'])).rows[0].n === 1 && (await c.query('select deliver_export($1, $2) as n', [ex, 'selftest'])).rows[0].n === 0);
    const a3 = await ing('selftest_agent', 'third keyword');
    t('db: delivered lead is remembered and stays excluded', a3.is_new === false && a3.lead_status === 'DELIVERED');
    t('db: DELIVERED can never go back to DISCOVERED', await sp('undeliver', () => c.query("update leads set status='DISCOVERED', delivered_at=null where id=$1", [a.lead_id])));
    t('db: leads cannot be deleted', await sp('delete', () => c.query('delete from leads where id=$1', [a.lead_id])));
    t('db: leads cannot be truncated', await sp('truncate', () => c.query('truncate leads')));

    const b = await ing('selftest_b', 'k'); const d = await ing('selftest_d', 'k');
    const s1 = (await c.query('select record_contacts($1, $2::jsonb, true, 12) as s', [b.lead_id, '[]'])).rows[0].s;
    const s2 = (await c.query('select record_contacts($1, $2::jsonb, false, 3) as s', [d.lead_id, '[]'])).rows[0].s;
    const s3 = (await c.query('select record_contacts($1, $2::jsonb, true, 12) as s', [b.lead_id, JSON.stringify([{ kind: 'email', value: 'hi@x.com', value_norm: 'hi@x.com', source: 'bio' }])])).rows[0].s;
    const s4 = (await c.query('select record_contacts($1, $2::jsonb, true, 12) as s', [b.lead_id, '[]'])).rows[0].s;
    t('db: complete scan with nothing => NOT_FOUND', s1 === 'NOT_FOUND', s1);
    t('db: unfinished scan => SCAN_INCOMPLETE (never a false "not found")', s2 === 'SCAN_INCOMPLETE', s2);
    t('db: contact found => FOUND and never downgraded', s3 === 'FOUND' && s4 === 'FOUND', `${s3}/${s4}`);

    const ex2 = (await c.query("insert into exports (formats, filename_base, expires_at, lead_count) values ('{xlsx}', 't2', now() - interval '1 minute', 1) returning id")).rows[0].id;
    await c.query('insert into export_leads values ($1, $2)', [ex2, d.lead_id]);
    await c.query('update leads set reserved_export_id = $1 where id = $2', [ex2, d.lead_id]);
    await c.query('select release_stale_exports()');
    const rel = (await c.query('select reserved_export_id from leads where id = $1', [d.lead_id])).rows[0];
    t('db: expired undelivered export releases its leads', rel.reserved_export_id === null);
  } catch (e) {
    t('db: self-test could not complete', false, e.message);
  } finally {
    try { await c.query('rollback'); } catch { /* connection lost: nothing to roll back */ }
    c.release();
  }
  return results;
}
