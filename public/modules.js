/* =========================================================
   ORBISYNC — tenant module flags on the screens (stage 1)
   Loaded before script.js. Keeps the company's modules (from /api/me), hides what belongs to a switched-off module
   (side-menu links and any element marked data-module="..."), tells the router which views are allowed, and draws
   the Modules panel in Team & settings. The server checks the same flags on every write (403 MODULE_DISABLED);
   hiding here is only so nobody is offered what they cannot use.
   ========================================================= */
(function () {
  // Signed out (or before /api/me answered): nothing is hidden; the server is the check.
  let enabled = null;
  // Hash views that belong to an optional module.
  const VIEW_MODULE = { command: 'automations', automation: 'automations' };
  const LABELS = {
    multi_leg: 'Multi-leg loads', rail: 'Rail', ocean: 'Ocean', air: 'Air', warehouse: 'Warehouse', last_mile: 'Last mile',
    cold_chain: 'Cold chain', compliance: 'Customs & dangerous goods', vault_ai: 'Document reading (VAULT AI)', automations: 'Automations'
  };
  // Leg modes that belong to a module.
  const MODE_MODULE = { RAIL: 'rail', OCEAN: 'ocean', AIR: 'air', WAREHOUSE: 'warehouse', LAST_MILE: 'last_mile' };

  const isOn = (key) => !enabled || enabled[key] !== false;

  function set(map) {
    const view = (window.location.hash.replace(/^#\/?/, '').split('?')[0]) || 'dashboard';
    const before = viewAllowed(view);
    enabled = map && typeof map === 'object' ? { ...map } : null;
    apply();
    // Only when the page that is open belongs to a module that just changed: route again, so it shows the
    // "Module disabled" note (or its content again). Other pages (Settings itself) are not re-rendered.
    if (moduleOfView(view) && before !== viewAllowed(view) && typeof window.VeyraViews?.refreshRoute === 'function') window.VeyraViews.refreshRoute();
  }

  // Everything marked with a module follows it: side-menu links, load-window sections, buttons and select options.
  function apply(root = document) {
    root.querySelectorAll('[data-module]').forEach((node) => {
      const on = node.dataset.module.split(' ').every(isOn);
      node.classList.toggle('module-off', !on);
      if (node.tagName === 'OPTION') node.disabled = !on;
      if (on) node.removeAttribute('aria-hidden');
      else node.setAttribute('aria-hidden', 'true');
    });
  }

  const moduleOfView = (view) => VIEW_MODULE[view] || null;
  const viewAllowed = (view) => !moduleOfView(view) || isOn(moduleOfView(view));
  const modeAllowed = (mode) => (mode === 'ROAD' || isOn('multi_leg')) && (!MODE_MODULE[mode] || isOn(MODE_MODULE[mode]));

  // Shown instead of a switched-off module's page (or of an action that needs it).
  function disabledNote(key) {
    const box = document.createElement('div');
    box.className = 'card empty-state wide module-disabled';
    box.setAttribute('role', 'status');
    const title = document.createElement('strong');
    title.textContent = 'Module disabled — ask your administrator';
    const text = document.createElement('p');
    text.textContent = `${LABELS[key] || key} is switched off for your company. An administrator can switch it on in Team & settings → Modules.`;
    box.append(title, text);
    if (typeof hasPermission === 'function' && hasPermission('settings:write')) {
      const link = document.createElement('a');
      link.className = 'btn btn-primary small';
      link.href = '#/settings';
      link.textContent = 'Open Modules';
      box.append(link);
    }
    return box;
  }

  async function api(method, url, body) {
    const response = await fetch(url, { method, headers: getAuthHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'The request failed.');
    return data;
  }

  function render(box, data) {
    const body = box.querySelector('[data-modules-body]');
    const make = (tag, className, value) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (value !== undefined && value !== null) node.textContent = String(value);
      return node;
    };
    const list = make('div', 'modules-list');
    const section = (title, items) => {
      list.append(make('h4', '', title));
      for (const module of items) {
        const row = make('label', 'module-row');
        const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: module.enabled, disabled: module.core || !data.canChange });
        input.dataset.moduleKey = module.key;
        const missingParent = module.requires.find((parent) => !data.enabled[parent]);
        const notes = [
          module.core ? 'Core · always on' : null,
          missingParent ? `Needs ${LABELS[missingParent]} on` : null,
          module.plan && !module.planIncluded ? 'Not in your plan: it stays unavailable even when switched on' : null
        ].filter(Boolean).join(' · ');
        row.append(input, make('strong', '', module.label), make('small', 'muted', [module.description, notes].filter(Boolean).join(' ')));
        input.addEventListener('change', async () => {
          input.disabled = true;
          try {
            const saved = await api('PUT', '/api/settings/modules', { modules: { [module.key]: input.checked } });
            set(saved.enabled);
            render(box, saved);
            notify(`${module.label} ${input.checked ? 'switched on' : 'switched off'}.`, 'ok');
          } catch (error) {
            input.checked = !input.checked;
            input.disabled = false;
            notify(error.message, 'error');
          }
        });
        list.append(row);
      }
    };
    section('Core', data.modules.filter((module) => module.core));
    section('Optional', data.modules.filter((module) => !module.core));
    const footer = make('small', 'muted', data.canChange
      ? 'Switching a module off hides it and stops its changes; its data is kept and comes back when it is switched on.'
      : 'Only an administrator can change these.');
    body.replaceChildren(...(data.legacy ? [make('p', 'muted', 'Your company has every module on (it existed before modules could be switched). Switch off what you do not use to keep the menu short.')] : []), list, footer);
  }

  async function show() {
    const box = document.getElementById('modulesPanel');
    if (!box) return;
    try {
      const data = await api('GET', '/api/settings/modules');
      set(data.enabled);
      render(box, data);
      box.classList.remove('hidden');
    } catch (_) {
      box.classList.add('hidden');
    }
  }

  window.VeyraModules = { set, apply, isOn, viewAllowed, moduleOfView, modeAllowed, disabledNote, show, LABELS };
})();
