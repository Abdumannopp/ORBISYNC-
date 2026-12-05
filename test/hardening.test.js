// Security hardening: cross-site writes are refused, session tokens must be HS256, and nothing legitimate breaks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-hard-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'h.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false' });
delete process.env.ALLOWED_ORIGIN;
const { app, initialize } = require('../server');
let server; let base; let cookie;
const call = (method, url, { headers = {}, body } = {}) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await call('POST', '/api/login', { body: { email: 'admin@veyra.ai', password: 'admin123' } });
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => require('../database').db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const load = { customer: 'X', origin: 'A', destination: 'B', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer' };

test('a write with the session cookie from another site is refused; the same site and non-browser callers work', async () => {
  const host = new URL(base).host;
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }]) {
    const res = await call('POST', '/api/shipments', { headers: { cookie, ...headers }, body: load });
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  const same = await call('POST', '/api/shipments', { headers: { cookie, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' }, body: load });
  assert.equal(same.status, 201);
  assert.equal((await call('POST', '/api/shipments', { headers: { cookie }, body: load })).status, 201, 'no Origin header (scripts, tools)');
  // Reading is never blocked, and a request without the cookie is not touched by this rule.
  assert.equal((await call('GET', '/api/shipments/search', { headers: { cookie, origin: 'https://evil.example' } })).status, 200);
  assert.equal((await call('POST', '/api/login', { headers: { origin: 'https://other.example' }, body: { email: 'x@y.z', password: 'nope-nope1' } })).status, 401);
});

test('a session token signed with another algorithm or without a signature is not accepted', async () => {
  const good = decodeURIComponent(cookie.split('=').slice(1).join('='));
  const claims = jwt.decode(good);
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;
  assert.equal((await call('GET', '/api/shipments/search', { headers: { cookie: `veyraSession=${none}` } })).status, 401);
  assert.equal(jwt.decode(good, { complete: true }).header.alg, 'HS256');
  assert.equal((await call('GET', '/api/shipments/search', { headers: { cookie } })).status, 200);
});
