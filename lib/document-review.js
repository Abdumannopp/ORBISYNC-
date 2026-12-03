// "Analyse document": turns VAULT's reading of one paper into rows for the side-by-side review window.
// Each row: { key, label, value, confidence, check, level, hint }.
//   level 'ok'      the model is sure (>= 0.85) and the comparison with the load does not object
//   level 'warn'    the model is less sure (0.5 to 0.85), or the comparison could not decide, or the field needs a look
//   level 'bad'     the model is unsure (< 0.5), or the paper disagrees with the load
//   level 'unknown' nothing to judge by (no certainty from the model, no comparison)
// Pure rules, no AI and no database. Nothing is saved here: the person checks, edits and presses Save.
const THRESHOLD = 0.85;
const LOW = 0.5;

const CMR_ROWS = [
  ['consignor', 'Sender (consignor)', 'customer'], ['consignee', 'Receiver (consignee)', 'customer'], ['carrier', 'Carrier', null],
  ['placeOfLoading', 'Loading place', 'origin'], ['placeOfDelivery', 'Delivery place', 'destination'], ['date', 'Date', 'date'],
  ['truckPlate', 'Truck plate', 'truckPlate'], ['grossWeight', 'Gross weight', 'weight'], ['packages', 'Packages', null],
  ['goods', 'Goods', null], ['signedByConsignee', 'Receiver signed', 'signature'], ['notes', 'Remarks', null]
];
const TRANSPORT_ROWS = [
  ['documentNumber', 'Document number', 'documentNumber'], ['shipper', 'Shipper', null], ['consignee', 'Consignee', null], ['carrier', 'Carrier', null],
  ['vessel', 'Vessel', 'vessel'], ['voyage', 'Voyage', null], ['flightNumber', 'Flight', 'flightNumber'], ['trainNo', 'Train', null],
  ['from', 'From', 'from'], ['to', 'To', 'to'], ['date', 'Date', null], ['containerNumbers', 'Containers', 'containerNo'],
  ['wagonNumbers', 'Wagons', 'wagonNo'], ['pieces', 'Pieces', 'pieces'], ['grossWeightKg', 'Gross weight (kg)', 'weight'], ['goods', 'Goods', null], ['notes', 'Remarks', null]
];

function levelOf(confidence, check) {
  if (check?.status === 'mismatch') return 'bad';
  if (typeof confidence === 'number' && confidence < LOW) return 'bad';
  if (check?.status === 'unknown' && check.hint && /^Check by hand|Could not see/.test(check.hint)) return 'warn';
  if (typeof confidence === 'number' && confidence < THRESHOLD) return 'warn';
  if (typeof confidence === 'number' || check?.status === 'ok') return 'ok';
  return 'unknown';
}

// fields: VAULT's validated fields; comparison: compareWithShipment / compareWithLeg; transport: a B/L, AWB or rail note.
function reviewRows(fields, comparison, { transport = false } = {}) {
  const checks = Object.fromEntries((comparison?.checks || []).map((check) => [check.field, check]));
  const confidence = fields?.fieldConfidence || {};
  return (transport ? TRANSPORT_ROWS : CMR_ROWS).map(([key, label, checkKey]) => {
    // The weight of a transport paper is stored in kg; its certainty is reported for "grossWeight".
    const sure = confidence[key] ?? (key === 'grossWeightKg' ? confidence.grossWeight : undefined);
    const check = checkKey ? checks[checkKey] : undefined;
    let value = fields?.[key] ?? null;
    if (key === 'grossWeight' && value === null && fields?.grossWeightAsWritten !== null && fields?.grossWeightAsWritten !== undefined) value = fields.grossWeightAsWritten;
    const level = key === 'grossWeight' && fields?.weightProblem ? (levelOf(sure, check) === 'bad' ? 'bad' : 'warn') : levelOf(sure, check);
    return {
      key, label, value: Array.isArray(value) ? value.join(', ') : value,
      unit: key === 'grossWeight' ? (fields?.weightUnit || null) : null,
      confidence: typeof sure === 'number' ? sure : null,
      check: check ? { status: check.status, load: check.load ?? null, hint: check.hint || null } : null,
      level,
      hint: check?.hint || (key === 'grossWeight' && fields?.weightProblem ? `Check by hand: ${fields.weightProblem}.` : (typeof sure === 'number' && sure < THRESHOLD ? `The reader is only ${Math.round(sure * 100)}% sure.` : null))
    };
  });
}

module.exports = { reviewRows, levelOf, THRESHOLD, LOW, CMR_ROWS, TRANSPORT_ROWS };
