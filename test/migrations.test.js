// Versioned migrations: recorded once, applied in order, reversible step by step,
// a failed migration leaves nothing behind, and the baseline refuses to be reversed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-migrate-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'm.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false', DB_RLS: 'off' });
const { db, initialize, MIGRATIONS, migrate, migrationRunner, isPostgres } = require('../database');

const query = (method, sql, params = []) => new Promise((resolve, reject) => db[method](sql, params, (error, result) => (error ? reject(error) : resolve(result))));
const tableExists = async (name) => (await query('all', 'PRAGMA table_info(' + name + ')')).length > 0;

const extra = [
  ...MIGRATIONS,
  {
    id: '0900_test_widgets',
    name: 'Test table',
    up: (tx) => tx.run('CREATE TABLE test_widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)'),
    down: (tx) => tx.run('DROP TABLE test_widgets')
  },
  {
    id: '0901_test_broken',
    name: 'Fails halfway',
    up: async (tx) => {
      await tx.run('CREATE TABLE test_half_done (id INTEGER)');
      throw new Error('boom');
    },
    down: (tx) => tx.run('DROP TABLE test_half_done')
  }
];

before(async () => {
  await initialize();
});
after(async () => {
  await new Promise((r) => db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a fresh database records the baseline once; starting again applies nothing', async () => {
  const status = await migrationRunner.status(MIGRATIONS);
  assert.deepEqual(status.map((row) => [row.id, row.applied]), MIGRATIONS.map((m) => [m.id, true]));
  assert.ok(status[0].appliedAt);
  assert.deepEqual(await migrate(), []);
  await initialize();
  assert.equal((await migrationRunner.applied()).length, MIGRATIONS.length);
});

test('new migrations apply in order; a failing one is rolled back and not recorded', async () => {
  await assert.rejects(migrationRunner.up(extra), /boom/);
  assert.equal(await tableExists('test_widgets'), true);
  assert.equal(await tableExists('test_half_done'), false, 'the failed migration left nothing behind');
  const ids = (await migrationRunner.applied()).map((row) => row.id);
  assert.deepEqual(ids, [...MIGRATIONS.map((m) => m.id), '0900_test_widgets']);
});

test('down reverses the newest migration; the baseline refuses with a recovery note', async () => {
  assert.deepEqual(await migrationRunner.down(extra, { steps: 1 }), ['0900_test_widgets']);
  assert.equal(await tableExists('test_widgets'), false);
  // 0026 (driver links), 0025 (stock reservations), 0024 (activity log device), 0023 (invoicing), 0022 (warehouse inventory), 0021 (two-factor authentication), 0020 (Paddle events), 0019 (tracking events), 0018 (AI reviews), 0017 (module flags), 0016 (AI provider), 0015 (AI quota, ledger, consent), 0014 (retention), 0013 (customs), 0012 (last mile), 0011 (warehouse), 0010 (cold chain) and 0009 (document storage key) are reversed while they hold no data, then applied again.
  const hasStorageKey = async () => (await query('all', 'PRAGMA table_info(documents)')).some((column) => column.name === 'storage_key');
  assert.deepEqual(await migrationRunner.down(extra, { steps: 18 }), ['0026_driver_links', '0025_stock_reservations', '0024_audit_user_agent', '0023_invoicing', '0022_warehouse_inventory', '0021_two_factor_auth', '0020_paddle_events', '0019_tracking_events', '0018_ai_reviews', '0017_tenant_module_flags', '0016_ai_provider', '0015_ai_quota_ledger_consent', '0014_retention_settings', '0013_shipment_compliance', '0012_last_mile_stops', '0011_warehouse_stays', '0010_cold_chain', '0009_document_storage_key']);
  assert.equal(await hasStorageKey(), false);
  // 0021 is gone completely: both tables and the new columns.
  assert.equal(await tableExists('user_mfa'), false);
  assert.equal(await tableExists('user_backup_codes'), false);
  const columns = async (table) => (await query('all', `PRAGMA table_info(${table})`)).map((column) => column.name);
  assert.ok(!(await columns('auth_sessions')).includes('public_id') && !(await columns('tenants')).includes('require_mfa'));
  assert.equal(await tableExists('temperature_readings'), false);
  assert.equal(await tableExists('ai_quota'), false);
  assert.equal(await tableExists('ai_calls'), false);
  for (const table of ['warehouses', 'warehouse_locations', 'products', 'stock_levels', 'stock_movements']) assert.equal(await tableExists(table), false, table);
  assert.ok(!(await columns('audit_log')).includes('user_agent'));
  assert.equal(await tableExists('stock_reservations'), false);
  for (const table of ['driver_links', 'driver_reports']) assert.equal(await tableExists(table), false, table);
  for (const table of ['invoices', 'invoice_lines', 'invoice_events', 'invoice_counters', 'invoice_settings']) assert.equal(await tableExists(table), false, table);
  await migrate();
  assert.equal(await hasStorageKey(), true);
  assert.equal(await tableExists('user_mfa'), true);
  assert.ok((await columns('auth_sessions')).includes('public_id') && (await columns('tenants')).includes('require_mfa'));
  assert.equal(await tableExists('stock_movements'), true);
  assert.equal(await tableExists('invoices'), true);
  assert.ok((await columns('audit_log')).includes('user_agent'));
  assert.equal(await tableExists('stock_reservations'), true);
  assert.ok((await columns('stock_levels')).includes('reserved'));
  assert.equal(await tableExists('driver_reports'), true);
  // 0008 (trips) and older cannot be reversed: they refuse with a recovery note and stay applied.
  await assert.rejects(migrationRunner.down(MIGRATIONS, { steps: 19 }), /0008_trips cannot be reversed.*restore the database backup/);
  await migrate();
  assert.deepEqual((await migrationRunner.applied()).map((row) => row.id), MIGRATIONS.map((m) => m.id));
});

test('bad migration lists are refused before anything runs', async () => {
  await assert.rejects(migrationRunner.up([...MIGRATIONS, { id: 'x', up() {}, down() {} }]), /needs an id/);
  const later = { id: '0950_b', up() {}, down() {} };
  const earlier = { id: '0940_a', up() {}, down() {} };
  await assert.rejects(migrationRunner.up([...MIGRATIONS, later, earlier]), /id order/);
  await assert.rejects(migrationRunner.up([...MIGRATIONS, later, { ...later }]), /share an id/);
  assert.equal(typeof isPostgres, 'boolean');
});
