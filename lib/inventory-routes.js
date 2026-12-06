// Inventory API (module "inventory"). Permissions: inventory:read to look, inventory:write to receive, ship and move
// stock and keep the catalogue, inventory:adjust for stock counts and taking stock below zero. Every stock change needs
// an Idempotency-Key header (or body.idempotencyKey). See docs/API_V1.md.
const inventory = require('./inventory');
const labels = require('./labels');

function register(app, { authMiddleware, requirePermission, requireModule, hasPermission, audit, sendError }) {
  const read = [authMiddleware, requireModule('inventory'), requirePermission('inventory:read')];
  const write = [authMiddleware, requireModule('inventory'), requirePermission('inventory:write')];
  const tenant = (req) => req.user.tenantId;
  const fail = (res, error, label) => sendError(res, error, 'The inventory request failed.', label);
  const idParam = (value, field) => inventory.id(value, field);

  /* warehouses and locations */
  app.get('/api/inventory/warehouses', ...read, async (req, res) => {
    try { return res.json({ success: true, warehouses: await inventory.listWarehouses(tenant(req)) }); } catch (error) { return fail(res, error, 'warehouses'); }
  });
  app.post('/api/inventory/warehouses', ...write, async (req, res) => {
    try {
      const warehouse = await inventory.createWarehouse(tenant(req), req.body || {});
      audit(req, 'inventory.warehouse_created', warehouse.code);
      return res.status(201).json({ success: true, warehouse });
    } catch (error) { return fail(res, error, 'warehouse create'); }
  });
  app.patch('/api/inventory/warehouses/:id', ...write, async (req, res) => {
    try {
      const warehouse = await inventory.updateWarehouse(tenant(req), idParam(req.params.id, 'Warehouse'), req.body || {});
      audit(req, 'inventory.warehouse_updated', warehouse.code);
      return res.json({ success: true, warehouse });
    } catch (error) { return fail(res, error, 'warehouse update'); }
  });
  app.get('/api/inventory/warehouses/:id/locations', ...read, async (req, res) => {
    try {
      const warehouseId = idParam(req.params.id, 'Warehouse');
      if (!(await inventory.getWarehouse(tenant(req), warehouseId))) return res.status(404).json({ success: false, message: 'Warehouse not found.' });
      return res.json({ success: true, locations: await inventory.listLocations(tenant(req), warehouseId) });
    } catch (error) { return fail(res, error, 'locations'); }
  });
  app.post('/api/inventory/warehouses/:id/locations', ...write, async (req, res) => {
    try {
      const location = await inventory.createLocation(tenant(req), idParam(req.params.id, 'Warehouse'), req.body || {});
      audit(req, 'inventory.location_created', location.code);
      return res.status(201).json({ success: true, location });
    } catch (error) { return fail(res, error, 'location create'); }
  });

  /* products */
  app.get('/api/inventory/products', ...read, async (req, res) => {
    try { return res.json({ success: true, products: await inventory.listProducts(tenant(req), req.query || {}) }); } catch (error) { return fail(res, error, 'products'); }
  });
  app.post('/api/inventory/products', ...write, async (req, res) => {
    try {
      const product = await inventory.createProduct(tenant(req), req.body || {});
      audit(req, 'inventory.product_created', product.sku);
      return res.status(201).json({ success: true, product });
    } catch (error) { return fail(res, error, 'product create'); }
  });
  app.patch('/api/inventory/products/:id', ...write, async (req, res) => {
    try {
      const product = await inventory.updateProduct(tenant(req), idParam(req.params.id, 'Product'), req.body || {});
      audit(req, 'inventory.product_updated', product.sku);
      return res.json({ success: true, product });
    } catch (error) { return fail(res, error, 'product update'); }
  });
  app.get('/api/inventory/lookup', ...read, async (req, res) => {
    try { return res.json({ success: true, ...(await inventory.lookup(tenant(req), req.query.code)) }); } catch (error) { return fail(res, error, 'lookup'); }
  });

  /* stock changes and history */
  app.post('/api/inventory/movements', ...write, async (req, res) => {
    try {
      const key = inventory.idempotencyKey(req.get('Idempotency-Key') || req.body?.idempotencyKey);
      const input = inventory.readMovement(req.body || {}, { canAdjust: hasPermission(req.user, 'inventory:adjust') });
      const result = await inventory.move(tenant(req), req.user.id, input, key);
      if (!result.duplicate) {
        const m = result.movement;
        audit(req, `inventory.${m.kind}`, `${m.sku} ${m.quantity > 0 && m.kind === 'adjust' ? '+' : ''}${m.quantity}${m.fromLocation ? ` from ${m.fromWarehouse}/${m.fromLocation}` : ''}${m.toLocation ? ` to ${m.toWarehouse}/${m.toLocation}` : ''}${input.allowNegative ? ' (below zero allowed)' : ''}`);
        if (result.product?.low) audit(req, 'inventory.low_stock', `${result.product.sku}: ${result.product.onHand} left (level ${result.product.lowStockThreshold})`);
      }
      return res.status(result.duplicate ? 200 : 201).json({ success: true, duplicate: result.duplicate, movement: result.movement, product: result.product });
    } catch (error) { return fail(res, error, 'movement'); }
  });
  app.get('/api/inventory/movements', ...read, async (req, res) => {
    try { return res.json({ success: true, ...(await inventory.listMovements(tenant(req), req.query || {})) }); } catch (error) { return fail(res, error, 'movements'); }
  });

  /* printable labels: QR code + barcode, A4 sheet of 21 */
  app.get('/api/inventory/labels', ...read, async (req, res) => {
    try {
      const items = await inventory.labelItems(tenant(req), req.query || {});
      let pdf;
      try { pdf = await labels.build(items); } catch (error) { throw new inventory.InventoryError(error.message, 400); }
      audit(req, 'inventory.labels_printed', `${req.query.type}: ${items.length} label${items.length === 1 ? '' : 's'}`);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="labels.pdf"');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(pdf);
    } catch (error) { return fail(res, error, 'labels'); }
  });
  /* reservations: stock set aside for an order or load */
  app.get('/api/inventory/reservations', ...read, async (req, res) => {
    try { return res.json({ success: true, reservations: await inventory.listReservations(tenant(req), req.query || {}) }); } catch (error) { return fail(res, error, 'reservations'); }
  });
  app.post('/api/inventory/reservations', ...write, async (req, res) => {
    try {
      const key = inventory.idempotencyKey(req.get('Idempotency-Key') || req.body?.idempotencyKey);
      const result = await inventory.reserve(tenant(req), req.user.id, inventory.readReservation(req.body || {}), key);
      if (!result.duplicate) {
        const r = result.reservation;
        audit(req, 'inventory.reserved', `RES-${r.id}: ${r.sku} ${r.quantity} at ${r.warehouse}/${r.location}${r.shipment ? ` for ${r.shipment}` : ''}`);
      }
      return res.status(result.duplicate ? 200 : 201).json({ success: true, duplicate: result.duplicate, reservation: result.reservation, product: result.product });
    } catch (error) { return fail(res, error, 'reserve'); }
  });
  for (const [path, action, label] of [['release', 'release', 'inventory.reservation_released'], ['fulfil', 'fulfil', 'inventory.reservation_shipped']]) {
    app.post(`/api/inventory/reservations/:id/${path}`, ...write, async (req, res) => {
      try {
        const result = await inventory.closeReservation(tenant(req), req.user.id, idParam(req.params.id, 'Reservation'), { action, reason: req.body?.reason });
        const r = result.reservation;
        audit(req, label, `RES-${r.id}: ${r.sku} ${r.quantity} at ${r.warehouse}/${r.location}`);
        return res.json({ success: true, ...result });
      } catch (error) { return fail(res, error, `reservation ${action}`); }
    });
  }

  /* reports and alerts */
  app.get('/api/inventory/low-stock', ...read, async (req, res) => {
    try { return res.json({ success: true, products: await inventory.lowStock(tenant(req)) }); } catch (error) { return fail(res, error, 'low stock'); }
  });
  app.get('/api/inventory/report', ...read, async (req, res) => {
    try {
      const rows = await inventory.stockReport(tenant(req), req.query || {});
      if (req.query.format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="stock-report.csv"');
        return res.send(inventory.toCsv(rows, ['warehouse', 'location', 'sku', 'name', 'unit', 'quantity', 'reserved', 'available']));
      }
      return res.json({ success: true, rows });
    } catch (error) { return fail(res, error, 'report'); }
  });
}

module.exports = { register };
