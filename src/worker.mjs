// Laptop worker: runs the visible Chrome browser on the owner's computer (home internet connection, real CPU/RAM)
// and takes its work from the database queue. It only makes OUTBOUND connections: no tunnel, no open port.
// The cloud server stays the single front door (Claude connection, exports, delivery rules).
import { fileURLToPath } from 'node:url';
import { cfg, workerProblems } from './config.mjs';
import { info, warn, error } from './log.mjs';

/** Core loop, with dependencies injected so it can be tested without a database or a browser. */
export function makeWorker({ q, runAction, jobs, status = () => ({}), name = 'laptop', extra = {} }) {
  let activity = 'idle';

  async function heartbeat() {
    try {
      await q('insert into worker_heartbeat (name, info) values ($1, $2::jsonb) on conflict (name) do update set last_seen = now(), info = excluded.info',
        [name, JSON.stringify({ platform: process.platform, node: process.version, activity, browser: status(), ...extra })]);
    } catch (e) { warn('heartbeat_failed', { message: e.message }); }
  }

  async function claimCommand() {
    await q("update browser_commands set status='FAILED', error='expired before the worker picked it up', finished_at=now() where status='QUEUED' and created_at < now() - interval '3 minutes'");
    return (await q("update browser_commands set status='RUNNING', started_at=now() where id = (select id from browser_commands where status='QUEUED' order by created_at limit 1 for update skip locked) returning id, kind, args")).rows[0] || null;
  }

  /** One scheduling step. Returns true when it did some work. */
  async function tick() {
    const cmd = await claimCommand();
    if (cmd) {
      activity = `command ${cmd.kind}`;
      info('command_start', { kind: cmd.kind });
      try {
        const res = await runAction(cmd.kind, cmd.args);
        await q("update browser_commands set status='DONE', result=$2::jsonb, finished_at=now() where id=$1::uuid", [cmd.id, JSON.stringify(res)]);
      } catch (e) {
        warn('command_failed', { kind: cmd.kind, message: e.message });
        await q("update browser_commands set status='FAILED', error=$2, finished_at=now() where id=$1::uuid", [cmd.id, String(e.message).slice(0, 500)]);
      } finally { activity = 'idle'; }
      return true;
    }
    const run = await jobs.claimQueuedRun();
    if (run) {
      activity = `search run ${run.id}`;
      info('run_claimed', { id: run.id });
      try { await jobs.executeClaimed(run); } finally { activity = 'idle'; }
      return true;
    }
    return false;
  }
  return { heartbeat, tick, claimCommand, activity: () => activity };
}

async function main() {
  const problems = workerProblems();
  if (problems.length) { error('config_invalid', { problems }); process.exit(1); }
  const [{ migrate, q, closeDb }, bm, actions, { jobs }] = await Promise.all([import('./db.mjs'), import('./browser/manager.mjs'), import('./actions.mjs'), import('./jobs.mjs')]);
  info('worker_starting', { name: cfg.workerName, headed: cfg.headed, channel: cfg.browserChannel || 'bundled' });
  for (let attempt = 1; ; attempt++) {
    try { await migrate(); break; } catch (e) {
      error('database_unreachable', { attempt, message: e.message });
      if (attempt >= 5) { error('giving_up', { hint: 'Check DATABASE_URL in env.txt and your internet connection.' }); process.exit(1); }
      await new Promise((r) => setTimeout(r, 4000 * attempt));
    }
  }
  await jobs.recoverOnStart(); // a previous worker process died in the middle of a run
  const w = makeWorker({ q, runAction: actions.run, jobs, status: bm.status, name: cfg.workerName, extra: { headed: cfg.headed, channel: cfg.browserChannel || 'bundled' } });
  const hb = setInterval(w.heartbeat, 30_000);
  await w.heartbeat();
  console.log('\nWorker is running. Leave this window open. Use Claude as usual; searches start here automatically.\n');

  let stopping = false, lastWork = Date.now();
  const stop = async (sig) => {
    if (stopping) return; stopping = true; clearInterval(hb);
    info('worker_stopping', { signal: sig });
    setTimeout(() => process.exit(1), 15_000).unref();
    await jobs.shutdown().catch(() => {});
    await bm.close().catch(() => {});
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('unhandledRejection', (e) => error('unhandled_rejection', { message: String(e?.message || e) }));

  while (!stopping) {
    try {
      if (await w.tick()) { lastWork = Date.now(); continue; }
    } catch (e) { error('worker_loop_error', { message: e.message }); await new Promise((r) => setTimeout(r, 10_000)); }
    await new Promise((r) => setTimeout(r, Date.now() - lastWork < 60_000 ? 4000 : 12_000)); // gentle polling keeps the free database mostly asleep
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
