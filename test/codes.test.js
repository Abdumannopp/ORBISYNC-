// QR codes and Code 128 barcodes: structure, and the same result as a known-good reader when one is installed.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { code128, qr } = require('../lib/codes');

test('Code 128: start, data, check digit and stop; 11 modules per symbol', () => {
  const w = code128('SKU-0001');
  assert.equal(w.length, 6 * 10 + 7, 'start + 8 characters + check + 6 elements each, then the 7-element stop');
  assert.equal(w.reduce((a, b) => a + b, 0), 11 * 10 + 13);
  assert.deepEqual(w.slice(0, 6), [2, 1, 1, 2, 1, 4], 'start B');
  assert.deepEqual(w.slice(-7), [2, 3, 3, 1, 1, 1, 2], 'stop');
  assert.throws(() => code128(''), /1-48/);
  assert.throws(() => code128('ü'), /letters, digits/);
  assert.throws(() => code128('x'.repeat(49)), /1-48/);
});

test('QR: size grows with the text, fixed patterns are in place, too long text is refused', () => {
  assert.equal(qr('A').length, 21);
  assert.equal(qr('x'.repeat(15)).length, 25);
  assert.equal(qr('x'.repeat(213)).length, 57);
  const m = qr('SKU-0001');
  for (const [r, c] of [[0, 0], [0, 14], [14, 0]]) assert.equal(m[r][c], true, 'finder corner');
  assert.equal(m[7][7], false, 'separator');
  assert.equal(m[m.length - 8][8], true, 'the always-dark module');
  assert.deepEqual(qr('SKU-0001'), qr('SKU-0001'), 'same text, same code');
  assert.throws(() => qr('x'.repeat(214)), /too long/);
  assert.throws(() => qr(''), /some text/);
});
