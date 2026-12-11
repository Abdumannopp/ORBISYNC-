// Stage 1: tenant module flags. Core modules always on; optional ones switched per company. Existing companies keep
// everything (NULL = legacy full access); new companies start with the core only. The server refuses a switched-off
// module's routes (403 MODULE_DISABLED), the plan stays a separate check, every flag change is in the activity log.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-module-flags-'));
process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = path.join(dir, 'f.db');
process.env.PORT = '0';
process.env.BCRYPT_COST = '10';
process.env.API_RATE_LIMIT_MAX = '5000';
process.env.NEXUS_ENABLED = 'false';
process.env.GEMINI_API_KEY = 'AIzaModuleFlagsTestKey0123456789abcdefgh';

const { app, initialize } = require('../server');
const database = require('../database');
const modulesLib = require('../lib/modules');

let server;
let base;
let legacyAdmin;
let operator;
let fresh;
let freshTenantId;
let otherFresh;

const call = (cookie, method, url, body, raw) => fetch(`${base}${url}`, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: raw !== undefined ? raw : (body ? JSON.stringify(body) : undefined)
});
const json = async (cookie, method, url, body) => {
  const res = await call(cookie, method, url, body);
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}
const ALL_ON = Object.fromEntries(modulesLib.KEYS.map((key) => [key, true]));
const NEW_DEFAULT = modulesLib.NEW_TENANT_DEFAULT;
const flags = (view) => Object.fromEntries(modulesLib.KEYS.map((key) => [key, view.enabled[key]]));
const oceanLoad = {
  customer: 'Flag Foods', origin: 'Tashkent', destination: 'Hamburg', pickup: '2030-12-01', delivery: '2030-12-30', weight: 18000, equipment: 'Reefer',
  legs: [
    { mode: 'ROAD', origin: 'Tashkent', destination: 'Poti Port', scheduledPickup: '2030-12-01T08:00', scheduledDelivery: '2030-12-05T18:00' },
    { mode: 'OCEAN', origin: 'Poti Port', destination: 'Hamburg Port', scheduledPickup: '2030-12-06T06:00', scheduledDelivery: '2030-12-20T18:00' }
  ]
};
const roadLoad = { ...oceanLoad, customer: 'Road Only', legs: [oceanLoad.legs[0]] };

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  legacyAdmin = await login('admin@veyra.ai', 'admin123');
  operator = await login('demo@veyra.ai', 'demo123');
  const created = await json(legacyAdmin, 'POST', '/api/platform/tenants', { companyName: 'Flags New', adminName: 'Nia', adminEmail: 'nia@flags.example', adminPassword: 'flags-new-pass-1', plan: 'scale' });
  assert.equal(created.status, 201);
  freshTenantId = created.body.tenant.id;
  fresh = await login('nia@flags.example', 'flags-new-pass-1');
  assert.equal((await json(legacyAdmin, 'POST', '/api/platform/tenants', { companyName: 'Flags Other', adminName: 'Oli', adminEmail: 'oli@flags.example', adminPassword: 'flags-other-pass-1', plan: 'scale' })).status, 201);
  otherFresh = await login('oli@flags.example', 'flags-other-pass-1');
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the allowlist: core always on; NULL or a damaged value = legacy full access; new = core only; a sub-module needs its parent', () => {
  assert.deepEqual(modulesLib.CORE, ['shipments', 'tracking', 'quotes', 'carriers', 'inbox', 'analytics']);
  assert.deepEqual(modulesLib.OPTIONAL_KEYS, ['multi_leg', 'rail', 'ocean', 'air', 'warehouse', 'last_mile', 'inventory', 'cold_chain', 'compliance', 'vault_ai', 'automations']);
  assert.ok(!modulesLib.KEYS.includes('vault'), 'vault is not a module page');
  for (const stored of [null, undefined, '', 'not json', '[]', '7']) {
    const resolved = modulesLib.resolve(stored);
    assert.equal(resolved.legacy, true, String(stored));
    assert.ok(modulesLib.KEYS.every((key) => resolved[key] === true));
  }
  const fresh1 = modulesLib.resolve(modulesLib.storedDefault());
  assert.equal(fresh1.legacy, false);
  assert.deepEqual(Object.fromEntries(modulesLib.KEYS.map((key) => [key, fresh1[key]])), NEW_DEFAULT);
  assert.equal(modulesLib.resolve('{"rail":true}').rail, false, 'rail without multi_leg is off');
  assert.equal(modulesLib.resolve('{"rail":true,"multi_leg":true}').rail, true);
  assert.equal(modulesLib.resolve('{"shipments":false}').shipments, true, 'core cannot be stored off');
  for (const bad of [null, [], 'x', {}, { mystery: true }, { rail: 'yes' }, { rail: 1 }, { shipments: false }]) {
    assert.throws(() => modulesLib.validateChange(bad), modulesLib.ModuleInputError, JSON.stringify(bad));
  }
  assert.deepEqual(modulesLib.validateChange({ tracking: true, rail: false }), { rail: false }, 'core "true" is accepted and changes nothing');
});

