// Break-glass: removes one person's two-factor setup and signs them out everywhere, for when the only administrator
// lost the phone AND the backup codes (no one else can reset them). Run on the server, with the same DATABASE_URL /
// DATABASE_PATH as the app. It needs a person at the keyboard: nothing changes without --apply AND typing the email again.
//   node scripts/reset-mfa.js --email someone@example.com            (dry run: shows what would happen)
//   node scripts/reset-mfa.js --email someone@example.com --apply --confirm someone@example.com
// Prints no key, code or hash. The action is written to the company's activity log.
const database = require('../database');
const mfa = require('../lib/mfa');
const { runAsSystem } = require('../lib/tenant-context');

function arg(name, argv = process.argv) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; }

async function resetMfa({ email, apply = false, confirm = null }) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) throw new Error('Give the person with --email.');
  return runAsSystem(async () => {
    const user = await database.sql.get('SELECT id, tenant_id AS tenantId, email FROM users WHERE LOWER(email) = ?', [clean]);
    if (!user) throw new Error('No such person.');
    const status = await mfa.status(user.id);
    if (!status.enabled && !status.pending) return { found: true, changed: false, message: 'This person has no two-factor setup. Nothing to do.' };
    if (!apply) return { found: true, changed: false, message: 'Dry run: nothing changed. Add --apply --confirm <email> to reset.' };
    if (String(confirm || '').trim().toLowerCase() !== clean) throw new Error('Type the same email after --confirm to go ahead.');
    await mfa.remove(user.id);
    await database.revokeUserSessionsExcept(user.id, null);
    await database.recordAudit(user.tenantId, { actorId: null, action: 'mfa.reset_cli', detail: user.email });
    return { found: true, changed: true, message: 'Two-factor was removed and the person is signed out everywhere. They can sign in with the password and set it up again.' };
  });
}

module.exports = { resetMfa };

if (require.main === module) {
  database.initialize()
    .then(() => resetMfa({ email: arg('email'), apply: process.argv.includes('--apply'), confirm: arg('confirm') }))
    .then((result) => { console.log(result.message); process.exit(0); })
    .catch((error) => { console.error(error.message); process.exit(1); });
}
