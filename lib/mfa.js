// Two-factor authentication: the rules and the stored data. Routes are in mfa-routes.js, the sign-in step is in server.js.
// The TOTP key is encrypted with SECRETS_KEY and never leaves the server after setup. Backup codes are stored only as
// bcrypt hashes. Nothing here logs a code, a key or a hash.
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const database = require('../database');
const secrets = require('./secrets');
const totp = require('./totp');
const qr = require('./qr');

const { sql } = database;
const BACKUP_CODE_COUNT = 10;
const BACKUP_BCRYPT_COST = 10;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
// A real-looking hash to compare against when a backup code's lookup part matches nothing (same time as a real check).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-backup-code', BACKUP_BCRYPT_COST);

class MfaError extends Error {
  constructor(message, statusCode = 400, code = null) { super(message); this.statusCode = statusCode; if (code) this.code = code; }
}

const failureKey = (userId) => crypto.createHash('sha256').update(`mfa-fail:${userId}`).digest('hex');

async function getRecord(userId) {
  return sql.get('SELECT user_id AS userId, tenant_id AS tenantId, secret_enc AS secretEnc, enabled_at AS enabledAt, last_used_step AS lastUsedStep FROM user_mfa WHERE user_id = ?', [Number(userId)]);
}

async function backupCodesLeft(userId) {
  const row = await sql.get('SELECT COUNT(*) AS total FROM user_backup_codes WHERE user_id = ? AND used_at IS NULL', [Number(userId)]);
  return Number(row?.total || 0);
}

// What the person's Security screen shows.
async function status(userId) {
  const row = await getRecord(userId);
  const enabled = Boolean(row?.enabledAt);
  return { enabled, pending: Boolean(row && !row.enabledAt), backupCodesLeft: enabled ? await backupCodesLeft(userId) : 0 };
}

// A company that requires two-factor, or a platform owner in production. Someone who must have it but does not yet can
// only reach the setup screens (no one is ever locked out by the policy: they can always set it up).
function isRequired(user, production) {
  return Boolean(Number(user?.requireMfa) === 1 || (user?.isPlatformAdmin && production));
}

// Starts setup: a new key that is not trusted until the person types a valid code from their app.
async function beginEnrollment(user) {
  const existing = await getRecord(user.id);
  if (existing?.enabledAt) throw new MfaError('Two-factor authentication is already on.', 409);
  const secret = totp.generateSecret();
  await sql.run('DELETE FROM user_mfa WHERE user_id = ? AND enabled_at IS NULL', [user.id]);
  await sql.run('INSERT INTO user_mfa (user_id, tenant_id, secret_enc) VALUES (?, ?, ?)', [user.id, user.tenantId, secrets.encrypt(secret)]);
  // The label is only a name in the app; shorten it until the whole link fits in the QR code.
  let account = String(user.email);
  let url = totp.otpauthUrl({ secret, account });
  while (Buffer.byteLength(url) > qr.MAX_BYTES && account.length > 3) { account = account.slice(0, -4); url = totp.otpauthUrl({ secret, account }); }
  return { secret, otpauthUrl: url, qrSvg: qr.toSvg(url, { label: 'QR code for your authenticator app' }) };
}

async function replaceBackupCodes(user) {
  const codes = [];
  const seen = new Set();
  while (codes.length < BACKUP_CODE_COUNT) {
    const code = totp.newBackupCode();
    if (!seen.has(code.lookup)) { seen.add(code.lookup); codes.push(code); }
  }
  const hashes = await Promise.all(codes.map((code) => bcrypt.hash(code.secret, BACKUP_BCRYPT_COST)));
  await sql.run('DELETE FROM user_backup_codes WHERE user_id = ?', [user.id]);
  for (let i = 0; i < codes.length; i += 1) {
    await sql.run('INSERT INTO user_backup_codes (user_id, tenant_id, lookup, code_hash) VALUES (?, ?, ?, ?)', [user.id, user.tenantId, codes[i].lookup, hashes[i]]);
  }
  return codes.map((code) => code.display);
}

