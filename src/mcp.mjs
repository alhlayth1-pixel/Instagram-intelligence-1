// Model Context Protocol server over Streamable HTTP. Dual-era and stateless:
//  - modern revision 2026-07-28: per-request _meta, server/discover, resultType, Mcp-Method / Mcp-Name headers
//  - legacy revisions 2025-11-25 / 2025-06-18 / 2025-03-26: initialize handshake (no session id is required)
import { cfg } from './config.mjs';
import { info, warn, error } from './log.mjs';

const MODERN = ['2026-07-28'];
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO = { name: 'instagram-intelligence', title: 'Instagram Intelligence', version: cfg.version };
const TOOL_TIMEOUT_MS = 110_000;

const INSTRUCTIONS = [
  'Instagram Intelligence finds public Instagram business accounts for a keyword (and optional location) by browsing Instagram with a real browser,',
  'scans each profile bio and recent posts for public phone numbers / emails, and stores every account permanently.',
  'Typical flow: instagram_check_connection -> instagram_search_leads (keywords + locations) -> instagram_get_run until COMPLETED -> instagram_export.',
  'An account is never delivered twice: leads become DELIVERED only after their export file is actually downloaded (or confirmed with instagram_confirm_delivery).',
  'Contact fields say "not found" only after the bio and recent posts were scanned; "scan incomplete" means the scan could not finish.',
  'If Instagram asks for a login/verification, call instagram_assist_link and complete it in the human-assist page.',
].join(' ');

const rpcOk = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

/** Minimal JSON-Schema validation for tool arguments (type, enum, bounds, required, arrays). */
export function validateArgs(schema, value, path = 'arguments') {
  const errs = [];
  const t = schema.type;
  const typeOk = (v) => (t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : t === 'array' ? Array.isArray(v)
    : t === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : t === 'string' ? typeof v === 'string' : t === 'boolean' ? typeof v === 'boolean' : true);
  if (t && !typeOk(value)) return [`${path} must be ${t}`];
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path} must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'number') { if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path} must be >= ${schema.minimum}`); if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path} must be <= ${schema.maximum}`); }
  if (typeof value === 'string') { if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${path} is longer than ${schema.maxLength}`); if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${path} must not be empty`); }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path} has more than ${schema.maxItems} items`);
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path} needs at least ${schema.minItems} item(s)`);
    if (schema.items) value.forEach((v, i) => errs.push(...validateArgs(schema.items, v, `${path}[${i}]`)));
  }
  if (t === 'object') {
    for (const r of schema.required || []) if (value[r] === undefined || value[r] === null) errs.push(`${path}.${r} is required`);
    for (const [k, sub] of Object.entries(schema.properties || {})) if (value[k] !== undefined && value[k] !== null) errs.push(...validateArgs(sub, value[k], `${path}.${k}`));
    if (schema.additionalProperties === false) for (const k of Object.keys(value)) if (!schema.properties?.[k]) errs.push(`${path}.${k} is not a known argument`);
  }
  return errs;
}

function decodeHeaderValue(v) {
  const m = /^=\?base64\?(.*)\?=$/.exec(v || '');
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : v;
}

