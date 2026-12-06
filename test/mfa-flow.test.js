// M1: two-factor authentication end to end: setup, two-step sign-in, backup codes, lock-out, company rule, administrator
// reset, signed-in devices and the isolation between companies. Runs on SQLite and on PostgreSQL (with row level security).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-mfa-'));
const JWT_SECRET = 'mfa-test-jwt-secret-0123456789abcdef-xyz';
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'm.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false', JWT_SECRET, MFA_LOGIN_RATE_LIMIT_MAX: '1000' });

const database = require('../database');
const secrets = require('../lib/secrets');
const totp = require('../lib/totp');
const { runAsSystem, runAsTenant } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { sql } = database;

const PASSWORD = 'Orange-field-58';
const ADMIN_PASSWORD = 'CompanyPass2026';
let server; let base; let owner; let anna; let bob; let tenantA; let tenantB;

async function call(cookie, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  let parsed = null; try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, raw, headers: res.headers, cookie: (res.headers.get('set-cookie') || '').split(';')[0] || null };
}
const login = (email, password, headers) => call(null, 'POST', '/api/login', { email, password }, headers);
async function signIn(email, password = PASSWORD, headers) {
  const res = await login(email, password, headers);
  assert.equal(res.status, 200, `${email}: ${res.raw}`);
  return res.cookie;
}
// A second-step code for the step after the one that is already used (the first code of a setup is spent).
const nextCode = (secret, steps = 1) => totp.totpAt(secret, Date.now() + steps * 30000);

async function newMember(email, role = 'operator', by = anna) {
  const res = await call(by, 'POST', '/api/admin/users', { name: `Member ${email.split('@')[0]}`, email, password: PASSWORD, role });
  assert.equal(res.status, 201, res.raw);
  return res.body.user?.id ?? res.body.id;
}
// Signs a member in, sets up two-factor and returns what a test needs next.
async function enroll(email, password = PASSWORD) {
  const cookie = await signIn(email, password);
  const setup = await call(cookie, 'POST', '/api/me/mfa/setup', { currentPassword: password });
  assert.equal(setup.status, 201, setup.raw);
  const confirm = await call(cookie, 'POST', '/api/me/mfa/confirm', { code: totp.totpAt(setup.body.secret) });
  assert.equal(confirm.status, 200, confirm.raw);
  return { cookie, secret: setup.body.secret, codes: confirm.body.backupCodes };
}
async function secondStep(email, code, password = PASSWORD) {
  const first = await login(email, password);
  assert.equal(first.status, 401);
  assert.equal(first.body.mfaRequired, true, first.raw);
  return call(null, 'POST', '/api/login/mfa', { challenge: first.body.challenge, code });
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await signIn('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Company A', 'anna@a.example'], ['Company B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: ADMIN_PASSWORD })).status, 201);
  }
  anna = await signIn('anna@a.example', ADMIN_PASSWORD);
  bob = await signIn('bob@b.example', ADMIN_PASSWORD);
  tenantA = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Company A'"))).id;
  tenantB = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Company B'"))).id;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sign-in without two-factor is exactly what it was', async () => {
  await newMember('m1@a.example');
  const res = await login('m1@a.example', PASSWORD);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.user.email, 'm1@a.example');
  assert.ok(res.cookie?.startsWith('veyraSession='), 'a session cookie');
  assert.equal(res.body.mfaRequired, undefined);
  const me = await call(res.cookie, 'GET', '/api/me');
  assert.deepEqual(me.body.user.mfa, { enabled: false, required: false, companyRequires: false, setupRequired: false });
  const wrong = await login('m1@a.example', 'not-the-password-1');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.message, 'Invalid email or password.');
});

