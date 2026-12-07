// Reports v2: money, operations and warehouse reports computed from the company's own records (read only).
// The old /api/analytics stays as it is. Every number below is traced to a stated formula (see FORMULAS) and every money
// report says how many loads it could and could not count (coverage), so a gap in the data is never hidden.
// Amounts are in the company's currency only; loads in other currencies are listed, never converted (no invented rates).
const database = require('../database');
const money = require('./money');
const inventory = require('./inventory');

const { sql } = database;

class ReportError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const NAMES = ['overview', 'customers', 'carriers', 'lanes', 'receivables', 'operations', 'warehouse'];
const MONEY_REPORTS = new Set(['overview', 'customers', 'carriers', 'lanes', 'receivables']);
const MAX_LOADS = 20000;
const DAY_MS = 24 * 3600 * 1000;

const FORMULAS = {
  revenue: 'Revenue = sum of the customer price of loads Delivered in the period (cancelled loads are never counted).',
  cost: 'Carrier cost = sum of the carrier price: the load rate, or for a multi-leg load the sum of its delivered legs.',
  margin: 'Gross margin = customer price minus carrier cost, only for loads where both are known. Other costs (salaries, fuel you pay yourself, rent, tax) are not in the database, so this is the gross margin, not profit.',
  marginPct: 'Margin % = gross margin divided by the customer price of the same loads.',
  coverage: 'Coverage = loads counted in the margin divided by loads delivered in the period. Loads without a customer price or a carrier cost are left out and shown.',
  onTime: 'On time = delivered on or before the promised delivery date on the load. Loads without a readable promised date are not measured.',
  receivable: 'Receivable = customer price of Delivered loads not yet marked paid by the customer; age counts from the delivery day.',
  payable: 'Payable = carrier price of Delivered loads not yet marked paid to the carrier.',
  warehouse: 'Available = on hand minus reserved. Low stock = available at or below the product level.'
};
const NOTE_UNCHECKED = 'These formulas are not yet confirmed by an accountant. Have them checked before the numbers are used in a decision or shown to others.';

/* ---------- input ---------- */
const isDay = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

function readPeriod(query = {}) {
  const to = query.to === undefined || query.to === '' ? today() : query.to;
  const from = query.from === undefined || query.from === '' ? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS).toISOString().slice(0, 10) : query.from;
  if (!isDay(from) || !isDay(to)) throw new ReportError('Dates must look like 2026-12-31.');
  if (from > to) throw new ReportError('The start date is after the end date.');
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS > 731) throw new ReportError('A report covers at most two years.');
  return { from, to, toExclusive: dayAfter(to) };
}

/* ---------- loads ---------- */
async function currencyOf(tenantId) {
  return money.normalizeCurrency((await sql.get('SELECT currency FROM tenants WHERE id = ?', [tenantId]))?.currency, 'USD');
}