export function createMcp({ tools }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const publicTools = tools.map(({ handler, ...t }) => t);

  async function callTool(name, args, modern) {
    const tool = byName.get(name);
    const done = (r) => (modern ? { resultType: 'complete', ...r } : r);
    const errs = validateArgs(tool.inputSchema, args ?? {});
    if (errs.length) return done({ content: [{ type: 'text', text: 'Invalid arguments: ' + errs.join('; ') }], isError: true });
    const started = Date.now();
    try {
      const r = await Promise.race([
        tool.handler(args ?? {}),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Tool timed out; the work may still be running — check with instagram_get_run.')), TOOL_TIMEOUT_MS)),
      ]);
      info('tool_ok', { tool: name, ms: Date.now() - started });
      const text = r.text ?? JSON.stringify(r.data ?? {}, null, 2);
      return done({ content: [{ type: 'text', text }], ...(r.data !== undefined ? { structuredContent: r.data } : {}), ...(r.isError ? { isError: true } : {}) });
    } catch (e) {
      warn('tool_failed', { tool: name, ms: Date.now() - started, message: String(e.message).slice(0, 300) });
      return done({ content: [{ type: 'text', text: `${name} failed: ${String(e.message).slice(0, 500)}` }], isError: true });
    }
  }

  /** @returns {Promise<{status:number, body:object|null}>} */
  async function handleMessage(msg, headers) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return { status: 400, body: rpcErr(null, -32600, 'Invalid JSON-RPC request') };
    if (msg.method === undefined) return { status: 202, body: null }; // a response/ack from the client: nothing to do
    const id = msg.id;
    const isNote = id === undefined || String(msg.method).startsWith('notifications/');
    const method = msg.method;

    if (method === 'initialize') {
      const asked = msg.params?.protocolVersion;
      const version = LEGACY.includes(asked) ? asked : LEGACY[0];
      info('mcp_initialize', { requested: asked, negotiated: version, client: msg.params?.clientInfo?.name });
      return { status: 200, body: rpcOk(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }) };
    }
    if (isNote) return { status: 202, body: null };

    const metaVersion = msg.params?._meta?.[META_VERSION];
    const hv = headers['mcp-protocol-version'];
    let modern = false;
    if (metaVersion) {
      if (!hv || hv !== metaVersion) return { status: 400, body: rpcErr(id, -32020, 'Header mismatch: MCP-Protocol-Version must match _meta protocolVersion') };
      if (!MODERN.includes(metaVersion)) return { status: 400, body: rpcErr(id, -32022, 'Unsupported protocol version', { supported: [...MODERN, ...LEGACY], requested: metaVersion }) };
      if (headers['mcp-method'] !== method) return { status: 400, body: rpcErr(id, -32020, 'Header mismatch: Mcp-Method does not match the request method') };
      if (method === 'tools/call' && decodeHeaderValue(headers['mcp-name']) !== msg.params?.name) return { status: 400, body: rpcErr(id, -32020, 'Header mismatch: Mcp-Name does not match params.name') };
      modern = true;
    } else if (hv && !LEGACY.includes(hv)) {
      return { status: 400, body: rpcErr(id, MODERN.includes(hv) ? -32602 : -32022, MODERN.includes(hv) ? 'Missing required _meta request metadata' : 'Unsupported protocol version', { supported: [...MODERN, ...LEGACY], requested: hv }) };
    }
    const done = (r) => (modern ? { resultType: 'complete', ...r } : r);

    switch (method) {
      case 'server/discover':
        if (!modern) break;
        return { status: 200, body: rpcOk(id, { resultType: 'complete', supportedVersions: [...MODERN, ...LEGACY], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO }, instructions: INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: 'public' }) };
      case 'ping':
        return { status: 200, body: rpcOk(id, modern ? { resultType: 'complete' } : {}) };
      case 'tools/list':
        return { status: 200, body: rpcOk(id, done({ tools: publicTools, ...(modern ? { ttlMs: 300_000, cacheScope: 'public' } : {}) })) };
      case 'tools/call': {
        const name = msg.params?.name;
        if (typeof name !== 'string' || !byName.has(name)) return { status: 200, body: rpcErr(id, -32602, `Unknown tool: ${String(name).slice(0, 80)}`) };
        return { status: 200, body: rpcOk(id, await callTool(name, msg.params?.arguments, modern)) };
      }
      default:
    }
    return { status: modern ? 404 : 200, body: rpcErr(id, -32601, `Method not found: ${String(method).slice(0, 80)}`) };
  }

  /** HTTP binding. Auth is enforced by the caller before this is invoked. */
  async function handleHttp(req, res, bodyText) {
    const send = (status, body, extra = {}) => {
      if (body === null) { res.writeHead(status, extra); res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
      res.end(JSON.stringify(body));
    };
    const origin = req.headers.origin;
    if (origin && ![cfg.publicUrl, ...cfg.allowedOrigins].includes(origin)) { warn('mcp_origin_rejected', { origin }); return send(403, rpcErr(null, -32600, 'Origin not allowed')); }
    if (req.method !== 'POST') return send(405, null, { Allow: 'POST' });
    if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) return send(415, rpcErr(null, -32600, 'Content-Type must be application/json'));
    let payload;
    try { payload = JSON.parse(bodyText); } catch { return send(400, rpcErr(null, -32700, 'Parse error')); }
    try {
      if (Array.isArray(payload)) { // legacy JSON-RPC batching
        if (!payload.length) return send(400, rpcErr(null, -32600, 'Empty batch'));
        const results = [];
        for (const m of payload) { const r = await handleMessage(m, req.headers); if (r.body) results.push(r.body); }
        return results.length ? send(200, results) : send(202, null);
      }
      const r = await handleMessage(payload, req.headers);
      return send(r.status, r.body);
    } catch (e) {
      error('mcp_internal_error', { message: e.message });
      return send(500, rpcErr(payload?.id, -32603, 'Internal error'));
    }
  }
  return { handleHttp, handleMessage };
}
