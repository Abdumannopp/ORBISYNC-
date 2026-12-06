// Invoices: server-side amounts (tax, discount, rounding, currencies), unique numbers, draft -> approved -> sent ->
// cancelled, approved invoices cannot be edited, the PDF only for people allowed to see it, and send failures recorded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-invoices-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'inv.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false',
  PUBLIC_URL: 'https://veyra.test', MESSAGING_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC_TEST', TWILIO_AUTH_TOKEN: 'secret-token', TWILIO_SMS_FROM: '+15550001111', TWILIO_WHATSAPP_FROM: '+15550002222'
});

const database = require('../database');
const invoicing = require('../lib/invoicing');
const messaging = require('../integrations/messaging');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');

let server; let base; let admin; let operations; let operator; let other;
const call = (cookie, method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (...args) => { const res = await call(...args); const text = await res.text(); let parsed = null; try { parsed = JSON.parse(text); } catch (_) { /* pdf */ } return { status: res.status, body: parsed, text, headers: res.headers }; };
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}
const draft = (extra = {}) => ({
  customer: { name: 'Navoiy Textile', address: 'Navoiy, Uzbekistan', taxId: '301234567', phone: '+998 90 123 45 67' },
  currency: 'USD', issueDate: '2026-12-05', dueDate: '2026-12-19',
  lines: [{ description: 'Freight Tashkent → Almaty', quantity: 1, unitPrice: '1500.00', taxRate: 12 }],
  ...extra
});

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  for (const [name, email, role] of [['Ops', 'ops@inv.example', 'operations'], ['Op', 'op@inv.example', 'operator']]) {
    assert.equal((await call(admin, 'POST', '/api/admin/users', { name, email, password: 'invoice-pass-2026', role })).status, 201);
  }
  operations = await login('ops@inv.example', 'invoice-pass-2026');
  operator = await login('op@inv.example', 'invoice-pass-2026');
  assert.equal((await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Other Co', adminName: 'O', adminEmail: 'o@other.example', adminPassword: 'OtherPass2026' })).status, 201);
  other = await login('o@other.example', 'OtherPass2026');
});
after(async () => {
  messaging.setTransport(null);
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('amounts: discount then tax per line, half away from zero, exact sums, currency minor units', () => {
  const usd = invoicing.computeInvoice([
    { description: 'A', quantity: 3, unitPrice: '0.10', taxRate: 12 }, // 0.30, tax 0.036 -> 0.04
    { description: 'B', quantity: '2.5', unitPrice: '19.99', discountPercent: 10, taxRate: '15' }, // 49.975 -> 49.98; disc 4.998 -> 5.00; net 44.98; tax 6.747 -> 6.75
    { description: 'C', quantity: 1, unitPrice: '0.01', taxRate: 50 } // tax 0.005 -> 0.01 (half away from zero)
  ], 'USD');
  assert.deepEqual(usd.lines.map((l) => [l.gross, l.discount, l.net, l.tax, l.total]), [[30n, 0n, 30n, 4n, 34n], [4998n, 500n, 4498n, 675n, 5173n], [1n, 0n, 1n, 1n, 2n]]);
  assert.deepEqual(usd.totals, { subtotal: 5029n, discountTotal: 500n, taxTotal: 680n, total: 5209n });
  // 0.1 + 0.2 style drift cannot happen: everything is whole minor units.
  const many = invoicing.computeInvoice(Array.from({ length: 10 }, () => ({ description: 'x', quantity: 1, unitPrice: '0.10' })), 'USD');
  assert.equal(many.totals.total, 100n);
  // Yen has no decimals; dinar has three.
  assert.equal(invoicing.computeInvoice([{ description: 'x', quantity: 3, unitPrice: '333', taxRate: 10 }], 'JPY').totals.total, 1099n); // 999 + 99.9 -> 100
  assert.throws(() => invoicing.computeInvoice([{ description: 'x', quantity: 1, unitPrice: '1.5' }], 'JPY'), /at most 0 decimals/);
  assert.equal(invoicing.computeInvoice([{ description: 'x', quantity: 1, unitPrice: '1.234', taxRate: 5 }], 'KWD').totals.total, 1296n); // 1.234 + 0.0617 -> 0.062
  // Bad input is refused, not guessed.
  for (const line of [{ description: 'x', quantity: 0, unitPrice: 1 }, { description: 'x', quantity: 1, unitPrice: -1 }, { description: 'x', quantity: 1, unitPrice: 1, taxRate: 101 },
    { description: 'x', quantity: 1, unitPrice: '1e3' }, { description: 'x', quantity: 1.0001, unitPrice: 1 }, { description: '', quantity: 1, unitPrice: 1 }, { description: 'x', quantity: 1, unitPrice: 'abc' }]) {
    assert.throws(() => invoicing.computeInvoice([line], 'USD'), invoicing.InvoiceError, JSON.stringify(line));
  }
  assert.throws(() => invoicing.computeInvoice([], 'USD'), /at least one line/);
});

test('the server computes the totals; totals sent by the browser are ignored', async () => {
  const res = await json(operations, 'POST', '/api/invoices', { ...draft(), subtotal: 1, taxTotal: 0, total: 1, lines: [{ description: 'Freight', quantity: 2, unitPrice: '100.00', taxRate: 12, total: 1 }] });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.invoice.status, 'draft');
  assert.equal(res.body.invoice.number, null, 'a draft has no number yet');
  assert.equal(res.body.invoice.subtotal, 200);
  assert.equal(res.body.invoice.taxTotal, 24);
  assert.equal(res.body.invoice.total, 224);
  assert.equal(res.body.invoice.lines[0].total, 224);
});

test('draft -> edit -> approve gives a unique number; approved invoices cannot be edited; history records everything', async () => {
  const created = (await json(operations, 'POST', '/api/invoices', draft())).body.invoice;
  const edited = await json(operations, 'PUT', `/api/invoices/${created.id}`, { lines: [{ description: 'Freight', quantity: 1, unitPrice: '1000.00', discountPercent: 5, taxRate: 12 }], version: created.version });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.body.invoice.total, 1064); // 1000 - 50 = 950, + 114
  // A stale version (someone else saved in between) is refused.
  assert.equal((await json(operations, 'PUT', `/api/invoices/${created.id}`, { notes: 'late', version: created.version })).status, 409);
  // An operator (no invoice rights) cannot approve or even see invoices.
  assert.equal((await json(operator, 'POST', `/api/invoices/${created.id}/approve`)).status, 403);
  assert.equal((await json(operator, 'GET', `/api/invoices/${created.id}`)).status, 403);
  const approved = await json(operations, 'POST', `/api/invoices/${created.id}/approve`);
  assert.equal(approved.status, 200, approved.text);
  assert.match(approved.body.invoice.number, /^INV-2026-\d{6}$/);
  assert.equal(approved.body.invoice.status, 'approved');
  // Approved: no direct edits, no second approval.
  assert.equal((await json(admin, 'PUT', `/api/invoices/${created.id}`, { notes: 'change' })).status, 409);
  assert.equal((await json(admin, 'PUT', `/api/invoices/${created.id}`, { lines: [{ description: 'x', quantity: 1, unitPrice: '1' }] })).status, 409);
  assert.equal((await json(admin, 'POST', `/api/invoices/${created.id}/approve`)).status, 409);
  const view = await json(operations, 'GET', `/api/invoices/${created.id}`);
  assert.deepEqual(view.body.events.map((e) => e.type), ['created', 'edited', 'approved']);
  assert.equal(view.body.events[2].actor, 'Ops');
  assert.equal(view.body.invoice.total, 1064);
});

