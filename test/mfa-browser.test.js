// M1 in a real browser (Chromium via Playwright; skipped when it is not installed): set up two-factor from the Security
// window, sign out, sign in with the code step, and check the Security window fits a 390 px phone screen.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const totp = require('../lib/totp');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }

test('browser: set up two-factor, sign in with the code, phone layout', { skip: !chromium && 'Playwright is not installed', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-mfa-browser-'));
  const port = 4700 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), DATABASE_PATH: path.join(dir, 'b.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database' },
    stdio: 'ignore'
  });
  let browser;
  try {
    for (let i = 0; i < 60; i += 1) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch (_) { /* not up yet */ } await new Promise((r) => setTimeout(r, 500)); }
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const login = async (email, password) => {
      await page.click('#loginTrigger');
      await page.fill('#authEmail', email);
      await page.fill('#authPassword', password);
      await page.click('#authForm button[type="submit"]');
    };
    await page.goto(base);
    await login('admin@veyra.ai', 'admin123');
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
    await page.evaluate(() => { document.getElementById('userMenuBtn').click(); document.getElementById('userMenuSecurity').click(); });
    await page.waitForSelector('#securityBody button:has-text("Set up")');
    await page.click('#securityBody button:has-text("Set up")');
    await page.fill('#securityBody input[name="currentPassword"]', 'admin123');
    await page.click('#securityBody button:has-text("Continue")');
    await page.waitForSelector('#securityBody .sec-qr svg');
    const secret = (await page.textContent('#securityBody .sec-key')).replace(/\s+/g, '');
    assert.match(secret, /^[A-Z2-7]{32}$/);
    await page.fill('#securityBody input[name="code"]', totp.totpAt(secret));
    await page.click('#securityBody button:has-text("Turn on")');
    await page.waitForSelector('#securityBody .sec-codes code');
    assert.equal(await page.locator('#securityBody .sec-codes code').count(), 10);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scroll on a phone (overflow ${overflow})`);
    const card = await page.locator('#securityCard').boundingBox();
    assert.ok(card.x >= 0 && card.x + card.width <= 390, 'the window fits the screen');
    assert.equal(await page.isDisabled('#securityBody button:has-text("Done")'), true, 'cannot leave before the codes are saved');
    await page.check('#secSaved');
    await page.click('#securityBody button:has-text("Done")');
    await page.waitForSelector('#securityBody:has-text("Two-factor authentication")');
    await page.click('#closeSecurity');

    await page.evaluate(() => document.getElementById('logoutTrigger').click());
    await page.waitForSelector('#loginTrigger:not(.hidden)', { state: 'attached' });
    await login('admin@veyra.ai', 'admin123');
    await page.waitForSelector('#authCode', { state: 'visible' });
    assert.equal(await page.isVisible('#authPassword'), false, 'the password step is replaced by the code step');
    await page.fill('#authCode', '000000');
    await page.click('#authForm button[type="submit"]');
    await page.waitForTimeout(500);
    assert.equal(await page.isVisible('#logoutTrigger'), false, 'a wrong code does not sign in');
    await page.fill('#authCode', totp.totpAt(secret, Date.now() + 30000));
    await page.click('#authForm button[type="submit"]');
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
  } finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
