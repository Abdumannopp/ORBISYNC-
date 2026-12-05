// Warehouse inventory: warehouses, their zones and bins, the product catalogue, stock levels and the movement history.
// Rules kept here (routes are in inventory-routes.js):
//   - stock never goes below zero unless the person has inventory:adjust and asks for it (allowNegative);
//   - every change is one row in stock_movements, written in the same transaction as the stock change;
//   - quantities change only with relative, conditional UPDATEs, so people working at the same time cannot overwrite
//     each other's numbers;
//   - every change carries an idempotency key: the same request twice is done once (a different request with a key
//     that was already used is refused).
// Every query names the company (tenant_id); on PostgreSQL row level security checks it again.
const crypto = require('node:crypto');
const database = require('../database');

const { sql } = database;
const KINDS = ['in', 'out', 'transfer', 'adjust'];
const MAX_QUANTITY = 1000000000;

class InventoryError extends Error {
  constructor(message, statusCode = 400, code = null) { super(message); this.statusCode = statusCode; if (code) this.code = code; }
}

/* ---------- input checks ---------- */
function text(value, field, { max = 120, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new InventoryError(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw new InventoryError(`${field} must be text.`);
  const clean = value.trim();
  if (!clean && required) throw new InventoryError(`${field} is required.`);
  if (clean.length > max) throw new InventoryError(`${field} can be at most ${max} characters.`);
  return clean || null;
}
function code(value, field, { required = true } = {}) {
  const clean = text(value, field, { max: 40, required });
  if (clean === null) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/.test(clean)) throw new InventoryError(`${field} may use letters, digits and . _ - / only.`);
  return clean.toUpperCase();
}
function barcode(value) {
  const clean = text(value, 'Barcode', { max: 64 });
  if (clean === null) return null;
  if (!/^[\x21-\x7e]+$/.test(clean)) throw new InventoryError('Barcode may use printable characters without spaces only.');
  return clean;
}
function id(value, field, { required = true } = {}) {
  if ((value === undefined || value === null || value === '') && !required) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new InventoryError(`${field} is not valid.`);
  return number;
}
// A load can be named as on screen ("SHP-12") or by its number (12).
const shipmentRef = (value) => id(typeof value === 'string' ? value.trim().replace(/^SHP-/i, '') : value, 'Shipment', { required: false });
function quantity(value, field = 'Quantity', { allowZero = false } = {}) {
  const number = Number(value);
  if (typeof value !== 'number' || !Number.isInteger(number) || number < (allowZero ? 0 : 1) || number > MAX_QUANTITY) {
    throw new InventoryError(`${field} must be a whole number${allowZero ? ' of 0 or more' : ' of at least 1'}.`);
  }
  return number;
}
function threshold(value) {
  if (value === undefined || value === null || value === '') return null;
  return quantity(value, 'Low-stock level', { allowZero: true });
}
function idempotencyKey(value) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(clean)) throw new InventoryError('Each stock change needs an Idempotency-Key (8-100 letters, digits, . _ : -).', 400, 'IDEMPOTENCY_KEY_REQUIRED');
  return clean;
}

const rowId = (result) => Number(result?.id ?? result?.lastID);
const unique = (error) => /UNIQUE|unique constraint|duplicate key/i.test(String(error?.message));

/* ---------- warehouses and locations ---------- */
async function createWarehouse(tenantId, input) {
  const fields = { code: code(input.code, 'Warehouse code'), name: text(input.name, 'Name', { required: true }), address: text(input.address, 'Address', { max: 300 }) };
  try {
    return await database.withTransaction(async (tx) => {
      const created = await tx.run('INSERT INTO warehouses (tenant_id, code, name, address) VALUES (?, ?, ?, ?)', [tenantId, fields.code, fields.name, fields.address]);
      const warehouseId = rowId(created);
      // Every warehouse starts with one general location, so goods can be received before zones are set up.
      await tx.run("INSERT INTO warehouse_locations (tenant_id, warehouse_id, kind, code, name) VALUES (?, ?, 'zone', 'MAIN', 'Main area')", [tenantId, warehouseId]);
      return { id: warehouseId, ...fields, active: true };
    });
  } catch (error) {
    if (unique(error)) throw new InventoryError('A warehouse with this code already exists.', 409);
    throw error;
  }
}