test('setup needs the password, a good first code turns it on, the key is stored encrypted and other devices are signed out', async () => {
  await newMember('m2@a.example');
  const phone = await signIn('m2@a.example');
  const laptop = await signIn('m2@a.example');
  assert.equal((await call(phone, 'POST', '/api/me/mfa/confirm', { code: '123456' })).status, 409, 'confirm before setup');
  assert.equal((await call(phone, 'POST', '/api/me/mfa/setup', { currentPassword: 'wrong-password-9' })).status, 403);
  assert.equal((await call(phone, 'POST', '/api/me/mfa/setup', {})).status, 403, 'no password at all');
  assert.equal((await call(null, 'POST', '/api/me/mfa/setup', { currentPassword: PASSWORD })).status, 401, 'not signed in');
  const setup = await call(phone, 'POST', '/api/me/mfa/setup', { currentPassword: PASSWORD });
  assert.equal(setup.status, 201);
  assert.match(setup.body.secret, /^[A-Z2-7]{32}$/);
  assert.ok(setup.body.otpauthUrl.startsWith('otpauth://totp/Orbisync:m2%40a.example?secret='), setup.body.otpauthUrl);
  assert.ok(setup.body.qrSvg.startsWith('<svg') && !/<script|href=/i.test(setup.body.qrSvg));
  assert.equal((await call(phone, 'GET', '/api/me/mfa')).body.mfa.pending, true);

  const row = await runAsSystem(() => sql.get('SELECT secret_enc AS enc, enabled_at AS enabledAt FROM user_mfa WHERE user_id = (SELECT id FROM users WHERE email = ?)', ['m2@a.example']));
  assert.equal(row.enabledAt, null, 'not trusted yet');
  assert.ok(row.enc.startsWith('v1:') && !row.enc.includes(setup.body.secret), 'encrypted at rest');
  assert.equal(secrets.decrypt(row.enc), setup.body.secret);

  assert.equal((await call(phone, 'POST', '/api/me/mfa/confirm', { code: '000000' })).status, 400, 'a wrong first code');
  const confirm = await call(phone, 'POST', '/api/me/mfa/confirm', { code: totp.totpAt(setup.body.secret) });
  assert.equal(confirm.status, 200, confirm.raw);
  assert.equal(confirm.body.backupCodes.length, 10);
  for (const code of confirm.body.backupCodes) assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  // Backup codes are stored only as hashes.
  const stored = await runAsSystem(() => sql.all('SELECT lookup, code_hash AS hash FROM user_backup_codes WHERE user_id = (SELECT id FROM users WHERE email = ?)', ['m2@a.example']));
  assert.equal(stored.length, 10);
  for (const { hash } of stored) {
    assert.ok(hash.startsWith('$2'), 'a bcrypt hash');
    for (const code of confirm.body.backupCodes) assert.ok(!hash.includes(code.replace(/-/g, '').slice(4)), 'no code in the hash');
  }
  assert.equal((await call(phone, 'GET', '/api/me')).status, 200, 'the device that set it up stays signed in');
  assert.equal((await call(laptop, 'GET', '/api/me')).status, 401, 'other devices are signed out');
  const status = (await call(phone, 'GET', '/api/me/mfa')).body.mfa;
  assert.deepEqual([status.enabled, status.backupCodesLeft], [true, 10]);
  assert.equal((await call(phone, 'POST', '/api/me/mfa/setup', { currentPassword: PASSWORD })).status, 409, 'already on');
  // The administrator's list shows who has it.
  const list = (await call(anna, 'GET', '/api/admin/users')).body.users;
  assert.equal(list.find((u) => u.email === 'm2@a.example').twoFactor, true);
  assert.equal(list.find((u) => u.email === 'm1@a.example').twoFactor, false);
  Object.assign(globalThis, { __m2: { secret: setup.body.secret, codes: confirm.body.backupCodes, phone } });
});

