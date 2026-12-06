// Turns a stored provider webhook into canonical events and decides, with fixed rules, what each may change (stage 3).
// Runs as a durable job ('tracking.webhook'), as the company that owns the webhook key.
//
// Rules (each covered by tests):
// - A provider payload is never written to a load or leg as a status. Only these happen:
//     · every event is stored once (idempotency: provider + providerEventId) with its raw payload reference;
//     · an ACT event with a place adds a position to its leg (like manual tracking, source = the provider);
//     · an EST arrival sets the leg's ETA;
//     · an ACT loading/departure moves a BOOKED leg to In Transit (through the normal leg rules);
//     · Delivered only by the one confirmed mapping below (DELIVERED_RULES); everything else never delivers.
// - Out of order: an ACT event older than the newest ACT event already applied to that leg is stored as "stale" and
//   changes nothing, so an old message never moves a leg back or overwrites a newer position.
// - The event is attached to the leg whose container number or B/L / booking reference matches exactly. A match on
//   several loads, or none, is stored as "unmatched" (shown to people), never guessed.
// - Manual tracking keeps working whatever a provider does; a failing provider only fails its own jobs.
const db = require('../database');
const jobQueue = require('./job-queue');
const tracking = require('../integrations/tracking');

// The only events that may set Delivered. A DCSA equipment DISCHARGE (actual) at exactly the ocean leg's port of
// discharge (UN/LOCODE in the leg details) ends that ocean leg. No other provider event delivers anything.
const DELIVERED_RULES = [
  { provider: 'dcsa', eventType: 'EQUIPMENT', eventCode: 'DISC', classifier: 'ACT', mode: 'OCEAN', place: 'portOfDischarge' }
];
// Actual events that mean a booked leg has started.
const STARTS_LEG = new Set(['TRANSPORT:DEPA', 'EQUIPMENT:LOAD']);

const locode = (value) => {
  const match = /\b([A-Z]{2}[A-Z2-9]{3})\b/.exec(String(value || '').toUpperCase());
  return match ? match[1] : null;
};

function deliveredByRule(event, leg) {
  return DELIVERED_RULES.some((rule) => rule.provider === event.provider && rule.eventType === event.eventType && rule.eventCode === event.eventCode
    && rule.classifier === event.eventClassifierCode && rule.mode === leg.mode
    && locode(leg.details?.[rule.place]) && locode(leg.details?.[rule.place]) === (event.transportCall?.unLocationCode || locode(event.location)));
}

