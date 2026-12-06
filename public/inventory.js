/* =========================================================
   ORBISYNC — Inventory: warehouses, zones and bins, products, stock in / out / transfer / count, history, low stock and
   the stock report. Screens for /api/inventory (docs/API_V1.md). Scanning uses the phone's camera through the browser's
   own BarcodeDetector where it exists; otherwise a code is typed or read by a USB scanner (it types like a keyboard).
   Relies on helpers from script.js: getAuthHeaders, hasPermission, notify. Builds everything with DOM calls.
   ========================================================= */
(function () {
  const state = { tab: 'stock', warehouses: [], products: [], locations: {}, warehouseId: null };
  const can = (permission) => (typeof hasPermission === 'function' ? hasPermission(permission) : false);
  const root = () => document.getElementById('inventoryView');
  const KIND_LABEL = { in: 'Stock in', out: 'Stock out', transfer: 'Transfer', adjust: 'Stock count' };

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    });
    [].concat(children).forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    });
    return node;
  }

  async function api(method, url, body, headers = {}) {
    const response = await fetch(url, { method, headers: { ...getAuthHeaders(), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'The request failed.');
    return data;
  }
  const newKey = () => (window.crypto?.randomUUID ? window.crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);
  const field = (label, input) => h('label', {}, [h('span', { text: label }), input]);
  const message = () => h('p', { class: 'shipment-form-message', role: 'status' });
  const loading = () => h('p', { class: 'muted', text: 'Loading…' });
  const empty = (text) => h('p', { class: 'muted inv-empty', text });

  async function loadLocations(warehouseId) {
    if (!state.locations[warehouseId]) state.locations[warehouseId] = (await api('GET', `/api/inventory/warehouses/${warehouseId}/locations`)).locations;
    return state.locations[warehouseId];
  }
  async function loadBasics() {
    const [w, p] = await Promise.all([api('GET', '/api/inventory/warehouses'), api('GET', '/api/inventory/products?limit=500')]);
    state.warehouses = w.warehouses; state.products = p.products; state.locations = {};
  }

  /* ---------- the page ---------- */
  async function render() {
    const view = root();
    if (!view) return;
    const tabs = [['stock', 'Stock'], ['move', 'Move stock'], ['products', 'Products'], ['warehouses', 'Warehouses'], ['reservations', 'Reservations'], ['history', 'History']];
    const bar = h('div', { class: 'inv-tabs', role: 'tablist' }, tabs.map(([key, label]) => h('button', {
      type: 'button', role: 'tab', class: `btn small ${state.tab === key ? 'btn-primary' : 'btn-ghost'}`, 'aria-selected': state.tab === key ? 'true' : 'false',
      onclick: () => { state.tab = key; render(); }
    }, label)));
    const body = h('div', { class: 'inv-body' }, loading());
    view.replaceChildren(bar, body);
    try {
      await loadBasics();
      const screens = { stock: renderStock, move: renderMove, products: renderProducts, warehouses: renderWarehouses, reservations: renderReservations, history: renderHistory };
      await screens[state.tab](body);
    } catch (error) {
      body.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message }), h('button', { class: 'btn btn-ghost small', type: 'button', onclick: render }, 'Try again'));
    }
  }

  /* ---------- stock: low-stock alerts and the report ---------- */
  async function renderStock(body) {
    const select = h('select', { 'aria-label': 'Warehouse' }, [h('option', { value: '', text: 'All warehouses' }), ...state.warehouses.map((w) => h('option', { value: String(w.id), text: `${w.code} · ${w.name}` }))]);
    if (state.warehouseId) select.value = String(state.warehouseId);
    const table = h('div', { class: 'inv-table-wrap' }, loading());
    const csv = h('a', { class: 'btn btn-ghost small', href: '/api/inventory/report?format=csv', download: 'stock-report.csv' }, 'Download CSV');
    const low = (await api('GET', '/api/inventory/low-stock')).products;
    const alerts = low.length
      ? h('div', { class: 'inv-alert', role: 'alert' }, [h('strong', { text: `Low stock: ${low.length} product${low.length === 1 ? '' : 's'}` }),
        h('ul', {}, low.map((p) => h('li', { text: `${p.sku} · ${p.name}: ${p.available} ${p.unit} free of ${p.onHand} (level ${p.lowStockThreshold})` })))])
      : null;
    const load = async () => {
      state.warehouseId = select.value ? Number(select.value) : null;
      csv.href = `/api/inventory/report?format=csv${state.warehouseId ? `&warehouseId=${state.warehouseId}` : ''}`;
      const rows = (await api('GET', `/api/inventory/report${state.warehouseId ? `?warehouseId=${state.warehouseId}` : ''}`)).rows;
      table.replaceChildren(rows.length ? h('table', { class: 'inv-table' }, [
        h('thead', {}, h('tr', {}, ['Warehouse', 'Location', 'SKU', 'Product', 'On hand', 'Reserved', 'Available'].map((t) => h('th', { text: t })))),
        h('tbody', {}, rows.map((r) => h('tr', { class: r.quantity < 0 ? 'inv-negative' : '' }, [h('td', { text: r.warehouse }), h('td', { text: r.location }), h('td', { text: r.sku }), h('td', { text: r.name }), h('td', { class: 'num', text: `${r.quantity} ${r.unit}` }), h('td', { class: 'num', text: String(r.reserved || 0) }), h('td', { class: `num${r.available < 0 ? ' inv-negative' : ''}`, text: String(r.available) })])))
      ]) : empty(state.warehouses.length ? 'No stock yet. Use “Move stock” to receive goods.' : 'Add a warehouse first (Warehouses tab).'));
    };
    select.addEventListener('change', () => load().catch((error) => table.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message }))));
    body.replaceChildren(...[alerts, h('div', { class: 'inv-row' }, [select, csv]), table].filter(Boolean));
    await load();
  }

  /* ---------- move stock (in / out / transfer / count), with scanning ---------- */
  function locationSelect(name) {
    const warehouse = h('select', { 'aria-label': 'Warehouse' }, [h('option', { value: '', text: 'Choose a warehouse' }), ...state.warehouses.filter((w) => w.active).map((w) => h('option', { value: String(w.id), text: `${w.code} · ${w.name}` }))]);
    const location = h('select', { name, required: true, 'aria-label': 'Location' }, h('option', { value: '', text: 'Choose a location' }));
    warehouse.addEventListener('change', async () => {
      location.replaceChildren(h('option', { value: '', text: 'Choose a location' }));
      if (!warehouse.value) return;
      (await loadLocations(Number(warehouse.value))).forEach((l) => location.append(h('option', { value: String(l.id), text: `${l.code}${l.name ? ` · ${l.name}` : ''} (${l.units})` })));
    });
    return { warehouse, location, set: async (warehouseId, locationId) => { warehouse.value = String(warehouseId); warehouse.dispatchEvent(new Event('change')); await loadLocations(warehouseId); setTimeout(() => { location.value = String(locationId); }, 0); } };
  }

  async function renderMove(body) {
    if (!can('inventory:write')) { body.replaceChildren(empty('You can look at stock. Ask an administrator if you need to change it.')); return; }
    if (!state.warehouses.length || !state.products.length) { body.replaceChildren(empty('Add a warehouse and a product first.')); return; }
    const kinds = can('inventory:adjust') ? ['in', 'out', 'transfer', 'adjust'] : ['in', 'out', 'transfer'];
    const kind = h('select', { name: 'kind', 'aria-label': 'What happens' }, kinds.map((k) => h('option', { value: k, text: KIND_LABEL[k] })));
    const product = h('select', { name: 'productId', required: true, 'aria-label': 'Product' }, [h('option', { value: '', text: 'Choose a product' }), ...state.products.filter((p) => p.active).map((p) => h('option', { value: String(p.id), text: `${p.sku} · ${p.name} (${p.onHand} ${p.unit})` }))]);
    const from = locationSelect('fromLocationId');
    const to = locationSelect('toLocationId');
    const qty = h('input', { name: 'quantity', type: 'number', min: '0', step: '1', inputmode: 'numeric', required: true });
    const reason = h('input', { name: 'reason', maxlength: '300' });
    const reference = h('input', { name: 'reference', maxlength: '80', placeholder: 'PO, order or delivery note' });
    const shipment = h('input', { name: 'shipmentId', maxlength: '20', placeholder: 'SHP-123 (optional)' });
    const negative = h('input', { type: 'checkbox', name: 'allowNegative' });
    const fromWrap = h('fieldset', { class: 'inv-fieldset' }, [h('legend', { text: 'From' }), from.warehouse, from.location]);
    const toWrap = h('fieldset', { class: 'inv-fieldset' }, [h('legend', { text: 'To' }), to.warehouse, to.location]);
    const qtyLabel = h('span', { text: 'Quantity' });
    const negativeWrap = can('inventory:adjust') ? h('label', { class: 'inv-check' }, [negative, ' Allow stock below zero (only when you are sure)']) : null;
    const note = message();
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
    const form = h('form', { class: 'shipment-form inv-form' }, [field('What happens', kind), field('Product', product), fromWrap, toWrap, h('label', {}, [qtyLabel, qty]), field('Reason', reason), field('Reference', reference), field('Shipment', shipment), negativeWrap, note, save]);
    // One key per filled-in form: pressing Save twice (or a retry on a bad connection) changes stock once.
    let key = newKey();
    const sync = () => {
      const k = kind.value;
      fromWrap.hidden = !(k === 'out' || k === 'transfer');
      toWrap.hidden = k === 'out';
      toWrap.querySelector('legend').textContent = k === 'adjust' ? 'Counted at' : 'To';
      qtyLabel.textContent = k === 'adjust' ? 'Counted quantity' : 'Quantity';
      qty.min = k === 'adjust' ? '0' : '1';
      reason.required = k === 'adjust';
      from.location.required = !fromWrap.hidden; to.location.required = !toWrap.hidden;
      if (negativeWrap) negativeWrap.hidden = !(k === 'out' || k === 'transfer');
      key = newKey();
    };
    kind.addEventListener('change', sync);
    [product, qty, from.location, to.location].forEach((input) => input.addEventListener('change', () => { key = newKey(); }));
    sync();
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      note.textContent = '';
      save.disabled = true;
      const k = kind.value;
      const payload = { kind: k, productId: Number(product.value), reason: reason.value.trim() || undefined, reference: reference.value.trim() || undefined, shipmentId: shipment.value.trim() || undefined };
      if (k === 'adjust') Object.assign(payload, { locationId: Number(to.location.value), countedQuantity: Number(qty.value) });
      else Object.assign(payload, { quantity: Number(qty.value) });
      if (k === 'out' || k === 'transfer') payload.fromLocationId = Number(from.location.value);
      if (k === 'in' || k === 'transfer') payload.toLocationId = Number(to.location.value);
      if (negative.checked && (k === 'out' || k === 'transfer')) payload.allowNegative = true;
      try {
        const result = await api('POST', '/api/inventory/movements', payload, { 'Idempotency-Key': key });
        notify(result.duplicate ? 'Already saved earlier; nothing changed twice.' : `${KIND_LABEL[k]} saved: ${result.product.sku} now ${result.product.onHand} ${result.product.unit}.`, 'ok');
        if (result.product.low) notify(`Low stock: ${result.product.sku} has ${result.product.onHand} left.`, 'error');
        key = newKey();
        qty.value = ''; reason.value = ''; reference.value = '';
        state.locations = {};
      } catch (error) { note.textContent = error.message; }
      save.disabled = false;
    });

    // Scanning: a product code selects the product; a location code selects the location (From for out, To otherwise).
    const scanInput = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Scan or type a barcode, SKU or location code', 'aria-label': 'Code' });
    const scanNote = h('p', { class: 'muted', role: 'status' });
    const useCode = async (value) => {
      const code = String(value || '').trim();
      if (!code) return;
      try {
        const found = await api('GET', `/api/inventory/lookup?code=${encodeURIComponent(code)}`);
        if (found.product) { product.value = String(found.product.id); scanNote.textContent = `Product: ${found.product.sku} · ${found.product.name}`; key = newKey(); return; }
        if (found.locations.length === 1) {
          const l = found.locations[0];
          await (kind.value === 'out' ? from : to).set(l.warehouseId, l.id);
          scanNote.textContent = `Location: ${l.warehouseCode} / ${l.code}`;
          return;
        }
        scanNote.textContent = found.locations.length ? 'This location code exists in several warehouses; choose it in the list.' : `Nothing found for “${code}”.`;
      } catch (error) { scanNote.textContent = error.message; }
    };
    scanInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); useCode(scanInput.value); scanInput.value = ''; } });
    const camera = ('BarcodeDetector' in window && navigator.mediaDevices?.getUserMedia)
      ? h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => scanWithCamera(useCode, scanNote) }, 'Scan with camera')
      : null;
    body.replaceChildren(h('div', { class: 'inv-scan' }, [h('div', { class: 'inv-row' }, [scanInput, camera]), scanNote]), form);
  }

  async function scanWithCamera(onCode, note) {
    let stream;
    const video = h('video', { class: 'inv-video', playsinline: true, muted: true });
    const stop = () => { stream?.getTracks().forEach((track) => track.stop()); overlay.remove(); };
    const overlay = h('div', { class: 'inv-camera', role: 'dialog', 'aria-label': 'Camera scanner' }, [video, h('button', { class: 'btn btn-primary', type: 'button', onclick: () => stop() }, 'Close')]);
    try {
      const detector = new window.BarcodeDetector();
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      document.body.append(overlay);
      video.srcObject = stream;
      await video.play();
      const tick = async () => {
        if (!overlay.isConnected) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length) { stop(); onCode(codes[0].rawValue); return; }
        } catch (_) { /* a frame that cannot be read yet */ }
        requestAnimationFrame(tick);
      };
      tick();
    } catch (error) {
      stop();
      note.textContent = 'The camera could not be used here. Type the code or use a USB scanner.';
    }
  }

  /* ---------- products ---------- */
  async function renderProducts(body) {
    const list = state.products.length ? h('table', { class: 'inv-table' }, [
      h('thead', {}, h('tr', {}, ['SKU', 'Name', 'Barcode', 'On hand', 'Low level', '', ''].map((t) => h('th', { text: t })))),
      h('tbody', {}, state.products.map((p) => h('tr', { class: p.low ? 'inv-low' : '' }, [
        h('td', { text: p.sku }), h('td', { text: p.active ? p.name : `${p.name} (archived)` }), h('td', { text: p.barcode || '—' }),
        h('td', { class: 'num', text: `${p.onHand} ${p.unit}` }), h('td', { class: 'num', text: p.lowStockThreshold ?? '—' }),
        h('td', {}, h('a', { class: 'btn btn-ghost small', href: `/api/inventory/labels?type=product&ids=${p.id}`, target: '_blank', rel: 'noopener' }, 'Label')),
        h('td', {}, can('inventory:write') ? h('button', { class: 'btn btn-ghost small', type: 'button', onclick: async () => {
          try { await api('PATCH', `/api/inventory/products/${p.id}`, { active: !p.active }); render(); } catch (error) { notify(error.message, 'error'); }
        } }, p.active ? 'Archive' : 'Restore') : null)
      ])))
    ]) : empty('No products yet.');
    const active = state.products.filter((p) => p.active).slice(0, 100).map((p) => p.id).join(',');
    const parts = [h('div', { class: 'inv-table-wrap' }, list)];
    if (active) parts.unshift(h('div', { class: 'inv-row' }, h('a', { class: 'btn btn-ghost small', href: `/api/inventory/labels?type=product&ids=${active}`, target: '_blank', rel: 'noopener' }, 'Print labels (QR + barcode)')));
    if (can('inventory:write')) {
      const inputs = { sku: h('input', { name: 'sku', required: true, maxlength: '40' }), name: h('input', { name: 'name', required: true, maxlength: '200' }), barcode: h('input', { name: 'barcode', maxlength: '64' }), unit: h('input', { name: 'unit', maxlength: '20', placeholder: 'pcs' }), lowStockThreshold: h('input', { name: 'lowStockThreshold', type: 'number', min: '0', step: '1' }) };
      const note = message();
      const form = h('form', { class: 'shipment-form inv-form' }, [h('strong', { text: 'Add a product' }), field('SKU', inputs.sku), field('Name', inputs.name), field('Barcode (optional)', inputs.barcode), field('Unit', inputs.unit), field('Low-stock level (optional)', inputs.lowStockThreshold), note, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add product')]);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        try {
          await api('POST', '/api/inventory/products', { sku: inputs.sku.value, name: inputs.name.value, barcode: inputs.barcode.value || undefined, unit: inputs.unit.value || undefined, lowStockThreshold: inputs.lowStockThreshold.value === '' ? undefined : Number(inputs.lowStockThreshold.value) });
          notify('Product added.', 'ok'); render();
        } catch (error) { note.textContent = error.message; }
      });
      parts.push(form);
    }
    body.replaceChildren(...parts);
  }

  /* ---------- warehouses, zones and bins ---------- */
  async function renderWarehouses(body) {
    const parts = [];
    if (!state.warehouses.length) parts.push(empty('No warehouses yet.'));
    for (const w of state.warehouses) {
      const locations = await loadLocations(w.id);
      const card = h('div', { class: 'inv-card' }, [
        h('div', { class: 'inv-row' }, [h('strong', { text: `${w.code} · ${w.name}${w.active ? '' : ' (closed)'}` }), h('span', { class: 'muted', text: `${w.units} units in ${w.locations} location${w.locations === 1 ? '' : 's'}` })]),
        w.address ? h('p', { class: 'muted', text: w.address }) : null,
        h('a', { class: 'btn btn-ghost small', href: `/api/inventory/labels?type=location&warehouseId=${w.id}`, target: '_blank', rel: 'noopener' }, 'Print location labels'),
        h('ul', { class: 'inv-locations' }, locations.map((l) => h('li', { text: `${l.kind === 'zone' ? 'Zone' : 'Bin'} ${l.code}${l.name ? ` · ${l.name}` : ''} — ${l.units}` })))
      ]);
      if (can('inventory:write')) {
        const code = h('input', { required: true, maxlength: '40', placeholder: 'A-01-02', 'aria-label': 'Location code' });
        const kind = h('select', { 'aria-label': 'Kind' }, [h('option', { value: 'bin', text: 'Bin' }), h('option', { value: 'zone', text: 'Zone' })]);
        const parent = h('select', { 'aria-label': 'In zone' }, [h('option', { value: '', text: 'No zone' }), ...locations.filter((l) => l.kind === 'zone').map((l) => h('option', { value: String(l.id), text: `Zone ${l.code}` }))]);
        const note = message();
        const form = h('form', { class: 'inv-row' }, [kind, code, parent, h('button', { class: 'btn btn-ghost small', type: 'submit' }, 'Add location'), note]);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          try { await api('POST', `/api/inventory/warehouses/${w.id}/locations`, { kind: kind.value, code: code.value, parentId: parent.value ? Number(parent.value) : undefined }); render(); } catch (error) { note.textContent = error.message; }
        });
        card.append(form, h('button', { class: 'btn btn-ghost small', type: 'button', onclick: async () => {
          try { await api('PATCH', `/api/inventory/warehouses/${w.id}`, { active: !w.active }); render(); } catch (error) { notify(error.message, 'error'); }
        } }, w.active ? 'Close warehouse' : 'Reopen warehouse'));
      }
      parts.push(card);
    }
    if (can('inventory:write')) {
      const code = h('input', { required: true, maxlength: '40', placeholder: 'TAS1' });
      const name = h('input', { required: true, maxlength: '120' });
      const address = h('input', { maxlength: '300' });
      const note = message();
      const form = h('form', { class: 'shipment-form inv-form' }, [h('strong', { text: 'Add a warehouse' }), field('Code', code), field('Name', name), field('Address (optional)', address), note, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add warehouse')]);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        try { await api('POST', '/api/inventory/warehouses', { code: code.value, name: name.value, address: address.value || undefined }); notify('Warehouse added with a main area.', 'ok'); render(); } catch (error) { note.textContent = error.message; }
      });
      parts.push(form);
    }
    body.replaceChildren(...parts);
  }

  /* ---------- reservations: stock set aside for an order or load ---------- */
  async function renderReservations(body) {
    const canWrite = can('inventory:write');
    const status = h('select', { 'aria-label': 'Status' }, [['active', 'Active'], ['fulfilled', 'Shipped'], ['released', 'Released'], ['all', 'All']].map(([v, t]) => h('option', { value: v, text: t })));
    const list = h('div', { class: 'inv-table-wrap' }, loading());
    const msg = message();
    const close = async (r, action) => {
      const reason = action === 'release' ? window.prompt('Why is this reservation released? (optional)', '') : '';
      if (reason === null) return;
      try {
        await api('POST', `/api/inventory/reservations/${r.id}/${action}`, { reason: reason || undefined });
        notify(action === 'release' ? 'Reservation released.' : 'Shipped: stock taken out.', 'success');
        await load();
      } catch (error) { msg.textContent = error.message; }
    };
    const load = async () => {
      const rows = (await api('GET', `/api/inventory/reservations?status=${status.value}`)).reservations;
      list.replaceChildren(rows.length ? h('table', { class: 'inv-table' }, [
        h('thead', {}, h('tr', {}, ['No.', 'Product', 'Where', 'Quantity', 'For', 'Status', 'Who', ''].map((t) => h('th', { text: t })))),
        h('tbody', {}, rows.map((r) => h('tr', {}, [
          h('td', { text: `RES-${r.id}` }), h('td', { text: `${r.sku} · ${r.productName}` }), h('td', { text: `${r.warehouse}/${r.location}` }),
          h('td', { class: 'num', text: `${r.quantity} ${r.unit}` }), h('td', { text: [r.reference, r.shipment].filter(Boolean).join(' · ') || '—' }),
          h('td', { text: r.status === 'fulfilled' ? 'Shipped' : r.status === 'released' ? 'Released' : 'Active' }), h('td', { text: r.status === 'active' ? (r.createdBy || '—') : (r.closedBy || '—') }),
          h('td', {}, r.status === 'active' && canWrite ? [h('button', { class: 'btn btn-primary small', type: 'button', onclick: () => close(r, 'fulfil') }, 'Ship'), ' ', h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => close(r, 'release') }, 'Release')] : null)
        ])))
      ]) : empty('No reservations here.'));
    };
    status.addEventListener('change', () => load().catch((error) => { msg.textContent = error.message; }));
    const parts = [h('div', { class: 'inv-row' }, [status]), msg, list];
    if (canWrite && state.warehouses.length && state.products.length) {
      const product = h('select', { name: 'productId', required: true, 'aria-label': 'Product' }, [h('option', { value: '', text: 'Choose a product' }), ...state.products.filter((p) => p.active).map((p) => h('option', { value: String(p.id), text: `${p.sku} · ${p.name} (free ${p.available})` }))]);
      const place = locationSelect('locationId');
      const qty = h('input', { name: 'quantity', type: 'number', min: '1', step: '1', required: true, inputmode: 'numeric' });
      const reference = h('input', { name: 'reference', maxlength: '80', placeholder: 'Order or load number' });
      const form = h('form', { class: 'inv-form' }, [
        h('h3', { text: 'Reserve stock' }), field('Product', product), field('Warehouse', place.warehouse), field('Location', place.location), field('Quantity', qty), field('For (order / load)', reference),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Reserve')
      ]);
      let key = newKey();
      form.addEventListener('input', () => { key = newKey(); });
      form.addEventListener('submit', async (event) => {
        event.preventDefault(); msg.textContent = '';
        try {
          await api('POST', '/api/inventory/reservations', { productId: Number(product.value), locationId: Number(place.location.value), quantity: Number(qty.value), reference: reference.value.trim() || undefined }, { 'Idempotency-Key': key });
          notify('Stock reserved.', 'success'); key = newKey(); form.reset(); await render();
        } catch (error) { msg.textContent = error.message; }
      });
      parts.push(form);
    }
    body.replaceChildren(...parts);
    await load();
  }

  /* ---------- history ---------- */
  async function renderHistory(body) {
    const list = h('div', { class: 'inv-table-wrap' });
    const more = h('button', { class: 'btn btn-ghost small', type: 'button', hidden: true }, 'Show older');
    const rows = h('tbody');
    list.append(h('table', { class: 'inv-table' }, [h('thead', {}, h('tr', {}, ['When', 'What', 'Product', 'Quantity', 'From', 'To', 'Who', 'Note'].map((t) => h('th', { text: t })))), rows]));
    let cursor = null;
    const load = async () => {
      const page = await api('GET', `/api/inventory/movements?limit=50${cursor ? `&before=${cursor}` : ''}`);
      page.items.forEach((m) => rows.append(h('tr', {}, [
        h('td', { text: m.createdAt }), h('td', { text: KIND_LABEL[m.kind] || m.kind }), h('td', { text: m.sku }), h('td', { class: 'num', text: m.kind === 'adjust' && m.quantity > 0 ? `+${m.quantity}` : String(m.kind === 'out' ? -m.quantity : m.quantity) }),
        h('td', { text: m.fromLocation ? `${m.fromWarehouse}/${m.fromLocation}` : '—' }), h('td', { text: m.toLocation ? `${m.toWarehouse}/${m.toLocation}` : '—' }),
        h('td', { text: m.actorName || '—' }), h('td', { text: [m.reason, m.reference, m.shipment].filter(Boolean).join(' · ') || '—' })
      ])));
      cursor = page.next; more.hidden = !cursor;
      if (!rows.children.length) list.replaceChildren(empty('No stock changes yet.'));
    };
    more.addEventListener('click', () => load().catch((error) => notify(error.message, 'error')));
    body.replaceChildren(list, more);
    await load();
  }

  window.VeyraInventory = { render };
})();
