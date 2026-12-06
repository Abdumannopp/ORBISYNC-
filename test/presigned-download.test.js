// Stage 4: short-lived presigned R2 download links. Query-string SigV4 checked against AWS's published example;
// at most 300 seconds; only after the user's access to the load and document is checked; the key, bucket and company
// come from the database, never from the request; always an attachment with a safe type; never logged.
// A fake bucket checks every presigned GET's signature and expiry, so no real R2 account is needed.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-presign-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'p.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false',
  DOCUMENT_STORAGE: 'r2', DOCUMENT_ENCRYPTION_KEY: '', R2_ACCESS_KEY_ID: 'test-access', R2_SECRET_ACCESS_KEY: 'test-secret', R2_BUCKET: 'veyra-docs'
});

const blobStore = require('../lib/blob-store');
const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');

// The fake bucket. Header-signed PUT/GET as in document-storage.test.js; presigned GET checked from its query.
const objects = new Map();
const seen = { presigned: 0, refused: 0 };
const bucket = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const target = new URL(`http://${req.headers.host}${req.url}`);
    const objectPath = target.pathname;
    if (target.searchParams.has('X-Amz-Signature')) {
      const q = Object.fromEntries(target.searchParams.entries());
      const when = new Date(q['X-Amz-Date'].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
      const extraQuery = Object.fromEntries(Object.entries(q).filter(([name]) => name.startsWith('response-')));
      let expected = '';
      try {
        expected = blobStore.presignUrl({ url: `http://${req.headers.host}${objectPath}`, accessKeyId: 'test-access', secretAccessKey: 'test-secret', now: when, expiresSeconds: Number(q['X-Amz-Expires']), extraQuery, maxSeconds: 604800 });
      } catch (_) { /* refused below */ }
      const expired = Date.now() > when.getTime() + Number(q['X-Amz-Expires']) * 1000;
      if (!expected || new URL(expected).searchParams.get('X-Amz-Signature') !== q['X-Amz-Signature'] || expired) {
        seen.refused += 1;
        return res.writeHead(403).end();
      }
      seen.presigned += 1;
      if (!objects.has(objectPath)) return res.writeHead(404).end();
      return res.writeHead(200, { 'content-disposition': q['response-content-disposition'], 'content-type': q['response-content-type'] }).end(objects.get(objectPath));
    }
    const signed = Object.fromEntries(['content-type', 'content-length'].filter((name) => req.headers[name] && req.method === 'PUT').map((name) => [name, req.headers[name]]));
    const now = new Date(req.headers['x-amz-date'].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
    const check = blobStore.signRequest({ method: req.method, url: target.href, headers: signed, body, accessKeyId: 'test-access', secretAccessKey: 'test-secret', now });
    if (check.authorization !== req.headers.authorization) return res.writeHead(403).end();
    if (req.method === 'PUT') objects.set(objectPath, body);
    if (req.method === 'GET') return objects.has(objectPath) ? res.writeHead(200).end(objects.get(objectPath)) : res.writeHead(404).end();
    return res.writeHead(200).end();
  });
});

let app; let server; let base; let admin; let other; let load; let otherLoad; let doc;
const call = (cookie, method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
const json = async (...args) => { const res = await call(...args); return { status: res.status, body: await res.json() }; };
const pdf = (marker) => Buffer.concat([Buffer.from(`%PDF-1.4\n% ${marker}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`), Buffer.alloc(64, 1)]);
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}
const newLoad = async (cookie, customer) => ({ id: (await json(cookie, 'POST', '/api/shipments', { customer, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 18000, equipment: 'Reefer' })).body.shipment.id });

