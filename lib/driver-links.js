// Driver link: one private link per load that the driver opens on a phone, with no app and no account.
// From it the driver can say "Loaded", "On the way" (with the phone's location) and "Delivered", and send photos of the
// signed proof of delivery (POD). Rules kept here (routes are in driver-routes.js):
//   - the link names one load of one company; only the sha256 of its secret is stored, it expires, and it can be
//     removed at any time (a new link removes the old one);
//   - the driver sees the route and dates of that load only: no prices, no customer, no phone numbers, no other loads;
//   - a tap made without signal is kept on the phone and sent later with a client id; the same id is applied once,
//     so a tap sent twice never moves a load twice or stores a photo twice;
//   - the status follows the normal rules (Dispatched → In Transit → Delivered); nothing here can cancel a load,
//     change a price, a carrier or a date;
//   - every company query names the company (tenant_id); on PostgreSQL row level security checks it again.
const crypto = require('node:crypto');
const database = require('../database');

const { sql } = database;
const DEFAULT_HOURS = 72;
const MAX_HOURS = 14 * 24;
const MAX_PHOTOS_PER_LINK = 10;
const TOKEN_RE = /^[a-f0-9]{48}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const KINDS = ['loaded', 'on_the_way', 'delivered'];
// Statuses in which the truck is booked and the driver may report.
const ACTIVE_STATUSES = ['Dispatched', 'In Transit', 'Exception'];
// A tap may be sent late (no signal), but not from the future or from before the link existed.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

class DriverLinkError extends Error {
  constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const isoNow = () => new Date().toISOString();

function readHours(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_HOURS;
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS) throw new DriverLinkError(`hours must be a whole number from 1 to ${MAX_HOURS}.`);
  return hours;
}

/* ---------- the dispatcher's side ---------- */

// Only a single-truck load with a booked truck gets a driver link.
async function loadForLink(tenantId, shipmentId) {
  const shipment = await database.getShipment(tenantId, shipmentId);
  if (!shipment) throw new DriverLinkError('Shipment not found.', 404);
  if (shipment.leg_mode === 'multi') throw new DriverLinkError('This load has several legs. A driver link is for a load with one truck.', 409);
  if (shipment.trip_id) throw new DriverLinkError(`This load travels on trip T-${shipment.trip_id}. A driver link is for a load with its own truck.`, 409);
  if (!ACTIVE_STATUSES.includes(shipment.status)) throw new DriverLinkError(`Book a truck first: a driver link is made for a load that is ${ACTIVE_STATUSES.join(', ')} (this one is ${shipment.status}).`, 409);
  return shipment;
}

// Makes a new link and removes any earlier one of the same load. The secret is returned once and never stored.
async function createLink(tenantId, shipmentId, actorId, { hours } = {}) {
  const valid = readHours(hours);
  await loadForLink(tenantId, shipmentId);
  const token = crypto.randomBytes(24).toString('hex');
  const now = isoNow();
  const expiresAt = new Date(Date.now() + valid * 3600000).toISOString();
  await database.withTransaction(async (tx) => {
    await tx.run('UPDATE driver_links SET revoked_at = ? WHERE tenant_id = ? AND shipment_id = ? AND revoked_at IS NULL', [now, tenantId, shipmentId]);
    await tx.run(
      'INSERT INTO driver_links (tenant_id, shipment_id, token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [tenantId, shipmentId, hashToken(token), expiresAt, actorId || null, now]
    );
  });
  return { token, expiresAt };
}

async function revokeLinks(tenantId, shipmentId) {
  if (!(await database.getShipment(tenantId, shipmentId))) throw new DriverLinkError('Shipment not found.', 404);
  const result = await sql.run('UPDATE driver_links SET revoked_at = ? WHERE tenant_id = ? AND shipment_id = ? AND revoked_at IS NULL', [isoNow(), tenantId, shipmentId]);
  return result.changes;
}

// For the load's page: whether a link works now, and what the driver has sent.
async function linkStatus(tenantId, shipmentId) {
  if (!(await database.getShipment(tenantId, shipmentId))) throw new DriverLinkError('Shipment not found.', 404);
  const row = await sql.get(
    `SELECT id, expires_at AS expiresAt, created_at AS createdAt, last_used_at AS lastUsedAt FROM driver_links
     WHERE tenant_id = ? AND shipment_id = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`,
    [tenantId, shipmentId]
  );
  const active = Boolean(row && row.expiresAt > isoNow());
  const reports = await sql.all(
    `SELECT kind, result, happened_at AS happenedAt, received_at AS receivedAt, lat, lng, document_id AS documentId FROM driver_reports
     WHERE tenant_id = ? AND shipment_id = ? AND result IS NOT NULL ORDER BY id DESC LIMIT 20`,
    [tenantId, shipmentId]
  );
  return {
    link: row ? { active, expiresAt: row.expiresAt, createdAt: row.createdAt, lastUsedAt: row.lastUsedAt || null } : null,
    reports: reports.map((report) => ({ ...report, lat: report.lat === null ? null : Number(report.lat), lng: report.lng === null ? null : Number(report.lng), documentId: report.documentId || null }))
  };
}

