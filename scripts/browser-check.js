// Browser walk-through with synthetic data on a throw-away database: public pages, login, sign-up (weak and strong
// password), create a load through the form, find it in Shipments. Prints PASS/FAIL per step and saves screenshots.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.join(__dirname, '..');
const shots = process.argv[2];
fs.mkdirSync(shots, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-browser-'));
const port = 4100 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['PASS', name]); } catch (error) { results.push(['FAIL', `${name}: ${error.message.split('\n')[0]}`]); }
};
const expect = (ok, message) => { if (!ok) throw new Error(message); };

(async () => {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: repo,
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), DATABASE_PATH: path.join(dir, 'b.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false', COMPANY_SIGNUP: 'true', DOCUMENT_STORAGE: 'database' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i += 1) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch (_) {} await new Promise((r) => setTimeout(r, 500)); }

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror ${page.url()}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of (401|400|404)/.test(m.text())) problems.push(`console ${page.url()}: ${m.text()}`); });
  const shot = (name) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: false });

  for (const [name, url] of [['home', '/'], ['pricing', '/pricing.html'], ['signup-page', '/signup.html'], ['track-unknown-link', '/track/' + '0'.repeat(48)]]) {
    await step(`page ${url} opens`, async () => {
      const res = await page.goto(`${base}${url}`, { waitUntil: 'networkidle' });
      expect(res.status() === 200, `status ${res.status()}`);
      expect((await page.title()).length > 0, 'no title');
      await shot(name);
    });
  }

  await step('login with a wrong password is refused', async () => {
    await page.goto(`${base}/#/dashboard`);
    await page.click('#loginTrigger');
    await page.fill('#authEmail', 'admin@veyra.ai');
    await page.fill('#authPassword', 'wrong-password-1');
    await page.click('#authForm button[type="submit"]');
    await page.waitForTimeout(1200);
    expect(await page.locator('#logoutTrigger:not(.hidden)').count() === 0, 'logged in with a wrong password');
    await shot('login-wrong');
  });

  await step('sign-up with a weak password is refused and the message is shown', async () => {
    await page.goto(`${base}/signup.html`, { waitUntil: 'networkidle' });
    await page.fill('input[name="companyName"]', 'Browser Freight');
    await page.fill('input[name="name"]', 'Browser Owner');
    await page.fill('input[name="email"]', 'owner@browser.example');
    await page.fill('input[name="password"]', 'short1');
    await page.check('input[name="acceptTerms"]');
    await page.click('#signupForm button[type="submit"]');
    await page.waitForTimeout(1200);
    expect(page.url().includes('signup'), 'left the sign-up page');
    const text = await page.textContent('body');
    expect(/12 characters/.test(text), 'no password message on the page');
    await shot('signup-weak');
  });

  await step('sign-up with a 12-character common password is refused by the server', async () => {
    await page.fill('input[name="password"]', 'Password1234');
    await page.click('#signupForm button[type="submit"]');
    await page.waitForFunction(() => /too easy to guess/.test(document.body.textContent), null, { timeout: 8000 });
    expect(page.url().includes('signup'), 'left the sign-up page');
    await shot('signup-common');
  });

  await step('sign-up with a strong password creates the account and opens the app', async () => {
    await page.fill('input[name="password"]', 'Harbour-crane-5582');
    await page.click('#signupForm button[type="submit"]');
    await page.waitForURL(/#\/billing/, { timeout: 15000 });
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached', timeout: 15000 });
    await shot('signup-ok');
  });

  await step('log out, then log in with the new account', async () => {
    await page.evaluate(() => document.getElementById('logoutTrigger').click());
    await page.waitForSelector('#loginTrigger:not(.hidden)', { state: 'attached' });
    await page.click('#loginTrigger');
    await page.fill('#authEmail', 'owner@browser.example');
    await page.fill('#authPassword', 'Harbour-crane-5582');
    await page.click('#authForm button[type="submit"]');
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
    await shot('login-ok');
  });

  await step('create a load through the form', async () => {
    // A new company starts with modules off; turn the loads module on through the API, as the admin would in Settings.
    await page.evaluate(async () => {
      const r = await fetch('/api/settings/modules'); const j = await r.json();
      const keys = (j.modules || []).map((m) => m.key || m.id).filter(Boolean);
      for (const key of keys) await fetch(`/api/settings/modules/${key}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    });
    await page.goto(`${base}/#/shipments`);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.openShipmentModal({}));
    await page.waitForSelector('#shipmentModal:not(.hidden)');
    const f = (n, v) => page.fill(`#shipmentForm [name="${n}"]`, v);
    await f('customer', 'Browser Test Customer');
    await f('origin', 'Tashkent');
    await f('destination', 'Almaty');
    await f('pickup', '2026-12-20');
    await f('delivery', '2026-12-23');
    await f('weight', '18000');
    await page.selectOption('#shipmentForm [name="equipment"]', { index: 1 });
    await shot('load-form');
    await page.click('#shipmentForm button[type="submit"]');
    await page.waitForSelector('#shipmentModal.hidden', { state: 'attached', timeout: 10000 });
  });

  await step('the new load is listed in Shipments (React page)', async () => {
    await page.goto(`${base}/#/dashboard`);
    await page.goto(`${base}/#/shipments`);
    await page.waitForFunction(() => /Browser Test Customer/.test(document.querySelector('#shipmentsTableBody')?.textContent || ''), null, { timeout: 15000 });
    expect(await page.locator('.react-root[data-react-view="shipments"]').count() === 1, 'React page not used');
    await page.fill('.react-root input[type="search"]', 'Browser Test');
    await page.waitForTimeout(800);
    await shot('shipments');
  });

  await step('no page errors or CSP violations', async () => { expect(problems.length === 0, problems.join(' | ')); });

  await browser.close();
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [status, name] of results) console.log(`${status}  ${name}`);
  console.log(`total=${results.length} pass=${results.filter((r) => r[0] === 'PASS').length} fail=${results.filter((r) => r[0] === 'FAIL').length}`);
  if (results.some((r) => r[0] === 'FAIL')) console.log(log.split('\n').filter((l) => /error/i.test(l)).slice(-10).join('\n'));
})();
