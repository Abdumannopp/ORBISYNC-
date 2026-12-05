// Security stage 6: new passwords need 12+ characters, a letter and a number, and may not be a common password or
// contain the email. Existing passwords are never forced to change: login only compares with the stored hash.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const bcrypt = require('bcryptjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-pw-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'p.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false', PUBLIC_SIGNUP: 'true', REGISTER_RATE_LIMIT_MAX: '100', COMPANY_SIGNUP: 'true' });

const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
let server; let base; let owner;

const call = (cookie, method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  return res.status === 200 ? res.headers.get('set-cookie').split(';')[0] : null;
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await login('admin@veyra.ai', 'admin123');
  assert.ok(owner, 'demo owner logs in (an old short password still works)');
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const weak = ['short1', 'abcdefghijk1', 'abcdefghijkl', '123456789012', 'Password1234', 'Qwerty123456!', 'admin1234567', 'aaaaaaaaaaa1', 'ab1ab1ab1ab1'];

test('a new company admin needs a strong password', async () => {
  let n = 0;
  for (const adminPassword of [...weak, 'maria-cargo-2026']) {
    n += 1;
    const res = await call(owner, 'POST', '/api/platform/tenants', { companyName: `Weak ${n}`, adminName: 'M', adminEmail: 'maria.cargo@weak.example', adminPassword });
    assert.equal(res.status, 400, `${adminPassword} must be refused`);
  }
  const ok = await call(owner, 'POST', '/api/platform/tenants', { companyName: 'Strong', adminName: 'M', adminEmail: 'maria.cargo@strong.example', adminPassword: 'Blue-harbour-71' });
  assert.equal(ok.status, 201);
  assert.ok(await login('maria.cargo@strong.example', 'Blue-harbour-71'));
});

test('public sign-up, adding a team member and changing a password use the same rule', async () => {
  const signup = (password, email = 'new.owner@signup.example') => call(null, 'POST', '/api/register', { companyName: 'Sign Co', name: 'N', email, password, acceptTerms: true });
  for (const password of weak) assert.equal((await signup(password)).status, 400, password);
  const good = await signup('River-stone-4421');
  assert.ok([200, 201].includes(good.status), await good.text());
  // The sign-up page (company + owner) posts to /api/signup.
  const company = (password, email) => call(null, 'POST', '/api/signup', { companyName: `Co ${email}`, name: 'Owner', email, password, plan: 'growth', acceptTerms: true });
  for (const password of weak) {
    const res = await company(password, 'company.owner@signup.example');
    assert.equal(res.status, 400, password);
    assert.ok(!(await res.text()).includes(password), 'the password is not echoed');
  }
  const companyOk = await company('Copper-bridge-3310', 'company.owner@signup.example');
  assert.ok([200, 201].includes(companyOk.status), await companyOk.text());

  for (const password of weak) {
    assert.equal((await call(owner, 'POST', '/api/admin/users', { name: 'T', email: 'team.member@veyra.ai', password, role: 'operator' })).status, 400, password);
  }
  assert.equal((await call(owner, 'POST', '/api/admin/users', { name: 'T', email: 'team.member@veyra.ai', password: 'Orange-field-58', role: 'operator' })).status, 201);
  const member = await login('team.member@veyra.ai', 'Orange-field-58');
  assert.equal((await call(member, 'POST', '/api/me/password', { currentPassword: 'Orange-field-58', newPassword: 'short1' })).status, 400);
  assert.equal((await call(member, 'POST', '/api/me/password', { currentPassword: 'Orange-field-58', newPassword: 'team.member-2026' })).status, 400, 'contains the email');
  assert.equal((await call(member, 'POST', '/api/me/password', { currentPassword: 'Orange-field-58', newPassword: 'Silver-lake-904' })).status, 200);
});

test('an existing user with an old 8-character password still logs in and is not forced to change it', async () => {
  const hash = await bcrypt.hash('oldpass1', 10);
  const tenant = (await runAsSystem(() => database.sql.get("SELECT id FROM tenants ORDER BY id LIMIT 1"))).id;
  await runAsSystem(() => database.sql.run("INSERT INTO users (name, email, password, role, tenant_id) VALUES ('Old', 'old.user@veyra.ai', ?, 'operator', ?)", [hash, tenant]));
  const cookie = await login('old.user@veyra.ai', 'oldpass1');
  assert.ok(cookie, 'old password still works');
  const me = await call(cookie, 'GET', '/api/shipments');
  assert.equal(me.status, 200, 'and the account is usable without a forced change');
});