test('numbers never repeat: in sequence per company, and not reused after a cancellation', async () => {
  const numbers = [];
  for (let i = 0; i < 4; i += 1) {
    const id = (await json(admin, 'POST', '/api/invoices', draft())).body.invoice.id;
    numbers.push((await json(admin, 'POST', `/api/invoices/${id}/approve`)).body.invoice.number);
    if (i === 1) assert.equal((await json(admin, 'POST', `/api/invoices/${id}/cancel`, { reason: 'Wrong customer' })).status, 200);
  }
  assert.equal(new Set(numbers).size, 4);
  const seq = numbers.map((n) => Number(n.slice(-6)));
  assert.deepEqual(seq, seq.map((_, i) => seq[0] + i), 'consecutive, the cancelled one keeps its number');
  // Approvals at the same moment still get different numbers.
  const ids = [];
  for (let i = 0; i < 6; i += 1) ids.push((await json(admin, 'POST', '/api/invoices', draft())).body.invoice.id);
  const parallel = await Promise.all(ids.map((id) => json(admin, 'POST', `/api/invoices/${id}/approve`)));
  const got = parallel.filter((r) => r.status === 200).map((r) => r.body.invoice.number);
  assert.equal(new Set(got).size, got.length);
  assert.ok(parallel.every((r) => [200, 409].includes(r.status)));
  // The database itself refuses a duplicate number in one company.
  const [first] = numbers;
  await assert.rejects(runAsSystem(() => database.sql.run('UPDATE invoices SET invoice_number = ? WHERE id = ?', [first, ids[0]])));
  // Another company starts its own sequence.
  const otherId = (await json(other, 'POST', '/api/invoices', draft())).body.invoice.id;
  assert.match((await json(other, 'POST', `/api/invoices/${otherId}/approve`)).body.invoice.number, /^INV-2026-000001$/);
});