before(async () => {
  await new Promise((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  process.env.R2_ENDPOINT = `http://127.0.0.1:${bucket.address().port}`;
  blobStore.resetForTests();
  ({ app } = require('../server'));
  await require('../server').initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Other Freight', adminName: 'Olga', adminEmail: 'olga@other.example', adminPassword: 'OtherPass2026' });
  other = await login('olga@other.example', 'OtherPass2026');
  load = await newLoad(admin, 'Presign Co');
  otherLoad = await newLoad(other, 'Their Co');
  const res = await fetch(`${base}/api/shipments/${load.id}/documents?type=cmr&filename=${encodeURIComponent('cmr "march".pdf')}`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: admin }, body: pdf('one') });
  assert.equal(res.status, 201);
  doc = (await res.json()).document;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  bucket.closeAllConnections();
  await new Promise((resolve) => bucket.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('query-string SigV4 matches AWS\'s published presigned GET example', () => {
  // docs.aws.amazon.com AmazonS3 sigv4-query-string-auth, "An Example": GET /test.txt, 24 hours.
  const url = blobStore.presignUrl({
    url: 'https://examplebucket.s3.amazonaws.com/test.txt', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z'), expiresSeconds: 86400, maxSeconds: 604800
  });
  assert.equal(new URL(url).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  assert.match(url, /X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request/);
});

test('the lifetime is at most 300 seconds, and only a document key can be signed', () => {
  const store = blobStore.createR2Store({ endpoint: 'https://r2.example', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' });
  const key = `documents/t1/s2/${'a'.repeat(64)}`;
  assert.equal(new URL(store.presignGet(key, { filename: 'x.pdf', mime: 'application/pdf' })).searchParams.get('X-Amz-Expires'), '300');
  assert.throws(() => store.presignGet(key, { expiresSeconds: 301 }), /1\.\.300/);
  assert.throws(() => store.presignGet(key, { expiresSeconds: 0 }), /1\.\.300/);
  assert.throws(() => blobStore.presignUrl({ url: 'https://r2.example/b/k', accessKeyId: 'a', secretAccessKey: 's', expiresSeconds: 3600 }), /1\.\.300/);
  for (const bad of ['documents/t1/s2/../../other', '/etc/passwd', 'documents/t1/s2/abc', `x/${key}`]) assert.throws(() => store.presignGet(bad), /Not a document storage key/);
  // Always an attachment; an unknown or risky type becomes a plain download.
  const html = new URL(store.presignGet(key, { filename: '<script>.html', mime: 'text/html' })).searchParams;
  assert.equal(html.get('response-content-type'), 'application/octet-stream');
  assert.equal(html.get('response-content-disposition'), 'attachment; filename="_script_.html"');
});

test('a presigned link is given only for the user\'s own document, with the key from the database; it downloads as an attachment', async () => {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const level of Object.keys(original)) console[level] = (...args) => { lines.push(args.join(' ')); };
  let res;
  try {
    // Request parameters naming another company, key or bucket are ignored.
    res = await json(admin, 'GET', `/api/shipments/${load.id}/documents/${doc.id}/download-url?tenantId=999&storageKey=documents/t999/s1/${'b'.repeat(64)}&bucket=evil`);
  } finally {
    Object.assign(console, original);
  }
  assert.equal(res.status, 200);
  assert.equal(res.body.mode, 'presigned');
  assert.equal(res.body.expiresIn, 300);
  const url = new URL(res.body.url);
  const row = await runAsSystem(() => database.sql.get('SELECT storage_key AS key, tenant_id AS tenantId FROM documents WHERE id = ?', [doc.id]));
  assert.equal(url.pathname, `/veyra-docs/${row.key}`, 'the key and bucket come from the database and the server settings');
  assert.match(row.key, new RegExp(`^documents/t${row.tenantId}/`));
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(url.searchParams.get('response-content-disposition'), 'attachment; filename="cmr march.pdf"');
  assert.equal(url.searchParams.get('response-content-type'), 'application/pdf');
  const file = await fetch(url);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf('one'));
  // The link is signed: changing it (another object, a longer life, an inline disposition) is refused by the bucket.
  for (const [name, value] of [['X-Amz-Expires', '86400'], ['response-content-disposition', 'inline']]) {
    const changed = new URL(url);
    changed.searchParams.set(name, value);
    assert.equal((await fetch(changed)).status, 403, name);
  }
  // Nothing about the link reached the logs or the activity log.
  assert.ok(!lines.some((line) => /X-Amz-Signature|X-Amz-Credential|test-secret/.test(line)), lines.join('\n'));
  const audits = await runAsSystem(() => database.sql.all('SELECT detail FROM audit_log'));
  assert.ok(!audits.some((entry) => /X-Amz|veyra-docs|documents\/t\d/.test(String(entry.detail || ''))));
});

test('another company, a guessed id or a wrong load gets nothing', async () => {
  assert.equal((await json(other, 'GET', `/api/shipments/${load.id}/documents/${doc.id}/download-url`)).status, 404, 'another company');
  assert.equal((await json(other, 'GET', `/api/shipments/${otherLoad.id}/documents/${doc.id}/download-url`)).status, 404, 'its own load, our document id');
  assert.equal((await json(admin, 'GET', `/api/shipments/${otherLoad.id}/documents/${doc.id}/download-url`)).status, 404, 'a load of another company');
  assert.equal((await json(admin, 'GET', `/api/shipments/${load.id}/documents/999999/download-url`)).status, 404);
  assert.equal((await json(admin, 'GET', `/api/shipments/${load.id}/documents/abc/download-url`)).status, 400);
  assert.equal((await call(null, 'GET', `/api/shipments/${load.id}/documents/${doc.id}/download-url`)).status, 401, 'signed in only');
});

test('files encrypted by ORBISYNC, or kept in the database, use the server download instead', async () => {
  process.env.DOCUMENT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  try {
    const res = await json(admin, 'GET', `/api/shipments/${load.id}/documents/${doc.id}/download-url`);
    assert.deepEqual([res.body.mode, res.body.url], ['server', `/api/shipments/${load.id}/documents/${doc.id}/file`]);
  } finally {
    process.env.DOCUMENT_ENCRYPTION_KEY = '';
  }
  process.env.DOCUMENT_STORAGE = 'database';
  blobStore.resetForTests();
  try {
    const stored = await fetch(`${base}/api/shipments/${load.id}/documents?type=pod&filename=pod.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: admin }, body: pdf('db') });
    const dbDoc = (await stored.json()).document;
    const res = await json(admin, 'GET', `/api/shipments/${load.id}/documents/${dbDoc.id}/download-url`);
    assert.equal(res.body.mode, 'server');
    const file = await call(admin, 'GET', res.body.url);
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-disposition'), /^attachment/);
  } finally {
    process.env.DOCUMENT_STORAGE = 'r2';
    blobStore.resetForTests();
  }
});
