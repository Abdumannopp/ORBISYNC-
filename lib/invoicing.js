// Invoices: drafts made from a load or by hand, approved by an authorised person, then sent and tracked.
// Rules kept here (routes are in invoice-routes.js):
//   - every amount is computed here, on the server, in whole minor units (BigInt); totals sent by a browser are ignored;
//   - a line is rounded once: discount, then tax on the discounted amount (half away from zero); the invoice totals are
//     the sum of its lines, so the PDF, the list and the database always agree;
//   - only a draft can be edited (a conditional UPDATE on status and version, so two people cannot overwrite each other);
//   - the number is given at approval, from a per-company, per-year counter, and is never reused;
//   - an approved or sent invoice is never edited; it can only be cancelled with a reason (credit notes come later);
//   - every change is one row in invoice_events (who, what, when).
// This is a commercial invoice, not an official electronic tax invoice (e-faktura); that integration comes later.
// Every query names the company (tenant_id); on PostgreSQL row level security checks it again.
const crypto = require('node:crypto');
const database = require('../database');
const money = require('./money');

const { sql } = database;
const STATUSES = ['draft', 'approved', 'sent', 'cancelled'];
const MAX_LINES = 200;
const MAX_MINOR = 10n ** 15n; // per amount; keeps every total exact as a JavaScript number
const MAX_QUANTITY_MILLI = 10n ** 12n; // one billion units
const SHARE_DAYS = 30;