test('two-step sign-in: no session after the password alone, a pass that works only for step two, codes work once', async () => {
  const { secret, codes } = globalThis.__m2;
  // A wrong password looks the same as for any account: two-factor is not revealed.
  const wrong = await login('m2@a.example', 'not-the-password-1');
  assert.equal(wrong.status, 401);
  assert.deepEqual([wrong.body.message, wrong.body.mfaRequired, wrong.body.challenge], ['Invalid email or password.', undefined, undefined]);

  const first = await login('m2@a.example', PASSWORD);
  assert.equal(first.status, 401);
  assert.deepEqual([first.body.mfaRequired, first.body.code], [true, 'MFA_REQUIRED']);
  assert.equal(first.cookie, null, 'no session yet');
  assert.ok(!('user' in first.body));
  const challenge = first.body.challenge;
  // The pass is not a session, and a session is not a pass.
  assert.equal((await call(`veyraSession=${challenge}`, 'GET', '/api/me')).status, 401);
  const sessionToken = globalThis.__m2.phone.split('=')[1];
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: decodeURIComponent(sessionToken), code: nextCode(secret) })).body.code, 'MFA_CHALLENGE_INVALID');
  // Tampered, expired, wrong-algorithm and missing passes are refused.
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: `${challenge.slice(0, -2)}xx`, code: nextCode(secret) })).status, 401);
  const claims = jwt.decode(challenge);
  const make = (extra, options = {}) => jwt.sign({ id: claims.id, email: claims.email, ph: claims.ph, ...extra }, JWT_SECRET, { algorithm: 'HS256', issuer: 'veyra', audience: 'veyra:mfa-challenge', expiresIn: 300, ...options });
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: make({}, { expiresIn: -10 }), code: nextCode(secret) })).status, 401, 'expired');
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: make({}, { audience: 'veyra:session' }), code: nextCode(secret) })).status, 401, 'wrong audience');
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: make({ ph: 'aaaaaaaaaaaaaaaa' }), code: nextCode(secret) })).status, 401, 'password stamp differs');
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: jwt.sign({ id: claims.id, email: claims.email, ph: claims.ph }, '', { algorithm: 'none', issuer: 'veyra', audience: 'veyra:mfa-challenge', expiresIn: 300 }), code: nextCode(secret) })).status, 401, 'alg none');
  assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge })).status, 400, 'no code');
  assert.equal((await call(null, 'POST', '/api/login/mfa', { code: '123456' })).status, 400, 'no pass');

  const bad = await call(null, 'POST', '/api/login/mfa', { challenge, code: '000000' });
  assert.deepEqual([bad.status, bad.body.code, bad.cookie], [401, 'MFA_CODE_INVALID', null]);
  const good = await call(null, 'POST', '/api/login/mfa', { challenge, code: nextCode(secret) });
  assert.equal(good.status, 200, good.raw);
  assert.ok(good.cookie?.startsWith('veyraSession='));
  assert.equal(good.body.user.email, 'm2@a.example');
  assert.equal((await call(good.cookie, 'GET', '/api/me')).status, 200);
  assert.equal((await call(good.cookie, 'GET', '/api/me/sessions')).body.sessions.find((s) => s.current).twoFactor, true);

  // The same code cannot be used again, not even with a fresh pass.
  const replay = await secondStep('m2@a.example', nextCode(secret));
  assert.equal(replay.status, 401, 'a used code is refused');

  // A backup code, typed in lower case without dashes, works once.
  const backup = codes[0];
  const viaBackup = await secondStep('m2@a.example', backup.toLowerCase().replace(/-/g, ''));
  assert.equal(viaBackup.status, 200, viaBackup.raw);
  assert.equal(viaBackup.body.backupCodesLeft, 9);
  assert.equal((await secondStep('m2@a.example', backup)).status, 401, 'a used backup code is refused');
  assert.equal((await call(viaBackup.cookie, 'GET', '/api/me/mfa')).body.mfa.backupCodesLeft, 9);

  // The activity log has the events and none of the secrets.
  const log = await runAsTenant(tenantA, () => database.listAudit(tenantA, { limit: 200 }));
  const actions = log.map((row) => row.action);
  for (const action of ['mfa.setup_started', 'mfa.enabled', 'mfa.login', 'mfa.login_failed']) assert.ok(actions.includes(action), action);
  const text = JSON.stringify(log);
  assert.ok(!text.includes(secret) && !codes.some((code) => text.includes(code) || text.includes(code.replace(/-/g, ''))), 'no key or code in the log');
});

