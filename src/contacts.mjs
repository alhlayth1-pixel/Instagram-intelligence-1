// Extracts publicly written contact details (emails, phone numbers, WhatsApp) from free text.
// Nothing is invented: only strings that are literally present in the text are returned.
import { normEmail, normPhone } from './normalize.mjs';

const IMAGE_TLDS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'mp4', 'mov']);
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;
const WA_LINK_RE = /(?:wa\.me\/|api\.whatsapp\.com\/send\/?\?(?:[^\s&]*&)*phone=)\+?(\d{7,15})/gi;
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;
const PHONE_CAND_RE = /(?<![\w@./-])(?:\+|00)?\(?\d[\d\s().\-\u2013]{6,20}\d(?![\w])/g;
const LABEL_RE = /(?:\b(?:call|tel|phone|mobile|mob|cell|whats\s?app|wa|contact|number|reach|book|reservations?)\b|[\u{1F4DE}\u260E\u{1F4F1}\u{1F4F2}]|\u0627\u062A\u0635\u0627\u0644|\u0647\u0627\u062A\u0641|\u062C\u0648\u0627\u0644|\u0648\u0627\u062A\u0633)/iu;
const WA_LABEL_RE = /(whats\s?app|\bwa\b|\u0648\u0627\u062A\u0633)/iu;
// UAE local formats: 05x xxx xxxx (mobile, 10 digits) and 0[2-4,6,7,9] xxx xxxx (landline, 9 digits)
const UAE_LOCAL_RE = /^0(?:5\d{8}|[234679]\d{7})$/;

function toAsciiDigits(s) {
  return s
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
}

function deobfuscate(s) {
  return s
    .replace(/\s*[(\[{]\s*at\s*[)\]}]\s*/gi, '@')
    .replace(/\s*[(\[{]\s*dot\s*[)\]}]\s*/gi, '.');
}

/**
 * @param {string} text
 * @param {{source?: string, sourceRef?: string|null}} opts
 * @returns {{kind:string,value:string,value_norm:string,source:string,source_ref:string|null}[]}
 */
export function extractContacts(text, { source = 'bio', sourceRef = null } = {}) {
  if (!text || typeof text !== 'string') return [];
  let t = deobfuscate(toAsciiDigits(text.normalize('NFKC')));
  const out = [];
  const seen = new Set();
  const add = (kind, value, value_norm) => {
    if (!value_norm) return;
    const key = `${kind}|${value_norm}`;
    if (seen.has(key) || out.filter((o) => o.kind === kind).length >= 10) return;
    seen.add(key);
    out.push({ kind, value, value_norm, source, source_ref: sourceRef });
  };

  // 1) emails
  for (const m of t.matchAll(EMAIL_RE)) {
    const email = m[0];
    const tld = email.split('.').pop().toLowerCase();
    if (IMAGE_TLDS.has(tld)) continue;
    add('email', email, normEmail(email));
  }
  t = t.replace(EMAIL_RE, ' ');

  // 2) WhatsApp links (also recorded as phone: a WhatsApp number is a callable number)
  for (const m of t.matchAll(WA_LINK_RE)) {
    const norm = '+' + m[1];
    add('whatsapp', norm, norm);
    add('phone', norm, norm);
  }
  t = t.replace(WA_LINK_RE, ' ').replace(URL_RE, ' ');

  // 3) phone numbers
  for (const m of t.matchAll(PHONE_CAND_RE)) {
    const raw = m[0].trim().replace(/[\s.\-\u2013]+$/, '');
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) continue;
    if (/^(\d)\1+$/.test(digits)) continue;
    const intl = raw.startsWith('+') || raw.startsWith('00');
    const before = t.slice(Math.max(0, m.index - 25), m.index);
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 12);
    const labelled = LABEL_RE.test(before);
    const local = UAE_LOCAL_RE.test(digits);
    if (!(intl || labelled || local)) continue;
    const norm = normPhone(raw);
    if (!norm) continue;
    add('phone', raw, norm);
    if (WA_LABEL_RE.test(before) || WA_LABEL_RE.test(after)) add('whatsapp', raw, norm);
  }
  return out;
}

/** Merge several extractor outputs (e.g. bio + captions) keeping the first source for each value. */
export function mergeContacts(...lists) {
  const seen = new Set();
  const out = [];
  for (const l of lists) {
    for (const c of l) {
      const k = `${c.kind}|${c.value_norm}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(c);
      }
    }
  }
  return out;
}
