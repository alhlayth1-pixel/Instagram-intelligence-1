// Spreadsheet layer: turns lead rows into a clean one-lead-per-row CSV / XLSX.
import { buildXlsx } from './xlsx.mjs';

const SCAN_TEXT = { FOUND: 'found', NOT_FOUND: 'not found', SCAN_INCOMPLETE: 'scan incomplete', NOT_SCANNED: 'not scanned' };

/** Contact cells never stay blank after a scan: a completed scan with nothing found says "not found". */
export function contactCell(lead, field) {
  const v = lead[field];
  if (v) return v;
  if (lead.contact_status === 'FOUND' || lead.contact_status === 'NOT_FOUND') return 'not found';
  if (lead.contact_status === 'SCAN_INCOMPLETE') return 'scan incomplete';
  return 'not scanned';
}

export const COLUMNS = [
  { header: 'Full Name', key: 'full_name', kind: 'text', width: 26 },
  { header: 'Instagram Username', key: 'username', kind: 'text', width: 24 },
  { header: 'Profile URL', key: 'profile_url', kind: 'link', width: 40 },
  { header: 'Category', key: 'category', kind: 'text', width: 22 },
  { header: 'Email', key: 'email', kind: 'text', width: 30, get: (l) => contactCell(l, 'email') },
  { header: 'Phone', key: 'phone', kind: 'text', width: 22, get: (l) => contactCell(l, 'phone') },
  { header: 'WhatsApp', key: 'whatsapp', kind: 'text', width: 22, get: (l) => contactCell(l, 'whatsapp') },
  { header: 'Contact Scan', key: 'contact_status', kind: 'text', width: 16, get: (l) => SCAN_TEXT[l.contact_status] || 'not scanned' },
  { header: 'Contact Sources', key: 'contact_sources', kind: 'wrap', width: 42 },
  { header: 'Website', key: 'website', kind: 'link', width: 32 },
  { header: 'Location (from profile)', key: 'location', kind: 'text', width: 24 },
  { header: 'Search Location', key: 'locations', kind: 'text', width: 20, get: (l) => (l.locations || []).join('; ') },
  { header: 'Location Confirmed', key: 'location_confirmed', kind: 'text', width: 14, get: (l) => (l.location_confirmed === true ? 'yes' : l.location_confirmed === false ? 'no' : '') },
  { header: 'Followers', key: 'followers', kind: 'int', width: 12 },
  { header: 'Biography', key: 'biography', kind: 'wrap', width: 60 },
  { header: 'Business Info', key: 'business_info', kind: 'wrap', width: 40 },
  { header: 'Match Reason', key: 'match_reason', kind: 'wrap', width: 40 },
  { header: 'Source Keyword', key: 'source_keyword', kind: 'text', width: 24 },
  { header: 'All Keywords', key: 'keywords', kind: 'text', width: 30, get: (l) => (l.keywords || []).join('; ') },
  { header: 'Date Discovered', key: 'discovered_at', kind: 'date', width: 18 },
  { header: 'Status', key: 'status', kind: 'text', width: 12 },
];

const cell = (l, c) => (c.get ? c.get(l) : l[c.key]);

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  // neutralise spreadsheet formula injection from scraped text
  if (/^[=+\-@\t\r]/.test(s) && !/^\+\d[\d\s().-]*$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** UTF-8 with BOM so Excel opens Arabic/emoji text correctly. */
export function toCsv(leads) {
  const lines = [COLUMNS.map((c) => csvEscape(c.header)).join(',')];
  for (const l of leads) lines.push(COLUMNS.map((c) => csvEscape(cell(l, c))).join(','));
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
}

export function toXlsx(leads, meta = {}) {
  const rows = leads.map((l) => COLUMNS.map((c) => cell(l, c)));
  const about = [
    ['Export ID', meta.exportId || ''],
    ['Created', meta.createdAt || new Date().toISOString()],
    ['Scope', meta.scope || 'new'],
    ['Leads in this file', leads.length],
    ['Filters', meta.filters ? JSON.stringify(meta.filters) : ''],
    ['"not found"', 'Bio and recent posts were scanned and no public phone/email was written in them. Nothing is guessed or invented.'],
    ['"scan incomplete"', 'The scan could not finish (e.g. posts not reachable). Re-scan before concluding there is no contact.'],
    ['"not scanned"', 'The contact scan has not been run for this lead.'],
    ['Source', 'Public Instagram profiles browsed by Instagram Intelligence. Respect local data-protection and anti-spam rules when contacting leads.'],
  ];
  return buildXlsx([
    { name: 'Leads', columns: COLUMNS.map(({ header, width, kind }) => ({ header, width, kind })), rows },
    { name: 'About', columns: [{ header: 'Item', width: 22, kind: 'text' }, { header: 'Value', width: 100, kind: 'wrap' }], rows: about.map(([a, b]) => [a, typeof b === 'number' ? String(b) : b]), autoFilter: false },
  ]);
}