test('five wrong codes lock the account for a while, even for the right code', async () => {
  await newMember('m3@a.example');
  const { secret } = await enroll('m3@a.example');
  const first = await login('m3@a.example', PASSWORD);
  for (let i = 0; i < 5; i += 1) assert.equal((await call(null, 'POST', '/api/login/mfa', { challenge: first.body.challenge, code: '000000' })).status, 401);
  const locked = await call(null, 'POST', '/api/login/mfa', { challenge: first.body.challenge, code: nextCode(secret) });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, 'MFA_LOCKED');
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);
  // A new pass does not get around it.
  assert.equal((await secondStep('m3@a.example', nextCode(secret))).status, 429);
});

test('new backup codes replace the old ones; switching off needs password and code', async () => {
  await newMember('m4@a.example');
  const { cookie, secret, codes } = await enroll('m4@a.example');
  const wrongPassword = await call(cookie, 'POST', '/api/me/mfa/backup-codes', { currentPassword: 'wrong-password-9', code: nextCode(secret) });
  assert.equal(wrongPassword.status, 403);
  assert.equal((await call(cookie, 'POST', '/api/me/mfa/backup-codes', { currentPassword: PASSWORD, code: '000000' })).status, 403, 'a wrong code');
  const fresh = await call(cookie, 'POST', '/api/me/mfa/backup-codes', { currentPassword: PASSWORD, code: nextCode(secret) });
  assert.equal(fresh.status, 200, fresh.raw);
  assert.equal(fresh.body.backupCodes.length, 10);
  assert.ok(fresh.body.backupCodes.every((code) => !codes.includes(code)));
  assert.equal((await secondStep('m4@a.example', codes[1])).status, 401, 'an old backup code no longer works');
  const viaNew = await secondStep('m4@a.example', fresh.body.backupCodes[0]);
  assert.equal(viaNew.status, 200, viaNew.raw);

  assert.equal((await call(cookie, 'POST', '/api/me/mfa/disable', { currentPassword: PASSWORD, code: '000000' })).status, 403);
  assert.equal((await call(cookie, 'POST', '/api/me/mfa/disable', { code: fresh.body.backupCodes[2] })).status, 403, 'no password');
  const off = await call(cookie, 'POST', '/api/me/mfa/disable', { currentPassword: PASSWORD, code: fresh.body.backupCodes[2] });
  assert.equal(off.status, 200, off.raw);
  assert.equal((await call(cookie, 'GET', '/api/me/mfa')).body.mfa.enabled, false);
  assert.equal((await login('m4@a.example', PASSWORD)).status, 200, 'password alone again');
  const left = await runAsSystem(() => sql.get('SELECT COUNT(*) AS total FROM user_backup_codes WHERE user_id = (SELECT id FROM users WHERE email = ?)', ['m4@a.example']));
  assert.equal(Number(left.total), 0, 'the codes are gone with it');
});