// The stored received time ('YYYY-MM-DD HH:MM:SS' in UTC, or a Date) as ISO UTC.
function receivedIso(value) {
  const date = value instanceof Date ? value : new Date(`${String(value).replace(' ', 'T').replace(/Z?$/, 'Z')}`);
  return Number.isNaN(date.getTime()) ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const permanent = (message) => Object.assign(new Error(message), { permanent: true });

// Finds the one leg (or legless load) an event belongs to.
async function target(tenantId, event) {
  const { legs, loads } = await db.findTrackingTargets(tenantId, { container: event.equipmentReference, reference: event.sourceReference });
  // Prefer legs found by the container; then by the reference.
  const shipments = new Set(legs.map((leg) => leg.shipmentId));
  if (shipments.size > 1) return { unmatched: `It matches ${shipments.size} open loads; nothing was attached.` };
  if (legs.length) {
    // Several legs of one load: the container belongs to the ocean leg when there is one.
    const leg = legs.length === 1 ? legs[0] : (legs.find((item) => item.mode === 'OCEAN') || null);
    if (!leg) return { unmatched: 'It matches several legs of the load; nothing was attached.' };
    return { shipmentId: leg.shipmentId, legId: leg.id };
  }
  if (loads.length === 1) return { shipmentId: loads[0].id, legId: null };
  if (loads.length > 1) return { unmatched: `It matches ${loads.length} open loads; nothing was attached.` };
  return { unmatched: 'No open load or leg has this container or reference.' };
}

async function apply(tenantId, event, id) {
  if (!event.legId) {
    return db.updateTrackingEvent(tenantId, id, { status: 'recorded', note: 'Attached to the load (it has no legs): shown in its tracking, no status changed.' });
  }
  const leg = await db.getLeg(tenantId, event.legId);
  if (!leg) return db.updateTrackingEvent(tenantId, id, { status: 'unmatched', note: 'The leg no longer exists.' });
  if (event.eventType === 'IOT') return db.updateTrackingEvent(tenantId, id, { status: 'recorded', note: 'Reefer reading stored.' });
  if (event.eventClassifierCode !== 'ACT') {
    if (event.eventType === 'TRANSPORT' && event.eventCode === 'ARRI' && event.eventClassifierCode === 'EST' && !['Delivered', 'Cancelled'].includes(leg.status)) {
      await db.addProviderTracking(tenantId, leg.id, { location: null, eta: event.eventTime.replace('T', ' ').replace('Z', ''), latitude: null, longitude: null, source: event.provider, at: event.receivedAt });
      return db.updateTrackingEvent(tenantId, id, { status: 'applied', note: `ETA ${event.eventTime}` });
    }
    return db.updateTrackingEvent(tenantId, id, { status: 'recorded', note: `${event.eventClassifierCode} event stored; only actual events change a leg.` });
  }
  const latest = await db.latestAppliedEventTime(tenantId, { legId: leg.id });
  if (latest && event.eventTime < latest) {
    return db.updateTrackingEvent(tenantId, id, { status: 'stale', note: `Older than the newest event already applied (${latest}); nothing changed.` });
  }
  if (['Delivered', 'Cancelled'].includes(leg.status)) {
    return db.updateTrackingEvent(tenantId, id, { status: 'recorded', note: `The leg is ${leg.status}; nothing changed.` });
  }
  const notes = [];
  if (event.location || event.latitude !== null) {
    await db.addProviderTracking(tenantId, leg.id, { location: event.location, eta: null, latitude: event.latitude, longitude: event.longitude, source: event.provider, at: event.eventTime.replace('T', ' ').replace('Z', '') });
    notes.push('position added');
  }
  const key = `${event.eventType}:${event.eventCode}`;
  let next = null;
  if (deliveredByRule(event, leg) && leg.status === 'In Transit') next = 'Delivered';
  else if (STARTS_LEG.has(key) && leg.status === 'Booked') next = 'In Transit';
  if (next) {
    try {
      await db.setLegStatus(tenantId, leg.id, next, { note: `${event.provider}: ${key} ${event.eventTime}` }, null);
      notes.push(`leg ${next}`);
    } catch (error) {
      // The normal leg rules said no (for example an earlier leg is not delivered yet): stored, nothing forced.
      if (!error.statusCode) throw error; // a database fault: the job is retried
      notes.push(`leg not moved: ${error.message}`);
    }
  } else if (deliveredByRule(event, leg)) {
    notes.push(`not delivered: the leg is ${leg.status}`);
  }
  return db.updateTrackingEvent(tenantId, id, { status: 'applied', note: notes.join('; ') || 'stored' });
}

// The job. A payload that cannot be read is a permanent failure (dead at once, visible in Background jobs); a
// database error is retried by the queue. Events already stored are skipped, so a retry never applies twice.
async function run({ tenantId, provider, payloadId }) {
  const adapter = tracking.get(provider);
  if (!adapter) throw permanent(`Unknown provider ${provider}.`);
  const stored = await db.getTrackingPayload(tenantId, payloadId);
  if (!stored) throw permanent('The stored payload is missing.');
  let body;
  try {
    body = JSON.parse(stored.body);
  } catch (_) {
    throw permanent('The payload is not JSON.');
  }
  let parsed;
  try {
    parsed = adapter.parse(body, { rawPayloadRef: `payload:${payloadId}`, receivedAt: receivedIso(stored.receivedAt) });
  } catch (error) {
    throw permanent(`The payload could not be mapped: ${error.message}`);
  }
  // Events the adapter does not map (for example a provider event type ORBISYNC does not use) are reported in the job
  // result, not failed: they are not errors and retrying would not change them.
  for (const event of parsed.events) {
    const found = await target(tenantId, event);
    const row = { ...event, shipmentId: found.shipmentId || null, legId: found.legId || null, status: found.unmatched ? 'unmatched' : 'recorded', note: found.unmatched || null };
    const { created, id } = await db.insertTrackingEvent(tenantId, row);
    if (!created || found.unmatched) continue;
    await apply(tenantId, row, id);
  }
  return { events: parsed.events.length, errors: parsed.errors };
}

jobQueue.register('tracking.webhook', (payload) => run(payload));

module.exports = { run, DELIVERED_RULES };
