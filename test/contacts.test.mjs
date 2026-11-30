import test from 'node:test';
import assert from 'node:assert/strict';
import { extractContacts } from '../src/contacts.mjs';
import { normUsername, normPhone, normKeyword } from '../src/normalize.mjs';

const kinds = (t, k) => extractContacts(t).filter((c) => c.kind === k).map((c) => c.value_norm);

test('email + intl phone in a typical bio', () => {
  const t = 'Dubai Luxury Real Estate | Contact: info@dubaiproperty.ae | +971 50 123 4567';
  assert.deepEqual(kinds(t, 'email'), ['info@dubaiproperty.ae']);
  assert.deepEqual(kinds(t, 'phone'), ['+971501234567']);
});
test('local UAE mobile with phone emoji', () => assert.deepEqual(kinds('📞 050 123 4567', 'phone'), ['0501234567']));
test('whatsapp label yields whatsapp and phone', () => {
  const t = 'WhatsApp +971-4-123-4567';
  assert.deepEqual(kinds(t, 'whatsapp'), ['+97141234567']);
  assert.deepEqual(kinds(t, 'phone'), ['+97141234567']);
});
test('wa.me link', () => {
  assert.deepEqual(kinds('Chat: https://wa.me/971501234567', 'whatsapp'), ['+971501234567']);
  assert.deepEqual(kinds('https://api.whatsapp.com/send?phone=971501234567&text=hi', 'whatsapp'), ['+971501234567']);
});
test('mentions, prices, dates, counts are NOT contacts', () => {
  for (const t of ['DM @dubai_agent for info', 'AED 1,500,000 | 2,000 sq ft | 2024-11-28', 'Followers 12,345 Following 500', 'Handover Q4 2026 • 1.2M views', 'towers 20240101 swap']) {
    assert.deepEqual(extractContacts(t), [], t);
  }
});
test('obfuscated email', () => assert.deepEqual(kinds('write: name (at) company (dot) com', 'email'), ['name@company.com']));
test('arabic-indic digits', () => assert.deepEqual(kinds('جوال ٠٥٠١٢٣٤٥٦٧', 'phone'), ['0501234567']));
test('image-like false positive rejected', () => assert.deepEqual(extractContacts('icon@2x.png'), []));
test('US number with label', () => assert.deepEqual(kinds('Call +1 (555) 123-4567', 'phone'), ['+15551234567']));
test('trailing period after email', () => assert.deepEqual(kinds('Email: sales@brand.co.uk.', 'email'), ['sales@brand.co.uk']));
test('duplicates collapse and source is recorded', () => {
  const r = extractContacts('a@b.com a@b.com A@B.COM', { source: 'post_caption', sourceRef: 'https://www.instagram.com/p/x/' });
  assert.equal(r.length, 1);
  assert.equal(r[0].source, 'post_caption');
  assert.equal(r[0].source_ref, 'https://www.instagram.com/p/x/');
});
test('non-string input is safe', () => { assert.deepEqual(extractContacts(null), []); assert.deepEqual(extractContacts(42), []); });

test('username normalisation', () => {
  assert.equal(normUsername('@Example_Agent'), 'example_agent');
  assert.equal(normUsername('https://www.instagram.com/Example.Agent/?hl=en'), 'example.agent');
  assert.equal(normUsername('instagram.com/p/abc'), null);
  assert.equal(normUsername('explore'), null);
  assert.equal(normUsername('bad name'), null);
  assert.equal(normUsername('a'.repeat(31)), null);
  assert.equal(normUsername(null), null);
});
test('phone + keyword normalisation', () => {
  assert.equal(normPhone('00971 50 123 4567'), '+971501234567');
  assert.equal(normPhone('123'), null);
  assert.equal(normKeyword('  Real   Estate Agents  Dubai '), 'real estate agents dubai');
});