// Finishes setup with the first code from the app. Returns { ok, backupCodes } (the codes are shown only this once).
async function confirmEnrollment(user, code, { keepJti = null } = {}) {
  const row = await getRecord(user.id);
  if (!row || row.enabledAt) throw new MfaError('Start the setup first.', 409);
  const secret = secrets.decrypt(row.secretEnc);
  if (!secret) throw new MfaError('Setup could not be read. Start it again.', 409);
  const check = totp.verifyTotp(secret, code);
  if (!check.ok) return { ok: false };
  const backupCodes = await replaceBackupCodes(user);
  const result = await sql.run("UPDATE user_mfa SET enabled_at = CURRENT_TIMESTAMP, last_used_step = ? WHERE user_id = ? AND enabled_at IS NULL", [check.step, user.id]);
  if (result.changes !== 1) throw new MfaError('Setup was already finished.', 409);
  // Turning it on signs the person out on every other device.
  await database.revokeUserSessionsExcept(user.id, keepJti);
  return { ok: true, backupCodes };
}

// Too many wrong codes in a row: the person waits (per person, so a guesser cannot go around by changing address).
async function lockStatus(userId) {
  const state = await database.getRateLimitStatus(failureKey(userId), FAILURE_WINDOW_MS, MAX_FAILURES);
  return { locked: Boolean(state.limited), retryAfterMs: state.retryAfterMs || 0 };
}
const recordFailure = (userId) => database.recordRateLimitAttempts([failureKey(userId)], FAILURE_WINDOW_MS);
const clearFailures = (userId) => database.clearRateLimitAttempts(failureKey(userId));

// Checks what the person typed: a 6-digit code from the app, or a backup code. Each good code works once.
// Returns { ok, method }. The caller handles lock-out with lockStatus / recordFailure.
async function verifyCode(userId, input) {
  const row = await getRecord(userId);
  if (!row?.enabledAt) return { ok: false };
  const text = String(input || '').trim();
  if (/^[\d\s]{6,7}$/.test(text)) {
    const secret = secrets.decrypt(row.secretEnc);
    if (!secret) return { ok: false };
    const check = totp.verifyTotp(secret, text, { lastUsedStep: row.lastUsedStep });
    if (!check.ok) return { ok: false };
    // Claimed in one statement, so two requests with the same code cannot both succeed.
    const claim = await sql.run('UPDATE user_mfa SET last_used_step = ? WHERE user_id = ? AND (last_used_step IS NULL OR last_used_step < ?)', [check.step, Number(userId), check.step]);
    return claim.changes === 1 ? { ok: true, method: 'totp' } : { ok: false };
  }
  const parsed = totp.parseBackupCode(text);
  if (!parsed) { await bcrypt.compare('x', DUMMY_HASH); return { ok: false }; }
  const stored = await sql.get('SELECT id, code_hash AS hash FROM user_backup_codes WHERE user_id = ? AND lookup = ? AND used_at IS NULL', [Number(userId), parsed.lookup]);
  const match = await bcrypt.compare(parsed.secret, stored ? stored.hash : DUMMY_HASH);
  if (!stored || !match) return { ok: false };
  const claim = await sql.run('UPDATE user_backup_codes SET used_at = CURRENT_TIMESTAMP WHERE id = ? AND used_at IS NULL', [stored.id]);
  return claim.changes === 1 ? { ok: true, method: 'backup', backupCodesLeft: await backupCodesLeft(userId) } : { ok: false };
}

// New backup codes; the old ones stop working.
const regenerateBackupCodes = (user) => replaceBackupCodes(user);

// Removes the person's two-factor setup (their own switch-off, or an administrator's reset).
async function remove(userId) {
  await sql.run('DELETE FROM user_backup_codes WHERE user_id = ?', [Number(userId)]);
  await sql.run('DELETE FROM user_mfa WHERE user_id = ?', [Number(userId)]);
}

async function setRequireMfa(tenantId, required) {
  await sql.run('UPDATE tenants SET require_mfa = ? WHERE id = ?', [required ? 1 : 0, Number(tenantId)]);
}
async function getRequireMfa(tenantId) {
  const row = await sql.get('SELECT require_mfa AS required FROM tenants WHERE id = ?', [Number(tenantId)]);
  return Number(row?.required) === 1;
}

// Active people in the company who have not turned it on yet (shown to the administrator before the rule is switched on).
async function countWithoutMfa(tenantId) {
  const row = await sql.get('SELECT COUNT(*) AS total FROM users WHERE tenant_id = ? AND disabled_at IS NULL AND id NOT IN (SELECT user_id FROM user_mfa WHERE enabled_at IS NOT NULL)', [Number(tenantId)]);
  return Number(row?.total || 0);
}

module.exports = {
  MfaError, countWithoutMfa, MAX_FAILURES, BACKUP_CODE_COUNT, status, isRequired, beginEnrollment, confirmEnrollment, verifyCode, lockStatus, recordFailure,
  clearFailures, regenerateBackupCodes, remove, setRequireMfa, getRequireMfa
};