async function listWarehouses(tenantId) {
  const rows = await sql.all(`SELECT w.id, w.code, w.name, w.address, w.active,
      (SELECT COUNT(*) FROM warehouse_locations l WHERE l.warehouse_id = w.id AND l.tenant_id = w.tenant_id) AS locations,
      (SELECT COALESCE(SUM(s.quantity), 0) FROM stock_levels s JOIN warehouse_locations l ON l.id = s.location_id WHERE l.warehouse_id = w.id AND s.tenant_id = w.tenant_id) AS units
    FROM warehouses w WHERE w.tenant_id = ? ORDER BY w.code`, [tenantId]);
  return rows.map((row) => ({ ...row, active: Number(row.active) === 1, locations: Number(row.locations), units: Number(row.units) }));
}

async function getWarehouse(tenantId, warehouseId) {
  const row = await sql.get('SELECT id, code, name, address, active FROM warehouses WHERE id = ? AND tenant_id = ?', [warehouseId, tenantId]);
  return row ? { ...row, active: Number(row.active) === 1 } : null;
}

async function updateWarehouse(tenantId, warehouseId, input) {
  const current = await getWarehouse(tenantId, warehouseId);
  if (!current) throw new InventoryError('Warehouse not found.', 404);
  const name = input.name === undefined ? current.name : text(input.name, 'Name', { required: true });
  const address = input.address === undefined ? current.address : text(input.address, 'Address', { max: 300 });
  const active = input.active === undefined ? current.active : Boolean(input.active);
  await sql.run('UPDATE warehouses SET name = ?, address = ?, active = ? WHERE id = ? AND tenant_id = ?', [name, address, active ? 1 : 0, warehouseId, tenantId]);
  return { ...current, name, address, active };
}

async function createLocation(tenantId, warehouseId, input) {
  const warehouse = await getWarehouse(tenantId, warehouseId);
  if (!warehouse) throw new InventoryError('Warehouse not found.', 404);
  const kind = input.kind === 'zone' ? 'zone' : 'bin';
  const parentId = id(input.parentId, 'Zone', { required: false });
  if (parentId) {
    const parent = await sql.get('SELECT id FROM warehouse_locations WHERE id = ? AND warehouse_id = ? AND tenant_id = ?', [parentId, warehouseId, tenantId]);
    if (!parent) throw new InventoryError('The zone must be in the same warehouse.', 400);
  }
  const fields = { code: code(input.code, 'Location code'), name: text(input.name, 'Name') };
  try {
    const created = await sql.run('INSERT INTO warehouse_locations (tenant_id, warehouse_id, parent_id, kind, code, name) VALUES (?, ?, ?, ?, ?, ?)', [tenantId, warehouseId, parentId, kind, fields.code, fields.name]);
    return { id: rowId(created), warehouseId, parentId, kind, ...fields };
  } catch (error) {
    if (unique(error)) throw new InventoryError('This warehouse already has a location with this code.', 409);
    throw error;
  }
}

async function listLocations(tenantId, warehouseId) {
  return sql.all(`SELECT l.id, l.warehouse_id AS "warehouseId", l.parent_id AS "parentId", l.kind, l.code, l.name,
      (SELECT COALESCE(SUM(s.quantity), 0) FROM stock_levels s WHERE s.location_id = l.id AND s.tenant_id = l.tenant_id) AS units
    FROM warehouse_locations l WHERE l.tenant_id = ? AND l.warehouse_id = ? ORDER BY l.code`, [tenantId, warehouseId])
    .then((rows) => rows.map((row) => ({ ...row, units: Number(row.units) })));
}

/* ---------- products ---------- */
async function createProduct(tenantId, input) {
  const fields = {
    sku: code(input.sku, 'SKU'), name: text(input.name, 'Name', { required: true, max: 200 }), barcode: barcode(input.barcode),
    unit: text(input.unit, 'Unit', { max: 20 }) || 'pcs', lowStockThreshold: threshold(input.lowStockThreshold)
  };
  try {
    const created = await sql.run('INSERT INTO products (tenant_id, sku, name, barcode, unit, low_stock_threshold) VALUES (?, ?, ?, ?, ?, ?)', [tenantId, fields.sku, fields.name, fields.barcode, fields.unit, fields.lowStockThreshold]);
    return { id: rowId(created), ...fields, active: true };
  } catch (error) {
    if (unique(error)) throw new InventoryError('A product with this SKU or barcode already exists.', 409);
    throw error;
  }
}

