const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

// Background rounds take a lock so several server processes on one PostgreSQL database do not repeat them,
// and development mode (published key, demo passwords) refuses to listen on the network without its own key.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-guard-'));
process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = path.join(dir, 'g.db');
process.env.BCRYPT_COST = '10';

const database = require('../database');

after(async () => {
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runExclusive: the work runs (SQLite, or PostgreSQL holding the lock) and its result comes back; an unknown lock name is refused', async () => {
  assert.equal(await database.runExclusive('mailbox', async () => 'read'), 'read');
  assert.equal(await database.runExclusive('nexus', async () => 7), 7);
  await assert.rejects(database.runExclusive('other', async () => 1), /Unknown background lock/);
});

function start(env) {
  const root = path.join(__dirname, '..');
  const clean = { ...process.env };
  delete clean.JWT_SECRET;
  delete clean.HOST;
  // The start-up guard is checked with a SQLite file, so an open PostgreSQL connection does not keep the process alive.
  delete clean.DATABASE_URL;
  delete clean.PG_TEST_SCHEMAS;
  return spawnSync(process.execPath, ['-e', "require('./server')"], {
    cwd: root,
    env: { ...clean, NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'spawn.db'), ...env },
    encoding: 'utf8',
    timeout: 30000
  });
}

test('development mode on a network address without its own JWT_SECRET refuses to start', () => {
  const result = start({ HOST: '0.0.0.0' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Set your own JWT_SECRET/);
});

test('development mode on a network address with its own JWT_SECRET, or on this machine, loads', () => {
  assert.equal(start({ HOST: '0.0.0.0', JWT_SECRET: 'dev-only-secret-0123456789abcdef0123' }).status, 0);
  assert.equal(start({}).status, 0);
  assert.equal(start({ HOST: 'localhost' }).status, 0);
});
