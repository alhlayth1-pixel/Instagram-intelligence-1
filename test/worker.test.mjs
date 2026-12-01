import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorker } from '../src/worker.mjs';

const mkQ = (script) => { const calls = []; const q = async (sql, params) => { calls.push({ sql, params }); const hit = script.find((s) => s.match.test(sql)); return hit ? (typeof hit.rows === 'function' ? hit.rows() : { rows: hit.rows }) : { rows: [] }; }; q.calls = calls; return q; };

test('a queued command is claimed, executed and its result stored as DONE', async () => {
  const q = mkQ([{ match: /update browser_commands set status='RUNNING'/, rows: [{ id: 'c1', kind: 'deep_check', args: {} }] }]);
  const w = makeWorker({ q, runAction: async (k, a) => ({ text: 'ok ' + k, data: { ok: true } }), jobs: { claimQueuedRun: async () => assert.fail('must not look for runs while a command is waiting') } });
  assert.equal(await w.tick(), true);
  const done = q.calls.find((c) => /status='DONE'/.test(c.sql));
  assert.ok(done); assert.deepEqual(JSON.parse(done.params[1]), { text: 'ok deep_check', data: { ok: true } });
});
test('a failing command is stored as FAILED with the reason, and the worker survives', async () => {
  const q = mkQ([{ match: /update browser_commands set status='RUNNING'/, rows: [{ id: 'c2', kind: 'browse_profile', args: { username: 'x' } }] }]);
  const w = makeWorker({ q, runAction: async () => { throw new Error('Instagram timed out'); }, jobs: {} });
  assert.equal(await w.tick(), true);
  const failed = q.calls.find((c) => /status='FAILED', error=\$2/.test(c.sql));
  assert.equal(failed.params[1], 'Instagram timed out'); assert.equal(w.activity(), 'idle');
});
test('with no command, a queued search run is claimed and executed; with nothing queued it idles', async () => {
  let executed = null;
  const q = mkQ([]);
  const jobs = { claimQueuedRun: async () => (executed === null ? { id: 'run1', params: { a: 1 } } : null), executeClaimed: async (r) => { executed = r.id; } };
  const w = makeWorker({ q, runAction: async () => ({}), jobs });
  assert.equal(await w.tick(), true); assert.equal(executed, 'run1');
  assert.equal(await w.tick(), false);
});
test('stale commands are expired before claiming; heartbeat upserts worker info', async () => {
  const q = mkQ([]);
  const w = makeWorker({ q, runAction: async () => ({}), jobs: { claimQueuedRun: async () => null }, status: () => ({ running: false }), name: 'laptop', extra: { headed: true } });
  await w.tick(); await w.heartbeat();
  assert.match(q.calls[0].sql, /expired before the worker picked it up/);
  const hb = q.calls.find((c) => /worker_heartbeat/.test(c.sql));
  assert.equal(hb.params[0], 'laptop'); assert.equal(JSON.parse(hb.params[1]).headed, true);
});
