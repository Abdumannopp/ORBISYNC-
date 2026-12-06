// Inventory in a real browser (Chromium via Playwright; skipped when it is not installed), at phone width (390 px):
// add a warehouse and a product, receive stock, take too much (refused), see the stock report and the history.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }

test('browser: inventory screens work on a phone', { skip: !chromium && 'Playwright is not installed', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-inv-browser-'));
  const port = 4900 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), DATABASE_PATH: path.join(dir, 'b.db'), BCRYPT_COST: '10', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database' },
    stdio: 'ignore'
  });
  let browser;
  const errors = [];
  try {
    for (let i = 0; i < 60; i += 1) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch (_) { /* not up yet */ } await new Promise((r) => setTimeout(r, 500)); }
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => { if (msg.type() === 'error' && /Content Security Policy/.test(msg.text())) errors.push(msg.text()); });
    await page.goto(base);
    await page.click('#loginTrigger');
    await page.fill('#authEmail', 'admin@veyra.ai');
    await page.fill('#authPassword', 'admin123');
    await page.click('#authForm button[type="submit"]');
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
    await page.evaluate(() => { window.location.hash = '#/inventory'; });
    const view = '#inventoryView';
    await page.waitForSelector(`${view} [role="tab"]`);

    await page.click(`${view} button:has-text("Warehouses")`);
    await page.waitForSelector(`${view} form:has-text("Add a warehouse")`);
    const wForm = page.locator(`${view} form:has-text("Add a warehouse")`);
    await wForm.locator('input').nth(0).fill('TAS1');
    await wForm.locator('input').nth(1).fill('Tashkent');
    await wForm.locator('button[type="submit"]').click();
    await page.waitForSelector(`${view} .inv-card:has-text("TAS1")`);

    await page.click(`${view} button:has-text("Products")`);
    await page.waitForSelector(`${view} input[name="sku"]`);
    await page.fill(`${view} input[name="sku"]`, 'WID-1');
    await page.fill(`${view} input[name="name"]`, 'Widget');
    await page.fill(`${view} input[name="barcode"]`, '4006381333931');
    await page.fill(`${view} input[name="lowStockThreshold"]`, '5');
    await page.click(`${view} button:has-text("Add product")`);
    await page.waitForSelector(`${view} td:has-text("WID-1")`);

    await page.click(`${view} button[role="tab"]:has-text("Move stock")`);
    await page.waitForSelector(`${view} select[name="kind"]`);
    // Scanning by typing (a USB scanner types the same way): the barcode selects the product.
    await page.fill(`${view} .inv-scan input`, '4006381333931');
    await page.press(`${view} .inv-scan input`, 'Enter');
    await page.waitForSelector(`${view} .inv-scan p:has-text("Product: WID-1")`);
    const to = page.locator(`${view} fieldset:has(legend:has-text("To"))`);
    await to.locator('select').nth(0).selectOption({ label: 'TAS1 · Tashkent' });
    await page.waitForSelector(`${view} select[name="toLocationId"] option:has-text("MAIN")`, { state: 'attached' });
    await to.locator('select[name="toLocationId"]').selectOption({ index: 1 });
    await page.fill(`${view} input[name="quantity"]`, '12');
    await page.click(`${view} button:has-text("Save")`);
    await page.waitForFunction(() => document.querySelector('#inventoryView input[name="quantity"]').value === '');

    await page.selectOption(`${view} select[name="kind"]`, 'out');
    const from = page.locator(`${view} fieldset:has(legend:has-text("From"))`);
    await from.locator('select').nth(0).selectOption({ label: 'TAS1 · Tashkent' });
    await page.waitForSelector(`${view} select[name="fromLocationId"] option:has-text("MAIN")`, { state: 'attached' });
    await from.locator('select[name="fromLocationId"]').selectOption({ index: 1 });
    await page.selectOption(`${view} select[name="productId"]`, { index: 1 });
    await page.fill(`${view} input[name="quantity"]`, '50');
    await page.click(`${view} button:has-text("Save")`);
    await page.waitForSelector(`${view} .shipment-form-message:has-text("Not enough stock")`);

    await page.click(`${view} button[role="tab"]:has-text("Stock")`);
    await page.waitForSelector(`${view} td:has-text("12 pcs")`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways page scroll on a phone (overflow ${overflow})`);

    // Reserve 5 of the 12 pieces, then ship them: the reservation list and the stock numbers follow.
    await page.click(`${view} button[role="tab"]:has-text("Reservations")`);
    const rForm = page.locator(`${view} form.inv-form`);
    await rForm.locator('select[name="productId"]').selectOption({ index: 1 });
    await rForm.locator('select').nth(1).selectOption({ label: 'TAS1 · Tashkent' });
    await page.waitForSelector(`${view} select[name="locationId"] option:has-text("MAIN")`, { state: 'attached' });
    await rForm.locator('select[name="locationId"]').selectOption({ index: 1 });
    await rForm.locator('input[name="quantity"]').fill('5');
    await rForm.locator('input[name="reference"]').fill('Order 15');
    await rForm.locator('button[type="submit"]').click();
    await page.waitForSelector(`${view} td:has-text("Order 15")`);
    await page.click(`${view} button[role="tab"]:has-text("Stock")`);
    await page.waitForSelector(`${view} td:has-text("12 pcs")`);
    assert.equal(await page.locator(`${view} tbody tr td.num`).nth(1).innerText(), '5', 'reserved');
    assert.equal(await page.locator(`${view} tbody tr td.num`).nth(2).innerText(), '7', 'available');
    await page.click(`${view} button[role="tab"]:has-text("Reservations")`);
    await page.click(`${view} button:has-text("Ship")`);
    await page.waitForSelector(`${view} p:has-text("No reservations here.")`);
    await page.click(`${view} button[role="tab"]:has-text("Stock")`);
    await page.waitForSelector(`${view} td:has-text("7 pcs")`);

    await page.click(`${view} button[role="tab"]:has-text("History")`);
    await page.waitForSelector(`${view} td:has-text("Stock in")`);
    assert.equal(await page.locator(`${view} tbody tr`).count(), 2, 'stock in and the shipped reservation; the refused stock-out left no trace');
    assert.deepEqual(errors, [], 'no page errors or CSP violations');
  } finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