test('cancel needs a reason; a writer cancels drafts, only an approver cancels an approved invoice; cancelled is final', async () => {
  // A person who may write invoices but not approve them (permission set on the role table for this test only).
  const { ROLE_PERMISSIONS } = require('../server');
  const id = (await json(operations, 'POST', '/api/invoices', draft())).body.invoice.id;
  assert.equal((await json(operations, 'POST', `/api/invoices/${id}/cancel`, {})).status, 400);
  await json(admin, 'POST', `/api/invoices/${id}/approve`);
  const saved = [...ROLE_PERMISSIONS.operations];
  ROLE_PERMISSIONS.operations.splice(ROLE_PERMISSIONS.operations.indexOf('invoices:approve'), 1);
  try {
    assert.equal((await json(operations, 'POST', `/api/invoices/${id}/cancel`, { reason: 'x' })).status, 403);
    const draftId = (await json(operations, 'POST', '/api/invoices', draft())).body.invoice.id;
    assert.equal((await json(operations, 'POST', `/api/invoices/${draftId}/cancel`, { reason: 'Not needed' })).status, 200, 'a draft can be cancelled by a writer');
    assert.equal((await json(operations, 'POST', `/api/invoices/${draftId}/approve`)).status, 403);
  } finally {
    ROLE_PERMISSIONS.operations.splice(0, ROLE_PERMISSIONS.operations.length, ...saved);
  }
  const res = await json(operations, 'POST', `/api/invoices/${id}/cancel`, { reason: 'Customer asked for a new one' });
  assert.equal(res.status, 200);
  assert.equal(res.body.invoice.status, 'cancelled');
  assert.equal(res.body.invoice.cancelReason, 'Customer asked for a new one');
  assert.equal((await json(admin, 'POST', `/api/invoices/${id}/cancel`, { reason: 'again' })).status, 409);
  assert.equal((await json(admin, 'POST', `/api/invoices/${id}/send`, { channel: 'manual' })).status, 409);
});