const PRODUCT_COLUMNS = `p.id, p.sku, p.name, p.barcode, p.unit, p.low_stock_threshold AS "lowStockThreshold", p.active,
  (SELECT COALESCE(SUM(s.quantity), 0) FROM stock_levels s WHERE s.product_id = p.id AND s.tenant_id = p.tenant_id) AS "onHand"`;
const productRow = (row) => row && ({ ...row, active: Number(row.active) === 1, onHand: Number(row.onHand), lowStockThreshold: row.lowStockThreshold === null ? null : Number(row.lowStockThreshold), low: row.lowStockThreshold !== null && Number(row.onHand) <= Number(row.lowStockThreshold) });

async function listProducts(tenantId, { q = '', limit = 100, offset = 0 } = {}) {
  const search = typeof q === 'string' ? q.trim().slice(0, 80) : '';
  const params = [tenantId];
  let where = 'p.tenant_id = ?';
  if (search) { where += ' AND (p.sku LIKE ? OR p.name LIKE ? OR p.barcode = ?)'; params.push(`%${search}%`, `%${search}%`, search); }
  const rows = await sql.all(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE ${where} ORDER BY p.sku LIMIT ? OFFSET ?`, [...params, Math.min(Math.max(Number(limit) || 100, 1), 500), Math.max(Number(offset) || 0, 0)]);
  return rows.map(productRow);
}

async function getProduct(tenantId, productId) {
  return productRow(await sql.get(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.id = ? AND p.tenant_id = ?`, [productId, tenantId]));
}

async function updateProduct(tenantId, productId, input) {
  const current = await getProduct(tenantId, productId);
  if (!current) throw new InventoryError('Product not found.', 404);
  const next = {
    name: input.name === undefined ? current.name : text(input.name, 'Name', { required: true, max: 200 }),
    barcode: input.barcode === undefined ? current.barcode : barcode(input.barcode),
    unit: input.unit === undefined ? current.unit : (text(input.unit, 'Unit', { max: 20 }) || 'pcs'),
    lowStockThreshold: input.lowStockThreshold === undefined ? current.lowStockThreshold : threshold(input.lowStockThreshold),
    active: input.active === undefined ? current.active : Boolean(input.active)
  };
  try {
    await sql.run('UPDATE products SET name = ?, barcode = ?, unit = ?, low_stock_threshold = ?, active = ? WHERE id = ? AND tenant_id = ?', [next.name, next.barcode, next.unit, next.lowStockThreshold, next.active ? 1 : 0, productId, tenantId]);
  } catch (error) {
    if (unique(error)) throw new InventoryError('Another product already has this barcode.', 409);
    throw error;
  }
  return getProduct(tenantId, productId);
}