test('company rule: the administrator needs it first; people without it can only set it up, nobody is locked out', async () => {
  assert.equal((await call(anna, 'PUT', '/api/settings/security', { requireMfa: true })).body.code, 'MFA_ADMIN_FIRST');
  assert.equal((await call(anna, 'PUT', '/api/settings/security', { requireMfa: 'yes' })).status, 400);
  await newMember('m5@a.example'); await newMember('m6@a.example', 'operations');
  const m5 = await signIn('m5@a.example');
  assert.equal((await call(m5, 'GET', '/api/settings/security')).status, 403, 'an operator cannot read the company rule');
  assert.equal((await call(m5, 'PUT', '/api/settings/security', { requireMfa: true })).status, 403);

  const annaMfa = await enroll('anna@a.example', ADMIN_PASSWORD);
  const policy = await call(annaMfa.cookie, 'GET', '/api/settings/security');
  assert.deepEqual([policy.body.requireMfa, policy.body.usersWithoutMfa >= 3], [false, true]);
  const on = await call(annaMfa.cookie, 'PUT', '/api/settings/security', { requireMfa: true });
  assert.equal(on.status, 200, on.raw);
  Object.assign(globalThis, { __anna: annaMfa }); anna = annaMfa.cookie;

  // m5 was signed in before the rule: the next request leads to setup only.
  const blocked = await call(m5, 'GET', '/api/shipments');
  assert.deepEqual([blocked.status, blocked.body.code], [403, 'MFA_SETUP_REQUIRED']);
  assert.equal((await call(m5, 'GET', '/api/me/sessions')).body.code, 'MFA_SETUP_REQUIRED');
  const me = await call(m5, 'GET', '/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual([me.body.user.mfa.required, me.body.user.mfa.setupRequired, me.body.user.mfa.companyRequires], [true, true, true]);
  // A new sign-in still works with the password; the window then leads to setup.
  const again = await login('m6@a.example', PASSWORD);
  assert.equal(again.status, 200);
  assert.equal((await call(again.cookie, 'GET', '/api/shipments')).body.code, 'MFA_SETUP_REQUIRED');
  assert.equal((await call(again.cookie, 'POST', '/api/me/password', { currentPassword: PASSWORD, newPassword: 'Silver-lake-904' })).status, 200, 'changing the password stays possible');
  // Another company is not affected.
  assert.equal((await call(bob, 'GET', '/api/shipments')).status, 200);

  const setup = await call(m5, 'POST', '/api/me/mfa/setup', { currentPassword: PASSWORD });
  assert.equal(setup.status, 201);
  const done = await call(m5, 'POST', '/api/me/mfa/confirm', { code: totp.totpAt(setup.body.secret) });
  assert.equal(done.status, 200, done.raw);
  assert.equal((await call(m5, 'GET', '/api/shipments')).status, 200, 'works as soon as it is set up');
  const off = await call(m5, 'POST', '/api/me/mfa/disable', { currentPassword: PASSWORD, code: done.body.backupCodes[0] });
  assert.deepEqual([off.status, off.body.code], [403, 'MFA_REQUIRED_BY_POLICY']);
  assert.equal((await call(annaMfa.cookie, 'GET', '/api/settings/security')).body.usersWithoutMfa >= 1, true);

  // Switching the rule off gives the choice back.
  assert.equal((await call(annaMfa.cookie, 'PUT', '/api/settings/security', { requireMfa: false })).status, 200);
  const off2 = await call(m5, 'POST', '/api/me/mfa/disable', { currentPassword: PASSWORD, code: done.body.backupCodes[0] }); assert.equal(off2.status, 200, off2.raw);
  assert.equal((await call(await signIn('m6@a.example', 'Silver-lake-904'), 'GET', '/api/shipments')).status, 200, 'no longer blocked');
});

test('administrator reset: password again, never on yourself, only in the company, platform owners are protected', async () => {
  await newMember('m7@a.example'); await newMember('m8@a.example');
  const m7 = await enroll('m7@a.example');
  const anna2 = globalThis.__anna;
  const reset = (cookie, id, password = ADMIN_PASSWORD) => call(cookie, 'POST', `/api/admin/users/${id}/mfa/reset`, password === null ? {} : { currentPassword: password });
  const idOf = async (email) => (await runAsSystem(() => sql.get('SELECT id FROM users WHERE email = ?', [email]))).id;
  const [m7Id, annaId, m8Id, bobId] = await Promise.all(['m7@a.example', 'anna@a.example', 'm8@a.example', 'bob@b.example'].map(idOf));

  assert.equal((await reset(anna2.cookie, m7Id, null)).status, 403, 'no password');
  assert.equal((await reset(anna2.cookie, m7Id, 'wrong-password-9')).status, 403, 'wrong password');
  assert.equal((await reset(anna2.cookie, annaId)).status, 400, 'not on yourself');
  assert.equal((await reset(anna2.cookie, 99999999)).status, 404);
  assert.equal((await reset(bob, m7Id, ADMIN_PASSWORD)).status, 404, "another company's administrator cannot");
  assert.equal((await reset(bob, annaId, ADMIN_PASSWORD)).status, 404);
  const m5 = await signIn('m5@a.example');
  assert.equal((await reset(m5, m7Id)).status, 403, 'an operator is not an administrator');
  assert.equal((await reset(anna2.cookie, m8Id)).status, 409, 'm8 has nothing to reset');
  assert.equal((await call(m7.cookie, 'GET', '/api/me/mfa')).body.mfa.enabled, true, 'untouched so far');

  const ok = await reset(anna2.cookie, m7Id);
  assert.equal(ok.status, 200, ok.raw);
  assert.equal((await call(m7.cookie, 'GET', '/api/me')).status, 401, 'signed out everywhere');
  assert.equal((await login('m7@a.example', PASSWORD)).status, 200, 'password alone, until they set it up again');
  assert.equal((await reset(anna2.cookie, m7Id)).status, 409);
  const log = await runAsTenant(tenantA, () => database.listAudit(tenantA, { limit: 200 }));
  assert.ok(log.some((row) => row.action === 'mfa.reset' && row.detail === 'm7@a.example'));

  // A platform owner can reset someone in any company, but a company administrator cannot touch a platform owner.
  await newMember('admin2@veyra.example', 'admin', owner);
  const admin2 = await signIn('admin2@veyra.example');
  const ownerId = await idOf('admin@veyra.ai');
  assert.equal((await reset(admin2, ownerId)).status, 403, 'a platform owner is protected');
  const m8e = await enroll('m8@a.example');
  const byOwner = await call(owner, 'POST', `/api/admin/users/${m8Id}/mfa/reset`, { currentPassword: 'admin123' });
  assert.equal(byOwner.status, 200, byOwner.raw);
  assert.equal((await call(m8e.cookie, 'GET', '/api/me')).status, 401);
  assert.equal(bobId > 0, true);
});

test('signed-in devices: listed with a readable name, signed out one by one or all but this one, never someone else', async () => {
  
  const chrome = await signIn('m1@a.example', PASSWORD, { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' });
  const phone = await signIn('m1@a.example', PASSWORD, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  const stranger = await signIn('m4@a.example');
  const all = (await call(chrome, 'GET', '/api/me/sessions')).body.sessions;
  const list = all.filter((s) => ['Chrome on Windows', 'Safari on iOS'].includes(s.device));
  assert.deepEqual(list.map((s) => s.device).sort(), ['Chrome on Windows', 'Safari on iOS']);
  await call(chrome, 'POST', '/api/me/sessions/revoke-others');
  const phone2 = await signIn('m1@a.example', PASSWORD, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  list.splice(0, list.length, ...(await call(chrome, 'GET', '/api/me/sessions')).body.sessions);
  assert.equal(list.length, 2);
  Object.assign(globalThis, { __phone2: phone2 });
  assert.equal(list.filter((s) => s.current).length, 1);
  assert.equal(list.find((s) => s.current).device, 'Chrome on Windows');
  assert.ok(list.every((s) => s.id && s.createdAt && s.lastSeenAt && s.ip));
  assert.ok(!JSON.stringify(list).includes(decodeURIComponent(chrome.split('=')[1]).split('.')[1]), 'the token is never shown');
  const strangerId = (await call(stranger, 'GET', '/api/me/sessions')).body.sessions[0].id;
  assert.equal((await call(chrome, 'DELETE', `/api/me/sessions/${encodeURIComponent(strangerId)}`)).status, 404, "someone else's device");
  assert.equal((await call(stranger, 'GET', '/api/me')).status, 200, 'and it is untouched');
  assert.equal((await call(bob, 'GET', `/api/admin/users/1/sessions`)).status, 404 || 404);
  const other = list.find((s) => !s.current);
  assert.equal((await call(chrome, 'DELETE', `/api/me/sessions/${encodeURIComponent(other.id)}`)).status, 200);
  assert.equal((await call(globalThis.__phone2, 'GET', '/api/me')).status, 401, 'that device is signed out');
  assert.equal((await call(chrome, 'DELETE', `/api/me/sessions/${encodeURIComponent(other.id)}`)).status, 404, 'twice');
  const third = await signIn('m1@a.example');
  assert.equal((await call(chrome, 'POST', '/api/me/sessions/revoke-others')).status, 200);
  assert.equal((await call(third, 'GET', '/api/me')).status, 401);
  assert.equal((await call(chrome, 'GET', '/api/me')).status, 200);

  // A session from before this feature (no public id) still works and just does not appear in the list.
  const userId = (await runAsSystem(() => sql.get('SELECT id FROM users WHERE email = ?', ['m1@a.example']))).id;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  await runAsSystem(() => sql.run('INSERT INTO auth_sessions (jti, expires_at, user_id) VALUES (?, ?, ?)', ['legacy-session-1', exp, userId]));
  assert.equal(await database.isAuthSessionActive('legacy-session-1'), true);
  assert.equal((await call(chrome, 'GET', '/api/me/sessions')).body.sessions.length, 1);
  await call(chrome, 'POST', '/api/me/sessions/revoke-others');
  assert.equal(await database.isAuthSessionActive('legacy-session-1'), false, 'sign out of all other devices covers old sessions too');

  // An administrator sees and signs out a person's devices, only in their own company.
  const memberId = userId;
  const adminList = await call(anna, 'GET', `/api/admin/users/${memberId}/sessions`);
  assert.equal(adminList.status, 200);
  assert.ok(adminList.body.sessions.every((s) => s.current === false));
  assert.equal((await call(bob, 'GET', `/api/admin/users/${memberId}/sessions`)).status, 404);
  assert.equal((await call(bob, 'POST', `/api/admin/users/${memberId}/sessions/revoke`)).status, 404);
  assert.equal((await call(chrome, 'GET', '/api/me')).status, 200);
  assert.equal((await call(anna, 'POST', `/api/admin/users/${memberId}/sessions/revoke`)).status, 200);
  assert.equal((await call(chrome, 'GET', '/api/me')).status, 401);
});

test('company isolation: two-factor rows belong to their company', async () => {
  const mine = await runAsSystem(() => sql.get('SELECT COUNT(*) AS total FROM user_mfa WHERE tenant_id = ?', [tenantA]));
  assert.ok(Number(mine.total) >= 3, 'company A has rows');
  assert.equal(Number((await runAsSystem(() => sql.get('SELECT COUNT(*) AS total FROM user_mfa WHERE tenant_id = ?', [tenantB]))).total), 0);
  // Bob's company-wide rule and lists never show A's people.
  assert.equal((await call(bob, 'GET', '/api/settings/security')).body.requireMfa, false);
  assert.ok((await call(bob, 'GET', '/api/admin/users')).body.users.every((u) => u.email.endsWith('@b.example')));
  assert.equal((await call(bob, 'GET', '/api/me/sessions')).body.sessions.length >= 1, true);
  if (!database.isPostgres) return;
  // On PostgreSQL the database itself refuses: row level security.
  const seen = await runAsTenant(tenantB, () => sql.get('SELECT COUNT(*) AS total FROM user_mfa'));
  assert.equal(Number(seen.total), 0, "company B's connection sees none of A's rows");
  const codes = await runAsTenant(tenantB, () => sql.get('SELECT COUNT(*) AS total FROM user_backup_codes'));
  assert.equal(Number(codes.total), 0);
  await assert.rejects(runAsTenant(tenantB, () => sql.run("INSERT INTO user_mfa (user_id, tenant_id, secret_enc) VALUES (1, ?, 'x')", [tenantA])), /row-level security|violates/);
});
