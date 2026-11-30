// Time-limited signed download links (HMAC). Tokens never travel in MCP URLs' query strings for auth;
// these only authorise one specific file for a limited time.
import crypto from 'node:crypto';
import { cfg } from './config.mjs';
import { safeEq } from './oauth.mjs';

const sig = (kind, id, exp) => crypto.createHmac('sha256', cfg.appSecret).update(`dl|${kind}|${id}|${exp}`).digest('base64url');

export function signedUrl(path, kind, id, ttlSec = cfg.exportTtlHours * 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${cfg.publicUrl}${path}?e=${exp}&s=${sig(kind, id, exp)}`;
}
export function verifySigned(kind, id, e, s) {
  const exp = Number(e);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000 || !s) return false;
  return safeEq(sig(kind, id, exp), s);
}