/* ---------- the driver's side (the caller runs this as the server first, then as the company) ---------- */

// The link behind a token, while it works. Runs before the company is known, so it reads only the link row.
async function findLink(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const row = await sql.get(
    'SELECT id, tenant_id AS tenantId, shipment_id AS shipmentId, expires_at AS expiresAt FROM driver_links WHERE token_hash = ? AND revoked_at IS NULL',
    [hashToken(token)]
  );
  if (!row || !(row.expiresAt > isoNow())) return null;
  return { id: Number(row.id), tenantId: Number(row.tenantId), shipmentId: Number(row.shipmentId), expiresAt: row.expiresAt };
}

// The load as the driver may see it, or null when the link no longer fits the load (cancelled, split into legs, on a trip).
async function driverView(link) {
  const shipment = await database.getShipment(link.tenantId, link.shipmentId);
  if (!shipment || shipment.status === 'Cancelled' || shipment.leg_mode === 'multi' || shipment.trip_id) return null;
  const tenant = await sql.get('SELECT name, timezone, locale FROM tenants WHERE id = ?', [link.tenantId]);
  const photos = await sql.get("SELECT COUNT(*) AS n FROM driver_reports WHERE link_id = ? AND kind = 'pod' AND result IS NOT NULL", [link.id]);
  const actions = {
    Dispatched: ['loaded', 'on_the_way', 'delivered', 'pod'],
    'In Transit': ['on_the_way', 'delivered', 'pod'],
    Exception: ['on_the_way', 'delivered', 'pod'],
    Delivered: ['pod']
  }[shipment.status] || [];
  return {
    company: tenant?.name || null,
    load: `SHP-${shipment.id}`,
    reference: shipment.reference || null,
    origin: shipment.origin,
    destination: shipment.destination,
    pickup: shipment.pickup,
    delivery: shipment.delivery,
    status: shipment.status,
    truckPlate: shipment.truck_plate || null,
    expiresAt: link.expiresAt,
    actions,
    photos: Number(photos?.n) || 0,
    maxPhotos: MAX_PHOTOS_PER_LINK,
    timeZone: tenant?.timezone || null,
    locale: tenant?.locale || null
  };
}

function readClientId(value) {
  if (typeof value !== 'string' || !CLIENT_ID_RE.test(value)) throw new DriverLinkError('clientId must be 8 to 64 letters, digits or dashes.');
  return value;
}

// When the tap happened on the phone. Late is fine (no signal); the future or before the link is not believed.
function readHappenedAt(value, link) {
  const now = Date.now();
  if (value === undefined || value === null || value === '') return new Date(now).toISOString();
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) throw new DriverLinkError('at must be a date and time (ISO 8601).');
  const created = Date.parse(link.createdAt || '') || 0;
  if (time > now + CLOCK_SKEW_MS || (created && time < created - CLOCK_SKEW_MS)) return new Date(now).toISOString();
  return new Date(Math.min(time, now)).toISOString();
}

function readPosition(body) {
  const present = (value) => value !== undefined && value !== null && value !== '';
  if (!present(body.lat) && !present(body.lng)) return null;
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    throw new DriverLinkError('lat and lng must be a real position.');
  }
  let accuracy = null;
  if (present(body.accuracy)) {
    accuracy = Number(body.accuracy);
    if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000) throw new DriverLinkError('accuracy must be metres from 0 to 100000.');
    accuracy = Math.round(accuracy);
  }
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, accuracy };
}

const minute = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
// "tapped 14:03 UTC, sent 14:40 UTC" when a tap waited for signal for more than two minutes.
function lateNote(happenedAt) {
  return Date.now() - Date.parse(happenedAt) > 2 * 60 * 1000 ? ` (tapped ${minute(happenedAt)}, sent ${minute(isoNow())})` : '';
}