// Delivered loads with the facts every money report needs. deliveredAt = the last time the load was set to Delivered.
async function deliveredLoads(tenantId, { fromAt = null, toAt = null } = {}) {
  const params = [tenantId];
  let range = '';
  if (fromAt) { range += ' AND t."deliveredAt" >= ?'; params.push(fromAt); }
  if (toAt) { range += ' AND t."deliveredAt" < ?'; params.push(toAt); }
  const rows = await sql.all(`SELECT * FROM (
      SELECT s.id, s.customer, s.origin, s.destination, s.delivery, s.leg_mode AS "legMode", s.rate, s.customer_rate AS "customerRate",
        COALESCE(s.currency, 'USD') AS currency, c.name AS "carrierName", s.carrier_id AS "carrierId",
        s.customer_paid_at AS "customerPaidAt", s.carrier_paid_at AS "carrierPaidAt",
        (SELECT MAX(e.created_at) FROM shipment_events e WHERE e.shipment_id = s.id AND e.to_status = 'Delivered') AS "deliveredAt",
        (SELECT SUM(l.price) FROM shipment_legs l WHERE l.shipment_id = s.id AND l.tenant_id = s.tenant_id AND l.status = 'Delivered') AS "legsPrice",
        (SELECT COUNT(*) FROM shipment_legs l WHERE l.shipment_id = s.id AND l.tenant_id = s.tenant_id AND l.status = 'Delivered' AND l.price IS NULL) AS "legsUnpriced",
        (SELECT COUNT(*) FROM shipment_legs l WHERE l.shipment_id = s.id AND l.tenant_id = s.tenant_id AND l.status = 'Delivered' AND l.currency IS NOT NULL AND l.currency <> COALESCE(s.currency, 'USD')) AS "legsOtherCurrency",
        (SELECT COUNT(*) FROM shipment_legs l WHERE l.shipment_id = s.id AND l.tenant_id = s.tenant_id AND l.status = 'Delivered') AS "legsDelivered"
      FROM shipments s LEFT JOIN carriers c ON c.id = s.carrier_id AND c.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND s.status = 'Delivered') t
    WHERE t."deliveredAt" IS NOT NULL${range} ORDER BY t."deliveredAt" DESC LIMIT ${MAX_LOADS + 1}`, params);
  const truncated = rows.length > MAX_LOADS;
  return { rows: rows.slice(0, MAX_LOADS).map(shape), truncated };
}

function shape(row) {
  const revenue = row.customerRate === null || row.customerRate === undefined ? null : Number(row.customerRate);
  let cost = null;
  if (row.legMode === 'multi') {
    if (Number(row.legsDelivered) > 0 && Number(row.legsUnpriced) === 0 && Number(row.legsOtherCurrency) === 0 && row.legsPrice !== null) cost = Number(row.legsPrice);
  } else if (row.rate !== null && row.rate !== undefined) cost = Number(row.rate);
  const deliveredDay = (row.deliveredAt instanceof Date ? row.deliveredAt.toISOString() : String(row.deliveredAt)).slice(0, 10);
  const promised = /^\d{4}-\d{2}-\d{2}/.test(String(row.delivery || '')) ? String(row.delivery).slice(0, 10) : null;
  return {
    id: row.id, customer: row.customer, origin: row.origin, destination: row.destination, currency: row.currency,
    carrierId: row.carrierId, carrierName: row.carrierName || null, revenue, cost,
    customerPaid: Boolean(row.customerPaidAt), carrierPaid: row.legMode === 'multi' ? null : Boolean(row.carrierPaidAt),
    deliveredAt: row.deliveredAt, deliveredDay, onTime: promised ? deliveredDay <= promised : null
  };
}

// Sums for a set of loads in one currency. See FORMULAS for what each number means.
function aggregate(loads, currency) {
  const add = (values) => money.addMoney(currency, ...values);
  const priced = loads.filter((l) => l.revenue !== null);
  const costed = loads.filter((l) => l.cost !== null);
  const covered = loads.filter((l) => l.revenue !== null && l.cost !== null);
  const coveredRevenue = add(covered.map((l) => l.revenue));
  const margin = add(covered.map((l) => money.roundMoney(l.revenue - l.cost, currency)));
  const measured = loads.filter((l) => l.onTime !== null);
  return {
    loads: loads.length,
    revenue: add(priced.map((l) => l.revenue)),
    cost: add(costed.map((l) => l.cost)),
    margin,
    marginPct: coveredRevenue > 0 ? margin / coveredRevenue : null,
    coveredLoads: covered.length,
    coverage: loads.length ? covered.length / loads.length : null,
    withoutPrice: loads.length - priced.length,
    withoutCost: loads.length - costed.length,
    onTimeLoads: measured.filter((l) => l.onTime).length,
    measuredLoads: measured.length,
    onTimeRate: measured.length ? measured.filter((l) => l.onTime).length / measured.length : null
  };
}

