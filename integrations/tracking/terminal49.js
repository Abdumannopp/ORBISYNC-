// Terminal49 container tracking webhooks, mapped to the canonical (DCSA-shaped) event.
//
// Authentication: header "X-T49-Webhook-Signature" = hex HMAC-SHA256 of the raw body with the webhook's secret.
// NOTE: from our knowledge of Terminal49's webhook docs; the docs could not be fetched while this was written (see
// docs/INTEGRATIONS.md) — verify the header and encoding with a real test notification before enabling.
//
// Body (JSON:API): data = the webhook_notification (attributes.event); included[] = the transport_event, the
// container, the shipment, the port/terminal and the vessel it refers to.
const crypto = require('node:crypto');
const { makeEvent, EventMappingError } = require('./events');

const id = 'terminal49';
const name = 'Terminal49';
const envFlag = 'TRACKING_TERMINAL49_ENABLED';

function verify({ rawBody, headers, secrets }) {
  const header = String(headers['x-t49-webhook-signature'] || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(header)) return false;
  const given = Buffer.from(header.toLowerCase(), 'hex');
  return secrets.filter(Boolean).some((secret) => {
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
}

// Terminal49 event → DCSA type and code. Only these are mapped; anything else is recorded as not understood.
const EVENTS = {
  'container.transport.vessel_loaded': ['EQUIPMENT', 'LOAD', 'ACT'],
  'container.transport.vessel_departed': ['TRANSPORT', 'DEPA', 'ACT'],
  'container.transport.vessel_arrived': ['TRANSPORT', 'ARRI', 'ACT'],
  'container.transport.vessel_discharged': ['EQUIPMENT', 'DISC', 'ACT'],
  'container.transport.full_in': ['EQUIPMENT', 'GTIN', 'ACT', 'LADEN'],
  'container.transport.full_out': ['EQUIPMENT', 'GTOT', 'ACT', 'LADEN'],
  'container.transport.empty_in': ['EQUIPMENT', 'GTIN', 'ACT', 'EMPTY'],
  'container.transport.empty_out': ['EQUIPMENT', 'GTOT', 'ACT', 'EMPTY'],
  'container.transport.estimated.arrived_at_pod': ['TRANSPORT', 'ARRI', 'EST'],
  'shipment.estimated.arrival': ['TRANSPORT', 'ARRI', 'EST']
};

function parse(body, { rawPayloadRef, receivedAt }) {
  const notification = body?.data;
  if (!notification || notification.type !== 'webhook_notification') throw new EventMappingError('Not a Terminal49 webhook_notification.');
  const included = Array.isArray(body.included) ? body.included : [];
  const find = (type, ref) => included.find((item) => item.type === type && (!ref || item.id === ref?.id)) || null;
  const eventName = notification.attributes?.event;
  const mapped = EVENTS[eventName];
  if (!mapped) return { events: [], errors: [`event "${String(eventName).slice(0, 60)}" is not mapped`] };
  const transport = find('transport_event', notification.relationships?.reference_object?.data) || find('transport_event');
  const attrs = transport?.attributes || {};
  const container = find('container', transport?.relationships?.container?.data);
  const shipment = find('shipment', transport?.relationships?.shipment?.data) || find('shipment');
  const port = find('port', transport?.relationships?.location?.data) || find('port');
  const vessel = find('vessel', transport?.relationships?.vessel?.data);
  const time = mapped[2] === 'EST'
    ? (attrs.estimated_timestamp || shipment?.attributes?.pod_eta_at || notification.attributes?.estimated_arrival_at)
    : attrs.timestamp;
  try {
    const event = makeEvent({
      provider: id,
      // The transport event's own id; an estimate (no transport event) uses the notification id.
      providerEventId: transport?.id || notification.id,
      eventType: mapped[0], eventCode: mapped[1], eventClassifierCode: mapped[2], emptyIndicatorCode: mapped[3] || null,
      eventTime: time,
      receivedAt,
      location: [port?.attributes?.name, (attrs.location_locode || port?.attributes?.code) ? `(${attrs.location_locode || port?.attributes?.code})` : null].filter(Boolean).join(' ') || null,
      latitude: port?.attributes?.latitude ?? null,
      longitude: port?.attributes?.longitude ?? null,
      transportCall: { vesselName: vessel?.attributes?.name, vesselIMO: vessel?.attributes?.imo, voyage: attrs.voyage_number, unLocationCode: attrs.location_locode || port?.attributes?.code, modeOfTransport: 'VESSEL' },
      equipmentReference: container?.attributes?.number,
      sourceReference: shipment?.attributes?.bill_of_lading_number || shipment?.attributes?.ref_numbers?.[0] || null,
      rawPayloadRef
    });
    return { events: [event], errors: [] };
  } catch (error) {
    return { events: [], errors: [error.message] };
  }
}

module.exports = { id, name, envFlag, verify, parse, signatureHeader: 'X-T49-Webhook-Signature' };
