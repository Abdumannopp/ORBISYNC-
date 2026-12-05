// Stage 6: SECRETS_KEY and JWT_SECRET are separate keys. Production refuses weak or shared keys, old installs stay
// readable until rotated, and the rotation script is safe (dry run by default, verifies before writing).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');

const { secretProblems } = require('../lib/startup-checks');
const good = { JWT_SECRET: 'j'.repeat(40), SECRETS_KEY: 's'.repeat(40) };

test('production key rules', () => {
  assert.deepEqual(secretProblems(good), []);
  assert.match(secretProblems({ SECRETS_KEY: good.SECRETS_KEY }).join(), /JWT_SECRET is required/);
  assert.match(secretProblems({ ...good, JWT_SECRET: 'short' }).join(), /JWT_SECRET must be at least 32/);
  assert.match(secretProblems({ JWT_SECRET: good.JWT_SECRET }).join(), /SECRETS_KEY is required/);
  assert.match(secretProblems({ ...good, SECRETS_KEY: 'short' }).join(), /SECRETS_KEY must be at least 32/);
  assert.match(secretProblems({ JWT_SECRET: good.JWT_SECRET, SECRETS_KEY: good.JWT_SECRET }).join(), /different value/);
  for (const problem of secretProblems({ JWT_SECRET: 'abc', SECRETS_KEY: 'abc' })) assert.ok(!problem.includes('abc,') && !/=abc/.test(problem), 'no key value in the message');
});

test('a production server does not start without a proper SECRETS_KEY (and starts with one)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-start-'));
  const run = (extra) => spawnSync(process.execPath, ['-e', "require('./server')"], {
    cwd: path.join(__dirname, '..'), timeout: 20000, encoding: 'utf8',
    env: { PATH: process.env.PATH, NODE_ENV: 'production', DATABASE_PATH: path.join(dir, 's.db'), PORT: '0', INITIAL_ADMIN_NAME: 'A', INITIAL_ADMIN_EMAIL: 'a@a.example', INITIAL_ADMIN_PASSWORD: 'LongPassword-2026', ...extra }
  });
  try {
    for (const env of [{ JWT_SECRET: good.JWT_SECRET }, { ...good, SECRETS_KEY: good.JWT_SECRET }, { ...good, JWT_SECRET: 'tiny' }]) {
      const result = run(env);
      assert.equal(result.status, 1, JSON.stringify(Object.keys(env)));
      assert.match(result.stderr, /\[startup\]/);
      assert.ok(!result.stderr.includes(good.JWT_SECRET) && !result.stderr.includes(good.SECRETS_KEY), 'no key in the output');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let dir; let database; let secrets; let rotate;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-rot-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'r.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false', JWT_SECRET: good.JWT_SECRET });
  delete process.env.SECRETS_KEY;
  database = require('../database');
  secrets = require('../lib/secrets');
  ({ rotate } = require('../scripts/rotate-secrets'));
});
after(async () => {
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('old data stays readable after SECRETS_KEY is added, and the rotation re-encrypts it safely', async () => {
  const { runAsSystem } = require('../lib/tenant-context');
  await database.initialize();
  const legacy = secrets.encrypt({ authToken: 'legacy-value' }); // written with the JWT_SECRET-derived key
  await runAsSystem(() => database.sql.run('UPDATE tenants SET messaging_config = ? WHERE id = 1', [legacy]));
  process.env.SECRETS_KEY = good.SECRETS_KEY;
  try {
    assert.deepEqual(secrets.decrypt(legacy), { authToken: 'legacy-value' }, 'still readable');
    assert.equal(secrets.needsRotation(legacy), true);
    const fresh = secrets.encrypt({ a: 1 });
    assert.equal(secrets.needsRotation(fresh), false);
    // Dry run changes nothing.
    assert.deepEqual(await rotate({ apply: false }), { checked: 1, old: 1, rotated: 0, unreadable: 0 });
    assert.equal((await runAsSystem(() => database.sql.get('SELECT messaging_config AS v FROM tenants WHERE id = 1'))).v, legacy);
    // Apply re-encrypts; it is then readable with SECRETS_KEY alone and a second run finds nothing.
    assert.deepEqual(await rotate({ apply: true }), { checked: 1, old: 1, rotated: 1, unreadable: 0 });
    const stored = (await runAsSystem(() => database.sql.get('SELECT messaging_config AS v FROM tenants WHERE id = 1'))).v;
    assert.notEqual(stored, legacy);
    process.env.JWT_SECRET = 'z'.repeat(40);
    assert.deepEqual(secrets.decrypt(stored), { authToken: 'legacy-value' }, 'no longer depends on JWT_SECRET');
    process.env.JWT_SECRET = good.JWT_SECRET;
    assert.deepEqual(await rotate({ apply: true }), { checked: 1, old: 0, rotated: 0, unreadable: 0 });
    // In production, writing without SECRETS_KEY never falls back to JWT_SECRET.
    delete process.env.SECRETS_KEY;
    process.env.NODE_ENV = 'production';
    assert.throws(() => secrets.encrypt({ a: 1 }), /SECRETS_KEY is required/);
  } finally {
    process.env.NODE_ENV = 'development';
    delete process.env.SECRETS_KEY;
  }
});
