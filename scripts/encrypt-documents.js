// Encrypts old unencrypted documents (and re-encrypts after a key rotation).
// Dry run (changes nothing):  node scripts/encrypt-documents.js
// Real run, AFTER a backup:   node scripts/encrypt-documents.js --apply --backup-file /path/to/backup
// Writes a JSON report (--report <path>, default encrypt-report-<time>.json). Exit code 1 if any file failed or was unreadable.
require('dotenv').config();
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const apply = args.includes('--apply');

(async () => {
  const database = require('../database');
  const { runAsSystem } = require('../lib/tenant-context');
  const { encryptDocuments } = require('../lib/document-encryption');
  await database.initialize();
  const report = await runAsSystem(() => encryptDocuments({ sql: database.sql, apply, backupFile: flag('--backup-file') }));
  const path = flag('--report') || `encrypt-report-${Date.now()}.json`;
  fs.writeFileSync(path, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(`${report.mode}:`, JSON.stringify(report.counts));
  if (report.items.some((i) => i.result === 'unreadable')) console.error('WARNING: some files cannot be read with the configured keys. They were NOT changed. Find the right key (DOCUMENT_ENCRYPTION_KEY_PREVIOUS) or restore from backup.');
  console.log(`Report: ${path}`);
  process.exit(report.ok ? 0 : 1);
})().catch((error) => { console.error(error.message); process.exit(1); });
