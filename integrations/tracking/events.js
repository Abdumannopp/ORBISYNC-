// The one internal tracking event every provider is mapped into (stage 3). It follows the DCSA Track & Trace event
// model (SHIPMENT, TRANSPORT, EQUIPMENT events, plus IOT/REEFER readings) so that every provider means the same thing:
//
//   provider            'dcsa' | 'terminal49' | 'shipsgo'
//   providerEventId     the provider's own id of the event (with provider: the idempotency key)
//   eventType           'SHIPMENT' | 'TRANSPORT' | 'EQUIPMENT' | 'IOT'
//   eventClassifierCode 'ACT' (it happened) | 'EST' (estimated) | 'PLN' (planned) | 'REQ' (requested)
//   eventCode           the DCSA code inside the type: TRANSPORT ARRI/DEPA, EQUIPMENT LOAD/DISC/GTIN/GTOT/STUF/STRP/PICK/DROP,
//                       SHIPMENT RECE/DRFT/PENA/CONF/ISSU..., IOT TEMP
//   shipmentId          ORBISYNC load id (filled when matched; never taken from the payload as a ORBISYNC id)
//   legId               ORBISYNC leg id (filled when matched)
//   eventTime           when it happened / is expected (ISO 8601, UTC)
//   receivedAt          when ORBISYNC received it
//   location            readable place (port, terminal, city) — UN/LOCODE in brackets when known
//   latitude, longitude only when the provider sent them; never estimated
//   transportCall       { vesselName, vesselIMO, voyage, unLocationCode, facilityCode, modeOfTransport } or null
//   equipmentReference  container number (ISO 6346) or null
//   sourceReference     the provider's shipment / B/L / booking reference (used to find the load)
//   rawPayloadRef       'payload:<id>' — the stored raw body this event came from
//   emptyIndicatorCode  'LADEN' | 'EMPTY' | null (DCSA)
//   reading             IOT only: { temperatureC, setpointC, humidity } (numbers or null)
//
// A provider payload is NEVER written to a load or leg as a status. lib/tracking-ingest.js decides, with fixed
// rules, what an event may change.
const EVENT_TYPES = ['SHIPMENT', 'TRANSPORT', 'EQUIPMENT', 'IOT'];
const CLASSIFIERS = ['ACT', 'EST', 'PLN', 'REQ'];

class EventMappingError extends Error {}

const text = (value, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const number = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

// ISO 8601 with a time zone → canonical UTC "YYYY-MM-DDTHH:MM:SSZ"; anything else is refused (no guessing).
function isoTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value.trim())) return null;
  const date = new Date(value.trim());
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ISO 6346 container number: 4 letters + 7 digits (the check digit is checked elsewhere; here only the shape).
const containerNo = (value) => {
  const raw = String(value || '').replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z]{4}\d{7}$/.test(raw) ? raw : null;
};

// Builds and checks one canonical event. Throws EventMappingError when a required part is missing or unclear.
function makeEvent(input) {
  const event = {
    provider: text(input.provider, 20),
    providerEventId: text(input.providerEventId, 200),
    eventType: EVENT_TYPES.includes(input.eventType) ? input.eventType : null,
    eventClassifierCode: CLASSIFIERS.includes(input.eventClassifierCode) ? input.eventClassifierCode : null,
    eventCode: text(input.eventCode, 10),
    shipmentId: null,
    legId: null,
    eventTime: isoTime(input.eventTime),
    receivedAt: input.receivedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    location: text(input.location),
    latitude: number(input.latitude),
    longitude: number(input.longitude),
    transportCall: input.transportCall && typeof input.transportCall === 'object' ? {
      vesselName: text(input.transportCall.vesselName, 100),
      vesselIMO: text(input.transportCall.vesselIMO, 20),
      voyage: text(input.transportCall.voyage, 50),
      unLocationCode: text(input.transportCall.unLocationCode, 10),
      facilityCode: text(input.transportCall.facilityCode, 20),
      modeOfTransport: text(input.transportCall.modeOfTransport, 20)
    } : null,
    equipmentReference: containerNo(input.equipmentReference),
    sourceReference: text(input.sourceReference, 100),
    rawPayloadRef: text(input.rawPayloadRef, 50),
    emptyIndicatorCode: ['LADEN', 'EMPTY'].includes(input.emptyIndicatorCode) ? input.emptyIndicatorCode : null,
    reading: input.reading ? { temperatureC: number(input.reading.temperatureC), setpointC: number(input.reading.setpointC), humidity: number(input.reading.humidity) } : null
  };
  if (event.latitude !== null && (event.latitude < -90 || event.latitude > 90)) event.latitude = null;
  if (event.longitude !== null && (event.longitude < -180 || event.longitude > 180)) event.longitude = null;
  if (event.latitude === null || event.longitude === null) { event.latitude = null; event.longitude = null; }
  const missing = ['provider', 'providerEventId', 'eventType', 'eventClassifierCode', 'eventTime'].filter((key) => !event[key]);
  if (missing.length) throw new EventMappingError(`The event has no clear ${missing.join(', ')}.`);
  if (!event.equipmentReference && !event.sourceReference) throw new EventMappingError('The event names no container and no shipment reference, so no load can be found for it.');
  return event;
}

module.exports = { EVENT_TYPES, CLASSIFIERS, EventMappingError, makeEvent, isoTime, containerNo };
