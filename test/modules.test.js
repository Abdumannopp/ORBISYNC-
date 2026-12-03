// Modules a company uses (step 1): the enabled_modules setting, its API, and the side menu and hash routes that
// follow it. Defaults: shipments, vault, tracking and quotes on; rail, warehouse, last mile and cold chain off.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-modules-'));
process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = path.join(dir, 'm.db');
process.env.PORT = '0';
process.env.BCRYPT_COST = '10';
process.env.API_RATE_LIMIT_MAX = '5000';
process.env.NEXUS_ENABLED = 'false';

const { app, initialize } = require('../server');
const database = require('../database');
const modulesLib = require('../lib/modules');

let server;
let base;
let admin;
let operator;
let other;

const call = (cookie, method, url, body) => fetch(`${base}${url}`, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined
});
const json = async (cookie, method, url, body) => (await call(cookie, method, url, body)).json();
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

const DEFAULTS = { shipments: true, vault: true, tracking: true, quotes: true, rail: false, warehouse: false, last_mile: false, cold_chain: false };

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  operator = await login('demo@veyra.ai', 'demo123');
  const created = await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Modules Other', adminName: 'Mo', adminEmail: 'mo@modules.example', adminPassword: 'modules-other-pass-1' });
  assert.equal(created.status, 201);
  other = await login('mo@modules.example', 'modules-other-pass-1');
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the module list: defaults, and a stored value that is broken or old never switches a module off by accident', () => {
  assert.deepEqual(modulesLib.KEYS, Object.keys(DEFAULTS));
  assert.deepEqual(modulesLib.resolve(null), DEFAULTS);
  assert.deepEqual(modulesLib.resolve('not json'), DEFAULTS);
  assert.deepEqual(modulesLib.resolve('[]'), DEFAULTS);
  assert.deepEqual(modulesLib.resolve({ rail: 'yes', tracking: 0, mystery: true }), DEFAULTS, 'only true/false of known modules count');
  assert.deepEqual(modulesLib.resolve('{"rail":true,"quotes":false}'), { ...DEFAULTS, rail: true, quotes: false });
  assert.equal(modulesLib.resolve({ shipments: false }).shipments, true, 'shipments is always on');
});

test('a company starts with the defaults; /api/me and /api/settings/modules say so', async () => {
  assert.deepEqual((await json(admin, 'GET', '/api/me')).modules, DEFAULTS);
  const view = await json(admin, 'GET', '/api/settings/modules');
  assert.deepEqual(view.enabled, DEFAULTS);
  assert.equal(view.canChange, true);
  assert.deepEqual(view.modules.map((module) => module.key), Object.keys(DEFAULTS));
  assert.equal(view.modules.find((module) => module.key === 'shipments').required, true);
  assert.deepEqual((await json(other, 'GET', '/api/settings/modules')).enabled, DEFAULTS, 'a new company too');
  // People who may read the team see it but cannot change it.
  const operatorView = await call(operator, 'GET', '/api/settings/modules');
  if (operatorView.status === 200) assert.equal((await operatorView.json()).canChange, false);
  else assert.equal(operatorView.status, 403);
});

test('an administrator switches modules on and off; only the modules sent change; the change is in the activity log', async () => {
  const res = await call(admin, 'PUT', '/api/settings/modules', { modules: { rail: true, cold_chain: true } });
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.deepEqual(saved.enabled, { ...DEFAULTS, rail: true, cold_chain: true });
  assert.deepEqual((await json(admin, 'PUT', '/api/settings/modules', { modules: { tracking: false } })).enabled, { ...DEFAULTS, rail: true, cold_chain: true, tracking: false });
  assert.deepEqual((await json(admin, 'GET', '/api/me')).modules, { ...DEFAULTS, rail: true, cold_chain: true, tracking: false });
  const audit = (await json(admin, 'GET', '/api/audit')).entries.filter((entry) => entry.action === 'settings.modules');
  assert.ok(audit.some((entry) => /Rail: ON/.test(JSON.stringify(entry)) && /Cold chain: ON/.test(JSON.stringify(entry))));
  assert.ok(audit.some((entry) => /Tracking: OFF/.test(JSON.stringify(entry))));
  // The other company is not touched.
  assert.deepEqual((await json(other, 'GET', '/api/settings/modules')).enabled, DEFAULTS);
  // Back on: the data of a switched-off module was never touched (nothing to restore).
  assert.equal((await call(admin, 'PUT', '/api/settings/modules', { modules: { tracking: true, rail: false, cold_chain: false } })).status, 200);
  assert.deepEqual((await json(admin, 'GET', '/api/settings/modules')).enabled, DEFAULTS);
});