test('an existing (legacy) company keeps every module and every function', async () => {
  const view = await json(legacyAdmin, 'GET', '/api/settings/modules');
  assert.equal(view.status, 200);
  assert.equal(view.body.legacy, true);
  assert.deepEqual(flags(view.body), ALL_ON);
  assert.deepEqual((await json(legacyAdmin, 'GET', '/api/me')).body.modules, ALL_ON);
  const load = await json(legacyAdmin, 'POST', '/api/v2/shipments', oceanLoad);
  assert.equal(load.status, 201, JSON.stringify(load.body));
  assert.equal((await json(legacyAdmin, 'PUT', `/api/v2/shipments/${load.body.shipment.id}/temperature-range`, { min: 2, max: 8 })).status, 200);
  assert.equal((await json(legacyAdmin, 'GET', `/api/v2/shipments/${load.body.shipment.id}/compliance`)).status, 200);
  assert.equal((await json(legacyAdmin, 'GET', '/api/ai/command-center')).status, 200);
});

test('a new company starts with the core only; optional functions answer "Module disabled", core ones work', async () => {
  const view = await json(fresh, 'GET', '/api/settings/modules');
  assert.equal(view.body.legacy, false);
  assert.deepEqual(flags(view.body), NEW_DEFAULT);
  assert.deepEqual((await json(fresh, 'GET', '/api/me')).body.modules, NEW_DEFAULT);
  // A company that signs up by itself too.
  const signup = await call(null, 'POST', '/api/signup', { companyName: 'Flags Signup', name: 'Sia', email: 'sia@flags.example', password: 'flags-signup-pass-1', acceptTerms: true });
  if (signup.status === 201) {
    const cookie = signup.headers.get('set-cookie').split(';')[0];
    assert.deepEqual((await json(cookie, 'GET', '/api/me')).body.modules, NEW_DEFAULT);
  }

  const expectDisabled = async (method, url, body, module) => {
    const res = await json(fresh, method, url, body);
    assert.equal(res.status, 403, `${method} ${url}: ${res.status}`);
    assert.equal(res.body.code, 'MODULE_DISABLED');
    assert.equal(res.body.module, module);
    assert.match(res.body.message, /^Module disabled — ask your administrator/);
  };
  await expectDisabled('POST', '/api/v2/shipments', oceanLoad, 'multi_leg');
  const road = await json(fresh, 'POST', '/api/v2/shipments', roadLoad);
  assert.equal(road.status, 201, 'one road leg is a plain load (core)');
  const id = road.body.shipment.id;
  await expectDisabled('POST', `/api/v2/shipments/${id}/legs`, { mode: 'OCEAN', origin: 'A', destination: 'B' }, 'multi_leg');
  await expectDisabled('PUT', `/api/v2/shipments/${id}/temperature-range`, { min: 2, max: 8 }, 'cold_chain');
  await expectDisabled('POST', `/api/v2/shipments/${id}/temperatures`, { celsius: 4 }, 'cold_chain');
  await expectDisabled('PUT', `/api/v2/shipments/${id}/compliance`, {}, 'compliance');
  await expectDisabled('POST', '/api/automation/workflows', { name: 'x', trigger: 'shipment.created', actions: [{ type: 'create_task', title: 'a' }] }, 'automations');
  await expectDisabled('PUT', '/api/settings/automations', { readOrders: false }, 'automations');
  await expectDisabled('GET', '/api/ai/command-center', undefined, 'automations');
  // Core functions are untouched.
  assert.equal((await json(fresh, 'POST', '/api/shipments', { customer: 'Core Co', origin: 'A', destination: 'B', pickup: '2030-05-10', delivery: '2030-05-12', weight: 100, equipment: 'Reefer' })).status, 201);
  for (const url of ['/api/shipments/search', '/api/carriers', '/api/quotes', '/api/inbox', '/api/analytics?days=7', '/api/tracking/overview']) {
    assert.equal((await call(fresh, 'GET', url)).status, 200, url);
  }
});