// Claims the client id for this link. Returns the earlier answer when the same tap arrives again.
async function claim(link, clientId, kind, happenedAt, position) {
  const earlier = async () => sql.get('SELECT id, kind, result, document_id AS documentId FROM driver_reports WHERE link_id = ? AND client_id = ?', [link.id, clientId]);
  const seen = await earlier();
  if (seen) return { duplicate: true, row: seen };
  try {
    const inserted = await sql.run(
      'INSERT INTO driver_reports (tenant_id, shipment_id, link_id, client_id, kind, happened_at, received_at, lat, lng, accuracy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [link.tenantId, link.shipmentId, link.id, clientId, kind, happenedAt, isoNow(), position?.lat ?? null, position?.lng ?? null, position?.accuracy ?? null]
    );
    return { duplicate: false, id: inserted.id };
  } catch (error) {
    const row = await earlier();
    if (row) return { duplicate: true, row };
    throw error;
  }
}

async function settle(reportId, result, documentId = null) {
  await sql.run('UPDATE driver_reports SET result = ?, document_id = ? WHERE id = ?', [result, documentId, reportId]);
}
// A tap that failed is forgotten, so the phone may send it again.
async function release(reportId) {
  await sql.run('DELETE FROM driver_reports WHERE id = ? AND result IS NULL', [reportId]);
}
async function touch(link) {
  await sql.run('UPDATE driver_links SET last_used_at = ? WHERE id = ?', [isoNow(), link.id]);
}

const RESULT_TEXT = {
  loaded: 'Marked as loaded. Safe trip!',
  on_the_way: 'Location sent. Thank you.',
  on_the_way_no_position: 'Sent without a location (the phone did not share it).',
  delivered: 'Marked as delivered. Please send a photo of the signed delivery note.',
  already: 'Already recorded. Nothing changed.',
  ignored: 'The load has moved on, so this tap was not needed.',
  pod: 'Photo received. Thank you.'
};

// One place where the driver is now, on the load's tracking history (shown on the map like a GPS point).
async function addDriverPosition(link, position, label, note) {
  return database.withTransaction(async (tx) => {
    const shipment = await tx.get('SELECT id, status FROM shipments WHERE id = ? AND tenant_id = ?', [link.shipmentId, link.tenantId]);
    if (!shipment || !ACTIVE_STATUSES.includes(shipment.status)) return false;
    const location = `${position.lat.toFixed(5)}, ${position.lng.toFixed(5)}`;
    const text = `Driver link · ${label}${position.accuracy !== null ? ` · ±${position.accuracy} m` : ''}${note}`;
    const inserted = await tx.run(
      "INSERT INTO tracking_updates (shipment_id, actor_id, location, note, source, lat, lng) VALUES (?, NULL, ?, ?, 'driver', ?, ?)",
      [link.shipmentId, location, text.slice(0, 500), position.lat, position.lng]
    );
    // The same clock and format as every other tracking row (the database's own time).
    const created = await tx.get('SELECT created_at FROM tracking_updates WHERE id = ?', [inserted.id]);
    await tx.run('UPDATE shipments SET last_location = ?, last_tracked_at = ? WHERE id = ? AND tenant_id = ?', [location, created.created_at, link.shipmentId, link.tenantId]);
    return true;
  });
}

// Moves the load forward along the normal path. Returns the statuses it passed through.
async function moveTo(link, target, note) {
  const passed = [];
  // "Loaded" and "On the way" never clear a delay the office set (Exception); only "Delivered" ends it.
  const path = { 'In Transit': { Dispatched: ['In Transit'] }, Delivered: { Dispatched: ['In Transit', 'Delivered'], 'In Transit': ['Delivered'], Exception: ['In Transit', 'Delivered'] } }[target];
  const current = (await database.getShipment(link.tenantId, link.shipmentId))?.status;
  for (const status of (path && path[current]) || []) {
    await database.updateShipmentStatus(link.tenantId, link.shipmentId, status, null, note);
    passed.push(status);
  }
  return passed;
}

