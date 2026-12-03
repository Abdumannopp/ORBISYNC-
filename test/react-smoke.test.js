// Stage 5: browser smoke test of the React pages (#/shipments, #/command) inside the vanilla app, with synthetic data
// only. Needs Playwright with Chromium and a built bundle (npm run build:frontend); skipped when either is missing.
// Checks: login, list/search/status change/tabs/paging, unmount on route change, command center and a switch,
// logout, no CSP violation or page error, React loaded only on its pages, and both rollbacks
// (FRONTEND_REACT_VIEWS=off and a React download that fails).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

let playwright = null;
try { playwright = require('playwright'); } catch (_) { playwright = null; }
const bundle = path.join(__dirname, '..', 'public', 'app', 'veyra-react.js');
const skip = !playwright ? 'needs Playwright (npm i -g playwright or the CI image)' : !fs.existsSync(bundle) ? 'run npm run build:frontend first' : false;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-react-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'r.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false' });
delete process.env.FRONTEND_REACT_VIEWS;

const EMAIL = 'smoke@synthetic.example';
const PASSWORD = 'SyntheticPass2026';
let server; let base; let browser;

async function call(cookie, method, url, body) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return res;
}
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}

before(async () => {
  if (skip) return;
  const { app, initialize } = require('../server');
  const { enableAllModules } = require('./helpers/modules');
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const owner = await login('admin@veyra.ai', 'admin123');
  assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: 'Synthetic Freight', adminName: 'Smoke Admin', adminEmail: EMAIL, adminPassword: PASSWORD })).status, 201);
  const cookie = await login(EMAIL, PASSWORD);
  await enableAllModules(base, cookie);
  // 55 synthetic loads: two pages of 50.
  for (let i = 1; i <= 55; i += 1) {
    const res = await call(cookie, 'POST', '/api/shipments', {
      customer: `Synth-${String(i).padStart(3, '0')}`, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 18000, equipment: 'Reefer'
    });
    assert.equal(res.status, 201);
  }
  browser = await playwright.chromium.launch();
});
after(async () => {
  await browser?.close();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => require('../database').db.close(resolve));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// A fresh browser page that records page errors, CSP violations and which React files were downloaded.
async function openPage({ blockReact = false } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = [];
  const reactFiles = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && /Content Security Policy|Refused to/i.test(message.text())) problems.push(`csp: ${message.text()}`);
  });
  page.on('request', (request) => { if (/\/app\/chunks\//.test(request.url())) reactFiles.push(request.url()); });
  if (blockReact) await page.route(/\/app\/chunks\/(react-vendor|mount)-/, (route) => route.abort());
  return { context, page, problems, reactFiles };
}

async function signIn(page) {
  await page.click('#loginTrigger');
  await page.fill('#authEmail', EMAIL);
  await page.fill('#authPassword', PASSWORD);
  await page.click('#authForm button[type="submit"]');
  await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
}

const reactRows = '.react-root[data-react-view="shipments"] #shipmentsTableBody tr';

test('React shipments and command pages work inside the vanilla app', { skip, timeout: 120000 }, async () => {
  const { context, page, problems, reactFiles } = await openPage();
  await page.goto(`${base}/#/dashboard`);
  await signIn(page);
  // Only the 2 kB loader helper may load on other pages; React and the pages do not.
  assert.deepEqual(reactFiles.filter((url) => /(react-vendor|mount|ShipmentsPage|CommandPage)-/.test(url)), [], 'React is not downloaded on the dashboard');

  // List and paging.
  await page.goto(`${base}/#/shipments`);
  await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 50, reactRows);
  assert.ok(reactFiles.some((url) => /react-vendor-/.test(url)), 'React is downloaded on #/shipments');
  assert.match(await page.textContent('#shipmentsFooter'), /Showing 1–50 of 55 shipments/);
  await page.click('#shipmentsFooter button:has-text("Next")');
  await page.waitForFunction(() => /Page 2 of 2/.test(document.querySelector('#shipmentsFooter')?.textContent || ''));
  assert.equal(await page.locator(reactRows).count(), 5);

  // Search (typed in the page's box; the header box follows).
  await page.fill('.react-root input[type="search"]', 'Synth-042');
  await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, reactRows);
  assert.equal(await page.inputValue('#globalSearch'), 'Synth-042');
  // The header search drives the React list too.
  await page.fill('#globalSearch', 'Synth-043');
  await page.waitForFunction((sel) => document.querySelector(sel)?.textContent.includes('Synth-043'), reactRows);

  // Status change through the row's select (the same PATCH as the vanilla page).
  const row = page.locator(reactRows).first();
  const before = (await row.locator('.tag').textContent()).trim();
  const target = await row.locator('select.status-select option').nth(1).getAttribute('value');
  await row.locator('select.status-select').selectOption(target);
  await page.waitForFunction((args) => document.querySelector(args.sel)?.querySelector('.tag')?.textContent === args.target, { sel: reactRows, target });
  assert.notEqual(before, target);
  assert.match(await page.textContent('#toast'), /moved to/);

  // A status tab goes through the hash router.
  await page.click(`#shipmentStatusTabs button:has-text("${target}")`);
  await page.waitForFunction((t) => decodeURIComponent(location.hash).includes(`status=${t}`), target);
  await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, reactRows);

  // The load detail window stays vanilla: React only opens it.
  await page.locator(reactRows).first().locator('.table-detail-button').click();
  await page.waitForSelector('#shipmentDetailsModal:not(.hidden)');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#shipmentDetailsModal.hidden', { state: 'attached' });

  // Leaving the page unmounts React; the vanilla page owns its container again.
  await page.goto(`${base}/#/carriers`);
  await page.waitForFunction(() => !document.querySelector('.react-root'));
  assert.equal(await page.locator('#shipmentsView > *').count(), 0, 'nothing left behind in the shipments container');

  // Command center.
  await page.goto(`${base}/#/command`);
  await page.waitForSelector('.react-root[data-react-view="command"] .cc-agents');
  assert.match(await page.textContent('.cc-agents'), /AI agents · \d+ active/);
  const toggle = page.locator('.react-root .cc-switch-list input[role="switch"]').first();
  const wasOn = await toggle.isChecked();
  await toggle.press('Space'); // keyboard
  await page.waitForFunction(() => /: (on|off)\./.test(document.getElementById('toast')?.textContent || ''));
  assert.equal(await toggle.isChecked(), !wasOn);

  // Logout: the React page shows the sign-in gate.
  await page.evaluate(() => document.getElementById('logoutTrigger').click());
  await page.waitForSelector('.react-root[data-react-view="command"] h3:has-text("Sign in to open this page")');

  assert.deepEqual(problems, []);
  await context.close();
});

test('rollback: FRONTEND_REACT_VIEWS=off draws the vanilla pages', { skip, timeout: 60000 }, async () => {
  process.env.FRONTEND_REACT_VIEWS = 'off';
  try {
    const { context, page, problems } = await openPage();
    await page.goto(`${base}/#/dashboard`);
    await signIn(page);
    await page.goto(`${base}/#/shipments`);
    await page.waitForFunction(() => document.querySelectorAll('#shipmentsView #shipmentsTableBody tr').length === 50);
    assert.equal(await page.locator('.react-root').count(), 0);
    assert.deepEqual(problems, []);
    await context.close();
  } finally {
    delete process.env.FRONTEND_REACT_VIEWS;
  }
});

test('rollback: when React cannot be downloaded the vanilla page is used', { skip, timeout: 60000 }, async () => {
  const { context, page } = await openPage({ blockReact: true });
  await page.goto(`${base}/#/dashboard`);
  await signIn(page);
  await page.goto(`${base}/#/shipments`);
  await page.waitForFunction(() => document.querySelectorAll('#shipmentsView #shipmentsTableBody tr').length === 50);
  assert.equal(await page.locator('.react-root').count(), 0);
  await context.close();
});
