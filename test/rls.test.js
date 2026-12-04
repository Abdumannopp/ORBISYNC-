// PostgreSQL row level security: the database itself keeps one company away from another's rows,
// even if application code forgot a tenant filter. Runs only on PostgreSQL.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const skip = /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL || '') ? false : 'needs PostgreSQL (DATABASE_URL)';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-rls-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'r.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false' });
delete process.env.DB_RLS;

const database = require('../database');
const { runAsSystem, runAsTenant } = require('../lib/tenant-context');
const { db, initialize, sql } = database;
const { run, all, get } = sql;

let a;
let b;
const shipmentOf = (tenantId, customer) => run(
  "INSERT INTO shipments (tenant_id, customer, origin, destination, status) VALUES (?, ?, 'Tashkent', 'Berlin', 'Pending')", [tenantId, customer]
);

before(async () => {
  if (skip) return;
  await initialize();
  await runAsSystem(async () => {
    a = (await run("INSERT INTO tenants (name) VALUES ('Company A')")).id;
    b = (await run("INSERT INTO tenants (name) VALUES ('Company B')")).id;
    const sa = await shipmentOf(a, 'Customer of A');
    const sb = await shipmentOf(b, 'Customer of B');
    await run("INSERT INTO shipment_events (shipment_id, to_status) VALUES (?, 'Pending')", [sa.id]);
    await run("INSERT INTO shipment_events (shipment_id, to_status) VALUES (?, 'Pending')", [sb.id]);
    await run("INSERT INTO tracking_updates (shipment_id, location) VALUES (?, 'Samarkand')", [sb.id]);
  });
});
after(async () => {
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the app runs as the restricted role and the policies are active', { skip }, async () => {
  assert.equal(database.isRowLevelSecurityEnforced(), true);
  const row = await runAsSystem(() => get('SELECT current_user AS who, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass'));
  assert.equal(row.who, 'veyra_app');
  assert.equal(row.bypass, false);
});

test('a company sees only its own rows, including through a query with no tenant filter', { skip }, async () => {
  const seenByA = await runAsTenant(a, () => all('SELECT customer FROM shipments'));
  assert.deepEqual(seenByA.map((r) => r.customer), ['Customer of A']);
  const seenByB = await runAsTenant(b, () => all('SELECT customer FROM shipments'));
  assert.deepEqual(seenByB.map((r) => r.customer), ['Customer of B']);
  assert.equal((await runAsTenant(a, () => all('SELECT id FROM tenants'))).length, 1);
});

test('events and tracking follow their shipment', { skip }, async () => {
  assert.equal((await runAsTenant(a, () => all('SELECT id FROM shipment_events'))).length, 1);
  assert.equal((await runAsTenant(a, () => all('SELECT id FROM tracking_updates'))).length, 0);
  assert.equal((await runAsTenant(b, () => all('SELECT id FROM tracking_updates'))).length, 1);
});

test('without any context nothing is visible (fail closed); system work sees everything', { skip }, async () => {
  assert.equal((await all('SELECT id FROM shipments')).length, 0);
  assert.equal((await all('SELECT id FROM tenants')).length, 0);
  assert.ok((await runAsSystem(() => all('SELECT id FROM shipments'))).length >= 2);
});

test('a company cannot change or add rows for another company', { skip }, async () => {
  const changed = await runAsTenant(a, () => run("UPDATE shipments SET customer = 'hacked' WHERE tenant_id = ?", [b]));
  assert.equal(changed.changes, 0);
  const deleted = await runAsTenant(a, () => run('DELETE FROM shipments WHERE tenant_id = ?', [b]));
  assert.equal(deleted.changes, 0);
  await assert.rejects(runAsTenant(a, () => shipmentOf(b, 'planted')), /row-level security/);
  const otherShipment = await runAsSystem(() => get("SELECT id FROM shipments WHERE customer = 'Customer of B'"));
  await assert.rejects(runAsTenant(a, () => run("INSERT INTO shipment_events (shipment_id, to_status) VALUES (?, 'planted')", [otherShipment.id])), /row-level security/);
  const intact = await runAsSystem(() => get("SELECT COUNT(*) AS n FROM shipments WHERE customer = 'Customer of B'"));
  assert.equal(Number(intact.n), 1);
});

