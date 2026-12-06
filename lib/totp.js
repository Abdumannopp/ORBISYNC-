// Time-based one-time passwords (RFC 6238, HMAC-SHA1, 30 s, 6 digits: what Google Authenticator, Microsoft
// Authenticator, 1Password and Authy all use) and one-time backup codes. Pure functions on Node's crypto, no database.
const crypto = require('node:crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const bytes = [];
  for (const char of clean) {
    const index = B32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
}

// A new secret: 160 random bits (the size RFC 4226 recommends), as base32 text for the authenticator app.
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function hotp(secret, counter) {
  const key = base32Decode(secret);
  if (!key || key.length === 0) throw new Error('Invalid TOTP secret.');
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hash = crypto.createHmac('sha1', key).update(message).digest();
  const offset = hash[hash.length - 1] & 15;
  const binary = ((hash[offset] & 0x7f) << 24) | (hash[offset + 1] << 16) | (hash[offset + 2] << 8) | hash[offset + 3];
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

const stepAt = (timeMs) => Math.floor(timeMs / 1000 / STEP_SECONDS);
const totpAt = (secret, timeMs = Date.now()) => hotp(secret, stepAt(timeMs));

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Checks a typed code against the steps around now (one step either side covers a clock that is up to 30 s off).
// A step at or before lastUsedStep is refused: the same code cannot be used twice. Returns { ok, step }.
function verifyTotp(secret, code, { now = Date.now(), lastUsedStep = null, window = 1 } = {}) {
  const typed = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(typed)) return { ok: false, step: null };
  const current = stepAt(now);
  let matched = null;
  // Every step is compared (no early exit) so the time taken does not show which step matched.
  for (let step = current - window; step <= current + window; step += 1) {
    if (step < 0) continue;
    if (safeEqual(hotp(secret, step), typed) && matched === null) matched = step;
  }
  if (matched === null) return { ok: false, step: null };
  if (lastUsedStep !== null && lastUsedStep !== undefined && matched <= Number(lastUsedStep)) return { ok: false, step: matched, replay: true };
  return { ok: true, step: matched };
}

// The link an authenticator app reads from the QR code (otpauth key URI format).
function otpauthUrl({ secret, account, issuer = 'Orbisync' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

/* ---------- backup codes ----------
   A code is "LLLL-SSSSS-SSSSS": a 4-character lookup part (stored as text, finds the row) and 10 secret characters
   (50 bits, stored only as a bcrypt hash). So checking a code is one hash comparison, not one per stored code. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, no 0/O/1/I
const randomChars = (count) => Array.from(crypto.randomBytes(count), (byte) => CODE_ALPHABET[byte & 31]).join('');

function newBackupCode() {
  const lookup = randomChars(4); const secret = randomChars(10);
  return { lookup, secret, display: `${lookup}-${secret.slice(0, 5)}-${secret.slice(5)}` };
}

// Splits what a person typed into { lookup, secret }, or null when it cannot be a backup code.
function parseBackupCode(input) {
  const clean = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  if (clean.length !== 14 || [...clean].some((char) => !CODE_ALPHABET.includes(char))) return null;
  return { lookup: clean.slice(0, 4), secret: clean.slice(4) };
}

module.exports = { STEP_SECONDS, DIGITS, base32Encode, base32Decode, generateSecret, hotp, totpAt, stepAt, verifyTotp, otpauthUrl, newBackupCode, parseBackupCode };