// A scanned code: a product (barcode or SKU) or a location code.
async function lookup(tenantId, rawCode) {
  const value = text(rawCode, 'Code', { required: true, max: 64 });
  const product = await sql.get(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id = ? AND (p.barcode = ? OR p.sku = ?)`, [tenantId, value, value.toUpperCase()]);
  const locations = await sql.all(`SELECT l.id, l.code, l.name, l.kind, w.id AS "warehouseId", w.code AS "warehouseCode" FROM warehouse_locations l
    JOIN warehouses w ON w.id = l.warehouse_id AND w.tenant_id = l.tenant_id WHERE l.tenant_id = ? AND l.code = ?`, [tenantId, value.toUpperCase()]);
  return { product: productRow(product) || null, locations };
}

/* ---------- labels ---------- */
// What to print: a QR code and a barcode that "scan" finds again (product: barcode or SKU; location: its code).
async function labelItems(tenantId, { type, ids, warehouseId, copies = 1 }) {
  const times = Math.min(Math.max(Number(copies) || 1, 1), 20);
  let items;
  if (type === 'product') {
    const list = [...new Set(String(ids || '').split(',').filter(Boolean).map((v) => id(v, 'Product')))];
    if (!list.length) throw new InventoryError('Choose at least one product.');
    const rows = await sql.all(`SELECT sku, name, barcode, unit FROM products WHERE tenant_id = ? AND id IN (${list.map(() => '?').join(',')}) ORDER BY sku`, [tenantId, ...list]);
    if (rows.length !== list.length) throw new InventoryError('Product not found.', 404);
    items = rows.map((r) => ({ title: r.name, subtitle: `SKU ${r.sku}`, code: r.barcode || r.sku }));
  } else if (type === 'location') {
    const params = [tenantId];
    let where = 'l.tenant_id = ?';
    if (warehouseId) { where += ' AND l.warehouse_id = ?'; params.push(id(warehouseId, 'Warehouse')); }
    const list = [...new Set(String(ids || '').split(',').filter(Boolean).map((v) => id(v, 'Location')))];
    if (list.length) { where += ` AND l.id IN (${list.map(() => '?').join(',')})`; params.push(...list); }
    else if (!warehouseId) throw new InventoryError('Choose a warehouse or some locations.');
    const rows = await sql.all(`SELECT l.code, l.name, l.kind, w.code AS "warehouse" FROM warehouse_locations l JOIN warehouses w ON w.id = l.warehouse_id AND w.tenant_id = l.tenant_id WHERE ${where} ORDER BY w.code, l.code`, params);
    if (!rows.length || (list.length && rows.length !== list.length)) throw new InventoryError('Location not found.', 404);
    items = rows.map((r) => ({ title: r.code, subtitle: `${r.warehouse}${r.name ? ` · ${r.name}` : ''}`, code: r.code }));
  } else throw new InventoryError('Type must be product or location.');
  return items.flatMap((item) => Array.from({ length: times }, () => item));
}

/* ---------- stock movements ---------- */
async function locationOf(tx, tenantId, locationId, field) {
  const row = await tx.get(`SELECT l.id, l.warehouse_id AS "warehouseId", w.active FROM warehouse_locations l
    JOIN warehouses w ON w.id = l.warehouse_id AND w.tenant_id = l.tenant_id WHERE l.id = ? AND l.tenant_id = ?`, [locationId, tenantId]);
  if (!row) throw new InventoryError(`${field} not found.`, 404);
  if (Number(row.active) !== 1) throw new InventoryError('That warehouse is closed.', 409);
  return row;
}
const levelOf = async (tx, tenantId, productId, locationId) => Number((await tx.get('SELECT quantity FROM stock_levels WHERE tenant_id = ? AND product_id = ? AND location_id = ?', [tenantId, productId, locationId]))?.quantity || 0);

async function addStock(tx, tenantId, productId, locationId, amount) {
  await tx.run(`INSERT INTO stock_levels (tenant_id, product_id, location_id, quantity) VALUES (?, ?, ?, ?)
    ON CONFLICT (product_id, location_id) DO UPDATE SET quantity = stock_levels.quantity + excluded.quantity, updated_at = CURRENT_TIMESTAMP`, [tenantId, productId, locationId, amount]);
}
// Takes stock away only if there is enough, in one statement (two people taking the last box cannot both succeed).
async function takeStock(tx, tenantId, productId, locationId, amount, allowNegative) {
  const result = await tx.run('UPDATE stock_levels SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND product_id = ? AND location_id = ? AND quantity >= ?', [amount, tenantId, productId, locationId, amount]);
  if (Number(result?.changes) === 1) return;
  if (!allowNegative) {
    const available = await levelOf(tx, tenantId, productId, locationId);
    throw new InventoryError(`Not enough stock: ${available} available, ${amount} requested.`, 409, 'INSUFFICIENT_STOCK');
  }
  await addStock(tx, tenantId, productId, locationId, -amount);
}

// Reads and checks a stock change request. canAdjust: the person has inventory:adjust.
function readMovement(body, { canAdjust }) {
  const kind = body?.kind;
  if (!KINDS.includes(kind)) throw new InventoryError(`Kind must be one of ${KINDS.join(', ')}.`);
  if (kind === 'adjust' && !canAdjust) throw new InventoryError('Only people allowed to correct stock can do a stock count.', 403);
  const allowNegative = body.allowNegative === true;
  if (allowNegative && !canAdjust) throw new InventoryError('Only people allowed to correct stock can take stock below zero.', 403);
  const input = {
    kind, productId: id(body.productId, 'Product'), allowNegative,
    reason: text(body.reason, 'Reason', { max: 300 }), reference: text(body.reference, 'Reference', { max: 80 }),
    shipmentId: shipmentRef(body.shipmentId)
  };
  if (kind === 'in') Object.assign(input, { toLocationId: id(body.toLocationId, 'Location'), quantity: quantity(body.quantity) });
  if (kind === 'out') Object.assign(input, { fromLocationId: id(body.fromLocationId, 'Location'), quantity: quantity(body.quantity) });
  if (kind === 'transfer') {
    Object.assign(input, { fromLocationId: id(body.fromLocationId, 'From location'), toLocationId: id(body.toLocationId, 'To location'), quantity: quantity(body.quantity) });
    if (input.fromLocationId === input.toLocationId) throw new InventoryError('From and to must be different locations.');
  }
  if (kind === 'adjust') {
    Object.assign(input, { toLocationId: id(body.locationId ?? body.toLocationId, 'Location'), countedQuantity: quantity(body.countedQuantity, 'Counted quantity', { allowZero: true }) });
    if (!input.reason) throw new InventoryError('A stock count needs a reason.');
  }
  return input;
}

const hashOf = (input) => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
const MOVEMENT_COLUMNS = `m.id, m.kind, m.product_id AS "productId", p.sku, p.name AS "productName", m.from_location_id AS "fromLocationId",
  fl.code AS "fromLocation", fw.code AS "fromWarehouse", m.to_location_id AS "toLocationId", tl.code AS "toLocation", tw.code AS "toWarehouse",
  m.quantity, m.reason, m.reference, m.shipment_id AS "shipmentId", m.actor_id AS "actorId", u.name AS "actorName", m.created_at AS "createdAt"`;
const MOVEMENT_JOINS = `FROM stock_movements m JOIN products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id
  LEFT JOIN warehouse_locations fl ON fl.id = m.from_location_id LEFT JOIN warehouses fw ON fw.id = fl.warehouse_id
  LEFT JOIN warehouse_locations tl ON tl.id = m.to_location_id LEFT JOIN warehouses tw ON tw.id = tl.warehouse_id
  LEFT JOIN users u ON u.id = m.actor_id`;
const movementRow = (row) => row && ({ ...row, quantity: Number(row.quantity), shipmentId: row.shipmentId === null ? null : Number(row.shipmentId), shipment: row.shipmentId === null ? null : `SHP-${row.shipmentId}` });

async function getMovement(tenantId, movementId, reader = sql.get) {
  return movementRow(await reader(`SELECT ${MOVEMENT_COLUMNS} ${MOVEMENT_JOINS} WHERE m.id = ? AND m.tenant_id = ?`, [movementId, tenantId]));
}

// Applies one stock change. Returns { movement, duplicate, product } — duplicate when the same key was already used for
// the same request (nothing changes a second time).
async function move(tenantId, actorId, input, key) {
  const requestHash = hashOf(input);
  const existing = async (reader) => {
    const row = await reader('SELECT id, request_hash AS "requestHash" FROM stock_movements WHERE tenant_id = ? AND idempotency_key = ?', [tenantId, key]);
    if (!row) return null;
    if (row.requestHash !== requestHash) throw new InventoryError('This Idempotency-Key was already used for a different stock change.', 409, 'IDEMPOTENCY_KEY_REUSED');
    return { movement: await getMovement(tenantId, row.id, reader), duplicate: true };
  };
  let result;
  try {
    result = await database.withTransaction(async (tx) => {
      const seen = await existing(tx.get);
      if (seen) return seen;
      const product = await tx.get('SELECT id, active FROM products WHERE id = ? AND tenant_id = ?', [input.productId, tenantId]);
      if (!product) throw new InventoryError('Product not found.', 404);
      if (Number(product.active) !== 1 && input.kind !== 'out' && input.kind !== 'adjust') throw new InventoryError('This product is archived.', 409);
      if (input.shipmentId && !(await tx.get('SELECT id FROM shipments WHERE id = ? AND tenant_id = ?', [input.shipmentId, tenantId]))) throw new InventoryError('Shipment not found.', 404);
      if (input.fromLocationId) await locationOf(tx, tenantId, input.fromLocationId, 'From location');
      if (input.toLocationId) await locationOf(tx, tenantId, input.toLocationId, input.kind === 'transfer' ? 'To location' : 'Location');

      let amount = input.quantity;
      if (input.kind === 'in') await addStock(tx, tenantId, input.productId, input.toLocationId, amount);
      if (input.kind === 'out') await takeStock(tx, tenantId, input.productId, input.fromLocationId, amount, input.allowNegative);
      if (input.kind === 'transfer') {
        await takeStock(tx, tenantId, input.productId, input.fromLocationId, amount, input.allowNegative);
        await addStock(tx, tenantId, input.productId, input.toLocationId, amount);
      }
      if (input.kind === 'adjust') {
        // A count: the difference to what the system had is recorded (positive or negative).
        amount = input.countedQuantity - await levelOf(tx, tenantId, input.productId, input.toLocationId);
        if (amount !== 0) await addStock(tx, tenantId, input.productId, input.toLocationId, amount);
      }
      const created = await tx.run(`INSERT INTO stock_movements (tenant_id, kind, product_id, from_location_id, to_location_id, quantity, reason, reference, shipment_id, idempotency_key, request_hash, actor_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [tenantId, input.kind, input.productId, input.fromLocationId || null, input.toLocationId || null, amount, input.reason, input.reference, input.shipmentId, key, requestHash, actorId]);
      return { movement: await getMovement(tenantId, rowId(created), tx.get), duplicate: false };
    });
  } catch (error) {
    // Another server process saved the same key a moment earlier: answer with that one.
    if (unique(error)) {
      const seen = await existing(sql.get);
      if (seen) return { ...seen, product: await getProduct(tenantId, input.productId) };
    }
    throw error;
  }
  return { ...result, product: await getProduct(tenantId, input.productId) };
}

