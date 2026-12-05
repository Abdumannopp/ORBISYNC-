// Re-encrypts stored secrets (Twilio / mailbox / tracking-provider credentials) from the old JWT_SECRET-derived key to
// SECRETS_KEY. Safe by default: without --apply it only counts. Each value is checked to decrypt back to the same
// content before it is written, one row at a time; nothing is deleted and no value is printed.
//   SECRETS_KEY=<new> JWT_SECRET=<current> node scripts/rotate-secrets.js [--apply]
const secrets = require('../lib/secrets');
const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');

const TARGETS = [
  { table: 'tenants', column: 'messaging_config' },
  { table: 'tenants', column: 'imap_config' },
  { table: 'tracking_connections', column: 'secrets' }
];

async function rotate({ apply = false } = {}) {
  if (!process.env.SECRETS_KEY) throw new Error('Set SECRETS_KEY first (it must differ from JWT_SECRET).');
  if (process.env.SECRETS_KEY === process.env.JWT_SECRET) throw new Error('SECRETS_KEY must differ from JWT_SECRET.');
  const report = { checked: 0, old: 0, rotated: 0, unreadable: 0 };
  await runAsSystem(async () => {
    for (const { table, column } of TARGETS) {
      const rows = await database.sql.all(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`);
      for (const row of rows) {
        report.checked += 1;
        if (secrets.needsRotation(row.value)) {
          report.old += 1;
          if (!apply) continue;
          const plain = secrets.decrypt(row.value);
          const fresh = secrets.encrypt(plain);
          if (JSON.stringify(secrets.decrypt(fresh)) !== JSON.stringify(plain)) throw new Error(`Check failed for ${table} #${row.id}; nothing more was changed.`);
          await database.sql.run(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, [fresh, row.id]);
          report.rotated += 1;
        } else if (secrets.decrypt(row.value) === null) {
          report.unreadable += 1;
        }
      }
    }
  });
  return report;
}

module.exports = { rotate };

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  database.initialize()
    .then(() => rotate({ apply }))
    .then((report) => {
      console.log(`${apply ? 'Done' : 'Dry run (nothing changed)'}: ${JSON.stringify(report)}`);
      if (!apply && report.old) console.log('Run again with --apply to re-encrypt the old values.');
      process.exit(report.unreadable ? 2 : 0);
    })
    .catch((error) => { console.error(error.message); process.exit(1); });
}
