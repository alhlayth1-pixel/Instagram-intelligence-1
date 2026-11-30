import test from 'node:test';
import assert from 'node:assert/strict';
import { toCsv, toXlsx, COLUMNS } from '../src/export.mjs';
import { writeFileSync } from 'node:fs';

export const sample = [
  { username: 'dubai_homes', profile_url: 'https://www.instagram.com/dubai_homes/', full_name: 'Dubai Homes ✨', category: 'Real Estate Agent',
    biography: 'Luxury villas, "Palm Jumeirah"\nCall +971 50 123 4567', email: 'info@dubaihomes.ae', phone: '+971 50 123 4567', whatsapp: null,
    website: 'https://dubaihomes.ae', location: 'Dubai', locations: ['dubai'], location_confirmed: true, followers: 12345, contact_status: 'FOUND',
    contact_sources: 'email: bio; phone: bio', source_keyword: 'real estate agents', keywords: ['real estate agents'], discovered_at: new Date('2026-11-28T10:00:00Z'), status: 'DISCOVERED' },
  { username: 'agent_two', profile_url: 'https://www.instagram.com/agent_two/', full_name: 'وكيل عقارات', category: null, biography: '=cmd|calc', email: null, phone: null,
    whatsapp: null, locations: ['dubai'], location_confirmed: false, followers: null, contact_status: 'NOT_FOUND', keywords: [], discovered_at: new Date('2026-11-28T11:00:00Z'), status: 'DISCOVERED' },
  { username: 'agent_three', profile_url: 'https://www.instagram.com/agent_three/', contact_status: 'SCAN_INCOMPLETE', keywords: [], locations: [], status: 'DISCOVERED' },
];

test('csv: header, quoting, BOM, formula-injection guard, not found text', () => {
  const csv = toCsv(sample).toString('utf8');
  assert.ok(csv.startsWith('\uFEFFFull Name,'));
  assert.equal(csv.split('\r\n')[0].split(',').length, COLUMNS.length);
  assert.ok(csv.includes('"Luxury villas, ""Palm Jumeirah""\nCall +971 50 123 4567"'));
  assert.ok(csv.includes("'=cmd|calc"));
  assert.ok(csv.includes('agent_two') && csv.includes('not found'));
  assert.ok(csv.includes('scan incomplete'));
  assert.ok(csv.includes('+971 50 123 4567'));
});
test('xlsx writes a zip', () => {
  const buf = toXlsx(sample, { exportId: 'abc', scope: 'new', filters: { location: 'dubai' } });
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  writeFileSync('/tmp/sample.xlsx', buf);
  writeFileSync('/tmp/sample.csv', toCsv(sample));
});
