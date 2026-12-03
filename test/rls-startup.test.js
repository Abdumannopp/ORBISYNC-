// Stage 4: row level security fails closed. In production on PostgreSQL the server does not start when RLS is off,
// the app role is missing or a company table lost its policy. DB_RLS=off works only in development and test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const pgUrl = process.env.DATABASE_URL || '';
const skip = /^postgres(ql)?:\/\//i.test(pgUrl) ? false : 'needs PostgreSQL (DATABASE_URL)';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-rls-start-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 's.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false' });
delete process.env.DB_RLS;

const database = require('../database');
const { db } = database;

// Runs fn with these environment values, then puts the old ones back.
async function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  try { return await fn(); } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}

before(async () => { await database.initialize(); });
after(async () => {
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DB_RLS=off is a development and test switch only', () => {
  const allowed = (env) => database.rlsBypassAllowed(env);
  assert.equal(allowed({ DB_RLS: 'off', NODE_ENV: 'development' }), true);
  assert.equal(allowed({ DB_RLS: 'off', NODE_ENV: 'test' }), true);
  for (const NODE_ENV of ['production', 'staging', 'Production', '', undefined, 'dev']) {
    assert.equal(allowed({ DB_RLS: 'off', NODE_ENV }), false, `NODE_ENV=${NODE_ENV}`);
  }
  assert.equal(allowed({ NODE_ENV: 'development' }), false, 'without DB_RLS nothing is bypassed');
  assert.equal(allowed({ DB_RLS: 'OFF', NODE_ENV: 'development' }), false, 'only the exact value');
});

test('on PostgreSQL the server refuses to start in production with DB_RLS=off', { skip }, async () => {
  for (const NODE_ENV of ['production', 'staging', undefined]) {
    await withEnv({ NODE_ENV, DB_RLS: 'off' }, () => assert.rejects(database.enforceRowLevelSecurity(), /DB_RLS=off is only allowed/));
  }
  // Without DB_RLS, production starts: the role and every policy are in place.
  assert.equal(await withEnv({ NODE_ENV: 'production', DB_RLS: undefined }, () => database.enforceRowLevelSecurity()), true);
});

test('on PostgreSQL a company table without its policy stops a production start', { skip }, async () => {
  const { Client } = require('pg');
  const owner = new Client({ connectionString: pgUrl });
  await owner.connect();
  const current = (await owner.query("SELECT nspname FROM pg_namespace WHERE nspname = $1", [db.schema])).rows[0];
  assert.ok(current, 'test schema found');
  // Keep the exact policy to put it back afterwards.
  const policy = (await owner.query("SELECT qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = 'trips' AND policyname = 'tenant_isolation'", [db.schema])).rows[0];
  assert.ok(policy, 'trips has its policy before the test');
  try {
    await owner.query(`DROP POLICY tenant_isolation ON ${db.schema}.trips`);
    await withEnv({ NODE_ENV: 'production', DB_RLS: undefined }, () => assert.rejects(database.enforceRowLevelSecurity(), /incomplete.*trips/));
    // Outside production it is a loud warning, not a crash (a developer's database may lack CREATEROLE).
    const warn = console.warn; const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try { assert.equal(await withEnv({ NODE_ENV: 'development', DB_RLS: undefined }, () => database.enforceRowLevelSecurity()), false); }
    finally { console.warn = warn; }
    assert.ok(warnings.some((line) => line.includes('trips')));
  } finally {
    await owner.query(`CREATE POLICY tenant_isolation ON ${db.schema}.trips USING (${policy.qual}) WITH CHECK (${policy.with_check})`);
    await owner.end();
  }
});
