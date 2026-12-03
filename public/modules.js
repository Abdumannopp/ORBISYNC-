/* =========================================================
   VEYRA — modules a company uses (Team & settings → Modules)
   Loaded before script.js. Keeps the company's enabled modules, hides the side-menu links of switched-off modules,
   tells the hash router which views are allowed, and draws the Modules panel in Team & settings.
   The list and defaults come from the server (lib/modules.js): shipments, vault, tracking and quotes on; rail,
   warehouse, last mile and cold chain off until an administrator switches them on.
   This only decides what is SHOWN; switched-off data is kept and comes back when the module is switched on.
   ========================================================= */
(function () {
  // Used before the server answered (or when signed out): the same defaults as the server.
  const DEFAULTS = { shipments: true, vault: true, tracking: true, quotes: true, rail: false, warehouse: false, last_mile: false, cold_chain: false };
  // Hash views and side-menu entries that belong to a module. Views not listed here belong to no module.
  const VIEW_MODULE = { shipments: 'shipments', tracking: 'tracking', quotes: 'quotes', vault: 'vault' };
  let enabled = { ...DEFAULTS };

  const isOn = (key) => enabled[key] !== false;

  function set(map) {
    enabled = { ...DEFAULTS, ...(map && typeof map === 'object' ? map : {}) };
    apply();
    // The page may already show a view that is now switched off (opened before the company's setting arrived, or
    // switched off just now): route again, and the router moves to the dashboard.
    const view = (window.location.hash.replace(/^#\/?/, '').split('?')[0]) || 'dashboard';
    if (!viewAllowed(view)) window.dispatchEvent(new HashChangeEvent('hashchange'));
  }

  // Side menu: every link with data-module follows its module.
  function apply() {
    document.querySelectorAll('.side-nav [data-module]').forEach((link) => {
      const on = isOn(link.dataset.module);
      link.classList.toggle('hidden', !on);
      if (on) link.removeAttribute('aria-hidden');
      else link.setAttribute('aria-hidden', 'true');
    });
  }

  // The router asks before showing a view: a switched-off module's view is not opened.
  function viewAllowed(view) {
    const key = VIEW_MODULE[view];
    return !key || isOn(key);
  }

  const text = (tag, className, value) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  };
  async function api(method, url, body) {
    const response = await fetch(url, { method, headers: getAuthHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'The request failed.');
    return data;
  }

  function render(box, data) {
    const list = text('div', 'modules-list');
    for (const module of data.modules) {
      const label = text('label', 'module-row');
      const box1 = Object.assign(document.createElement('input'), { type: 'checkbox', checked: module.enabled, disabled: !data.canChange || module.required });
      box1.dataset.module = module.key;
      const name = text('strong', '', module.label);
      const about = text('small', 'muted', module.required ? `${module.description} Always on.` : module.description);
      label.append(box1, name, about);
      box1.addEventListener('change', async () => {
        box1.disabled = true;
        try {
          const saved = await api('PUT', '/api/settings/modules', { modules: { [module.key]: box1.checked } });
          set(saved.enabled);
          render(box, saved);
          notify(`${module.label} ${box1.checked ? 'switched on' : 'switched off'}.`, 'ok');
        } catch (error) {
          box1.checked = !box1.checked;
          box1.disabled = false;
          notify(error.message, 'error');
        }
      });
      list.append(label);
    }
    box.querySelector('[data-modules-body]').replaceChildren(list, text('small', 'muted', 'Switching a module off only hides it; its data is kept and comes back when it is switched on.'));
  }

  async function show() {
    const box = document.getElementById('modulesPanel');
    if (!box) return;
    if (typeof hasPermission !== 'function' || !hasPermission('users:read')) {
      box.classList.add('hidden');
      return;
    }
    try {
      const data = await api('GET', '/api/settings/modules');
      set(data.enabled);
      render(box, data);
      box.classList.remove('hidden');
    } catch (_) {
      box.classList.add('hidden');
    }
  }

  window.VeyraModules = { set, apply, isOn, viewAllowed, show, DEFAULTS };
})();