class InvoiceError extends Error {
  constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

/* ---------- input checks ---------- */
function text(value, field, { max = 200, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new InvoiceError(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw new InvoiceError(`${field} must be text.`);
  const clean = value.trim();
  if (!clean && required) throw new InvoiceError(`${field} is required.`);
  if (clean.length > max) throw new InvoiceError(`${field} can be at most ${max} characters.`);
  return clean || null;
}
function id(value, field) {
  const number = Number(typeof value === 'string' ? value.trim().replace(/^(SHP|INV)-/i, '') : value);
  if (!Number.isInteger(number) || number <= 0) throw new InvoiceError(`${field} is not valid.`);
  return number;
}
function date(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw new InvoiceError(`${field} must be a date like 2026-12-31.`);
  return value;
}
// A decimal given as a number or text, with at most `digits` decimals, scaled to an integer (BigInt).
function scaled(value, field, digits, { min = 0n, max } = {}) {
  if (value === undefined || value === null || value === '') throw new InvoiceError(`${field} is required.`);
  if (typeof value !== 'number' && typeof value !== 'string') throw new InvoiceError(`${field} must be a number.`);
  const textValue = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value.trim();
  const match = /^(-?)(\d{1,16})(?:\.(\d+))?$/.exec(textValue.includes('e') || textValue.includes('E') ? '' : textValue);
  if (!match) throw new InvoiceError(`${field} must be a number.`);
  const fraction = match[3] || '';
  if (fraction.length > digits) throw new InvoiceError(`${field} can have at most ${digits} decimals.`);
  let result = BigInt(match[2] + fraction.padEnd(digits, '0'));
  if (match[1]) result = -result;
  if (result < min || (max !== undefined && result > max)) throw new InvoiceError(`${field} is out of range.`);
  return result;
}
const percentBp = (value, field) => (value === undefined || value === null || value === '' ? 0n : scaled(value, field, 2, { max: 10000n }));

/* ---------- amounts ---------- */
// a * b / d, rounded half away from zero (all BigInt, non-negative here).
function mulDivRound(a, b, d) {
  const product = a * b;
  const quotient = product / d;
  return (product % d) * 2n >= d ? quotient + 1n : quotient;
}

// One line, from what a person typed, to exact minor units.
function computeLine(input, currency) {
  const digits = money.minorDigits(currency);
  const quantityMilli = scaled(input.quantity, 'Quantity', 3, { min: 1n, max: MAX_QUANTITY_MILLI });
  const unitPrice = scaled(input.unitPrice, 'Unit price', digits, { max: MAX_MINOR });
  const discountBp = percentBp(input.discountPercent, 'Discount %');
  const taxRateBp = percentBp(input.taxRate, 'Tax rate %');
  const gross = mulDivRound(quantityMilli, unitPrice, 1000n);
  const discount = mulDivRound(gross, discountBp, 10000n);
  const net = gross - discount;
  const tax = mulDivRound(net, taxRateBp, 10000n);
  const total = net + tax;
  if (total > MAX_MINOR) throw new InvoiceError('A line total is too large.');
  return {
    description: text(input.description, 'Description', { max: 500, required: true }),
    quantityMilli, unitPrice, discountBp, taxRateBp, gross, discount, net, tax, total
  };
}

function computeInvoice(lines, currency) {
  if (!Array.isArray(lines) || !lines.length) throw new InvoiceError('Add at least one line.');
  if (lines.length > MAX_LINES) throw new InvoiceError(`An invoice can have at most ${MAX_LINES} lines.`);
  const computed = lines.map((line, index) => {
    if (!line || typeof line !== 'object') throw new InvoiceError(`Line ${index + 1} is not valid.`);
    try { return computeLine(line, currency); } catch (error) { throw new InvoiceError(`Line ${index + 1}: ${error.message}`); }
  });
  const sum = (key) => computed.reduce((acc, line) => acc + line[key], 0n);
  const totals = { subtotal: sum('gross'), discountTotal: sum('discount'), taxTotal: sum('tax'), total: sum('total') };
  if (totals.total > MAX_MINOR) throw new InvoiceError('The invoice total is too large.');
  return { lines: computed, totals };
}

/* ---------- reading ---------- */
const amount = (minor, currency) => money.fromMinor(BigInt(minor), currency);
const bpText = (bp) => Number(bp) / 100;

function mapInvoice(row) {
  if (!row) return null;
  const c = row.currency;
  return {
    id: row.id,
    number: row.invoice_number || null,
    status: row.status,
    shipmentId: row.shipment_id ? `SHP-${row.shipment_id}` : null,
    customer: { name: row.customer_name, address: row.customer_address, taxId: row.customer_tax_id, phone: row.customer_phone },
    currency: c,
    subtotal: amount(row.subtotal, c),
    discountTotal: amount(row.discount_total, c),
    taxTotal: amount(row.tax_total, c),
    total: amount(row.total, c),
    issueDate: row.issued_at, dueDate: row.due_at, notes: row.notes, cancelReason: row.cancel_reason,
    version: Number(row.version),
    approvedAt: row.approved_at, sentAt: row.sent_at, cancelledAt: row.cancelled_at, createdAt: row.created_at, updatedAt: row.updated_at,
    shareActive: Boolean(row.share_token_hash) && (!row.share_expires_at || row.share_expires_at > new Date().toISOString())
  };
}
function mapLine(row, currency) {
  return {
    position: Number(row.position), description: row.description,
    quantity: Number(row.quantity_milli) / 1000, unitPrice: amount(row.unit_price, currency),
    discountPercent: bpText(row.discount_bp), taxRate: bpText(row.tax_rate_bp),
    discount: amount(row.line_discount, currency), net: amount(row.line_net, currency), tax: amount(row.line_tax, currency), total: amount(row.line_total, currency)
  };
}

async function getInvoice(tenantId, invoiceId, reader = sql) {
  const row = await reader.get('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
  if (!row) return null;
  const lines = await reader.all('SELECT * FROM invoice_lines WHERE invoice_id = ? AND tenant_id = ? ORDER BY position', [invoiceId, tenantId]);
  return { ...mapInvoice(row), lines: lines.map((line) => mapLine(line, row.currency)) };
}

async function listInvoices(tenantId, { status = null, limit = 200 } = {}) {
  if (status !== null && !STATUSES.includes(status)) throw new InvoiceError(`Status must be one of ${STATUSES.join(', ')}.`);
  const rows = await sql.all(
    `SELECT * FROM invoices WHERE tenant_id = ?${status ? ' AND status = ?' : ''} ORDER BY id DESC LIMIT ?`,
    status ? [tenantId, status, limit] : [tenantId, limit]
  );
  return rows.map(mapInvoice);
}

async function listEvents(tenantId, invoiceId) {
  const rows = await sql.all(
    `SELECT e.id, e.event_type AS type, e.details, e.created_at AS at, u.name AS actor
     FROM invoice_events e LEFT JOIN users u ON u.id = e.actor_id
     WHERE e.invoice_id = ? AND e.tenant_id = ? ORDER BY e.id`, [invoiceId, tenantId]);
  return rows.map((row) => ({ ...row, details: row.details ? JSON.parse(row.details) : null }));
}

/* ---------- settings (the template) ---------- */
const SETTINGS_DEFAULTS = { prefix: 'INV', sellerName: null, sellerAddress: null, sellerTaxId: null, bankDetails: null, defaultTaxRate: 0, taxLabel: 'Tax', defaultDueDays: 14, footer: null };

async function getSettings(tenantId, reader = sql) {
  const row = await reader.get('SELECT * FROM invoice_settings WHERE tenant_id = ?', [tenantId]);
  if (!row) return { ...SETTINGS_DEFAULTS };
  return {
    prefix: row.prefix, sellerName: row.seller_name, sellerAddress: row.seller_address, sellerTaxId: row.seller_tax_id,
    bankDetails: row.bank_details, defaultTaxRate: bpText(row.default_tax_rate_bp), taxLabel: row.tax_label,
    defaultDueDays: Number(row.default_due_days), footer: row.footer
  };
}

async function saveSettings(tenantId, input = {}) {
  const current = await getSettings(tenantId);
  const pick = (key) => (input[key] === undefined ? current[key] : input[key]);
  const prefix = text(pick('prefix'), 'Number prefix', { max: 12, required: true }).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(prefix)) throw new InvoiceError('Number prefix may use letters, digits and - only.');
  const dueDays = Number(pick('defaultDueDays'));
  if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) throw new InvoiceError('Payment days must be a whole number from 0 to 365.');
  const values = [
    prefix,
    text(pick('sellerName'), 'Company name', { max: 200 }),
    text(pick('sellerAddress'), 'Company address', { max: 500 }),
    text(pick('sellerTaxId'), 'Tax ID', { max: 60 }),
    text(pick('bankDetails'), 'Bank details', { max: 1000 }),
    Number(percentBp(pick('defaultTaxRate'), 'Default tax rate %')),
    text(pick('taxLabel'), 'Tax label', { max: 30, required: true }),
    dueDays,
    text(pick('footer'), 'Footer', { max: 1000 })
  ];
  await sql.run(
    `INSERT INTO invoice_settings (tenant_id, prefix, seller_name, seller_address, seller_tax_id, bank_details, default_tax_rate_bp, tax_label, default_due_days, footer, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (tenant_id) DO UPDATE SET prefix = excluded.prefix, seller_name = excluded.seller_name, seller_address = excluded.seller_address,
       seller_tax_id = excluded.seller_tax_id, bank_details = excluded.bank_details, default_tax_rate_bp = excluded.default_tax_rate_bp,
       tax_label = excluded.tax_label, default_due_days = excluded.default_due_days, footer = excluded.footer, updated_at = CURRENT_TIMESTAMP`,
    [tenantId, ...values]
  );
  return getSettings(tenantId);
}

/* ---------- writing ---------- */
async function event(tx, tenantId, invoiceId, actorId, type, details = null) {
  await tx.run('INSERT INTO invoice_events (tenant_id, invoice_id, actor_id, event_type, details) VALUES (?, ?, ?, ?, ?)',
    [tenantId, invoiceId, actorId || null, type, details ? JSON.stringify(details) : null]);
}

function readHeader(input, { currencyDefault }) {
  const customer = input.customer && typeof input.customer === 'object' ? input.customer : {};
  return {
    customerName: text(customer.name, 'Customer name', { max: 200, required: true }),
    customerAddress: text(customer.address, 'Customer address', { max: 500 }),
    customerTaxId: text(customer.taxId, 'Customer tax ID', { max: 60 }),
    customerPhone: text(customer.phone, 'Customer phone', { max: 40 }),
    currency: (() => { try { return money.normalizeCurrency(input.currency ?? currencyDefault); } catch (error) { throw new InvoiceError(error.message); } })(),
    issueDate: date(input.issueDate, 'Issue date'),
    dueDate: date(input.dueDate, 'Due date'),
    notes: text(input.notes, 'Notes', { max: 2000 })
  };
}

async function writeLines(tx, tenantId, invoiceId, lines) {
  await tx.run('DELETE FROM invoice_lines WHERE invoice_id = ? AND tenant_id = ?', [invoiceId, tenantId]);
  let position = 1;
  for (const line of lines) {
    await tx.run(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, position, description, quantity_milli, unit_price, discount_bp, tax_rate_bp, line_discount, line_net, line_tax, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenantId, invoiceId, position, line.description, Number(line.quantityMilli), Number(line.unitPrice), Number(line.discountBp), Number(line.taxRateBp),
        Number(line.discount), Number(line.net), Number(line.tax), Number(line.total)]
    );
    position += 1;
  }
}

async function createDraft(tenantId, actorId, input = {}, { currencyDefault = 'USD' } = {}) {
  const header = readHeader(input, { currencyDefault });
  const { lines, totals } = computeInvoice(input.lines, header.currency);
  if (header.issueDate && header.dueDate && header.dueDate < header.issueDate) throw new InvoiceError('The due date cannot be before the issue date.');
  let shipmentId = null;
  if (input.shipmentId !== undefined && input.shipmentId !== null && input.shipmentId !== '') {
    shipmentId = id(input.shipmentId, 'Load');
    const load = await sql.get('SELECT id FROM shipments WHERE id = ? AND tenant_id = ?', [shipmentId, tenantId]);
    if (!load) throw new InvoiceError('Load not found.', 404);
  }
  const invoiceId = await database.withTransaction(async (tx) => {
    const result = await tx.run(
      `INSERT INTO invoices (tenant_id, status, shipment_id, customer_name, customer_address, customer_tax_id, customer_phone, currency,
         subtotal, discount_total, tax_total, total, issued_at, due_at, notes, created_by)
       VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenantId, shipmentId, header.customerName, header.customerAddress, header.customerTaxId, header.customerPhone, header.currency,
        Number(totals.subtotal), Number(totals.discountTotal), Number(totals.taxTotal), Number(totals.total), header.issueDate, header.dueDate, header.notes, actorId]
    );
    await writeLines(tx, tenantId, result.id, lines);
    await event(tx, tenantId, result.id, actorId, 'created', { total: amount(totals.total, header.currency), currency: header.currency, shipmentId: shipmentId ? `SHP-${shipmentId}` : null });
    return result.id;
  });
  return getInvoice(tenantId, invoiceId);
}

// A draft filled from a load: one line with the customer price, the company's default tax rate and payment days.
async function draftFromShipment(tenantId, actorId, shipmentRef, { today }) {
  const shipmentId = id(shipmentRef, 'Load');
  const load = await sql.get('SELECT id, customer, customer_phone, origin, destination, customer_rate, currency, reference FROM shipments WHERE id = ? AND tenant_id = ?', [shipmentId, tenantId]);
  if (!load) throw new InvoiceError('Load not found.', 404);
  if (load.customer_rate === null || load.customer_rate === undefined) throw new InvoiceError('Enter the customer price on the load first.', 409);
  const settings = await getSettings(tenantId);
  const due = new Date(`${today}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + settings.defaultDueDays);
  return createDraft(tenantId, actorId, {
    shipmentId,
    customer: { name: load.customer, phone: load.customer_phone || null },
    currency: load.currency,
    issueDate: today,
    dueDate: due.toISOString().slice(0, 10),
    lines: [{
      description: `Freight SHP-${load.id}: ${load.origin} → ${load.destination}${load.reference ? ` (ref. ${load.reference})` : ''}`,
      quantity: 1,
      unitPrice: money.fromMinor(money.toMinor(load.customer_rate, load.currency), load.currency).toFixed(money.minorDigits(load.currency)),
      taxRate: settings.defaultTaxRate
    }]
  }, { currencyDefault: load.currency });
}

async function updateDraft(tenantId, actorId, invoiceId, input = {}) {
  const current = await sql.get('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
  if (!current) throw new InvoiceError('Invoice not found.', 404);
  if (current.status !== 'draft') throw new InvoiceError('Only a draft can be changed. An approved invoice can only be cancelled.', 409);
  const version = input.version === undefined ? Number(current.version) : Number(input.version);
  if (!Number.isInteger(version)) throw new InvoiceError('version must be a whole number.');
  const header = readHeader({
    customer: input.customer ?? { name: current.customer_name, address: current.customer_address, taxId: current.customer_tax_id, phone: current.customer_phone },
    currency: input.currency ?? current.currency,
    issueDate: input.issueDate === undefined ? current.issued_at : input.issueDate,
    dueDate: input.dueDate === undefined ? current.due_at : input.dueDate,
    notes: input.notes === undefined ? current.notes : input.notes
  }, { currencyDefault: current.currency });
  if (header.issueDate && header.dueDate && header.dueDate < header.issueDate) throw new InvoiceError('The due date cannot be before the issue date.');
  const existingLines = (await getInvoice(tenantId, invoiceId)).lines;
  const linesInput = input.lines ?? existingLines.map((line) => ({ description: line.description, quantity: line.quantity, unitPrice: String(line.unitPrice), discountPercent: line.discountPercent, taxRate: line.taxRate }));
  const { lines, totals } = computeInvoice(linesInput, header.currency);
  await database.withTransaction(async (tx) => {
    const result = await tx.run(
      `UPDATE invoices SET customer_name = ?, customer_address = ?, customer_tax_id = ?, customer_phone = ?, currency = ?, subtotal = ?, discount_total = ?,
         tax_total = ?, total = ?, issued_at = ?, due_at = ?, notes = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND tenant_id = ? AND status = 'draft' AND version = ?`,
      [header.customerName, header.customerAddress, header.customerTaxId, header.customerPhone, header.currency, Number(totals.subtotal), Number(totals.discountTotal),
        Number(totals.taxTotal), Number(totals.total), header.issueDate, header.dueDate, header.notes, invoiceId, tenantId, version]
    );
    if (result.changes !== 1) throw new InvoiceError('This invoice was changed or approved by someone else. Reload it and try again.', 409);
    await writeLines(tx, tenantId, invoiceId, lines);
    await event(tx, tenantId, invoiceId, actorId, 'edited', { total: amount(totals.total, header.currency), currency: header.currency, lines: lines.length });
  });
  return getInvoice(tenantId, invoiceId);
}

// Approval gives the number. The counter row is changed in the same transaction, and the unique index on
// (tenant_id, invoice_number) refuses a duplicate even if two approvals race.
async function approve(tenantId, actorId, invoiceId, { today, version } = {}) {
  const current = await sql.get('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
  if (!current) throw new InvoiceError('Invoice not found.', 404);
  if (current.status !== 'draft') throw new InvoiceError('Only a draft can be approved.', 409);
  if (Number(current.total) <= 0) throw new InvoiceError('An invoice with a total of zero cannot be approved.', 409);
  const settings = await getSettings(tenantId);
  const issueDate = current.issued_at || today;
  const year = Number(issueDate.slice(0, 4));
  const expected = version === undefined ? Number(current.version) : Number(version);
  try { await database.withTransaction(async (tx) => {
    const counter = await tx.get(
      `INSERT INTO invoice_counters (tenant_id, year, last_value) VALUES (?, ?, 1)
       ON CONFLICT (tenant_id, year) DO UPDATE SET last_value = invoice_counters.last_value + 1 RETURNING last_value`,
      [tenantId, year]
    );
    const number = `${settings.prefix}-${year}-${String(counter.last_value).padStart(6, '0')}`;
    const result = await tx.run(
      `UPDATE invoices SET status = 'approved', invoice_number = ?, issued_at = ?, approved_by = ?, approved_at = CURRENT_TIMESTAMP,
         version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND tenant_id = ? AND status = 'draft' AND version = ?`,
      [number, issueDate, actorId, invoiceId, tenantId, expected]
    );
    if (result.changes !== 1) throw new InvoiceError('This invoice was changed or approved by someone else. Reload it and try again.', 409);
    await event(tx, tenantId, invoiceId, actorId, 'approved', { number, total: amount(current.total, current.currency), currency: current.currency });
  }); } catch (error) {
    if (/unique|duplicate/i.test(error.message)) throw new InvoiceError('That invoice number is already used. Try again.', 409);
    throw error;
  }
  return getInvoice(tenantId, invoiceId);
}

async function cancel(tenantId, actorId, invoiceId, reasonInput) {
  const reason = text(reasonInput, 'Reason', { max: 500, required: true });
  const current = await sql.get('SELECT status FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
  if (!current) throw new InvoiceError('Invoice not found.', 404);
  if (current.status === 'cancelled') throw new InvoiceError('This invoice is already cancelled.', 409);
  await database.withTransaction(async (tx) => {
    const result = await tx.run(
      `UPDATE invoices SET status = 'cancelled', cancel_reason = ?, cancelled_at = CURRENT_TIMESTAMP, share_token_hash = NULL, share_expires_at = NULL,
         version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND tenant_id = ? AND status = ?`,
      [reason, invoiceId, tenantId, current.status]
    );
    if (result.changes !== 1) throw new InvoiceError('This invoice was changed by someone else. Reload it and try again.', 409);
    await event(tx, tenantId, invoiceId, actorId, 'cancelled', { reason, from: current.status });
  });
  return getInvoice(tenantId, invoiceId);
}

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// A private link to the PDF for the customer: only its hash is stored; a new link replaces the old one.
async function createShareLink(tenantId, invoiceId) {
  const token = crypto.randomBytes(24).toString('hex');
  const expires = new Date(Date.now() + SHARE_DAYS * 86400000).toISOString();
  const result = await sql.run(
    "UPDATE invoices SET share_token_hash = ?, share_expires_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('approved', 'sent')",
    [hashToken(token), expires, invoiceId, tenantId]
  );
  if (result.changes !== 1) throw new InvoiceError('Only an approved invoice can be shared.', 409);
  return { token, expiresAt: expires };
}

// Records a send: delivered (status becomes "sent") or failed (status stays; the error is kept in the history).
async function recordSend(tenantId, actorId, invoiceId, { channel, to = null, ok, error = null, providerMessageId = null }) {
  await database.withTransaction(async (tx) => {
    if (ok) {
      const result = await tx.run(
        "UPDATE invoices SET status = 'sent', sent_at = COALESCE(sent_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND tenant_id = ? AND status IN ('approved', 'sent')",
        [invoiceId, tenantId]
      );
      if (result.changes !== 1) throw new InvoiceError('Only an approved invoice can be sent.', 409);
    }
    await event(tx, tenantId, invoiceId, actorId, ok ? 'sent' : 'send_failed', { channel, to, error, providerMessageId });
  });
}

async function recordPdf(tenantId, actorId, invoiceId, via = 'staff') {
  await event(sql, tenantId, invoiceId, actorId, 'pdf_downloaded', { via });
}

// For the public link: finds the invoice by its token (the caller runs this as the server, not as a company).
async function findByShareToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const row = await sql.get(
    "SELECT id, tenant_id FROM invoices WHERE share_token_hash = ? AND status IN ('approved', 'sent') AND share_expires_at > ?",
    [hashToken(token), new Date().toISOString()]
  );
  return row ? { invoiceId: row.id, tenantId: row.tenant_id } : null;
}

module.exports = {
  InvoiceError, STATUSES, computeLine, computeInvoice, id, getInvoice, listInvoices, listEvents, getSettings, saveSettings,
  createDraft, draftFromShipment, updateDraft, approve, cancel, createShareLink, recordSend, recordPdf, findByShareToken
};