test('the plan and the module are separate checks: both must allow AI document reading', async () => {
  const load = await json(fresh, 'POST', '/api/shipments', { customer: 'Doc Co', origin: 'A', destination: 'B', pickup: '2030-05-10', delivery: '2030-05-12', weight: 100, equipment: 'Reefer' });
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n% flags\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF'), Buffer.alloc(64, 1)]);
  const upload = await fetch(`${base}/api/shipments/${load.body.shipment.id}/documents?type=cmr&filename=cmr.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: fresh }, body: pdf });
  assert.equal(upload.status, 201, 'files are core: uploading works without the module');
  const doc = (await upload.json()).document;
  assert.equal((await json(fresh, 'GET', `/api/shipments/${load.body.shipment.id}/documents`)).body.readsDocuments, false);
  const extract = await json(fresh, 'POST', `/api/shipments/${load.body.shipment.id}/documents/${doc.id}/extract`);
  assert.equal(extract.status, 403);
  assert.equal(extract.body.module, 'vault_ai');
  const view = (await json(fresh, 'GET', '/api/settings/modules')).body.modules.find((module) => module.key === 'vault_ai');
  assert.deepEqual([view.plan, view.planIncluded], ['ai', true], 'the plan (Scale) includes it; only the switch is off');
});

test('changing flags: only settings:write, only valid payloads; each change is one activity-log line', async () => {
  assert.equal((await call(null, 'GET', '/api/settings/modules')).status, 401);
  assert.equal((await call(operator, 'GET', '/api/settings/modules')).status, 200, 'everyone in the company can read them');
  assert.equal((await json(operator, 'GET', '/api/settings/modules')).body.canChange, false);
  assert.equal((await json(operator, 'PUT', '/api/settings/modules', { modules: { rail: true } })).status, 403);
  assert.equal((await call(null, 'PUT', '/api/settings/modules', { modules: { rail: true } })).status, 401);
  const invalid = [
    [null, '{"modules": {"rail": tru'],
    [{}, undefined], [{ modules: null }, undefined], [{ modules: [] }, undefined], [{ modules: 'rail' }, undefined], [{ modules: {} }, undefined],
    [{ modules: { mystery: true } }, undefined], [{ modules: { rail: 'true' } }, undefined], [{ modules: { rail: 1 } }, undefined], [{ modules: { rail: null } }, undefined],
    [{ modules: { inbox: false } }, undefined], [{ modules: { rail: true } }, undefined] // rail needs multi_leg
  ];
  for (const [body, raw] of invalid) {
    const res = await call(fresh, 'PUT', '/api/settings/modules', body, raw);
    assert.equal(res.status, 400, `${raw || JSON.stringify(body)} → ${res.status}`);
  }
  assert.deepEqual(flags((await json(fresh, 'GET', '/api/settings/modules')).body), NEW_DEFAULT, 'nothing changed');

  const saved = await json(fresh, 'PUT', '/api/settings/modules', { modules: { multi_leg: true, ocean: true, cold_chain: true } });
  assert.equal(saved.status, 200);
  assert.deepEqual(flags(saved.body), { ...NEW_DEFAULT, multi_leg: true, ocean: true, cold_chain: true });
  assert.equal((await json(fresh, 'PUT', '/api/settings/modules', { modules: { ocean: true } })).status, 200, 'the same value again');
  const audit = (await json(fresh, 'GET', '/api/audit')).body.entries.filter((entry) => entry.action === 'settings.module');
  assert.equal(audit.length, 3, 'one line per flag that changed, none for an unchanged one');
  assert.ok(['multi_leg', 'ocean', 'cold_chain'].every((key) => audit.some((entry) => JSON.stringify(entry).includes(`(${key}): ON`))));

  // The functions follow at once.
  assert.equal((await json(fresh, 'POST', '/api/v2/shipments', oceanLoad)).status, 201);
  assert.equal((await json(fresh, 'POST', '/api/v2/shipments', { ...oceanLoad, legs: [oceanLoad.legs[0], { ...oceanLoad.legs[1], mode: 'AIR' }] })).body.module, 'air');
});

test('switching off keeps the data: it is hidden, then comes back', async () => {
  const load = (await json(fresh, 'POST', '/api/shipments', { customer: 'Cold Keep', origin: 'A', destination: 'B', pickup: '2030-05-10', delivery: '2030-05-12', weight: 100, equipment: 'Reefer' })).body.shipment.id;
  assert.equal((await json(fresh, 'PUT', `/api/v2/shipments/${load}/temperature-range`, { min: 2, max: 8 })).status, 200);
  assert.equal((await json(fresh, 'PUT', '/api/settings/modules', { modules: { cold_chain: false } })).status, 200);
  assert.equal((await json(fresh, 'GET', `/api/v2/shipments/${load}/temperatures`)).status, 403);
  assert.equal((await json(fresh, 'PUT', '/api/settings/modules', { modules: { cold_chain: true } })).status, 200);
  const back = await json(fresh, 'GET', `/api/v2/shipments/${load}/temperatures`);
  assert.equal(back.status, 200);
  assert.equal(JSON.stringify(back.body).includes('8'), true, 'the range is still there');
  // Switching off a parent switches its children off too, and they are reported as off.
  assert.equal((await json(fresh, 'PUT', '/api/settings/modules', { modules: { multi_leg: false } })).body.enabled.ocean, false);
  assert.equal((await json(fresh, 'PUT', '/api/settings/modules', { modules: { multi_leg: true } })).body.enabled.ocean, true, 'the stored child switch comes back with its parent');
});

test('tenant isolation: one company\'s flags never change another\'s', async () => {
  assert.deepEqual(flags((await json(otherFresh, 'GET', '/api/settings/modules')).body), NEW_DEFAULT);
  assert.equal((await json(otherFresh, 'POST', '/api/v2/shipments', oceanLoad)).status, 403);
  assert.equal((await json(legacyAdmin, 'GET', '/api/settings/modules')).body.legacy, true, 'the legacy company is untouched');
  assert.equal((await database.getEnabledModules(freshTenantId)).ocean, true);
});

// Browser checks need Playwright; without it they are reported as skipped, never as passed.
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }

test('browser: the menu is short for a new company, Settings is always there, a switched-off page says so', { skip: !chromium && 'Playwright is not installed', timeout: 120000 }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const [name, ...value] = otherFresh.split('=');
    await page.context().addCookies([{ name, value: value.join('='), url: base }]);
    await page.goto(`${base}/#/dashboard`);
    await page.waitForFunction(() => window.VeyraModules?.isOn('automations') === false);
    assert.equal(await page.locator('.side-nav [data-nav="automation"]').isVisible(), false);
    assert.equal(await page.locator('.side-nav [data-nav="command"]').isVisible(), false);
    assert.equal(await page.locator('.side-nav [data-nav="settings"]').isVisible(), true);
    assert.equal(await page.locator('.side-nav [data-nav="shipments"]').isVisible(), true);

    await page.goto(`${base}/#/automation`);
    await page.locator('.module-disabled').waitFor();
    assert.match(await page.locator('.module-disabled').textContent(), /Module disabled — ask your administrator/);

    await page.goto(`${base}/#/settings`);
    const box = page.locator('#modulesPanel input[data-module-key="automations"]');
    await box.waitFor();
    assert.equal(await page.locator('#modulesPanel input[data-module-key="shipments"]').isDisabled(), true, 'core is always on');
    await box.check();
    await page.waitForFunction(() => !document.querySelector('.side-nav [data-nav="automation"]').classList.contains('module-off'));
    assert.equal((await json(otherFresh, 'GET', '/api/settings/modules')).body.enabled.automations, true);
    await page.goto(`${base}/#/automation`);
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.module-disabled').count(), 0);

    // A person without settings:write sees Settings and the modules, read only.
    const op = await browser.newPage();
    const [opName, ...opValue] = operator.split('=');
    await op.context().addCookies([{ name: opName, value: opValue.join('='), url: base }]);
    await op.goto(`${base}/#/settings`);
    await op.locator('#modulesPanel input[data-module-key="rail"]').waitFor();
    assert.equal(await op.locator('#modulesPanel input[data-module-key="rail"]').isDisabled(), true);
    assert.equal(await op.locator('.side-nav [data-nav="settings"]').isVisible(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
