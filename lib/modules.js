// The parts of VEYRA a company can switch on or off (Team & settings → Modules). Stored per company in
// tenants.enabled_modules as JSON ({ "rail": true, ... }); a module that is not in the JSON takes its default.
//
// Step 1 (this file): the setting, its API and what the screens SHOW (side menu and hash routes). The server does not
// yet refuse a switched-off module's API routes; that is a later step.
//
// views: the hash routes (#/<view>) a module owns. A module without views lives inside other screens (for example the
// rail, warehouse and last-mile legs in a load's window); its screens follow the setting in a later step.
const MODULES = [
  { key: 'shipments', label: 'Shipments', description: 'Loads, approvals and the load window.', default: true, required: true, views: ['shipments'], nav: ['shipments', 'approvals'] },
  { key: 'vault', label: 'Documents (VAULT)', description: 'CMR, proof of delivery and other papers on a load.', default: true, views: ['vault'], nav: ['vault'] },
  { key: 'tracking', label: 'Tracking', description: 'Global tracking map and positions.', default: true, views: ['tracking'], nav: ['tracking'] },
  { key: 'quotes', label: 'Quotes', description: 'Price quotes for customers.', default: true, views: ['quotes'], nav: ['quotes'] },
  { key: 'rail', label: 'Rail', description: 'Rail legs and rail waybills.', default: false, views: [], nav: [] },
  { key: 'warehouse', label: 'Warehouse', description: 'Warehouse stays: receipts, releases, storage days.', default: false, views: [], nav: [] },
  { key: 'last_mile', label: 'Last mile', description: 'Last-mile stops and proof of delivery per stop.', default: false, views: [], nav: [] },
  { key: 'cold_chain', label: 'Cold chain', description: 'Temperature ranges and readings.', default: false, views: [], nav: [] }
];

const KEYS = MODULES.map((module) => module.key);
const DEFAULTS = Object.fromEntries(MODULES.map((module) => [module.key, module.default]));

// The stored JSON (or nothing) as a full { key: boolean } map. Unknown keys and non-boolean values are ignored, so a
// broken or old value can never switch off a module by accident. Required modules are always on.
function resolve(stored) {
  let parsed = stored;
  if (typeof stored === 'string') {
    try {
      parsed = JSON.parse(stored);
    } catch (_) {
      parsed = null;
    }
  }
  const result = { ...DEFAULTS };
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of KEYS) if (typeof parsed[key] === 'boolean') result[key] = parsed[key];
  }
  for (const module of MODULES) if (module.required) result[module.key] = true;
  return result;
}

// A change sent by an administrator: { key: boolean, ... }. Returns { ok, changes } or { ok: false, error }.
function validateChange(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send { "modules": { "rail": true, ... } }.' };
  const entries = Object.entries(body);
  if (!entries.length) return { ok: false, error: 'Name at least one module.' };
  for (const [key, value] of entries) {
    const module = MODULES.find((item) => item.key === key);
    if (!module) return { ok: false, error: `Unknown module "${String(key).slice(0, 40)}". Known: ${KEYS.join(', ')}.` };
    if (typeof value !== 'boolean') return { ok: false, error: `"${key}" must be true or false.` };
    if (module.required && value === false) return { ok: false, error: `${module.label} is always on.` };
  }
  return { ok: true, changes: Object.fromEntries(entries) };
}

// What the screens need: every module with its state.
const describe = (enabled) => MODULES.map(({ key, label, description, required, views, nav }) => ({ key, label, description, required: Boolean(required), enabled: Boolean(enabled[key]), views, nav }));

module.exports = { MODULES, KEYS, DEFAULTS, resolve, validateChange, describe };
