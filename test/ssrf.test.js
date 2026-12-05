// P0-3: a mailbox address a company types in must not let the server reach its own private network
// (cloud metadata, databases, admin panels) or scan ports.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isPrivateAddress } = require('../lib/ssrf');
const imap = require('../integrations/imap');

test('every spelling of a private, loopback, link-local or special address is refused', () => {
  const blocked = [
    '127.0.0.1', '127.1.2.3', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1',
    '169.254.169.254', // cloud metadata
    '198.18.0.1', '192.0.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', '[::1]', 'fe80::1', 'fe80::1%eth0', 'fd00::1', 'fc00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:0001', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1',
    '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:0:4136:e378::1', '::127.0.0.1',
    'localhost', 'not-an-ip', ''
  ];
  for (const ip of blocked) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '142.250.1.108', '2606:4700::1111', '2a00:1450:4001::6d']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('a host name that resolves to a private address is refused; the checked address is the one used', async () => {
  const saved = process.env.IMAP_ALLOW_PRIVATE;
  process.env.IMAP_ALLOW_PRIVATE = 'false';
  try {
    await assert.rejects(imap.resolveHost('localhost'), /private network/);
    await assert.rejects(imap.resolveHost('127.0.0.1'), /private network/);
    await assert.rejects(imap.resolveHost('[::1]'), /not found|private network/);
  } finally {
    if (saved === undefined) delete process.env.IMAP_ALLOW_PRIVATE; else process.env.IMAP_ALLOW_PRIVATE = saved;
  }
});

test('only the secure IMAP port is allowed, so the mailbox setting cannot scan ports', () => {
  const saved = process.env.IMAP_ALLOWED_PORTS;
  delete process.env.IMAP_ALLOWED_PORTS;
  try {
    assert.doesNotThrow(() => imap.checkPort(993));
    for (const port of [22, 25, 80, 143, 443, 3306, 5432, 6379, 8080, 9200]) assert.throws(() => imap.checkPort(port), /993/, String(port));
    process.env.IMAP_ALLOWED_PORTS = '143, 1993';
    assert.doesNotThrow(() => imap.checkPort(1993));
    assert.throws(() => imap.checkPort(22));
  } finally {
    if (saved === undefined) delete process.env.IMAP_ALLOWED_PORTS; else process.env.IMAP_ALLOWED_PORTS = saved;
  }
});

test('the mailbox settings page refuses a non-IMAP port before connecting anywhere', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-ssrf-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'x.db'), PORT: '0', BCRYPT_COST: '10', NEXUS_ENABLED: 'false', API_RATE_LIMIT_MAX: '5000' });
  const { app, initialize } = require('../server');
  await initialize();
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let connected = 0;
  imap.setConnector(async () => { connected += 1; throw new Error('should not connect'); });
  try {
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@veyra.ai', password: 'admin123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const port of [22, 6379, 80]) {
      const res = await fetch(`${base}/api/settings/imap`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ host: 'imap.company.example', port, user: 'u@company.example', password: 'p', mailbox: 'INBOX' }) });
      assert.equal(res.status, 400, String(port));
      assert.match((await res.json()).message, /993/);
    }
    assert.equal(connected, 0, 'no connection was attempted');
  } finally {
    imap.setConnector(null);
    await new Promise((r) => server.close(r));
    await new Promise((r) => require('../database').db.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