// A tap: { clientId, kind, at, lat, lng, accuracy }. Returns { applied, duplicate, result, message, statuses }.
async function report(link, body = {}) {
  const clientId = readClientId(body.clientId);
  const kind = body.kind;
  if (!KINDS.includes(kind)) throw new DriverLinkError(`kind must be one of: ${KINDS.join(', ')}.`);
  const position = readPosition(body);
  const linkRow = await sql.get('SELECT created_at AS createdAt FROM driver_links WHERE id = ?', [link.id]);
  const happenedAt = readHappenedAt(body.at, { createdAt: linkRow?.createdAt });
  const claimed = await claim(link, clientId, kind, happenedAt, position);
  if (claimed.duplicate) {
    return { applied: false, duplicate: true, result: claimed.row.result || 'pending', message: RESULT_TEXT.already, statuses: [] };
  }
  try {
    const shipment = await database.getShipment(link.tenantId, link.shipmentId);
    const late = lateNote(happenedAt);
    let result;
    let statuses = [];
    if (!shipment || !ACTIVE_STATUSES.includes(shipment.status)) {
      result = shipment?.status === 'Delivered' && kind === 'delivered' ? 'already' : 'ignored';
    } else if (kind === 'loaded') {
      statuses = await moveTo(link, 'In Transit', `Driver link: loaded${late}`);
      if (position) await addDriverPosition(link, position, 'loaded', late);
      result = statuses.length ? 'loaded' : 'already';
    } else if (kind === 'on_the_way') {
      statuses = await moveTo(link, 'In Transit', `Driver link: on the way${late}`);
      result = position && (await addDriverPosition(link, position, 'on the way', late)) ? 'on_the_way' : 'on_the_way_no_position';
    } else {
      if (position) await addDriverPosition(link, position, 'at delivery', late);
      statuses = await moveTo(link, 'Delivered', `Driver link: delivered${late}`);
      result = 'delivered';
    }
    await settle(claimed.id, result);
    await touch(link);
    return { applied: !['already', 'ignored'].includes(result), duplicate: false, result, message: RESULT_TEXT[result], statuses };
  } catch (error) {
    await release(claimed.id).catch(() => {});
    if (error.statusCode === 409) throw new DriverLinkError(`${error.message} Please call the office.`, 409);
    throw error;
  }
}

const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
function detectImage(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// A photo of the signed delivery note. Stored as the load's POD document; VAULT reads it like any uploaded POD.
// Returns { document, duplicate, message } (document is null for a repeated tap).
async function addPhoto(link, { clientId, at, content, claimedType, maxPerShipment }) {
  const id = readClientId(clientId);
  if (!Buffer.isBuffer(content) || !content.length) throw new DriverLinkError('Send the photo (JPEG, PNG or WebP) as the request body.', 415);
  const mime = detectImage(content);
  if (!mime || mime !== claimedType) throw new DriverLinkError('The file is not a real JPEG, PNG or WebP photo.', 415);
  const shipment = await database.getShipment(link.tenantId, link.shipmentId);
  if (!shipment || !['Dispatched', 'In Transit', 'Exception', 'Delivered'].includes(shipment.status)) throw new DriverLinkError('This load takes no photos now. Please call the office.', 409);
  const linkRow = await sql.get('SELECT created_at AS createdAt FROM driver_links WHERE id = ?', [link.id]);
  const happenedAt = readHappenedAt(at, { createdAt: linkRow?.createdAt });
  const claimed = await claim(link, id, 'pod', happenedAt, null);
  if (claimed.duplicate) return { document: null, duplicate: true, message: RESULT_TEXT.already };
  try {
    const photos = await sql.get("SELECT COUNT(*) AS n FROM driver_reports WHERE link_id = ? AND kind = 'pod' AND result IS NOT NULL", [link.id]);
    if (Number(photos?.n) >= MAX_PHOTOS_PER_LINK) throw new DriverLinkError(`At most ${MAX_PHOTOS_PER_LINK} photos can be sent from one link.`, 409);
    const documents = await sql.get('SELECT COUNT(*) AS n FROM documents WHERE tenant_id = ? AND shipment_id = ?', [link.tenantId, link.shipmentId]);
    if (Number(documents?.n) >= maxPerShipment) throw new DriverLinkError(`A load can have at most ${maxPerShipment} documents. Please call the office.`, 409);
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime];
    const filename = `POD-driver-${happenedAt.slice(0, 16).replace(/[-:T]/g, '')}.${extension}`;
    const { document, duplicate } = await database.addDocument(link.tenantId, link.shipmentId, { type: 'pod', filename, mime, content, uploadedBy: null });
    await settle(claimed.id, 'pod', document?.id || null);
    await touch(link);
    return { document: duplicate ? null : document, duplicate, message: duplicate ? RESULT_TEXT.already : RESULT_TEXT.pod };
  } catch (error) {
    await release(claimed.id).catch(() => {});
    throw error;
  }
}

module.exports = {
  DriverLinkError, DEFAULT_HOURS, MAX_HOURS, MAX_PHOTOS_PER_LINK, PHOTO_TYPES, KINDS,
  hashToken, createLink, revokeLinks, linkStatus, findLink, driverView, report, addPhoto
};
