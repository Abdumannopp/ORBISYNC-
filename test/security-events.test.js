// 2FA finish: the activity log records the device, administrators see two-factor and device events of the last 30 days,
// and those lines are removed after 30 days while other log lines stay. Runs on SQLite and PostgreSQL.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-secevents-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 's.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_MAX: '1000', NEXUS_ENABLED: 'false' });

const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
let server; let base; let admin; let other; let operator; let tenantA; let tenantB;
const call = (cookie, method, url, body, headers = {}) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (...args) => { const res = await call(...args); const text = await res.text(); let body = null; try { body = JSON.parse(text); } catch (_) { /* not json */ } return { status: res.status, body, text }; };
const sys = (fn) => runAsSystem(fn);
async function login(email, password, headers) {
  const res = await call(null, 'POST', '/api/login', { email, password }, headers);
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}
const until = async (check) => { for (let i = 0; i < 40; i += 1) { if (await check()) return true; await new Promise((resolve) => setTimeout(resolve, 50)); } return false; };

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const owner = await login('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Events A', 'anna@events-a.example'], ['Events B', 'bob@events-b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: 'CompanyPass2026' })).status, 201);
  }
  admin = await login('anna@events-a.example', 'CompanyPass2026', { 'user-agent': CHROME });
  other = await login('bob@events-b.example', 'CompanyPass2026');
  tenantA = (await sys(() => database.sql.get("SELECT id FROM tenants WHERE name = 'Events A'"))).id;
  tenantB = (await sys(() => database.sql.get("SELECT id FROM tenants WHERE name = 'Events B'"))).id;
  assert.equal((await call(admin, 'POST', '/api/admin/users', { name: 'Op', email: 'op@events-a.example', password: 'Operator-pass-2026', role: 'operator' })).status, 201);
  operator = await login('op@events-a.example', 'Operator-pass-2026');
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the log records the device; administrators see it as a readable name, only for their own company', async () => {
  assert.equal((await call(admin, 'POST', '/api/me/sessions/revoke-others', {}, { 'user-agent': CHROME })).status, 200);
  assert.ok(await until(async () => (await json(admin, 'GET', '/api/settings/security/events')).body?.events.some((e) => e.action === 'session.revoked_others')), 'event written');
  const events = (await json(admin, 'GET', '/api/settings/security/events')).body;
  assert.equal(events.days, 30);
  const mine = events.events.find((e) => e.action === 'session.revoked_others');
  assert.equal(mine.device, 'Chrome on Windows');
  assert.ok(!('userAgent' in mine), 'the raw header is not sent');
  const stored = await sys(() => database.sql.get("SELECT user_agent AS ua FROM audit_log WHERE tenant_id = ? AND action = 'session.revoked_others'", [tenantA]));
  assert.equal(stored.ua, CHROME);
  // Company B sees nothing of A; a person without the settings right is refused.
  assert.deepEqual((await json(other, 'GET', '/api/settings/security/events')).body.events.filter((e) => e.action === 'session.revoked_others'), []);
  assert.equal((await json(operator, 'GET', '/api/settings/security/events')).status, 403);
  assert.equal((await json(null, 'GET', '/api/settings/security/events')).status, 401);
});

test('a very long device text is cut, and only two-factor and device lines are listed', async () => {
  await sys(() => database.recordAudit(tenantA, { action: 'mfa.enabled', detail: 'x', ip: '1.2.3.4', userAgent: 'U'.repeat(5000) }));
  await sys(() => database.recordAudit(tenantA, { action: 'invoice.created', detail: 'draft 1' }));
  const stored = await sys(() => database.sql.get("SELECT LENGTH(user_agent) AS n FROM audit_log WHERE tenant_id = ? AND action = 'mfa.enabled' ORDER BY id DESC", [tenantA]));
  assert.equal(Number(stored.n), 200);
  const events = (await json(admin, 'GET', '/api/settings/security/events')).body.events;
  assert.ok(events.every((e) => /^(mfa|session)\./.test(e.action)), 'no other log lines');
  assert.ok(!/secret|code_hash|password/i.test(JSON.stringify(events)));
});

test('security lines older than 30 days are removed for every company; other log lines stay', async () => {
  await sys(async () => {
    for (const tenant of [tenantA, tenantB]) {
      for (const action of ['mfa.login_failed', 'session.revoked', 'invoice.approved', 'company.signup']) {
        await database.sql.run("INSERT INTO audit_log (tenant_id, action, detail, created_at) VALUES (?, ?, 'old', datetime('now', '-31 days'))", [tenant, action]);
      }
    }
    await database.recordAudit(tenantA, { action: 'mfa.login', detail: 'fresh' });
  });
  // Old lines are never listed, even before the cleanup ran.
  const listed = (await json(admin, 'GET', '/api/settings/security/events')).body.events;
  assert.ok(!listed.some((e) => e.detail === 'old'));
  const removed = await sys(() => database.purgeSecurityEvents());
  assert.equal(removed, 4, 'two lines in each of the two companies');
  const left = await sys(() => database.sql.all("SELECT action, detail FROM audit_log WHERE detail IN ('old', 'fresh') ORDER BY action"));
  assert.deepEqual(left.map((row) => `${row.action}:${row.detail}`).sort(), ['company.signup:old', 'company.signup:old', 'invoice.approved:old', 'invoice.approved:old', 'mfa.login:fresh']);
  assert.equal(await sys(() => database.purgeSecurityEvents()), 0, 'nothing more to remove');
});
