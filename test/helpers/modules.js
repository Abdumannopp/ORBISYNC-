// Companies created in tests start with the minimal module set (core only), like every new company. Tests that use an
// optional function (legs, cold chain, customs, document reading, automations) on such a company switch the modules on
// first, as its administrator would in Team & settings → Modules.
const assert = require('node:assert/strict');
const { OPTIONAL_KEYS } = require('../../lib/modules');

async function enableAllModules(base, cookie) {
  const res = await fetch(`${base}/api/settings/modules`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ modules: Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, true])) })
  });
  assert.equal(res.status, 200, `switching the modules on failed: ${res.status}`);
}

module.exports = { enableAllModules };