async function listMovements(tenantId, { productId, warehouseId, shipmentId, kind, limit = 50, before } = {}) {
  const params = [tenantId];
  let where = 'm.tenant_id = ?';
  if (productId) { where += ' AND m.product_id = ?'; params.push(id(productId, 'Product')); }
  if (shipmentId) { where += ' AND m.shipment_id = ?'; params.push(shipmentRef(shipmentId)); }
  if (kind) { if (!KINDS.includes(kind)) throw new InventoryError('Unknown kind.'); where += ' AND m.kind = ?'; params.push(kind); }
  if (warehouseId) { where += ' AND (fl.warehouse_id = ? OR tl.warehouse_id = ?)'; const w = id(warehouseId, 'Warehouse'); params.push(w, w); }
  if (before) { where += ' AND m.id < ?'; params.push(id(before, 'Cursor')); }
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = await sql.all(`SELECT ${MOVEMENT_COLUMNS} ${MOVEMENT_JOINS} WHERE ${where} ORDER BY m.id DESC LIMIT ?`, [...params, size]);
  return { items: rows.map(movementRow), next: rows.length === size ? rows[rows.length - 1].id : null };
}

/* ---------- reports ---------- */
async function stockReport(tenantId, { warehouseId } = {}) {
  const params = [tenantId];
  let where = 's.tenant_id = ? AND s.quantity <> 0';
  if (warehouseId) { where += ' AND w.id = ?'; params.push(id(warehouseId, 'Warehouse')); }
  const rows = await sql.all(`SELECT w.code AS "warehouse", l.code AS "location", p.sku, p.name, p.unit, s.quantity, s.product_id AS "productId", s.location_id AS "locationId"
    FROM stock_levels s JOIN products p ON p.id = s.product_id AND p.tenant_id = s.tenant_id
    JOIN warehouse_locations l ON l.id = s.location_id AND l.tenant_id = s.tenant_id JOIN warehouses w ON w.id = l.warehouse_id AND w.tenant_id = s.tenant_id
    WHERE ${where} ORDER BY w.code, l.code, p.sku`, params);
  return rows.map((row) => ({ ...row, quantity: Number(row.quantity) }));
}

async function lowStock(tenantId) {
  const rows = await sql.all(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id = ? AND p.active = 1 AND p.low_stock_threshold IS NOT NULL`, [tenantId]);
  return rows.map(productRow).filter((row) => row.low);
}

// CSV with formula-looking cells neutralised (a spreadsheet must not run a cell that starts with = + - @).
function toCsv(rows, columns) {
  const cell = (value) => {
    let textValue = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(textValue) && !/^-?\d+(\.\d+)?$/.test(textValue)) textValue = `'${textValue}`;
    return /[",\n\r]/.test(textValue) ? `"${textValue.replace(/"/g, '""')}"` : textValue;
  };
  return [columns.join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))].join('\r\n');
}

module.exports = {
  InventoryError, KINDS, readMovement, idempotencyKey, id, createWarehouse, listWarehouses, getWarehouse, updateWarehouse, createLocation, listLocations,
  createProduct, listProducts, getProduct, updateProduct, lookup, move, getMovement, listMovements, stockReport, lowStock, toCsv, labelItems
};
