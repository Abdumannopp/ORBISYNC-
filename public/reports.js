/* =========================================================
   ORBISYNC — Reports: money, customers, carriers, routes, receivables, operations and warehouse, for a chosen period.
   Screens for /api/reports (docs/API_V1.md). Each report arrives with its own formulas, coverage and notes, and they are
   shown as they come. CSV downloads from the server; "Print / PDF" uses the browser's print dialog (save as PDF there).
   Relies on helpers from script.js: getAuthHeaders, hasPermission, notify. Builds everything with DOM calls.
   ========================================================= */
(function () {
  const state = { list: null, name: 'overview', from: '', to: '' };
  const root = () => document.getElementById('reportsView');
  const iso = (d) => d.toISOString().slice(0, 10);
  const TITLES = { overview: 'Overview', customers: 'Customers', carriers: 'Carriers', lanes: 'Routes', receivables: 'Receivables', operations: 'Operations', warehouse: 'Warehouse' };
  const NOTES = {
    overview: 'Revenue, carrier cost and gross margin of delivered loads, by month.', customers: 'Which customers bring revenue and margin.',
    carriers: 'What you pay each carrier and how on time they are.', lanes: 'Which routes earn the most.',
    receivables: 'Money customers still owe you, by age. Not limited to the period.', operations: 'Delivered loads and on-time delivery.',
    warehouse: 'Stock on hand, reserved and available, and movements.'
  };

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
  async function api(url) {
    const response = await fetch(url, { headers: getAuthHeaders() });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'The request failed.');
    return data;
  }
  const query = () => `?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`;
  const fmt = (value, type, currency) => {
    if (value === null || value === undefined || value === '') return '—';
    if (type === 'money') return `${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
    if (type === 'percent') return `${value}%`;
    if (type === 'number') return Number(value).toLocaleString();
    return String(value);
  };
  const KPI_LABELS = {
    loadsDelivered: 'Loads delivered', revenue: 'Revenue', cost: 'Carrier cost', margin: 'Gross margin', marginPct: 'Margin %', coverage: 'Coverage %',
    onTimeRate: 'On time %', receivableOpen: 'Owed to you', payableOpen: 'You owe carriers', loadsOpen: 'Open loads', onHand: 'On hand', reserved: 'Reserved',
    available: 'Available', lowStock: 'Low stock items'
  };
  const KPI_TYPE = { marginPct: 'percent', coverage: 'percent', onTimeRate: 'percent', revenue: 'money', cost: 'money', margin: 'money', receivableOpen: 'money', payableOpen: 'money' };

  function table(columns, rows, currency) {
    if (!rows.length) return h('p', { class: 'muted', text: 'Nothing in this period.' });
    return h('div', { class: 'table-wrap' }, [h('table', { class: 'report-table' }, [
      h('thead', {}, [h('tr', {}, columns.map((c) => h('th', { text: c.label, class: c.type === 'text' ? '' : 'num' })))]),
      h('tbody', {}, rows.map((row) => h('tr', {}, columns.map((c) => h('td', { class: c.type === 'text' ? '' : 'num', text: fmt(row[c.key], c.type, currency) })))))
    ])]);
  }

  function draw(report) {
    const t = report.totals || {};
    const cards = Object.keys(t).filter((k) => KPI_LABELS[k]).map((k) => h('div', { class: 'report-kpi' }, [h('span', { class: 'muted', text: KPI_LABELS[k] }), h('strong', { text: fmt(t[k], KPI_TYPE[k] || 'number', report.currency) })]));
    const how = h('details', { class: 'report-how' }, [
      h('summary', { text: 'How this is calculated' }),
      h('ul', {}, report.formulas.map((f) => h('li', { text: f })))
    ]);
    return [
      h('div', { class: 'report-kpis' }, cards),
      report.notes.length ? h('div', { class: 'report-notes', role: 'note' }, report.notes.map((n) => h('p', { text: n }))) : null,
      table(report.columns, report.rows, report.currency),
      report.details ? h('div', {}, [h('h3', { text: report.details.title }), table(report.details.columns, report.details.rows, report.currency)]) : null,
      how
    ];
  }

  async function load(body) {
    body.replaceChildren(h('p', { class: 'muted', text: 'Loading…' }));
    try {
      const { report } = await api(`/api/reports/${state.name}${query()}`);
      body.replaceChildren(h('h3', { class: 'report-print-title', text: `${TITLES[state.name]}: ${report.period.from} to ${report.period.to}` }), ...draw(report).filter(Boolean));
    } catch (error) {
      body.replaceChildren(h('p', { class: 'shipment-form-message', role: 'alert', text: error.message }));
    }
  }

  async function download() {
    try {
      const response = await fetch(`/api/reports/${state.name}${query()}&format=csv`, { headers: getAuthHeaders() });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || 'The download failed.');
      const url = URL.createObjectURL(await response.blob());
      const link = h('a', { href: url, download: `report-${state.name}.csv` });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { if (typeof notify === 'function') notify(error.message, 'error'); }
  }

  async function render() {
    const container = root();
    if (!container) return;
    if (typeof hasPermission === 'function' && !hasPermission('analytics:read')) {
      container.replaceChildren(h('p', { class: 'muted', text: 'Reports are available to managers and administrators.' }));
      return;
    }
    if (!state.to) { const now = new Date(); state.to = iso(now); state.from = iso(new Date(now.getTime() - 29 * 86400000)); }
    try { state.list = (await api('/api/reports')).reports; } catch (error) { container.replaceChildren(h('p', { class: 'muted', text: error.message })); return; }
    if (!state.list.includes(state.name)) state.name = state.list[0];
    const body = h('div', { class: 'report-body' });
    const from = h('input', { type: 'date', value: state.from, 'aria-label': 'From' });
    const to = h('input', { type: 'date', value: state.to, 'aria-label': 'To' });
    const apply = () => { if (from.value && to.value) { state.from = from.value; state.to = to.value; load(body); } };
    from.addEventListener('change', apply); to.addEventListener('change', apply);
    const tabs = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Report' }, state.list.map((name) => h('button', {
      type: 'button', class: name === state.name ? 'active' : '', 'aria-pressed': name === state.name ? 'true' : 'false',
      onclick: () => { state.name = name; render(); }, text: TITLES[name] || name
    })));
    container.replaceChildren(
      tabs, h('p', { class: 'muted', text: NOTES[state.name] || '' }),
      h('div', { class: 'report-bar' }, [from, h('span', { text: 'to' }), to, h('button', { type: 'button', class: 'btn ghost', text: 'Download CSV', onclick: download }), h('button', { type: 'button', class: 'btn ghost', text: 'Print / PDF', onclick: () => window.print() })]),
      body
    );
    load(body);
  }

  window.VeyraReports = { render };
})();