test('a draft from a load uses the customer price, the default tax rate and payment days from the settings', async () => {
  assert.equal((await json(operator, 'PUT', '/api/invoices/settings', { prefix: 'X' })).status, 403);
  const saved = await json(admin, 'PUT', '/api/invoices/settings', { prefix: 'VEY', sellerName: 'Orbisync Logistics LLC', sellerTaxId: '305000111', defaultTaxRate: 12, defaultDueDays: 10, bankDetails: 'IBAN UZ00 0000', taxLabel: 'VAT' });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await json(admin, 'PUT', '/api/invoices/settings', { prefix: 'bad prefix!' })).status, 400);
  const load = (await json(admin, 'POST', '/api/shipments', { customer: 'Samarkand Foods', origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer', customerRate: 2000, customerPhone: '+998 90 555 44 33' })).body.shipment;
  const res = await json(operations, 'POST', '/api/invoices', { fromShipment: load.id });
  assert.equal(res.status, 201, res.text);
  const inv = res.body.invoice;
  assert.equal(inv.customer.name, 'Samarkand Foods');
  assert.equal(inv.shipmentId, load.id);
  assert.equal(inv.subtotal, 2000);
  assert.equal(inv.taxTotal, 240);
  assert.equal(inv.total, 2240);
  const days = (Date.parse(inv.dueDate) - Date.parse(inv.issueDate)) / 86400000;
  assert.equal(days, 10);
  const approved = (await json(admin, 'POST', `/api/invoices/${inv.id}/approve`)).body.invoice;
  assert.match(approved.number, /^VEY-\d{4}-\d{6}$/);
  // Another company's load cannot be invoiced.
  assert.equal((await json(other, 'POST', '/api/invoices', { fromShipment: load.id })).status, 404);
});

test('PDF: a real PDF for people with invoice rights only; never for another company', async () => {
  const id = (await json(operations, 'POST', '/api/invoices', draft({ customer: { name: 'Тошкент Савдо ООО', phone: '+998 90 111 22 33' } }))).body.invoice.id;
  await json(admin, 'POST', `/api/invoices/${id}/approve`);
  const res = await call(operations, 'POST', `/api/invoices/${id}/pdf`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /attachment; filename="VEY-\d{4}-\d{6}\.pdf"/);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 2000);
  // The staff screen may show the PDF in its own page (same origin only); a plain download or any other page stays unframeable.
  const framed = await call(operations, 'GET', `/api/invoices/${id}/pdf?inline=1`);
  assert.equal(framed.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(framed.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(framed.headers.get('content-disposition'), /^inline/);
  const download = await call(operations, 'GET', `/api/invoices/${id}/pdf`);
  assert.notEqual(download.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.equal((await call(operator, 'POST', `/api/invoices/${id}/pdf`)).status, 403);
  assert.equal((await call(other, 'POST', `/api/invoices/${id}/pdf`)).status, 404);
  assert.equal((await call(null, 'POST', `/api/invoices/${id}/pdf`)).status, 401);
  const events = (await json(operations, 'GET', `/api/invoices/${id}`)).body.events.map((e) => e.type);
  assert.ok(events.includes('pdf_downloaded'));
});

test('send: manual, by SMS with a private link; a failed send is recorded and the status stays; the link expires with cancel', async () => {
  const id = (await json(operations, 'POST', '/api/invoices', draft())).body.invoice.id;
  assert.equal((await json(operations, 'POST', `/api/invoices/${id}/send`, { channel: 'sms' })).status, 409, 'a draft cannot be sent');
  await json(admin, 'POST', `/api/invoices/${id}/approve`);
  assert.equal((await json(operations, 'POST', `/api/invoices/${id}/send`, { channel: 'email' })).status, 400);

  // The provider refuses: the invoice stays "approved", the failure is in the history.
  messaging.setTransport(async () => new Response(JSON.stringify({ message: 'The To number is not valid' }), { status: 400, headers: { 'content-type': 'application/json' } }));
  const failed = await json(operations, 'POST', `/api/invoices/${id}/send`, { channel: 'sms' });
  assert.equal(failed.status, 502, failed.text);
  let view = await json(operations, 'GET', `/api/invoices/${id}`);
  assert.equal(view.body.invoice.status, 'approved');
  assert.ok(view.body.events.some((e) => e.type === 'send_failed' && e.details.error));

  // It goes through: only to the phone on the invoice, with a link that opens the PDF.
  const sent = [];
  messaging.setTransport(async (url, init) => { sent.push(new URLSearchParams(init.body)); return new Response(JSON.stringify({ sid: 'SM1' }), { status: 201, headers: { 'content-type': 'application/json' } }); });
  const ok = await json(operations, 'POST', `/api/invoices/${id}/send`, { channel: 'sms', to: '+10000000000' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.invoice.status, 'sent');
  assert.equal(sent[0].get('To'), '+998901234567', 'the phone on the invoice, not the one in the request');
  const link = sent[0].get('Body').match(/https:\/\/veyra\.test(\/i\/[a-f0-9]{48})/)[1];
  const pdf = await call(null, 'GET', link);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal((await call(null, 'GET', `${link.slice(0, -1)}${link.endsWith('0') ? '1' : '0'}`)).status, 404, 'a guessed link opens nothing');
  // Stored only as a hash.
  const row = await runAsSystem(() => database.sql.get('SELECT share_token_hash FROM invoices WHERE id = ?', [id]));
  assert.ok(!sent[0].get('Body').includes(row.share_token_hash));

  // Manual send is recorded too; cancelling kills the link.
  assert.equal((await json(operations, 'POST', `/api/invoices/${id}/send`, { channel: 'manual', note: 'Given on paper' })).status, 200);
  await json(admin, 'POST', `/api/invoices/${id}/cancel`, { reason: 'Duplicate' });
  assert.equal((await call(null, 'GET', link)).status, 404);
  view = await json(operations, 'GET', `/api/invoices/${id}`);
  assert.deepEqual(view.body.events.map((e) => e.type).filter((t) => t !== 'pdf_downloaded'), ['created', 'approved', 'send_failed', 'sent', 'sent', 'cancelled']);
});

test('list by status; another company sees none of it', async () => {
  const list = await json(operations, 'GET', '/api/invoices?status=draft');
  assert.equal(list.status, 200);
  assert.ok(list.body.invoices.every((i) => i.status === 'draft'));
  assert.equal((await json(operations, 'GET', '/api/invoices?status=weird')).status, 400);
  const mine = (await json(operations, 'GET', '/api/invoices')).body.invoices;
  const theirs = (await json(other, 'GET', '/api/invoices')).body.invoices;
  assert.ok(mine.length > 5);
  assert.ok(theirs.every((i) => !mine.some((m) => m.id === i.id)));
  for (const url of [`/api/invoices/${mine[0].id}`, `/api/invoices/${mine[0].id}/pdf`]) assert.equal((await call(other, 'GET', url)).status, 404, url);
});