test('bad changes are refused, and only administrators may change', async () => {
  for (const body of [{}, { modules: {} }, { modules: [] }, { modules: { mystery: true } }, { modules: { rail: 'yes' } }, { modules: { shipments: false } }]) {
    assert.equal((await call(admin, 'PUT', '/api/settings/modules', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(operator, 'PUT', '/api/settings/modules', { modules: { rail: true } })).status, 403);
  assert.equal((await call(null, 'PUT', '/api/settings/modules', { modules: { rail: true } })).status, 401);
  assert.equal((await call(null, 'GET', '/api/settings/modules')).status, 401);
  assert.deepEqual((await json(admin, 'GET', '/api/settings/modules')).enabled, DEFAULTS, 'nothing changed');
});

test('browser: the side menu and the hash routes follow the modules; Team & settings switches them', async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (_) {
    return; // no browser on this machine: the API tests above still ran
  }
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => dialog.accept());
    const [name, ...value] = admin.split('=');
    await page.context().addCookies([{ name, value: value.join('='), url: base }]);
    const visible = (nav) => page.locator(`.side-nav [data-nav="${nav}"]`).isVisible();

    await page.goto(`${base}/#/dashboard`);
    await page.waitForFunction(() => window.VeyraModules && document.querySelector('#navSettings:not(.hidden)'));
    assert.equal(await visible('tracking'), true);
    assert.equal(await visible('quotes'), true);
    assert.equal(await visible('shipments'), true);

    // Switch Tracking off in Team & settings: its menu link goes, and its route is not opened.
    await page.goto(`${base}/#/settings`);
    const tracking = page.locator('#modulesPanel input[data-module="tracking"]');
    await tracking.waitFor();
    assert.equal(await page.locator('#modulesPanel input[data-module="rail"]').isChecked(), false, 'rail is off by default');
    assert.equal(await page.locator('#modulesPanel input[data-module="shipments"]').isDisabled(), true, 'shipments is always on');
    await tracking.uncheck();
    await page.waitForFunction(() => document.querySelector('.side-nav [data-nav="tracking"]').classList.contains('hidden'));
    assert.equal(await visible('tracking'), false);
    assert.equal((await json(admin, 'GET', '/api/settings/modules')).enabled.tracking, false, 'saved on the server');

    await page.goto(`${base}/#/tracking`);
    await page.waitForFunction(() => window.location.hash === '#/dashboard');
    assert.equal(await page.locator('.view[data-view="tracking"]').isVisible(), false);

    // A fresh page load keeps it (the setting comes from the server, not the browser).
    await page.reload();
    await page.waitForFunction(() => window.VeyraModules && document.querySelector('#navSettings:not(.hidden)'));
    assert.equal(await visible('tracking'), false);

    // Switch it on again: the link and the route come back.
    await page.goto(`${base}/#/settings`);
    await page.locator('#modulesPanel input[data-module="tracking"]').check();
    await page.waitForFunction(() => !document.querySelector('.side-nav [data-nav="tracking"]').classList.contains('hidden'));
    await page.goto(`${base}/#/tracking`);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.location.hash), '#/tracking');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await call(admin, 'PUT', '/api/settings/modules', { modules: { tracking: true } });
  }
});
