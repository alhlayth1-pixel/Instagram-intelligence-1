// Instagram Intelligence - HTTP entry point (MCP server + OAuth + downloads + human-assist + health).
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { cfg, configProblems } from './config.mjs';
import { info, warn, error } from './log.mjs';
import { createOAuth, verifyBearer, challengeHeader, pgStore, resourceUrl } from './oauth.mjs';
import { createMcp } from './mcp.mjs';
import { verifySigned } from './links.mjs';

const MAX_BODY = 1_000_000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

/** @param {{oauth:any, mcp:any, assist?:Function, db?:any, leads?:any}} deps */
export function createApp({ oauth, mcp, assist, leads, query }) {
  return async function app(req, res) {
    const started = Date.now();
    const url = new URL(req.url, cfg.publicUrl);
    const path = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.on('finish', () => { if (path !== '/healthz') info('http', { method: req.method, path, status: res.statusCode, ms: Date.now() - started }); });
    const text = (status, body, type = 'text/plain; charset=utf-8', extra = {}) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra }); res.end(body); };
    try {
      if (path === '/healthz') { // shallow on purpose: must never wake the database
        if (url.searchParams.get('deep') === '1') {
          if (!verifyBearer(req.headers.authorization).ok) return text(401, 'unauthorized');
          const r = (await query('select now() as now')).rows[0];
          return text(200, JSON.stringify({ ok: true, db: true, time: r.now }), 'application/json');
        }
        return text(200, JSON.stringify({ ok: true, version: cfg.version, uptime_s: Math.round(process.uptime()) }), 'application/json');
      }
      if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) return text(200, `Instagram Intelligence ${cfg.version}\nMCP endpoint: ${resourceUrl()}\nHuman-assist page: ${cfg.publicUrl}/assist\nHealth: ${cfg.publicUrl}/healthz\n`);

      const hasBody = req.method === 'POST' || req.method === 'PUT';
      const body = hasBody ? await readBody(req) : '';

      if (await oauth.handle(req, res, url, body, clientIp(req))) return;

      if (path === '/mcp') {
        const auth = verifyBearer(req.headers.authorization);
        if (!auth.ok) return text(401, JSON.stringify({ error: 'unauthorized', error_description: 'Bearer token required' }), 'application/json', { 'WWW-Authenticate': challengeHeader(auth.reason) });
        return mcp.handleHttp(req, res, body);
      }

      const dl = /^\/dl\/([0-9a-f-]{36})\.(xlsx|csv)$/.exec(path);
      if (dl && (req.method === 'GET' || req.method === 'HEAD')) {
        const [, id, ext] = dl;
        if (!verifySigned('dl', `${id}.${ext}`, url.searchParams.get('e'), url.searchParams.get('s'))) return text(403, 'Invalid or expired link.');
        const f = await leads.getExportFile(id, ext);
        if (!f) return text(404, 'File not found.');
        if (f.expired || f.status === 'EXPIRED') return text(410, 'This export expired and its leads were released. Create a new export.');
        res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.bytes.length, 'Content-Disposition': `attachment; filename="${f.filename}"`, 'Cache-Control': 'no-store' });
        if (req.method === 'HEAD') return res.end();
        if (f.scope === 'new' && f.status === 'CREATED') {
          res.on('finish', async () => {
            try { const n = await leads.deliverExport(id, 'download'); info('export_delivered', { export: id, leads: n }); } catch (e) { error('deliver_failed', { export: id, message: e.message }); }
          });
        }
        return res.end(f.bytes);
      }

      if (path === '/backup.json' && req.method === 'GET') {
        if (!verifySigned('dl', 'backup', url.searchParams.get('e'), url.searchParams.get('s'))) return text(403, 'Invalid or expired link.');
        const snap = await leads.backupSnapshot();
        return text(200, JSON.stringify(snap), 'application/json', { 'Content-Disposition': `attachment; filename="instagram-intelligence-backup-${new Date().toISOString().slice(0, 10)}.json"` });
      }

      if (assist && path.startsWith('/assist')) { if (await assist(req, res, url, body, clientIp(req))) return; }
      return text(404, 'Not found');
    } catch (e) {
      if (e.status === 413) return text(413, 'Request body too large');
      error('request_error', { path, message: e.message });
      if (!res.headersSent) return text(500, 'Internal error');
      res.end();
    }
  };
}

async function main() {
  const problems = configProblems();
  if (problems.length) { error('config_invalid', { problems }); process.exit(1); }
  const [{ migrate, q, closeDb }, leads, bm, { buildTools }, { jobs }, { handleAssist }] = await Promise.all([
    import('./db.mjs'), import('./leads.mjs'), import('./browser/manager.mjs'), import('./tools.mjs'), import('./jobs.mjs'), import('./browser/assist.mjs'),
  ]);
  for (let attempt = 1; ; attempt++) {
    try { await migrate(); break; } catch (e) {
      error('migrate_failed', { attempt, message: e.message });
      if (attempt >= 4) process.exit(1);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  if (cfg.browserMode !== 'remote') await jobs.recoverOnStart(); // in remote mode runs belong to the laptop worker
  await q('select release_stale_exports()').catch((e) => warn('release_stale_failed', { message: e.message }));
  await pgStore.cleanup().catch(() => {});

  const app = createApp({ oauth: createOAuth(pgStore), mcp: createMcp({ tools: buildTools() }), assist: handleAssist, leads, query: q });
  const server = http.createServer(app);
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.listen(cfg.port, '0.0.0.0', () => info('listening', { port: cfg.port, publicUrl: cfg.publicUrl, version: cfg.version }));

  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return; stopping = true;
    info('shutdown_start', { signal: sig });
    setTimeout(() => process.exit(1), 20_000).unref();
    server.close();
    await jobs.shutdown().catch(() => {});
    await bm.close().catch(() => {});
    await closeDb();
    info('shutdown_done');
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (e) => error('unhandled_rejection', { message: String(e?.message || e) }));
  process.on('uncaughtException', (e) => { error('uncaught_exception', { message: e.message }); stop('uncaughtException'); });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
