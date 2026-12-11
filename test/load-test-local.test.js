// The local load test (scripts/load-test-local.js) keeps working: a tiny run starts its own server, adds demo data,
// runs one short stage and the office check, and writes a report. The real run is the "Load test" workflow.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { main, readOptions, markdown, hotspots } = require('../scripts/load-test-local');

test('options are read from the environment, with safe defaults', () => {
  const defaults = readOptions({});
  assert.deepEqual(defaults.stages, [10, 25, 50, 100, 200]);
  assert.equal(defaults.gateUsers, 50);
  assert.equal(defaults.databaseUrl, null);
  const custom = readOptions({ LOAD_STAGES: '5, x, 0, 20', LOAD_WRITE_SHARE: '7', LOAD_ACCOUNTS: '0' });
  assert.deepEqual(custom.stages, [5, 20]);
  assert.equal(custom.writeShare, 1, 'a share above 1 is capped');
  assert.equal(custom.accounts, 1);
});

test('a CPU profile is summed up by function and by file, idle time left out', () => {
  const root = path.join(__dirname, '..');
  const frame = (functionName, url, lineNumber = 0) => ({ functionName, url, lineNumber });
  const summary = hotspots({ nodes: [
    { id: 1, callFrame: frame('(root)', ''), hitCount: 0 },
    { id: 2, callFrame: frame('(idle)', ''), hitCount: 50 },
    { id: 3, callFrame: frame('compare', `file://${root}/node_modules/bcryptjs/index.js`, 9), hitCount: 30 },
    { id: 4, callFrame: frame('authMiddleware', `file://${root}/server.js`, 830), hitCount: 20 }
  ] });
  assert.equal(summary.busyPct, 50);
  assert.deepEqual(summary.files, [{ name: 'npm:bcryptjs', pct: 30 }, { name: 'server.js', pct: 20 }]);
  assert.equal(summary.functions[0].name, 'compare npm:bcryptjs:10');
});

test('a tiny run measures the server and writes a report', { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbisync-loadtest-'));
  const previous = process.env.BCRYPT_COST;
  process.env.BCRYPT_COST = '10';
  try {
    const report = await main({
      ...readOptions({}),
      stages: [4], stageSeconds: 2, seedShipments: 12, accounts: 3, loginBurst: 3, officePeople: 2, officeSeconds: 2,
      gateUsers: 4, maxErrorPct: 1, maxP95Ms: 60000, reportPath: path.join(dir, 'report.json')
    });
    assert.equal(report.seed.made, 12);
    assert.equal(report.seed.shipments, 15, '12 new loads and the 3 demo loads');
    assert.equal(report.seed.accounts, 3);
    assert.equal(report.stages.length, 1);
    const stage = report.stages[0];
    assert.ok(stage.requests > 10, `only ${stage.requests} requests`);
    assert.equal(stage.errorPct, 0, JSON.stringify(stage.firstErrors));
    assert.ok(stage.endpoints.dashboard && stage.endpoints['one shipment'], 'reads of each kind');
    assert.equal(report.loginBurst.failed, 0);
    assert.equal(report.office.tooMany, 0, 'two people for two seconds stay far below the limit');
    assert.equal(report.gate.passed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).gate, report.gate);
    assert.match(markdown(report), /\| 4 \| \d+ \| 0% \|/);
  } finally {
    if (previous === undefined) delete process.env.BCRYPT_COST; else process.env.BCRYPT_COST = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
