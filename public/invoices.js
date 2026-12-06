/* =========================================================
   ORBISYNC — Invoices: list with statuses, create / edit a draft (lines, tax, totals), approve, PDF preview, send, cancel and
   the history. Screens for /api/invoices (docs/API_V1.md). Totals are always calculated by the server: what is shown after a
   save is what the server stored and what the PDF contains. Relies on helpers from script.js: getAuthHeaders, hasPermission,
   notify. Builds everything with DOM calls (no HTML strings).
   ========================================================= */
(function () {
  const state = { filter: 'all', openId: null, mode: 'list', settings: null };
  const can = (permission) => (typeof hasPermission === 'function' ? hasPermission(permission) : false);
  const root = () => document.getElementById('invoicesView');
  const STATUSES = ['draft', 'approved', 'sent', 'cancelled'];
  const STATUS_LABEL = { draft: 'Draft', approved: 'Approved', sent: 'Sent', cancelled: 'Cancelled' };
  const EVENT_LABEL = { created: 'Draft created', edited: 'Draft edited', approved: 'Approved', sent: 'Sent', send_failed: 'Sending failed', cancelled: 'Cancelled', pdf_downloaded: 'PDF opened' };
  const CHANNEL_LABEL = { manual: 'by hand (outside Orbisync)', sms: 'by SMS', whatsapp: 'by WhatsApp' };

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
  async function api(method, url, body) {
    const response = await fetch(url, { method, headers: getAuthHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.message || 'The request failed.'), { status: response.status });
    return data;
  }
  const field = (label, input) => h('label', {}, [h('span', { text: label }), input]);
  const message = () => h('p', { class: 'shipment-form-message', role: 'status' });
  const loading = () => h('p', { class: 'muted', text: 'Loading…' });
  const fail = (target, error) => { target.textContent = error.message; };
  const fmt = (value, currency) => `${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 })} ${currency}`;
  const day = (iso) => (iso ? String(iso).slice(0, 10) : '—');
  const badge = (status) => h('span', { class: `inv2-badge inv2-${status}`, text: STATUS_LABEL[status] || status });

  /* ---------- the page ---------- */
  async function render() {
    const view = root();
    if (!view) return;
    if (!can('invoices:read')) { view.replaceChildren(h('p', { class: 'muted', text: 'You do not have access to invoices. Ask an administrator.' })); return; }
    if (state.mode === 'detail' && state.openId) return renderDetail(state.openId);
    if (state.mode === 'new') return renderEditor(null);
    if (state.mode === 'settings') return renderSettings();
    return renderList();
  }
  const show = (mode, id = null) => { state.mode = mode; state.openId = id; render(); };

  /* ---------- list with statuses ---------- */
  async function renderList() {
    const view = root();
    const filters = ['all', ...STATUSES];
    const bar = h('div', { class: 'inv2-bar' }, [
      h('div', { class: 'inv2-tabs', role: 'tablist' }, filters.map((key) => h('button', {
        type: 'button', role: 'tab', 'aria-selected': state.filter === key ? 'true' : 'false', class: `btn small ${state.filter === key ? 'btn-primary' : 'btn-ghost'}`,
        onclick: () => { state.filter = key; renderList(); }
      }, key === 'all' ? 'All' : STATUS_LABEL[key]))),
      h('div', { class: 'inv2-actions' }, [
        can('invoices:write') ? h('button', { class: 'btn btn-primary small', type: 'button', onclick: () => show('new') }, 'New invoice') : null,
        can('invoices:read') ? h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => show('settings') }, 'Template & numbering') : null
      ])
    ]);
    const body = h('div', { class: 'inv2-body' }, loading());
    view.replaceChildren(bar, body);
    try {
      const data = await api('GET', `/api/invoices${state.filter === 'all' ? '' : `?status=${state.filter}`}`);
      if (!data.invoices.length) { body.replaceChildren(h('p', { class: 'muted', text: state.filter === 'all' ? 'No invoices yet. Use “New invoice”, or make one from a load.' : `No ${STATUS_LABEL[state.filter].toLowerCase()} invoices.` })); return; }
      body.replaceChildren(h('div', { class: 'inv2-table-wrap' }, h('table', { class: 'inv2-table' }, [
        h('thead', {}, h('tr', {}, ['Number', 'Customer', 'Issued', 'Due', 'Total', 'Status'].map((t) => h('th', { text: t })))),
        h('tbody', {}, data.invoices.map((inv) => h('tr', { class: 'inv2-row', tabindex: '0', onclick: () => show('detail', inv.id), onkeydown: (event) => { if (event.key === 'Enter') show('detail', inv.id); } }, [
          h('td', { text: inv.number || `Draft #${inv.id}` }), h('td', { text: inv.customer.name }), h('td', { text: day(inv.issueDate) }), h('td', { text: day(inv.dueDate) }),
          h('td', { class: 'num', text: fmt(inv.total, inv.currency) }), h('td', {}, badge(inv.status))
        ])))
      ])));
    } catch (error) {
      body.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message }), h('button', { class: 'btn btn-ghost small', type: 'button', onclick: renderList }, 'Try again'));
    }
  }

  /* ---------- create / edit a draft ---------- */
  function lineRow(line, taxDefault, onChange) {
    const cell = (name, label, value, attrs = {}) => h('input', { name, 'aria-label': label, value: value ?? '', inputmode: 'decimal', ...attrs });
    const row = h('div', { class: 'inv2-line' }, [
      cell('description', 'Description', line?.description, { maxlength: '300', required: true, placeholder: 'What is charged' }),
      cell('quantity', 'Quantity', line?.quantity ?? 1), cell('unitPrice', 'Unit price', line?.unitPrice ?? ''),
      cell('discountPercent', 'Discount %', line?.discountPercent ?? 0), cell('taxRate', 'Tax %', line?.taxRate ?? taxDefault ?? 0),
      h('button', { class: 'btn btn-ghost small', type: 'button', 'aria-label': 'Remove line', onclick: () => { row.remove(); onChange(); } }, 'Remove')
    ]);
    return row;
  }

  async function renderEditor(invoice) {
    const view = root();
    view.replaceChildren(loading());
    let settings;
    try { settings = (await api('GET', '/api/invoices/settings')).settings; } catch (error) { view.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message })); return; }
    const c = invoice?.customer || {};
    const input = (name, label, value, attrs = {}) => field(label, h('input', { name, value: value ?? '', ...attrs }));
    const currency = h('input', { name: 'currency', value: invoice?.currency || 'USD', maxlength: '3', required: true, 'aria-label': 'Currency' });
    const lines = h('div', { class: 'inv2-lines' }, [h('div', { class: 'inv2-line inv2-line-head', 'aria-hidden': 'true' }, ['Description', 'Qty', 'Unit price', 'Disc. %', `${settings.taxLabel} %`, ''].map((t) => h('span', { text: t })))]);
    const note = message();
    const taxNote = h('p', { class: 'muted', text: `Tax and totals are calculated by the server when you save. Default ${settings.taxLabel.toLowerCase()} rate: ${settings.defaultTaxRate}% (set under Template & numbering; confirm tax rules with an accountant).` });
    const addLine = (line) => lines.append(lineRow(line, settings.defaultTaxRate, () => {}));
    (invoice?.lines?.length ? invoice.lines : [null]).forEach(addLine);
    const totals = invoice ? h('p', { class: 'inv2-totals', text: `Saved totals: subtotal ${fmt(invoice.subtotal, invoice.currency)} · discount ${fmt(invoice.discountTotal, invoice.currency)} · ${settings.taxLabel.toLowerCase()} ${fmt(invoice.taxTotal, invoice.currency)} · total ${fmt(invoice.total, invoice.currency)}` }) : null;
    const read = (form) => ({
      customer: { name: form.elements.customerName.value, address: form.elements.customerAddress.value || null, taxId: form.elements.customerTaxId.value || null, phone: form.elements.customerPhone.value || null },
      currency: currency.value.toUpperCase(), issueDate: form.elements.issueDate.value || null, dueDate: form.elements.dueDate.value || null, notes: form.elements.notes.value || null,
      lines: [...lines.querySelectorAll('.inv2-line:not(.inv2-line-head)')].map((row) => ({
        description: row.querySelector('[name=description]').value, quantity: row.querySelector('[name=quantity]').value, unitPrice: row.querySelector('[name=unitPrice]').value,
        discountPercent: row.querySelector('[name=discountPercent]').value, taxRate: row.querySelector('[name=taxRate]').value
      }))
    });
    const form = h('form', { class: 'shipment-form inv2-form' }, [
      h('h3', { text: invoice ? `Edit draft #${invoice.id}` : 'New invoice' }),
      input('customerName', 'Customer', c.name, { required: true, maxlength: '200' }), input('customerAddress', 'Customer address', c.address, { maxlength: '300' }),
      input('customerTaxId', 'Customer tax ID', c.taxId, { maxlength: '60' }), input('customerPhone', 'Customer phone (for SMS / WhatsApp)', c.phone, { maxlength: '30', inputmode: 'tel' }),
      field('Currency', currency),
      input('issueDate', 'Issue date', invoice?.issueDate ? day(invoice.issueDate) : '', { type: 'date' }), input('dueDate', 'Due date', invoice?.dueDate ? day(invoice.dueDate) : '', { type: 'date' }),
      h('h4', { text: 'Lines' }), lines,
      h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => addLine(null) }, 'Add a line'),
      field('Notes', h('textarea', { name: 'notes', maxlength: '1000', rows: '3' }, invoice?.notes || '')),
      taxNote, totals, note,
      h('div', { class: 'inv2-actions' }, [
        h('button', { class: 'btn btn-primary', type: 'submit' }, invoice ? 'Save draft' : 'Create draft'),
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => show(invoice ? 'detail' : 'list', invoice?.id) }, 'Back')
      ])
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      note.textContent = '';
      try {
        const body = read(form);
        const result = invoice ? await api('PUT', `/api/invoices/${invoice.id}`, { ...body, version: invoice.version }) : await api('POST', '/api/invoices', body);
        notify(invoice ? 'Draft saved.' : 'Draft created.', 'ok');
        show('detail', result.invoice.id);
      } catch (error) { fail(note, error.status === 409 ? Object.assign(error, { message: `${error.message} Open the invoice again to see the latest version.` }) : error); }
    });
    if (!invoice) {
      const fromLoad = h('form', { class: 'shipment-form inv2-form inv2-fromload' }, [
        h('h3', { text: 'Or make a draft from a load' }),
        field('Load number', h('input', { name: 'fromShipment', placeholder: 'SHP-123', maxlength: '20', required: true })),
        h('button', { class: 'btn btn-ghost', type: 'submit' }, 'Draft from load'), h('p', { class: 'muted', text: 'Uses the customer price of the load. Enter that price on the load first.' }), h('p', { class: 'shipment-form-message', role: 'status' })
      ]);
      fromLoad.addEventListener('submit', async (event) => {
        event.preventDefault();
        const out = fromLoad.querySelector('.shipment-form-message');
        out.textContent = '';
        try { const result = await api('POST', '/api/invoices', { fromShipment: fromLoad.elements.fromShipment.value }); notify('Draft created from the load.', 'ok'); show('detail', result.invoice.id); } catch (error) { fail(out, error); }
      });
      view.replaceChildren(form, fromLoad);
    } else view.replaceChildren(form);
    if (invoice) form.elements.notes.value = invoice.notes || '';
  }

  /* ---------- one invoice: totals, PDF, send, cancel, history ---------- */
  function eventText(event) {
    const d = event.details || {};
    const extra = event.type === 'sent' ? ` ${CHANNEL_LABEL[d.channel] || d.channel || ''}${d.to ? ` (${d.to})` : ''}` : event.type === 'send_failed' ? `: ${d.error || 'not sent'}` : event.type === 'cancelled' ? `: ${d.reason || ''}` : event.type === 'approved' ? ` as ${d.number || ''}` : '';
    return `${EVENT_LABEL[event.type] || event.type}${extra}`;
  }

  async function renderDetail(id) {
    const view = root();
    view.replaceChildren(loading());
    let data;
    try { data = await api('GET', `/api/invoices/${encodeURIComponent(id)}`); } catch (error) {
      view.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message }), h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => show('list') }, 'Back to the list'));
      return;
    }
    const inv = data.invoice;
    const note = message();
    const reload = () => renderDetail(id);
    const run = (label, work) => async () => { note.textContent = ''; try { await work(); notify(label, 'ok'); reload(); } catch (error) { note.textContent = error.message; } };
    const head = h('div', { class: 'inv2-head' }, [
      h('h3', { text: inv.number || `Draft #${inv.id}` }), badge(inv.status),
      h('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => show('list') }, 'Back to the list')
    ]);
    const facts = h('dl', { class: 'inv2-facts' }, [
      ['Customer', inv.customer.name], ['Address', inv.customer.address || '—'], ['Tax ID', inv.customer.taxId || '—'], ['Phone', inv.customer.phone || '—'],
      ['Load', inv.shipmentId || '—'], ['Issued', day(inv.issueDate)], ['Due', day(inv.dueDate)], ['Currency', inv.currency]
    ].flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
    const table = h('div', { class: 'inv2-table-wrap' }, h('table', { class: 'inv2-table' }, [
      h('thead', {}, h('tr', {}, ['#', 'Description', 'Qty', 'Unit price', 'Disc. %', 'Tax %', 'Total'].map((t) => h('th', { text: t })))),
      h('tbody', {}, inv.lines.map((l) => h('tr', {}, [h('td', { text: l.position }), h('td', { text: l.description }), h('td', { class: 'num', text: l.quantity }), h('td', { class: 'num', text: fmt(l.unitPrice, inv.currency) }),
        h('td', { class: 'num', text: l.discountPercent }), h('td', { class: 'num', text: l.taxRate }), h('td', { class: 'num', text: fmt(l.total, inv.currency) })])))
    ]));
    const totals = h('div', { class: 'inv2-totals' }, [
      h('p', { text: `Subtotal ${fmt(inv.subtotal, inv.currency)}` }), h('p', { text: `Discount ${fmt(inv.discountTotal, inv.currency)}` }), h('p', { text: `Tax ${fmt(inv.taxTotal, inv.currency)}` }),
      h('p', { class: 'inv2-grand', text: `Total ${fmt(inv.total, inv.currency)}` }), h('p', { class: 'muted', text: 'Calculated and stored by the server.' })
    ]);
    const actions = h('div', { class: 'inv2-actions' });
    if (inv.status === 'draft') {
      if (can('invoices:write')) actions.append(h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => renderEditor(inv) }, 'Edit'));
      if (can('invoices:approve')) actions.append(h('button', { class: 'btn btn-primary', type: 'button', onclick: run('Approved. The invoice now has its number and cannot be edited.', () => api('POST', `/api/invoices/${inv.id}/approve`, { version: inv.version })) }, 'Approve'));
      else actions.append(h('span', { class: 'muted', text: 'A person who can approve invoices must approve this draft.' }));
    }
    const pdf = h('div', { class: 'inv2-pdf' }, [
      h('div', { class: 'inv2-actions' }, [
        h('a', { class: 'btn btn-ghost small', href: `/api/invoices/${inv.id}/pdf?inline=1`, target: '_blank', rel: 'noopener' }, 'Open PDF'),
        h('a', { class: 'btn btn-ghost small', href: `/api/invoices/${inv.id}/pdf`, download: `${inv.number || `draft-${inv.id}`}.pdf` }, 'Download PDF')
      ]),
      h('iframe', { class: 'inv2-frame', title: 'PDF preview', src: `/api/invoices/${inv.id}/pdf?inline=1` }),
      inv.status === 'draft' ? h('p', { class: 'muted', text: 'The draft PDF is watermarked DRAFT and has no number.' }) : null
    ]);
    const sections = [head, facts, table, totals, actions, note, pdf];
    if ((inv.status === 'approved' || inv.status === 'sent') && can('invoices:write')) sections.push(sendCard(inv, note, reload));
    if (inv.status !== 'cancelled' && can('invoices:write') && (inv.status === 'draft' || can('invoices:approve'))) sections.push(cancelCard(inv, note, reload));
    if (inv.status === 'cancelled') sections.push(h('p', { class: 'inv2-cancelled', text: `Cancelled${inv.cancelReason ? `: ${inv.cancelReason}` : ''}. The number is not used again.` }));
    sections.push(h('div', { class: 'inv2-history' }, [h('h4', { text: 'History and send history' }),
      h('ul', {}, data.events.map((e) => h('li', { text: `${day(e.at)} · ${e.actor || 'system'} · ${eventText(e)}` })))]));
    view.replaceChildren(...sections);
  }

  function sendCard(inv, note, reload) {
    const channel = h('select', { name: 'channel', 'aria-label': 'How to send' }, [
      h('option', { value: 'manual', text: 'I sent it myself (just record it)' }),
      h('option', { value: 'sms', text: `SMS link to ${inv.customer.phone || 'the customer phone (missing)'}` }),
      h('option', { value: 'whatsapp', text: `WhatsApp link to ${inv.customer.phone || 'the customer phone (missing)'}` })
    ]);
    const detail = h('input', { name: 'note', placeholder: 'Optional note (for example: sent by email)', maxlength: '200' });
    const out = message();
    const button = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Send');
    const form = h('form', { class: 'shipment-form inv2-send' }, [h('h4', { text: inv.status === 'sent' ? 'Send again' : 'Send to the customer' }), field('How', channel), field('Note', detail),
      h('p', { class: 'muted', text: 'SMS and WhatsApp send a private link to the PDF (valid 30 days) only to the phone saved on the invoice. If sending fails, the status does not change and the failure is kept in the history.' }), out, button]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      out.textContent = ''; button.disabled = true;
      try { await api('POST', `/api/invoices/${inv.id}/send`, { channel: channel.value, note: channel.value === 'manual' ? detail.value : undefined }); notify('Recorded as sent.', 'ok'); reload(); } catch (error) { button.disabled = false; fail(out, error); }
    });
    return form;
  }

  function cancelCard(inv, note, reload) {
    const reason = h('input', { name: 'reason', required: true, maxlength: '300', placeholder: 'Why is it cancelled?' });
    const out = message();
    const form = h('form', { class: 'shipment-form inv2-cancel' }, [h('h4', { text: 'Cancel this invoice' }), field('Reason (required)', reason),
      h('p', { class: 'muted', text: inv.status === 'draft' ? 'A cancelled draft cannot be used again.' : 'A cancelled invoice stays on record and its number is never used again. The customer link stops working.' }), out,
      h('button', { class: 'btn btn-ghost', type: 'submit' }, 'Cancel invoice')]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!window.confirm('Cancel this invoice? This cannot be undone.')) return;
      out.textContent = '';
      try { await api('POST', `/api/invoices/${inv.id}/cancel`, { reason: reason.value }); notify('Invoice cancelled.', 'ok'); reload(); } catch (error) { fail(out, error); }
    });
    return form;
  }

  /* ---------- template and numbering (administrators) ---------- */
  async function renderSettings() {
    const view = root();
    view.replaceChildren(loading());
    let s;
    try { s = (await api('GET', '/api/invoices/settings')).settings; } catch (error) { view.replaceChildren(h('p', { class: 'shipment-form-message', text: error.message })); return; }
    const editable = can('invoices:approve');
    const input = (name, label, value, attrs = {}) => field(label, h('input', { name, value: value ?? '', disabled: !editable, ...attrs }));
    const out = message();
    const form = h('form', { class: 'shipment-form inv2-form' }, [
      h('h3', { text: 'Template & numbering' }),
      input('prefix', 'Number prefix (letters, digits, dash)', s.prefix, { maxlength: '12', required: true }),
      h('p', { class: 'muted', text: `Numbers look like ${s.prefix}-${new Date().getFullYear()}-000001, counted per year and never reused.` }),
      input('sellerName', 'Your company name', s.sellerName, { maxlength: '200' }), input('sellerAddress', 'Your address', s.sellerAddress, { maxlength: '300' }), input('sellerTaxId', 'Your tax ID', s.sellerTaxId, { maxlength: '60' }),
      input('taxLabel', 'Tax name (for example VAT)', s.taxLabel, { maxlength: '20' }), input('defaultTaxRate', 'Default tax rate %', s.defaultTaxRate, { inputmode: 'decimal' }),
      h('p', { class: 'muted', text: 'The default is 0%. Ask a lawyer or accountant which rate applies to your company before you change it.' }),
      input('defaultDueDays', 'Payment due after (days)', s.defaultDueDays, { inputmode: 'numeric' }),
      field('Bank / payment details', h('textarea', { name: 'bankDetails', rows: '3', maxlength: '500', disabled: !editable }, s.bankDetails || '')),
      input('footer', 'Footer text', s.footer, { maxlength: '300' }), out,
      h('div', { class: 'inv2-actions' }, [editable ? h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save') : h('span', { class: 'muted', text: 'Only a person who can approve invoices can change this.' }),
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => show('list') }, 'Back')])
    ]);
    form.elements.bankDetails.value = s.bankDetails || '';
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      out.textContent = '';
      const f = form.elements;
      try {
        await api('PUT', '/api/invoices/settings', { prefix: f.prefix.value, sellerName: f.sellerName.value || null, sellerAddress: f.sellerAddress.value || null, sellerTaxId: f.sellerTaxId.value || null,
          taxLabel: f.taxLabel.value, defaultTaxRate: f.defaultTaxRate.value, defaultDueDays: f.defaultDueDays.value, bankDetails: f.bankDetails.value || null, footer: f.footer.value || null });
        notify('Saved.', 'ok'); show('list');
      } catch (error) { fail(out, error); }
    });
    view.replaceChildren(form);
  }

  window.VeyraInvoices = { render, open: (id) => show('detail', id) };
})();
