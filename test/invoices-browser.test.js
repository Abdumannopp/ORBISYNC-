// Invoice screens in a real browser (Chromium via Playwright; skipped when it is not installed), at phone width (390 px):
// create a draft with two lines, see the server's totals, approve, see the number and the PDF preview, send by hand,
// cancel with a reason, and check the list statuses. No page errors, no CSP violations, no sideways page scroll.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }

test('browser: invoice screens work on a phone', { skip: !chromium && 'Playwright is not installed', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-invoice-browser-'));
  const port = 5200 + Math.floor(Math.random() * 200);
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
    page.on('dialog', (dialog) => dialog.accept());
    await page.goto(base);
    await page.click('#loginTrigger');
    await page.fill('#authEmail', 'admin@veyra.ai');
    await page.fill('#authPassword', 'admin123');
    await page.click('#authForm button[type="submit"]');
    await page.waitForSelector('#logoutTrigger:not(.hidden)', { state: 'attached' });
    await page.evaluate(() => { window.location.hash = '#/invoices'; });
    const view = '#invoicesView';
    await page.waitForSelector(`${view} [role="tab"]`);
    await page.waitForSelector(`${view} p:has-text("No invoices yet")`);

    // New draft: two lines, one with a discount and 10% tax.
    await page.click(`${view} button:has-text("New invoice")`);
    await page.waitForSelector(`${view} input[name="customerName"]`);
    await page.fill(`${view} input[name="customerName"]`, 'Browser Customer LLC');
    await page.fill(`${view} input[name="customerPhone"]`, '+998 90 111 22 33');
    const first = page.locator(`${view} .inv2-line:not(.inv2-line-head)`).nth(0);
    await first.locator('[name=description]').fill('Freight Tashkent to Hamburg');
    await first.locator('[name=quantity]').fill('1');
    await first.locator('[name=unitPrice]').fill('1000');
    await first.locator('[name=taxRate]').fill('10');
    await page.click(`${view} button:has-text("Add a line")`);
    const second = page.locator(`${view} .inv2-line:not(.inv2-line-head)`).nth(1);
    await second.locator('[name=description]').fill('Storage');
    await second.locator('[name=quantity]').fill('2');
    await second.locator('[name=unitPrice]').fill('50.25');
    await second.locator('[name=discountPercent]').fill('10');
    await second.locator('[name=taxRate]').fill('0');
    await page.click(`${view} button:has-text("Create draft")`);
    // Server totals: line 1 = 1000 + 100 tax = 1100; line 2 = 100.50 - 10.05 = 90.45; total 1190.45.
    await page.waitForSelector(`${view} .inv2-grand:has-text("1,190.45 USD")`);
    await page.waitForSelector(`${view} .inv2-badge:has-text("Draft")`);
    assert.equal(await page.locator(`${view} .inv2-frame`).getAttribute('src').then((s) => /\/pdf\?inline=1$/.test(s)), true, 'PDF preview is shown for the draft');

    // Approve: number appears, no more edit button, send card appears.
    await page.click(`${view} button:has-text("Approve")`);
    await page.waitForSelector(`${view} h3:has-text("-000001")`);
    assert.equal(await page.locator(`${view} button:has-text("Edit")`).count(), 0, 'an approved invoice cannot be edited');
    await page.waitForSelector(`${view} .inv2-send`);
    await page.selectOption(`${view} select[name="channel"]`, 'manual');
    await page.click(`${view} .inv2-send button[type="submit"]`);
    await page.waitForSelector(`${view} .inv2-badge:has-text("Sent")`);
    await page.waitForSelector(`${view} .inv2-history li:has-text("Sent by hand")`);

    // The PDF really comes from the server and is a PDF.
    const pdf = await page.evaluate(async () => { const r = await fetch(document.querySelector('.inv2-frame').getAttribute('src')); return [r.status, r.headers.get('content-type'), (await r.arrayBuffer()).byteLength]; });
    assert.equal(pdf[0], 200); assert.equal(pdf[1], 'application/pdf'); assert.ok(pdf[2] > 2000);

    // Cancel needs a reason.
    await page.fill(`${view} .inv2-cancel input[name="reason"]`, 'Wrong customer');
    await page.click(`${view} .inv2-cancel button[type="submit"]`);
    await page.waitForSelector(`${view} .inv2-badge:has-text("Cancelled")`);
    await page.waitForSelector(`${view} p:has-text("Wrong customer")`);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways page scroll on a phone (overflow ${overflow})`);

    // The list shows the status and the filter works.
    await page.click(`${view} button:has-text("Back to the list")`);
    await page.waitForSelector(`${view} .inv2-row`);
    assert.equal(await page.locator(`${view} .inv2-row .inv2-badge`).first().innerText(), 'Cancelled');
    await page.click(`${view} [role="tab"]:has-text("Draft")`);
    await page.waitForSelector(`${view} p:has-text("No draft invoices")`);
    assert.deepEqual(errors, [], 'no page errors or CSP violations');
  } finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