const pct = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 10);
const sortBy = (rows, key, direction = -1) => rows.sort((a, b) => ((b[key] ?? -Infinity) - (a[key] ?? -Infinity)) * (direction === -1 ? 1 : -1) || String(a.label || a.customer || '').localeCompare(String(b.label || b.customer || '')));

function groupLoads(loads, keyOf) {
  const map = new Map();
  for (const load of loads) { const key = keyOf(load); if (!map.has(key)) map.set(key, []); map.get(key).push(load); }
  return map;
}

/* ---------- the reports ---------- */
const MONEY_COLUMNS = [
  { key: 'revenue', label: 'Revenue', type: 'money' }, { key: 'cost', label: 'Carrier cost', type: 'money' },
  { key: 'margin', label: 'Gross margin', type: 'money' }, { key: 'marginPct', label: 'Margin %', type: 'percent' },
  { key: 'coverage', label: 'Coverage %', type: 'percent' }
];
const moneyCells = (a) => ({ revenue: a.revenue, cost: a.cost, margin: a.margin, marginPct: pct(a.marginPct), coverage: pct(a.coverage) });

async function build(name, tenantId, query = {}) {
  if (!NAMES.includes(name)) throw new ReportError('Unknown report.', 404);
  const period = readPeriod(query);
  const currency = await currencyOf(tenantId);
  const base = { name, period: { from: period.from, to: period.to }, currency, formulas: [], notes: [NOTE_UNCHECKED] };

  if (name === 'warehouse') return { ...base, ...(await warehouse(tenantId, period)) };

  const fetched = await deliveredLoads(tenantId, name === 'receivables' ? {} : { fromAt: period.from, toAt: period.toExclusive });
  const all = fetched.rows;
  const own = all.filter((l) => l.currency === currency);
  const foreign = [...groupLoads(all.filter((l) => l.currency !== currency), (l) => l.currency)].map(([code, list]) => ({ currency: code, loads: list.length }));
  const common = { foreignCurrencies: foreign };
  if (foreign.length) base.notes.push(`Loads in other currencies (${foreign.map((f) => `${f.currency}: ${f.loads}`).join(', ')}) are not in these totals: no exchange rate is invented.`);
  if (fetched.truncated) base.notes.push(`Only the newest ${MAX_LOADS} loads are counted.`);

  if (name === 'overview') {
    const a = aggregate(own, currency);
    const unpaid = (await receivableRows(own, currency)).reduce((sum, row) => money.addMoney(currency, sum, row.amount), 0);
    const payable = money.addMoney(currency, ...own.filter((l) => l.cost !== null && l.carrierPaid === false).map((l) => l.cost));
    return { ...base, ...common, formulas: [FORMULAS.revenue, FORMULAS.cost, FORMULAS.margin, FORMULAS.marginPct, FORMULAS.coverage, FORMULAS.onTime],
      totals: { loadsDelivered: a.loads, ...moneyCells(a), onTimeRate: pct(a.onTimeRate), loadsWithoutPrice: a.withoutPrice, loadsWithoutCost: a.withoutCost, loadsCounted: a.coveredLoads, receivableOpen: unpaid, payableOpen: payable },
      columns: [{ key: 'period', label: 'Month', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, ...MONEY_COLUMNS],
      rows: [...groupLoads(own, (l) => l.deliveredDay.slice(0, 7))].sort(([x], [y]) => (x < y ? -1 : 1)).map(([month, list]) => ({ period: month, loads: list.length, ...moneyCells(aggregate(list, currency)) })) };
  }

  if (name === 'customers') {
    const rows = [...groupLoads(own, (l) => l.customer)].map(([customer, list]) => { const a = aggregate(list, currency); return { customer, loads: a.loads, ...moneyCells(a), _sort: a.revenue }; });
    sortBy(rows, '_sort');
    return { ...base, ...common, formulas: [FORMULAS.revenue, FORMULAS.cost, FORMULAS.margin, FORMULAS.coverage],
      columns: [{ key: 'customer', label: 'Customer', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, ...MONEY_COLUMNS],
      rows: rows.map(({ _sort, ...row }) => row), totals: totalsOf(own, currency) };
  }

  if (name === 'carriers') {
    const rows = [...groupLoads(own, (l) => l.carrierName || '(several carriers or none)')].map(([carrier, list]) => {
      const a = aggregate(list, currency);
      const unpaid = money.addMoney(currency, ...list.filter((l) => l.cost !== null && l.carrierPaid === false).map((l) => l.cost));
      return { carrier, loads: a.loads, cost: a.cost, avgCost: a.loads && list.some((l) => l.cost !== null) ? money.roundMoney(a.cost / list.filter((l) => l.cost !== null).length, currency) : null, onTimeRate: pct(a.onTimeRate), measuredLoads: a.measuredLoads, unpaid, _sort: a.cost };
    });
    sortBy(rows, '_sort');
    return { ...base, ...common, formulas: [FORMULAS.cost, FORMULAS.onTime, FORMULAS.payable],
      columns: [{ key: 'carrier', label: 'Carrier', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, { key: 'cost', label: 'Carrier cost', type: 'money' }, { key: 'avgCost', label: 'Average per load', type: 'money' },
        { key: 'onTimeRate', label: 'On time %', type: 'percent' }, { key: 'measuredLoads', label: 'Loads measured', type: 'number' }, { key: 'unpaid', label: 'Not yet paid to carrier', type: 'money' }],
      rows: rows.map(({ _sort, ...row }) => row), totals: totalsOf(own, currency) };
  }

  if (name === 'lanes') {
    const rows = [...groupLoads(own, (l) => `${l.origin} → ${l.destination}`)].map(([lane, list]) => { const a = aggregate(list, currency); return { lane, loads: a.loads, ...moneyCells(a), _sort: a.loads }; });
    sortBy(rows, '_sort');
    return { ...base, ...common, formulas: [FORMULAS.revenue, FORMULAS.cost, FORMULAS.margin, FORMULAS.coverage],
      columns: [{ key: 'lane', label: 'Route', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, ...MONEY_COLUMNS],
      rows: rows.slice(0, 200).map(({ _sort, ...row }) => row), totals: totalsOf(own, currency) };
  }

  if (name === 'receivables') {
    const open = await receivableRows(own, currency);
    const buckets = [['0-30 days', 0, 30], ['31-60 days', 31, 60], ['61-90 days', 61, 90], ['over 90 days', 91, Infinity]];
    const rows = buckets.map(([label, lo, hi]) => { const list = open.filter((r) => r.age >= lo && r.age <= hi); return { bucket: label, loads: list.length, amount: money.addMoney(currency, ...list.map((r) => r.amount)) }; });
    const total = money.addMoney(currency, ...open.map((r) => r.amount));
    const names = [...groupLoads(open, (r) => r.customer)].map(([customer, list]) => ({ customer, loads: list.length, amount: money.addMoney(currency, ...list.map((r) => r.amount)), oldest: Math.max(...list.map((r) => r.age)) })).sort((a, b) => b.amount - a.amount);
    return { ...base, ...common, period: { from: null, to: today() }, formulas: [FORMULAS.receivable],
      columns: [{ key: 'bucket', label: 'Age since delivery', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, { key: 'amount', label: 'Amount owed to you', type: 'money' }],
      rows, totals: { receivableOpen: total, loadsOpen: open.length }, details: { title: 'By customer', columns: [{ key: 'customer', label: 'Customer', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'oldest', label: 'Oldest (days)', type: 'number' }], rows: names } };
  }

  // operations
  const a = aggregate(own, currency);
  const statusRows = await sql.all('SELECT status, COUNT(*) AS total FROM shipments WHERE tenant_id = ? GROUP BY status ORDER BY total DESC', [tenantId]);
  const days = own.map((l) => l.deliveredDay);
  return { ...base, ...common, formulas: [FORMULAS.onTime],
    totals: { loadsDelivered: a.loads, onTimeRate: pct(a.onTimeRate), loadsMeasured: a.measuredLoads, firstDelivery: days.length ? days[days.length - 1] : null, lastDelivery: days.length ? days[0] : null },
    columns: [{ key: 'status', label: 'Status now (all loads)', type: 'text' }, { key: 'loads', label: 'Loads', type: 'number' }],
    rows: statusRows.map((r) => ({ status: r.status, loads: Number(r.total) })) };
}

function totalsOf(loads, currency) { const a = aggregate(loads, currency); return { loadsDelivered: a.loads, ...moneyCells(a), loadsWithoutPrice: a.withoutPrice, loadsWithoutCost: a.withoutCost }; }

async function receivableRows(loads, currency) {
  const now = Date.now();
  return loads.filter((l) => l.revenue !== null && !l.customerPaid).map((l) => ({
    customer: l.customer, amount: l.revenue, age: Math.max(0, Math.floor((now - Date.parse(`${l.deliveredDay}T00:00:00Z`)) / DAY_MS))
  }));
}

async function warehouse(tenantId, period) {
  const products = await inventory.listProducts(tenantId, { limit: 500 });
  const moves = await sql.all(`SELECT kind, COUNT(*) AS total, COALESCE(SUM(quantity), 0) AS units FROM stock_movements
    WHERE tenant_id = ? AND created_at >= ? AND created_at < ? GROUP BY kind`, [tenantId, period.from, period.toExclusive]);
  const label = { in: 'Stock in', out: 'Stock out', transfer: 'Transfer', adjust: 'Stock count' };
  return {
    formulas: [FORMULAS.warehouse],
    totals: {
      products: products.length, onHand: products.reduce((s, p) => s + p.onHand, 0), reserved: products.reduce((s, p) => s + (p.reserved || 0), 0),
      available: products.reduce((s, p) => s + (p.available ?? p.onHand), 0), lowStock: products.filter((p) => p.active && p.low).length
    },
    columns: [{ key: 'sku', label: 'SKU', type: 'text' }, { key: 'name', label: 'Product', type: 'text' }, { key: 'unit', label: 'Unit', type: 'text' }, { key: 'onHand', label: 'On hand', type: 'number' },
      { key: 'reserved', label: 'Reserved', type: 'number' }, { key: 'available', label: 'Available', type: 'number' }, { key: 'level', label: 'Low-stock level', type: 'number' }, { key: 'low', label: 'Low?', type: 'text' }],
    rows: products.filter((p) => p.active).map((p) => ({ sku: p.sku, name: p.name, unit: p.unit, onHand: p.onHand, reserved: p.reserved || 0, available: p.available ?? p.onHand, level: p.lowStockThreshold, low: p.low ? 'LOW' : '' })),
    details: { title: 'Stock movements in the period', columns: [{ key: 'kind', label: 'What', type: 'text' }, { key: 'movements', label: 'Movements', type: 'number' }, { key: 'units', label: 'Units', type: 'number' }],
      rows: moves.map((m) => ({ kind: label[m.kind] || m.kind, movements: Number(m.total), units: Number(m.units) })) }
  };
}

/* ---------- CSV ---------- */
// A cell that starts with = + - @ is read by a spreadsheet as a formula; text cells get a leading apostrophe.
function csvCell(value, type) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  let text = String(value);
  if (type === 'text' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function toCsv(report) {
  const lines = [report.columns.map((c) => csvCell(c.label, 'text')).join(',')];
  for (const row of report.rows) lines.push(report.columns.map((c) => csvCell(row[c.key], c.type)).join(','));
  lines.push('', `${csvCell(`Currency: ${report.currency}. ${report.formulas.join(' ')}`, 'text')}`, csvCell(NOTE_UNCHECKED, 'text'));
  return `﻿${lines.join('\r\n')}\r\n`;
}

module.exports = { ReportError, NAMES, MONEY_REPORTS, FORMULAS, build, toCsv, readPeriod, aggregate, shape, csvCell };
