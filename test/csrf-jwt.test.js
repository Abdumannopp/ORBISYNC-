// Stage 6: cross-site write protection (Origin allowlist, sibling subdomains, no Origin) and JWT strictness
// (HS256 only, exp, issuer, audience). The cookie is a real one from a real login.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-csrf-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'c.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false', JWT_SECRET: 'x'.repeat(40) });
delete process.env.ALLOWED_ORIGIN;
const { app, initialize } = require('../server');
let server; let base; let host; let cookie; let token;
const call = (method, url, { headers = {}, body } = {}) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const load = { customer: 'X', origin: 'A', destination: 'B', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer' };
const write = (headers) => call('POST', '/api/shipments', { headers: { cookie, ...headers }, body: load });

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  host = new URL(base).host;
  const res = await call('POST', '/api/login', { body: { email: 'admin@veyra.ai', password: 'admin123' } });
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
  token = decodeURIComponent(cookie.split('=').slice(1).join('='));
});
after(async () => {
  delete process.env.ALLOWED_ORIGIN;
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => require('../database').db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CSRF: other sites and sibling subdomains are refused, the own origin and tools are not', async () => {
  for (const headers of [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { origin: `http://evil.${host}` }, // a sibling/sub domain: same-site for a browser, still not our origin
    { origin: 'http://[bad' },
    { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }, // a lying header does not help
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' }
  ]) {
    assert.equal((await write(headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal((await write({ origin: `http://${host}`, 'sec-fetch-site': 'same-origin' })).status, 201);
  assert.equal((await write({ 'sec-fetch-site': 'none' })).status, 201, 'typed address / bookmark');
  assert.equal((await write({})).status, 201, 'no Origin and no Sec-Fetch-Site: scripts and tools');
  assert.equal((await call('GET', '/api/shipments/search', { headers: { cookie, origin: 'https://evil.example' } })).status, 200, 'reads are not blocked');
  assert.equal((await call('POST', '/api/login', { headers: { origin: 'https://other.example' }, body: { email: 'x@y.z', password: 'nope-nope1' } })).status, 401, 'no session cookie: not this rule');
});

test('CSRF: ALLOWED_ORIGIN is the only extra trusted origin', async () => {
  process.env.ALLOWED_ORIGIN = 'https://app.trusted.example';
  try {
    assert.equal((await write({ origin: 'https://app.trusted.example', 'sec-fetch-site': 'cross-site' })).status, 201);
    assert.equal((await write({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status, 403, 'cross-site but not on the list');
    assert.equal((await write({ origin: 'https://app.trusted.example.evil.example' })).status, 403, 'look-alike');
    assert.equal((await write({ origin: 'http://app.trusted.example' })).status, 403, 'other scheme');
    assert.equal((await write({ 'sec-fetch-site': 'cross-site' })).status, 403, 'cross-site without Origin');
  } finally {
    delete process.env.ALLOWED_ORIGIN;
  }
});

test('JWT: HS256 only, with exp, issuer and audience; anything else is refused', async () => {
  const claims = jwt.decode(token);
  const header = jwt.decode(token, { complete: true }).header;
  assert.equal(header.alg, 'HS256');
  assert.equal(claims.iss, 'veyra');
  assert.equal(claims.aud, 'veyra:session');
  assert.ok(claims.exp > claims.iat);
  const secret = process.env.JWT_SECRET;
  const { iat, exp, iss, aud, ...payload } = claims; // eslint-disable-line no-unused-vars
  const status = async (t) => (await call('GET', '/api/shipments/search', { headers: { cookie: `veyraSession=${t}` } })).status;
  const sign = (options, body = payload) => {
    const merged = { expiresIn: 600, algorithm: 'HS256', issuer: 'veyra', audience: 'veyra:session', ...options };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    return jwt.sign(body, secret, merged);
  };
  assert.equal(await status(token), 200);
  assert.equal(await status(sign({})), 200, 'a correct token made by the same rules passes (same jti)');
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;
  assert.equal(await status(none), 401, 'alg none');
  assert.equal(await status(sign({ algorithm: 'HS512' })), 401, 'HS512');
  assert.equal(await status(sign({ issuer: 'someone-else' })), 401, 'wrong issuer');
  assert.equal(await status(sign({ audience: 'veyra:mail-oauth' })), 401, 'wrong audience (a mail-connection token is not a session)');
  assert.equal(await status(sign({ audience: undefined, issuer: undefined })), 401, 'no issuer / audience');
  assert.equal(await status(sign({ expiresIn: -10 })), 401, 'expired');
  assert.equal(await status(jwt.sign(payload, secret, { algorithm: 'HS256', issuer: 'veyra', audience: 'veyra:session' })), 401, 'no exp at all is not a session');
  assert.equal(await status(jwt.sign(payload, 'y'.repeat(40), { expiresIn: 600, algorithm: 'HS256', issuer: 'veyra', audience: 'veyra:session' })), 401, 'wrong secret');
});
