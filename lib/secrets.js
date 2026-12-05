// Encrypts small secrets (a company's Twilio credentials) before they are stored in the database,
// so a copy of the database file alone does not reveal them.
//
// AES-256-GCM, key derived from SECRETS_KEY (or, if that is not set, from JWT_SECRET).
// Changing the key makes stored secrets unreadable; the app then treats them as "not configured"
// and an administrator has to enter them again. Nothing here is ever sent to the browser.
const crypto = require('crypto');

const derive = (material) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(material), Buffer.from('veyra-secrets-v1'), Buffer.from('tenant-settings'), 32));
const devFallback = () => (process.env.NODE_ENV === 'development' ? 'veyra-dev-secret' : '');

// The key new data is written with: SECRETS_KEY (development and tests may still fall back to JWT_SECRET).
function masterKey() {
  const material = process.env.SECRETS_KEY || (process.env.NODE_ENV === 'production' ? '' : process.env.JWT_SECRET || devFallback());
  if (!material) throw new Error('SECRETS_KEY is required to store secrets.');
  return derive(material);
}

// Older installs encrypted with a key derived from JWT_SECRET. After SECRETS_KEY is added they stay readable through
// this key until `npm run secrets:rotate` re-encrypts them; then the fallback finds nothing to do.
function legacyKey() {
  const material = process.env.JWT_SECRET || devFallback();
  return material && material !== process.env.SECRETS_KEY ? derive(material) : null;
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join(':');
}

// Returns the original value, or null when the data is missing, damaged or the key changed.
function decryptWith(key, stored) {
  const [version, iv, tag, ciphertext] = stored.split(':');
  if (version !== 'v1' || !iv || !tag || !ciphertext) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (_) {
    return null;
  }
}

function decrypt(stored) {
  if (typeof stored !== 'string') return null;
  const current = decryptWith(masterKey(), stored);
  if (current !== null) return current;
  const legacy = legacyKey();
  return legacy ? decryptWith(legacy, stored) : null;
}

// True when the value is readable only with the old JWT_SECRET-derived key (it should be re-encrypted).
function needsRotation(stored) {
  if (typeof stored !== 'string' || decryptWith(masterKey(), stored) !== null) return false;
  const legacy = legacyKey();
  return Boolean(legacy) && decryptWith(legacy, stored) !== null;
}

module.exports = { encrypt, decrypt, needsRotation };
