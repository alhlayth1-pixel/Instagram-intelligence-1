// PostgreSQL access (Neon). All durable state lives here; nothing durable lives on the Render filesystem.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { cfg } from './config.mjs';
import { info, warn, error } from './log.mjs';

export const pool = new pg.Pool({
  connectionString: cfg.databaseUrl,
  max: 4,
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 20000,
  keepAlive: true,
});
pool.on('error', (e) => error('pg_pool_error', { message: e.message }));

const TRANSIENT = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|terminat|Connection terminated|timeout/i;

/** Query with one retry for transient connection errors (Neon compute may be waking from idle). */
export async function q(text, params) {
  try {
    return await pool.query(text, params);
  } catch (e) {
    if (TRANSIENT.test(String(e.message))) {
      warn('pg_retry', { message: e.message });
      await new Promise((r) => setTimeout(r, 1500));
      return pool.query(text, params);
    }
    throw e;
  }
}

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    try { await c.query('rollback'); } catch { /* connection already gone */ }
    throw e;
  } finally {
    c.release();
  }
}

export async function migrate() {
  const sql = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await tx(async (c) => {
    await c.query('select pg_advisory_xact_lock(727001)');
    await c.query(sql);
  });
  const { rows } = await q('select max(version) as v from schema_migrations');
  info('schema_ready', { version: rows[0].v });
}

export async function recordEvent(level, event, detail) {
  try {
    await q('insert into app_events (level, event, detail) values ($1,$2,$3)', [level, event, detail ? JSON.stringify(detail) : null]);
  } catch (e) {
    warn('event_not_recorded', { event, message: e.message });
  }
}

export async function closeDb() {
  try { await pool.end(); } catch { /* ignore */ }
}
