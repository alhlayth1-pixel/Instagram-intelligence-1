// Structured JSON logging with secret redaction.
const SECRET_KEY = /pass(word)?|secret|token|cookie|authorization|storage_state|api[_-]?key|code_verifier/i;
function redact(v, depth = 0) {
  if (v === null || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1));
  const o = {};
  for (const [k, val] of Object.entries(v)) o[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(val, depth + 1);
  return o;
}
export function log(level, event, detail) {
  const line = { ts: new Date().toISOString(), level, event, ...(detail ? { detail: redact(detail) } : {}) };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}
export const info = (e, d) => log('info', e, d);
export const warn = (e, d) => log('warn', e, d);
export const error = (e, d) => log('error', e, d);
