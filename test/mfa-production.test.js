// M1 in production mode: the platform owner must set up two-factor before anything else, and the break-glass script
// (scripts/reset-mfa.js) puts a locked-out person back to "set it up again" without ever printing a secret.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-mfa-prod-'));
Object.assign(process.env, {
  NODE_ENV: 'production', JWT_SECRET: 'test-only-secret-0123456789abcdef', SECRETS_KEY: 'test-only-secrets-key-9876543210fedcba',
  INITIAL_ADMIN_NAME: 'Owner', INITIAL_ADMIN_EMAIL: 'owner@example.com', INITIAL_ADMIN_PASSWORD: 'a-long-initial-password-1',
  DATABASE_PATH: path.join(dir, 'p.db'), PORT: '0', BCRYPT_COST: '10'
});
delete process.env.REGISTRATION_INVITE_CODE; delete process.env.ALLOW_OPEN_REGISTRATION;

const { app, initialize } = require('../server');
const database = require('../database');
const totp = require('../lib/totp');
const { resetMfa } = require('../scripts/reset-mfa');
const { runAsSystem } = require('../lib/tenant-context');

const PASSWORD = 'a-long-initial-password-1';
let server; let base;
async function call(cookie, method, url, body) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: (res.headers.get('set-cookie') || '').split(';')[0] || null };
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('production: the platform owner can only reach setup until two-factor is on, and is never locked out', async () => {
  const login = await call(null, 'POST', '/api/login', { email: 'owner@example.com', password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const cookie = login.cookie;
  const me = await call(cookie, 'GET', '/api/me');
  assert.deepEqual([me.body.user.mfa.required, me.body.user.mfa.setupRequired, me.body.user.mfa.companyRequires], [true, true, false]);
  const blocked = await call(cookie, 'GET', '/api/shipments');
  assert.deepEqual([blocked.status, blocked.body.code], [403, 'MFA_SETUP_REQUIRED']);
  assert.equal((await call(cookie, 'GET', '/api/admin/users')).body.code, 'MFA_SETUP_REQUIRED');

  const setup = await call(cookie, 'POST', '/api/me/mfa/setup', { currentPassword: PASSWORD });
  assert.equal(setup.status, 201);
  const done = await call(cookie, 'POST', '/api/me/mfa/confirm', { code: totp.totpAt(setup.body.secret) });
  assert.equal(done.status, 200);
  assert.equal((await call(cookie, 'GET', '/api/shipments')).status, 200, 'everything opens once it is set up');
  const off = await call(cookie, 'POST', '/api/me/mfa/disable', { currentPassword: PASSWORD, code: done.body.backupCodes[0] });
  assert.deepEqual([off.status, off.body.code], [403, 'MFA_REQUIRED_BY_POLICY'], 'cannot be switched off in production');

  // Sign in again: password, then the code (a later step than the one used for setup).
  const first = await call(null, 'POST', '/api/login', { email: 'owner@example.com', password: PASSWORD });
  assert.equal(first.body.mfaRequired, true);
  const second = await call(null, 'POST', '/api/login/mfa', { challenge: first.body.challenge, code: totp.totpAt(setup.body.secret, Date.now() + 30000) });
  assert.equal(second.status, 200);

  // Lost phone and backup codes: the break-glass script. A dry run and a wrong confirmation change nothing.
  assert.equal((await resetMfa({ email: 'owner@example.com' })).changed, false);
  await assert.rejects(resetMfa({ email: 'owner@example.com', apply: true, confirm: 'other@example.com' }), /same email/);
  await assert.rejects(resetMfa({ email: 'nobody@example.com', apply: true, confirm: 'nobody@example.com' }), /No such person/);
  assert.equal((await call(null, 'POST', '/api/login', { email: 'owner@example.com', password: PASSWORD })).body.mfaRequired, true, 'still on');
  const result = await resetMfa({ email: 'Owner@Example.com', apply: true, confirm: 'owner@example.com' });
  assert.equal(result.changed, true);
  assert.ok(!JSON.stringify(result).includes(setup.body.secret));
  assert.equal((await call(second.cookie, 'GET', '/api/me')).status, 401, 'signed out everywhere');
  const again = await call(null, 'POST', '/api/login', { email: 'owner@example.com', password: PASSWORD });
  assert.equal(again.status, 200, 'password alone again ...');
  assert.equal((await call(again.cookie, 'GET', '/api/me')).body.user.mfa.setupRequired, true, '... but only to set it up');
  assert.equal((await resetMfa({ email: 'owner@example.com' })).changed, false, 'nothing left to reset');
  const log = await runAsSystem(() => database.sql.all("SELECT action, detail FROM audit_log WHERE action = 'mfa.reset_cli'"));
  assert.equal(log.length, 1);
});
