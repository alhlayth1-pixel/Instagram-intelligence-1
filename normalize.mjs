// Normalization helpers. The normalized username is the primary deduplication key.
const RESERVED = new Set([
  'accounts', 'explore', 'p', 'reel', 'reels', 'stories', 'direct', 'tv', 'about', 'legal', 'api', 'web',
  'developer', 'directory', 'challenge', 'login', 'privacy', 'terms', 'press', 'jobs', 'help', 'static',
  'graphql', 'oauth', 'emails', 'settings', 'nametag', 'session', 'download', 'docs', 'ads', 'fragments',
  'topics', 'locations', 'tags', 'hashtag', 'hashtags', 'search', 'notifications', 'inbox', 'saved',
]);

/** Accepts "@Name", "name", "https://www.instagram.com/Name/?hl=en" and returns "name" or null. */
export function normUsername(input) {
  if (input == null) return null;
  let s = String(input).trim();
  const m = s.match(/instagram\.com\/([^/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@+/, '').trim().toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(s)) return null;
  if (RESERVED.has(s)) return null;
  return s;
}

export function profileUrl(norm) {
  return `https://www.instagram.com/${norm}/`;
}

export function normKeyword(k) {
  return String(k ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function normEmail(e) {
  return String(e ?? '').trim().toLowerCase();
}

/** Returns a canonical phone key ("+971501234567" or digits-only for local formats) or null. */
export function normPhone(raw) {
  const s = String(raw ?? '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (s.startsWith('+')) return '+' + digits;
  if (digits.startsWith('00')) return '+' + digits.slice(2);
  return digits;
}

export function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}
