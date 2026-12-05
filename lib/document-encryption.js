// Encrypts documents saved before the key existed, and re-encrypts files after a key rotation.
// Safe by design: a dry run by default; --apply needs a backup file that exists; every file is
// verified (opened again and compared byte for byte) before and after it is changed; a file
// that cannot be read with the current or previous keys is reported and left exactly as it was.
const fs = require('node:fs');
const blobStore = require('./blob-store');

// kind: 'documents' (database row or object storage) and 'inbox' (email attachments, always in the row).
async function listTargets(sql) {
  const docs = await sql.all('SELECT id, tenant_id AS tenantId, storage_key AS storageKey, content FROM documents ORDER BY id');
  const inbox = await sql.all('SELECT id, tenant_id AS tenantId, content FROM inbox_attachments ORDER BY id');
  return [...docs.map((row) => ({ ...row, kind: 'documents' })), ...inbox.map((row) => ({ ...row, kind: 'inbox', storageKey: null }))];
}

async function readStored(row, store) {
  if (!row.storageKey) return Buffer.from(row.content || []);
  if (!store) throw new Error('object storage is not configured (DOCUMENT_STORAGE=r2)');
  const bytes = await store.get(row.storageKey);
  if (!bytes) throw new Error('file is missing from object storage');
  return bytes;
}

// Returns { mode, counts, items, ok }. Nothing is written unless apply is true.
async function encryptDocuments({ sql, apply = false, backupFile = null, rotate = true, store = blobStore.getStore() } = {}) {
  const key = blobStore.readKey();
  if (!key) throw new Error('DOCUMENT_ENCRYPTION_KEY must be set to run this.');
  const previous = blobStore.readPreviousKeys();
  if (apply) {
    if (!backupFile || !fs.existsSync(backupFile) || fs.statSync(backupFile).size === 0) {
      throw new Error('Refusing to change anything: pass --backup-file pointing to a database backup that exists.');
    }
  }
  const counts = { total: 0, alreadyEncrypted: 0, toEncrypt: 0, toRotate: 0, encrypted: 0, rotated: 0, unreadable: 0, failed: 0 };
  const items = [];
  for (const row of await listTargets(sql)) {
    counts.total += 1;
    const label = `${row.kind}#${row.id}`;
    let bytes;
    try { bytes = await readStored(row, store); } catch (error) {
      counts.unreadable += 1; items.push({ file: label, tenantId: row.tenantId, result: 'unreadable', reason: error.message }); continue;
    }
    if (!bytes.length) { counts.alreadyEncrypted += 0; items.push({ file: label, tenantId: row.tenantId, result: 'empty-skipped' }); continue; }
    const state = blobStore.classify(bytes, key, previous);
    if (state === 'unreadable') {
      counts.unreadable += 1; items.push({ file: label, tenantId: row.tenantId, result: 'unreadable', reason: 'key does not match; file left untouched' }); continue;
    }
    if (state === 'current') { counts.alreadyEncrypted += 1; continue; }
    if (state === 'previous' && !rotate) { counts.toRotate += 1; continue; }
    state === 'plain' ? (counts.toEncrypt += 1) : (counts.toRotate += 1);
    if (!apply) { items.push({ file: label, tenantId: row.tenantId, result: state === 'plain' ? 'would-encrypt' : 'would-rotate' }); continue; }
    try {
      const plain = blobStore.open(bytes, key, previous);
      const sealed = blobStore.seal(plain, key);
      if (!blobStore.open(sealed, key, []).equals(plain)) throw new Error('self-check failed before writing');
      if (row.storageKey) {
        await store.put(row.storageKey, sealed);
        const back = await store.get(row.storageKey);
        if (!back || !blobStore.open(back, key, []).equals(plain)) {
          await store.put(row.storageKey, bytes); // put the original back
          throw new Error('read-back check failed; original restored');
        }
      } else {
        const table = row.kind === 'documents' ? 'documents' : 'inbox_attachments';
        const result = await sql.run(`UPDATE ${table} SET content = ? WHERE id = ? AND tenant_id = ?`, [sealed, row.id, row.tenantId]);
        if (result.changes !== 1) throw new Error('row was not updated');
        const check = await sql.get(`SELECT content FROM ${table} WHERE id = ?`, [row.id]);
        if (!check || !blobStore.open(check.content, key, []).equals(plain)) {
          await sql.run(`UPDATE ${table} SET content = ? WHERE id = ?`, [bytes, row.id]);
          throw new Error('read-back check failed; original restored');
        }
      }
      state === 'plain' ? (counts.encrypted += 1) : (counts.rotated += 1);
      items.push({ file: label, tenantId: row.tenantId, result: state === 'plain' ? 'encrypted' : 'rotated' });
    } catch (error) {
      counts.failed += 1; items.push({ file: label, tenantId: row.tenantId, result: 'failed', reason: error.message });
    }
  }
  return { mode: apply ? 'apply' : 'dry-run', at: new Date().toISOString(), backupFile: apply ? backupFile : null, counts, items, ok: counts.failed === 0 && counts.unreadable === 0 };
}

module.exports = { encryptDocuments };
