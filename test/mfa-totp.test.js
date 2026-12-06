// M1: the pure parts of two-factor authentication: TOTP (RFC 6238), backup codes and the QR encoder.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const totp = require('../lib/totp');
const qr = require('../lib/qr');

// RFC 6238 appendix B: SHA-1, secret "12345678901234567890". The RFC lists 8-digit codes; ours are the last 6 digits.
const RFC_SECRET = totp.base32Encode(Buffer.from('12345678901234567890'));

test('TOTP matches the RFC 6238 test vectors', () => {
  const vectors = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']];
  for (const [seconds, expected] of vectors) assert.equal(totp.totpAt(RFC_SECRET, seconds * 1000), expected, `t=${seconds}`);
});

test('base32 round trips and refuses characters outside its alphabet', () => {
  for (let length = 1; length <= 40; length += 1) {
    const bytes = crypto.randomBytes(length);
    assert.deepEqual(totp.base32Decode(totp.base32Encode(bytes)), bytes);
  }
  assert.equal(totp.base32Decode('AB1'), null, '1 is not in the alphabet');
  assert.match(totp.generateSecret(), /^[A-Z2-7]{32}$/, '160 random bits as 32 characters');
  assert.notEqual(totp.generateSecret(), totp.generateSecret());
});

test('verifyTotp: one step either side, nothing further, and never the same code twice', () => {
  const now = 1700000000000;
  const at = (offset) => totp.totpAt(RFC_SECRET, now + offset * 30000);
  assert.equal(totp.verifyTotp(RFC_SECRET, at(0), { now }).ok, true);
  assert.equal(totp.verifyTotp(RFC_SECRET, at(-1), { now }).ok, true, 'a clock 30 s slow');
  assert.equal(totp.verifyTotp(RFC_SECRET, at(1), { now }).ok, true, 'a clock 30 s fast');
  assert.equal(totp.verifyTotp(RFC_SECRET, at(-2), { now }).ok, false);
  assert.equal(totp.verifyTotp(RFC_SECRET, at(2), { now }).ok, false);
  // The step that was used is remembered: the same code (or an older one) is refused, a newer one passes.
  const used = totp.verifyTotp(RFC_SECRET, at(0), { now });
  const replay = totp.verifyTotp(RFC_SECRET, at(0), { now, lastUsedStep: used.step });
  assert.equal(replay.ok, false);
  assert.equal(replay.replay, true);
  assert.equal(totp.verifyTotp(RFC_SECRET, at(-1), { now, lastUsedStep: used.step }).ok, false, 'an older step after a newer one');
  assert.equal(totp.verifyTotp(RFC_SECRET, at(1), { now, lastUsedStep: used.step }).ok, true);
});

test('verifyTotp refuses anything that is not six digits', () => {
  for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 5x', null, undefined, 123456.5, '--------']) {
    assert.equal(totp.verifyTotp(RFC_SECRET, bad, { now: 59000 }).ok, false, String(bad));
  }
  assert.equal(totp.verifyTotp(RFC_SECRET, '287 082', { now: 59000 }).ok, true, 'spaces typed by a person are ignored');
});

test('the otpauth link carries the key, the issuer and the standard settings', () => {
  const url = totp.otpauthUrl({ secret: 'JBSWY3DPEHPK3PXP', account: 'a+b@example.com' });
  assert.match(url, /^otpauth:\/\/totp\/Orbisync:a%2Bb%40example\.com\?secret=JBSWY3DPEHPK3PXP&issuer=Orbisync&algorithm=SHA1&digits=6&period=30$/);
});

test('backup codes: 4 lookup + 10 secret characters from an alphabet without look-alikes; parsing is forgiving but strict', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const code = totp.newBackupCode();
    assert.match(code.display, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    assert.equal(`${code.lookup}${code.secret}`.length, 14);
    seen.add(code.secret);
    const parsed = totp.parseBackupCode(code.display.toLowerCase());
    assert.deepEqual(parsed, { lookup: code.lookup, secret: code.secret }, 'lower case and dashes are fine');
    assert.deepEqual(totp.parseBackupCode(` ${code.display.replace(/-/g, ' ')} `), parsed, 'spaces instead of dashes are fine');
  }
  assert.equal(seen.size, 200, '50-bit secrets do not repeat');
  for (const bad of ['', '123456', 'AAAA-AAAAA-AAAA', 'AAAA-AAAAA-AAAAAA', 'AAAA-AAAAA-AAAA0', 'AAAA-AAAAA-AAAAI', null]) assert.equal(totp.parseBackupCode(bad), null, String(bad));
});

/* ---------- QR encoder ---------- */
// The encoder was checked once against an independent decoder (jsQR): every text length from 1 to 213 bytes, the
// otpauth link and non-ASCII text, all decoded back exactly. These tests keep it from changing by accident.
const fingerprint = (text) => crypto.createHash('sha256').update(qr.encode(text).map((row) => row.map(Number).join('')).join('\n')).digest('hex');

test('QR: Reed-Solomon error correction matches the standard worked example (version 1-M, "HELLO WORLD")', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(qr.remainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('QR: structure is right (size, finder patterns, timing pattern, dark module) and output does not change', () => {
  const small = qr.encode('HELLO WORLD');
  assert.equal(small.length, 21, 'version 1');
  const finder = (top, left) => {
    for (let dy = 0; dy < 7; dy += 1) for (let dx = 0; dx < 7; dx += 1) {
      const edge = dy === 0 || dy === 6 || dx === 0 || dx === 6; const centre = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
      assert.equal(small[top + dy][left + dx], edge || centre, `finder at ${top},${left} cell ${dy},${dx}`);
    }
  };
  finder(0, 0); finder(0, 14); finder(14, 0);
  for (let i = 8; i < 13; i += 1) { assert.equal(small[6][i], i % 2 === 0); assert.equal(small[i][6], i % 2 === 0); }
  assert.equal(small[13][8], true, 'the always-dark module');
  assert.equal(fingerprint('HELLO WORLD'), '2d21897bf5a7ac606d02da07bdd5e7f02a8b90097f12404b1f7d764f18ef618c');
  const link = 'otpauth://totp/Orbisync:a%40b.example?secret=JBSWY3DPEHPK3PXP&issuer=Orbisync&algorithm=SHA1&digits=6&period=30';
  assert.equal(fingerprint(link), '3c16cbe531b60ed315946117de7c053238ca8d56ad74ab8e41eead4658d03d20');
});

test('QR: sizes grow with the text, 213 bytes is the limit, the SVG is self-contained', () => {
  assert.equal(qr.encode('a'.repeat(14)).length, 21, 'version 1 holds 14 bytes');
  assert.equal(qr.encode('a'.repeat(15)).length, 25, 'version 2 for 15');
  assert.equal(qr.encode('a'.repeat(213)).length, 57, 'version 10 holds 213');
  assert.throws(() => qr.encode('a'.repeat(214)), RangeError);
  const svg = qr.toSvg('hello <script>', { label: 'x"><script>alert(1)</script>' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
  assert.ok(!/<script|href=|onload|javascript:/i.test(svg), 'no script, link or handler in the picture');
  assert.ok(!svg.includes('alert(1)</script>'), 'the label cannot break out of its attribute');
});
