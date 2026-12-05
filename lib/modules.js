// Tenant module flags (stage 1): which business functions a company uses. Stored per company in
// tenants.enabled_modules as JSON ({ "rail": true, ... }).
//
//   NULL (every company that existed before this feature) = legacy full access: every module on, nothing taken away.
//   A company created after it starts with the minimal default set: the core modules only.
//
// Core modules are always on and cannot be switched off. Optional modules are switched in Team & settings → Modules.
// This is NOT the plan: plans (lib/plans.js, needsPlan) decide what a company has paid for; module flags decide what
// it wants to see. An optional module that needs a plan capability works only when both allow it.
const CORE = ['shipments', 'tracking', 'quotes', 'carriers', 'inbox', 'analytics'];

const OPTIONAL = [
  { key: 'multi_leg', label: 'Multi-leg loads', description: 'Loads with several legs (sea, air, rail, warehouse, last mile) and their schedules.' },
  { key: 'rail', label: 'Rail', description: 'Rail legs and rail notes (CIM / SMGS).', requires: ['multi_leg'] },
  { key: 'ocean', label: 'Ocean', description: 'Sea legs and bills of lading.', requires: ['multi_leg'] },
  { key: 'air', label: 'Air', description: 'Air legs and air waybills.', requires: ['multi_leg'] },
  { key: 'warehouse', label: 'Warehouse', description: 'Warehouse legs: receiving, storage days, release.', requires: ['multi_leg'] },
  { key: 'last_mile', label: 'Last mile', description: 'Last-mile legs and their delivery stops.', requires: ['multi_leg'] },
  { key: 'inventory', label: 'Inventory', description: 'Warehouses, zones and bins, products, stock in/out/transfer/count, low-stock alerts and stock reports.' },
  { key: 'cold_chain', label: 'Cold chain', description: 'Temperature ranges and readings on a load.' },
  { key: 'compliance', label: 'Customs & dangerous goods', description: 'Customs status, HS codes and dangerous-goods details on a load.' },
  { key: 'vault_ai', label: 'Document reading (VAULT AI)', description: 'AI reads CMR, POD, B/L, AWB and rail notes and compares them with the load. Files are always kept.', plan: 'ai' },
  { key: 'automations', label: 'Automations', description: 'Automation Studio, the AI Command Center and the automation switches.' }
];

const CORE_LABELS = { shipments: 'Shipments', tracking: 'Tracking', quotes: 'Quotes', carriers: 'Carriers', inbox: 'Inbox & tasks', analytics: 'Analytics' };
const OPTIONAL_KEYS = OPTIONAL.map((module) => module.key);
const KEYS = [...CORE, ...OPTIONAL_KEYS];

// Leg modes that belong to a module (ROAD is part of shipments).
const MODE_MODULE = { RAIL: 'rail', OCEAN: 'ocean', AIR: 'air', WAREHOUSE: 'warehouse', LAST_MILE: 'last_mile' };
// Hash views that belong to an optional module.
const VIEW_MODULE = { command: 'automations', automation: 'automations' };

const all = (value) => Object.fromEntries(KEYS.map((key) => [key, value]));
// What a company created from now on starts with: the core only.
const NEW_TENANT_DEFAULT = Object.fromEntries(KEYS.map((key) => [key, CORE.includes(key)]));
const storedDefault = () => JSON.stringify(Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, false])));

// The stored value as a full { key: boolean } map. NULL = legacy: everything on. A stored value that cannot be read
// is treated as legacy too, so a damaged row never takes a function away from a company by surprise.
function resolve(stored) {
  if (stored === null || stored === undefined || stored === '') return { ...all(true), legacy: true };
  let parsed = stored;
  if (typeof stored === 'string') {
    try {
      parsed = JSON.parse(stored);
    } catch (_) {
      return { ...all(true), legacy: true };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...all(true), legacy: true };
  const result = { ...NEW_TENANT_DEFAULT };
  for (const key of OPTIONAL_KEYS) if (typeof parsed[key] === 'boolean') result[key] = parsed[key];
  for (const key of CORE) result[key] = true;
  // A sub-module needs its parent (rail needs multi_leg): without it, it is off.
  for (const module of OPTIONAL) if ((module.requires || []).some((parent) => !result[parent])) result[module.key] = false;
  return { ...result, legacy: false };
}

class ModuleInputError extends Error {}

// A change sent by an administrator. Must be a JSON object of known keys with true/false values; core modules cannot be
// switched off. Throws ModuleInputError (the route answers 400).
function validateChange(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ModuleInputError('Send { "modules": { "rail": true, ... } }.');
  const entries = Object.entries(body);
  if (!entries.length) throw new ModuleInputError('Name at least one module.');
  for (const [key, value] of entries) {
    if (!KEYS.includes(key)) throw new ModuleInputError(`Unknown module "${String(key).slice(0, 40)}". Known: ${KEYS.join(', ')}.`);
    if (typeof value !== 'boolean') throw new ModuleInputError(`"${key}" must be true or false.`);
    if (CORE.includes(key) && value === false) throw new ModuleInputError(`${CORE_LABELS[key]} is a core module and is always on.`);
  }
  return Object.fromEntries(entries.filter(([key]) => OPTIONAL_KEYS.includes(key)));
}

// The next stored value: the stored switches with the change applied (only optional keys are stored). The stored
// switch of a child is kept while its parent is off, so switching multi_leg back on brings ocean back as it was.
// stored: the raw column (NULL for a legacy company, whose switches start all on).
function nextStored(stored, changes) {
  let raw = null;
  try {
    raw = typeof stored === 'string' && stored ? JSON.parse(stored) : (stored && typeof stored === 'object' ? stored : null);
  } catch (_) {
    raw = null;
  }
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const next = Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, base ? base[key] === true : true]));
  Object.assign(next, changes);
  return JSON.stringify(next);
}

// What the screens show: every module, its state, and (separately) whether the plan includes what it needs.
function describe(enabled, planCapabilities = []) {
  return [
    ...CORE.map((key) => ({ key, label: CORE_LABELS[key], core: true, enabled: true, requires: [], plan: null, planIncluded: true })),
    ...OPTIONAL.map((module) => ({
      key: module.key, label: module.label, description: module.description, core: false, enabled: Boolean(enabled[module.key]),
      requires: module.requires || [], plan: module.plan || null, planIncluded: module.plan ? planCapabilities.includes(module.plan) : true
    }))
  ];
}

const LABELS = { ...CORE_LABELS, ...Object.fromEntries(OPTIONAL.map((module) => [module.key, module.label])) };

module.exports = { CORE, OPTIONAL, OPTIONAL_KEYS, KEYS, LABELS, MODE_MODULE, VIEW_MODULE, NEW_TENANT_DEFAULT, storedDefault, resolve, validateChange, nextStored, describe, ModuleInputError };
