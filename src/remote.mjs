// Dispatches live browser actions: in-process (browser on this server) or via the database queue (browser on the laptop worker).
import { cfg } from './config.mjs';
import { q } from './db.mjs';
import { jobs } from './jobs.mjs';
import * as actions from './actions.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const ONLINE_WITHIN_S = 90;

export async function workerStatus() {
  const r = (await q('select name, info, extract(epoch from (now() - last_seen))::int as age from worker_heartbeat order by last_seen desc limit 1')).rows[0];
  return r ? { name: r.name, online: r.age < ONLINE_WITHIN_S, last_seen_s_ago: r.age, info: r.info } : { online: false, last_seen_s_ago: null };
}

export async function runBrowserAction(kind, args, { waitMs = 60_000 } = {}) {
  if (cfg.browserMode !== 'remote') {
    if (jobs.current()) return { text: 'A search run is using the browser right now; try again when it finishes.', isError: true };
    return actions.run(kind, args);
  }
  const w = await workerStatus();
  if (!w.online) return { text: 'The laptop worker is not running. Start it on your laptop (start-worker), then try again.', isError: true };
  const id = (await q('insert into browser_commands (kind, args) values ($1, $2::jsonb) returning id', [kind, JSON.stringify(args || {})])).rows[0].id;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(1500);
    const r = (await q('select status, result, error from browser_commands where id = $1::uuid', [id])).rows[0];
    if (r.status === 'DONE') return r.result;
    if (r.status === 'FAILED') return { text: `Browser action failed: ${r.error}`, isError: true };
  }
  return { text: 'The laptop browser is still working on this (it may be waiting for you to log in to Instagram in its Chrome window). Check the laptop, then try again.', isError: true };
}
