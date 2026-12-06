# API v2: shipments made of legs

The classic `/api` endpoints are in [API_V1.md](API_V1.md); who may call what is in its Permissions section. This page covers
`/api/v2`. The status of outside connections is in [INTEGRATIONS.md](INTEGRATIONS.md).

**Contents:** [A leg](#a-leg) · [Leg status](#leg-status) · [NEXUS and Finance for multi-leg loads](#nexus-and-finance-for-multi-leg-loads) ·
[Trips (LTL)](#trips-ltl-one-truck-several-shipments) · [NEXUS and pooling for trips](#nexus-and-pooling-for-trips) ·
[Schedules and delays](#schedules-and-delays) · [Ocean, air and rail papers](#ocean-air-and-rail-papers) ·
[Cold chain](#cold-chain-temperature) · [Warehouse legs](#warehouse-legs) · [Last-mile stops](#last-mile-stops) ·
[Customs and dangerous goods](#customs-and-dangerous-goods) · [Retention](#retention-keeping-old-data)

A **shipment** is the customer's order. It moves in one or more **legs**, each by its own mode:
`ROAD`, `OCEAN`, `AIR`, `RAIL`, `WAREHOUSE`, `LAST_MILE`.

`/api/*` keeps working exactly as before. A classic single-truck load is shown here as **one ROAD leg**
(`synthetic: true`, nothing extra is stored). A load becomes a **multi-leg load** when it is created with legs, or when a
second leg is added to it (allowed until its truck is booked). From then on its status, price and tracking come from its legs
and the classic actions (status change, dispatch, location update) answer `409`.

All amounts are entered by people; there is no carrier, port or airline connection behind these fields.
NEXUS and Finance work per leg (see the end of this page).

Sign in as usual (session cookie). Permissions: read = `shipments:read`; create = `shipments:create`; add or edit a leg and book it =
`shipments:dispatch`; other status changes = `shipments:status`; positions = `shipments:track`; filing documents = `shipments:document`.

| Method and path | What it does |
|---|---|
| `GET /api/v2/shipments/:id` | The load with its legs, handovers and leg history (`shipment.multi` says whether legs are stored) |
| `POST /api/v2/shipments` | New order with `legs` (1 to 12). Same header fields as `/api/shipments` (customer, origin, destination, pickup, delivery, weight, equipment, optional reference and customerRate) |
| `POST /api/v2/shipments/:id/legs` | Add a leg at the end |
| `GET /api/v2/legs/:id` | One leg, its history and its documents |
| `PATCH /api/v2/legs/:id` | Change a leg that is not finished (the mode only while it is `Planned`) |
| `POST /api/v2/legs/:id/status` | `{ "status": "Booked" }` and so on; with `Delivered` an optional `handover: { location, receivedBy, note }` |
| `POST /api/v2/legs/:id/tracking` | `{ location, eta?, note? }` for a Booked, In Transit or Exception leg |
| `PUT /api/v2/legs/:id/payment` | `{ "paid": true }` marks a delivered leg paid to its carrier (`false` undoes it); needs `shipments:finance` |
| `PUT /api/v2/documents/:id/leg` | `{ "legId": 12 }` files a document of the load under a leg (`null` files it back under the load) |

## A leg

`mode`, `origin`, `destination`, optional `carrierId` (one of the company's carriers), `price` and `currency` (rounded to the
currency's minor unit), `scheduledPickup` / `scheduledDelivery` / `eta` (a date `YYYY-MM-DD`, or a date and time in UTC unless it
carries an offset), `reference` (booking, bill of lading, AWB, CMR number) and `details`, which depend on the mode:

| Mode | Details |
|---|---|
| ROAD | truckPlate, driverName, driverPhone, equipment |
| OCEAN | shippingLine, bookingNo, vessel, voyage, containerNo, containerType, sealNo, billOfLading, portOfLoading, portOfDischarge |
| AIR | airline, flightNumber, airWaybill, airportFrom, airportTo, pieces, grossWeightKg, volumeM3 (+ `chargeableWeightKg`, worked out) |
| RAIL | trainNo, wagonNo, consignmentNoteType, consignmentNoteNo, terminalFrom, terminalTo, borderStation |
| WAREHOUSE | warehouseName, storageDays |
| LAST_MILE | courier, parcelNo |

Checked and normalised (a wrong value is refused with the reason, 400):
- `containerNo`: ISO 6346, 4 letters (the 4th U, J or Z) and 7 digits with the check digit, e.g. `CSQU3054383`. Spaces and dashes are removed.
- `containerType`: one of 20GP, 40GP, 40HC, 45HC, 20RF, 40RF, 40HR, 20OT, 40OT, 20FR, 40FR, 20TK.
- `airWaybill`: 11 digits (airline prefix, serial, mod-7 check digit), stored as `176-12345675`.
- `flightNumber`: airline code and number, stored without spaces (`TK371`). `airportFrom`/`airportTo`: 3-letter IATA codes.
- `pieces` (whole number), `grossWeightKg`, `volumeM3` (numbers). `chargeableWeightKg` = the larger of the gross weight and the volume weight (1 m³ = 166.67 kg), rounded up to 0.5 kg; it cannot be typed.
- `wagonNo`: 8 digits (1520 gauge) or 12 digits (UIC) with the check digit. `consignmentNoteType`: CIM, SMGS or CIM/SMGS.

All of this is entered by people; there is no connection to a shipping line, airline or railway.

## Leg status

`Planned` > `Booked` (needs a carrier or a reference) > `In Transit` > `Delivered`; `Exception` and `Cancelled` where it makes sense.
A leg cannot start or finish before the leg ahead of it (cancelled ones are skipped) is delivered. Delivering a leg records a
**handover** to the next leg (default place: the delivered leg's destination).

The load's own status is rolled up: all legs planned = New; any booked = Dispatched; any moving or some delivered = In Transit;
any exception = Exception; all (non-cancelled) delivered = Delivered; all cancelled = Cancelled. Its price is the sum of its legs'
prices when every leg still going has a price in the load's currency, otherwise empty (never guessed).

## NEXUS and Finance for multi-leg loads

NEXUS only prepares tasks for people; it never sends or books anything.
- A leg is **booked**: a message to that leg's carrier is drafted (naming the leg, with its route, price and reference).
- A leg goes to **Exception**: one task for that leg (not a second one for the whole load); it closes when the leg resumes or ends.
- A leg is **delivered**: a task says which leg is next and where the handover was; it closes when the next leg is booked, started or cancelled.
- A leg is **In Transit** with no position for the stale time (default 12 h): a task to ask the carrier (a drafted message to the driver for a ROAD leg that has a driver phone). One task per silence.
- When the load's own status changes because of its legs, the company's rules (Automation Studio) and the "delivered" message run as for any load, and `shipment.created` runs when a load is created with legs. `shipment.dispatched` and the whole-load "Sourcing" carrier suggestions do not apply (each leg has its own booking).
- The whole-load quiet-truck check and the risk watch look at classic loads only.

Finance: a classic load owes one carrier for the load; a multi-leg load owes each leg's carrier for its own delivered leg. `GET /api/finance/summary` adds `openLegs` (unpaid delivered legs, oldest first) and counts those legs in `payable` / `payableLoads` (other currencies stay apart as before). The whole-load "carrier paid" switch is refused on a multi-leg load (`409`); mark each leg paid instead. The load's own carrier-paid stamp is set when every priced leg is paid. A cancelled load owes nothing.

## Trips (LTL): one truck, several shipments

A **trip** is one truck run booked with one carrier for one price. Several ordinary shipments (customers, documents, invoices,
public tracking pages) travel on it. While a shipment is on a trip, its carrier, truck, driver, cost and status come from the trip;
the classic status, dispatch and location actions on that shipment answer `409`.

| Method and path | What it does |
|---|---|
| `GET /api/v2/trips` | The company's trips (`?status=Planned`); each with its load count and weight |
| `POST /api/v2/trips` | New planned trip: `origin`, `destination`, optional `carrierId`, `capacityWeightKg`, `capacityPallets`, `cost` (+ `currency`), `scheduledPickup` / `scheduledDelivery`, `truckPlate`, `driverName`, `driverPhone`, `notes` |
| `GET /api/v2/trips/suggestions` | Loads waiting for a truck that could share one: `?capacityKg=` (default `LTL_TRUCK_KG`, 20000) and `?windowDays=` (pickups within this many days, default 3) |
| `GET /api/v2/trips/:id` | The trip, its loads (weight, pallets, cost share, stops), totals (weight and pallet use, customers' revenue, margin) and history |
| `PATCH /api/v2/trips/:id` | Edit a planned or booked trip (not the carrier or currency once booked; capacity cannot go below what is on it) |
| `POST /api/v2/trips/:id/shipments` | Put a load on the trip: `{ shipmentId: "SHP-12", weightKg?, pallets? }` (weight defaults to the load's own weight) |
| `DELETE /api/v2/trips/:id/shipments/:shipmentId` | Take a load off a planned or booked trip; it waits for a truck again |
| `POST /api/v2/trips/:id/status` | `Booked`, `Planned` (take it back), `In Transit`, `Exception`, `Cancelled` |
| `POST /api/v2/trips/:id/shipments/:shipmentId/deliver` | One load is delivered; the last one delivers the trip |
| `POST /api/v2/trips/:id/tracking` | `{ location, eta?, note? }` is the position of every load still on the truck |

Rules:
- Only loads still waiting for a truck (New, Sourcing, Pending Approval, no carrier, not multi-leg) can go on a trip, and they must fit the truck's weight and pallet capacity. A load priced in another currency than the trip is refused.
- The truck's price is shared among the loads **by weight**, to the minor unit, so the shares always add up to the price. Once the trip is booked each load's carrier cost (`rate`) is its share, so margins and Finance work per load as before: the carrier is owed each delivered load's share and is paid load by load.
- Booking needs a carrier and at least one load, and makes the carrier busy; it is free again when the trip is delivered, cancelled or taken back to planned. Adding a load to a booked trip books it at once; a trip that has left takes no more loads.
- GPS positions that match the truck's plate reach every load on the truck.
- Booking, taking back, cancelling, editing and putting loads on need `shipments:dispatch`; the other status changes and deliveries need `shipments:status`; positions need `shipments:track`.
- NEXUS and pooling: see the end of this page.

## NEXUS and pooling for trips

NEXUS only prepares tasks for people; it never sends or books anything.
- A trip is **booked**: one manifest message to the carrier (the trip, truck and driver, the route, every load with its weight, the price), one message to the driver (the stops), and one booking message to each load's customer. The carrier gets no message per load.
- A trip goes to **Exception**: one task for the trip (not one per load); it closes when the trip resumes or ends.
- A trip is **In Transit** with no position for the stale time (default 12 h): one task, or one drafted message to the driver, per silence (not one per load). It closes when the trip is delivered or cancelled. The whole-load quiet-truck check skips loads on a trip.
- **Pooling**: NEXUS (periodically) and `GET /api/v2/trips/suggestions` look at loads that still wait for a truck. Loads on the same lane (ignoring case and spacing) with pickups within a few days are packed into trucks of `LTL_TRUCK_KG` (default 20000 kg), heaviest first; a truck with two or more loads is a suggestion. NEXUS makes one task per group ("3 loads can share one truck · A → B"); it closes by itself when the loads are booked, put on a trip or no longer fit together, and a task a person dismissed does not come back. It can be switched off in the AI Command Center ("Suggest loads that can share one truck").
- The Trips page shows the suggestions with a "Plan this trip" button that creates the trip and puts the loads on it; you then choose the carrier and the price and book the truck.

## Schedules and delays

Every leg in `GET /api/v2/shipments/:id` has `timing`: `{ late, issues: [{ kind, hours, text }], expectedArrival }`.
- `pickup_missed`: still Planned or Booked more than an hour after the planned pickup.
- `overdue`: not delivered more than an hour after the planned delivery.
- `eta_late`: on the way and the latest ETA is more than an hour after the planned delivery.
- `handover_risk`: the leg before (cancelled legs skipped) is expected (its ETA, else its plan) more than an hour after this leg's planned pickup.
A planned date without a time counts as the end of that day (UTC). Free text (such as "Oct 3" on older loads) is not read as a time.

NEXUS checks multi-leg loads every sweep (with "Warn about loads at risk" on) and makes one task per leg and kind of delay. The task closes by itself when the leg is on time again, delivered or cancelled; a task a person dismissed does not come back.

## Ocean, air and rail papers

Document types `bill_of_lading`, `air_waybill` and `rail_waybill` (upload as usual with `?type=`). VAULT (with AI on and "Read CMR and proof-of-delivery files" on) reads them:
- the document number, vessel or flight, ports/airports/stations, container or wagon numbers, pieces and weight;
- container, AWB and wagon numbers must pass their check digits; one that does not is shown as "Unreadable number" (a mismatch), never trusted;
- the result is compared with the leg the document is filed under, else with the load's first leg of that mode, and the document is then filed under that leg (`legId`);
- any difference makes one `check_document` task. VAULT never changes a leg.

## Cold chain (temperature)

| Call | What |
|---|---|
| `GET /api/v2/shipments/:id/temperatures` | `{ range, readings, excursions }` |
| `PUT /api/v2/shipments/:id/temperature-range` | `{ min, max }` in °C (-40 to 40, max at least 0.5 above min); `{ min: null, max: null }` clears it |
| `POST /api/v2/shipments/:id/temperatures` | `{ celsius, recordedAt?, legId?, note? }`; recordedAt is UTC unless it has an offset, not in the future |

An excursion is a stretch of readings outside the range: it starts at the first reading outside and ends at the first one back inside (`open` while the latest reading is still outside), with its `peak` and `minutes`. With "Warn about loads at risk" on, NEXUS makes one task per excursion (not per reading). Readings are typed by people; no sensor or logger is connected.

## Warehouse legs

| Call | What |
|---|---|
| `POST /api/v2/legs/:id/warehouse/receive` | A booked WAREHOUSE leg: `{ piecesReceived, piecesExpected?, damagedPieces?, freeDays?, dailyRate?, receivedAt?, note? }`. The leg goes In Transit (in storage). Once only. |
| `POST /api/v2/legs/:id/warehouse/release` | `{ piecesReleased?, releasedAt?, note? }` (default: the good pieces). The leg is Delivered and handed over to the next leg. |

A warehouse leg in `GET /api/v2/shipments/:id` has `warehouse`: the receipt, the release and `storage` (`days` per started 24 h, `freeDays`, `chargeableDays`, `charge` = chargeable days × price per day in the load's currency, `shortPieces`, `overPieces`, `damagedPieces`).
NEXUS (with "Warn about loads at risk" on) makes one task when goods arrive short, extra or damaged, and one task while goods are stored past their free days (closed on release). Quiet-truck checks skip warehouse legs. Entered by warehouse staff; no warehouse system is connected.

## Last-mile stops

| Call | What |
|---|---|
| `POST /api/v2/legs/:id/stops` | A LAST_MILE leg that is not finished: `{ address, contactName?, contactPhone?, pieces?, windowFrom?, windowTo?, note? }` |
| `POST /api/v2/stops/:id/deliver` | The leg must be In Transit: `{ receivedBy, note?, deliveredAt?, documentId? }` (a document of the same load as proof of delivery). When every stop is delivered the leg becomes Delivered (`legDelivered: true`). |
| `POST /api/v2/stops/:id/fail` | `{ reason }` |
| `POST /api/v2/stops/:id/retry` | A failed stop becomes pending again |
| `DELETE /api/v2/stops/:id` | A pending stop only |

Last-mile legs in `GET /api/v2/shipments/:id` have `stops` (each with `missedWindow`) and `stopSummary` (`total`, `pending`, `delivered`, `failed`, `done`, `complete`).
NEXUS (with "Warn about loads at risk" on) makes one task per failed attempt and one per stop whose deliver-by time passed more than an hour ago (closed when the stop is delivered or fails). Entered by dispatchers and drivers; no courier system is connected.

## Customs and dangerous goods

| Call | What |
|---|---|
| `GET /api/v2/shipments/:id/compliance` | `{ compliance, warnings, options }` (`compliance` is null until saved) |
| `PUT /api/v2/shipments/:id/compliance` | The whole record: `goodsDescription`, `hsCode` (6–10 digits), `originCountry`/`destinationCountry` (ISO 2 letters), `declaredValue` (in the load's currency), `incoterm` (Incoterms 2020), `customsStatus` (Not started, Documents requested, Declared, Held, Cleared; Declared and later need `declarationNo`), `dangerous`, and for dangerous goods `unNumber` (UN + 4 digits), `dgClass`, `packingGroup` (I–III; none for classes 1, 2, 6.2 and 7) and `properShippingName` |

Warnings (never decisions): dangerous goods on air (IATA DGR), ocean (IMDG) or road (ADR) legs, high-consequence classes, and missing HS code / value / Incoterm on a border crossing. NEXUS (with "Warn about loads at risk" on) makes one task per dangerous-goods warning and one while customs hold the goods (closed when the status moves on). These are format checks only, not legal or dangerous-goods advice; no customs system is connected.

## Retention (keeping old data)

Company administrators (`settings:write`) only.

| Call | What |
|---|---|
| `GET /api/settings/retention` | `{ settings, lastRun, preview, categories }`; `preview` counts what a run would remove now (null = kept for ever) |
| `PUT /api/settings/retention` | `{ trackingDays?, messagesDays?, documentsDays?, tasksDays?, auditDays?, auto? }`. Empty = keep for ever. Minimums: 30 days (90 for files, 365 for the activity log). Saving removes nothing. |
| `POST /api/settings/retention/run` | `{ confirm: true }` removes now what the settings allow, and is written to the activity log |

Removed: positions, messages and files of loads that are Delivered or Cancelled, older than the days; "done" NEXUS tasks (dismissed ones stay so their warning does not come back); activity-log entries. Never removed: loads, money, status history, legs, trips. With `auto` on, the NEXUS sweep runs it once a day. Files in Cloudflare R2 are deleted too.

## Container tracking providers (stage 3)

Off until the server flag is on (`TRACKING_DCSA_ENABLED`, `TRACKING_TERMINAL49_ENABLED`, `TRACKING_SHIPSGO_ENABLED`). Rules: [INTEGRATIONS.md](INTEGRATIONS.md#container-tracking-providers-stage-3-how-it-works).

| Call | Who | What |
|---|---|---|
| `GET /api/settings/tracking` | `settings:write` | Each provider: `serverEnabled`, `connected`, `enabled`, `hasApiToken`, `hasSigningSecret`, `signatureHeader`, `secretRotatedAt`, `webhookPath`. Never a secret or key. |
| `PUT /api/settings/tracking/:provider` | `settings:write` | `{ apiToken?, signingSecret?, enabled? }` (secrets 16–500 characters; `null` removes). DCSA and Terminal49 need a signing secret. On creation (201) the answer carries `webhookKey` and `webhookUrl` **once**. |
| `POST /api/settings/tracking/:provider/rotate` | `settings:write` | `{ what: "key" }` → a new key (the old one stops at once). `{ what: "secret", signingSecret }` → the previous secret is accepted for `TRACKING_SECRET_GRACE_HOURS`. |
| `DELETE /api/settings/tracking/:provider` | `settings:write` | Disconnects (the key stops working). |
| `POST /api/integrations/tracking/:provider/webhook` | the provider | Key in `?key=` or `X-Orbisync-Webhook-Key`; signature header per provider. 202 = stored and queued; 401 = unknown key or wrong signature (same answer); 404 = provider unknown or switched off; 400 = not JSON. |
| `GET /api/shipments/:id/tracking-events` | `shipments:read` | The load's provider events with `status` (`applied`, `recorded`, `stale`, `unmatched`) and a `note` saying what each did. |

## B/L OCR (stage 3)

| Call | Who | What |
|---|---|---|
| `POST /api/vault/parse-bl` | `shipments:document`, plan with AI, module Document reading | `{ shipmentId, documentId, force? }` for a document of type `bill_of_lading`. 202 = queued (`review.id`), 200 = the same document was already read (no second paid call). 403 `OCR_CONSENT_REQUIRED` (Mindee without the external-OCR consent), 403 `AI_CONSENT_REQUIRED` (Gemini), 503 `OCR_OFF`, 400 `NOT_A_BL`. |
| `GET /api/ai/reviews/:id` | `shipments:read` | `kind: "bl_ocr"`; `result.fields.<name> = { value, confidence, provenance, needsReview }`, `result.reviewStatus` (`ready` / `needs_review`), `result.lowConfidence`, `result.legDraft` (B/L number, vessel, voyage, container, ports — to copy into an ocean leg by hand). Never confirmed onto a load. |
| `GET /api/settings/ocr-consent` / `PUT` | read: `users:read`; change: `settings:write` | `{ consent }`: whether B/L files may go to the external OCR service (Mindee). Separate from the AI (Gemini) consent. |