test('contexts do not leak between overlapping requests', { skip }, async () => {
  const results = await Promise.all([a, b, a, b, a, b].map((id) => runAsTenant(id, async () => {
    const first = await all('SELECT customer FROM shipments');
    await new Promise((resolve) => setImmediate(resolve));
    const second = await get('SELECT COUNT(*) AS n FROM shipments');
    return [first.map((r) => r.customer).join(), Number(second.n)];
  })));
  results.forEach(([customer, count], index) => {
    assert.equal(customer, index % 2 === 0 ? 'Customer of A' : 'Customer of B');
    assert.equal(count, 1);
  });
});

test('every table that carries a tenant_id has a policy (a new table cannot slip through)', { skip }, async () => {
  const unprotected = await runAsSystem(() => all(`
    SELECT c.table_name FROM information_schema.columns c
    WHERE c.table_schema = current_schema() AND c.column_name = 'tenant_id'
      AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = current_schema() AND p.tablename = c.table_name)`));
  assert.deepEqual(unprotected, []);
});

// Stage 4: every kind of company data, read and changed by guessing the other company's ids.
// Company A's rows are planted as the server; company B then asks for exactly those ids.
test('company B cannot read or change company A\'s documents, legs, trips, inbox files, jobs, tasks, tracking or settings by id', { skip }, async () => {
  const planted = await runAsSystem(async () => {
    const shipment = await shipmentOf(a, 'Rich customer of A');
    const sid = shipment.id;
    const out = { shipments: sid };
    out.documents = (await run("INSERT INTO documents (tenant_id, shipment_id, doc_type, filename, mime, size, sha256, content, storage_key) VALUES (?, ?, 'cmr', 'a.pdf', 'application/pdf', 3, ?, ?, ?)",
      [a, sid, 'a'.repeat(64), Buffer.from('pdf'), `documents/t${a}/s${sid}/${'a'.repeat(64)}`])).id;
    out.shipment_legs = (await run("INSERT INTO shipment_legs (tenant_id, shipment_id, sequence, mode, status, origin, destination) VALUES (?, ?, 1, 'OCEAN', 'Planned', 'Poti', 'Hamburg')", [a, sid])).id;
    out.leg_events = (await run("INSERT INTO leg_events (tenant_id, leg_id, to_status) VALUES (?, ?, 'Planned')", [a, out.shipment_legs])).id;
    out.trips = (await run("INSERT INTO trips (tenant_id, origin, destination) VALUES (?, 'Tashkent', 'Almaty')", [a])).id;
    out.trip_shipments = (await run('INSERT INTO trip_shipments (tenant_id, trip_id, shipment_id) VALUES (?, ?, ?)', [a, out.trips, sid])).id;
    out.inbox_items = (await run("INSERT INTO inbox_items (tenant_id, body, status) VALUES (?, 'order from A', 'new')", [a])).id;
    out.inbox_attachments = (await run("INSERT INTO inbox_attachments (tenant_id, inbox_id, filename, mime, size, sha256, content) VALUES (?, ?, 'x.pdf', 'application/pdf', 3, ?, ?)",
      [a, out.inbox_items, 'b'.repeat(64), Buffer.from('pdf')])).id;
    out.jobs = (await run("INSERT INTO jobs (tenant_id, kind, lane, payload) VALUES (?, 'test.rls', 'rls', '{}')", [a])).id;
    out.nexus_tasks = (await run("INSERT INTO nexus_tasks (tenant_id, kind, title, dedupe_key) VALUES (?, 'check_document', 'A task', 'rls-a')", [a])).id;
    out.tracking_connections = (await run("INSERT INTO tracking_connections (tenant_id, provider, webhook_key_hash, secrets) VALUES (?, 'dcsa', ?, 'sealed')", [a, 'c'.repeat(64)])).id;
    out.tracking_payloads = (await run("INSERT INTO tracking_payloads (tenant_id, provider, body) VALUES (?, 'dcsa', '[]')", [a])).id;
    out.tracking_events = (await run(`INSERT INTO tracking_events (tenant_id, provider, provider_event_id, event_type, event_classifier_code, event_time, received_at, status)
      VALUES (?, 'dcsa', 'rls-1', 'EQUIPMENT', 'ACT', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'recorded')`, [a])).id;
    out.paddle_events = 'evt_rlstest0000000001';
    await run("INSERT INTO paddle_events (event_id, tenant_id, event_type, outcome) VALUES (?, ?, 'subscription.updated', 'applied')", [out.paddle_events, a]);
    // Company settings and the share token live on rows of A.
    await run("UPDATE tenants SET retention_settings = '{\"trackingDays\":90}', gps_token_hash = ? WHERE id = ?", ['d'.repeat(64), a]);
    await run('UPDATE shipments SET share_token_hash = ? WHERE id = ?', ['e'.repeat(64), sid]);
    return out;
  });
  const key = (table) => (table === 'paddle_events' ? 'event_id' : 'id');
  for (const [table, id] of Object.entries(planted)) {
    const seen = await runAsTenant(b, () => all(`SELECT * FROM ${table} WHERE ${key(table)} = ?`, [id]));
    assert.equal(seen.length, 0, `${table}: B reads A's row by id`);
    const touched = await runAsTenant(b, () => run(`UPDATE ${table} SET tenant_id = tenant_id WHERE ${key(table)} = ?`, [id]));
    assert.equal(touched.changes, 0, `${table}: B changes A's row`);
    const removed = await runAsTenant(b, () => run(`DELETE FROM ${table} WHERE ${key(table)} = ?`, [id]));
    assert.equal(removed.changes, 0, `${table}: B deletes A's row`);
    // A itself still sees it (the policy is not simply hiding everything).
    assert.equal((await runAsTenant(a, () => all(`SELECT 1 FROM ${table} WHERE ${key(table)} = ?`, [id]))).length, 1, `${table}: A sees its row`);
  }
  // A's settings, tokens and secrets are not visible through the tenants table, and B cannot move a row to itself.
  assert.equal((await runAsTenant(b, () => all('SELECT retention_settings FROM tenants WHERE id = ?', [a]))).length, 0);
  assert.equal((await runAsTenant(b, () => all('SELECT id FROM shipments WHERE share_token_hash = ?', ['e'.repeat(64)]))).length, 0);
  await assert.rejects(runAsTenant(a, () => run('UPDATE documents SET tenant_id = ? WHERE id = ?', [b, planted.documents])), /row-level security/);
  // A company cannot plant a document, leg or tracking event on the other company's load.
  await assert.rejects(runAsTenant(b, () => run("INSERT INTO documents (tenant_id, shipment_id, doc_type, filename, mime, size, sha256, content) VALUES (?, ?, 'cmr', 'p.pdf', 'application/pdf', 1, ?, ?)",
    [a, planted.shipments, 'f'.repeat(64), Buffer.from('x')])), /row-level security/);
  await assert.rejects(runAsTenant(b, () => run("INSERT INTO tracking_events (tenant_id, provider, provider_event_id, event_type, event_classifier_code, event_time, received_at) VALUES (?, 'dcsa', 'planted', 'EQUIPMENT', 'ACT', 'x', 'y')", [a])), /row-level security/);
});

test('the startup check finds every protected table and the restricted role', { skip }, async () => {
  assert.deepEqual(await runAsSystem(() => database.rowLevelSecurityProblems()), []);
});
