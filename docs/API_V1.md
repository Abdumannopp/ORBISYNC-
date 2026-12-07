# API v1: the classic `/api` endpoints

The classic endpoints that the application and its tests use. They stay exactly as they are: a classic single-truck load keeps
working, and the newer multi-leg, trip and other features are in [API_V2.md](API_V2.md) (`/api/v2`).

Every endpoint needs a signed-in session (JWT in an HttpOnly cookie) unless it says it is public. Admin shipment controls need
an admin or operations role. The statuses of outside connections (AI, SMS, mail, GPS, map) are in
[INTEGRATIONS.md](INTEGRATIONS.md); setting them up is in [DEPLOYMENT.md](../DEPLOYMENT.md). How a person works a load from
order to delivery is in [USER_GUIDE.md](../USER_GUIDE.md).

## Operations API

- `POST /api/shipments` creates a validated shipment.
- `PATCH /api/admin/shipments/:id/status` advances an allowed lifecycle state.
- `POST /api/admin/shipments/:id/dispatch` assigns an available carrier and rate.
- `GET /api/shipments/:id/events` returns shipment activity history.
- `GET /api/shipments/:id/tracking` lists location updates; `POST` adds one (`location`, optional `eta` as `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, optional `note`) while the load is Dispatched, In Transit or Exception.
- Dispatch also accepts optional `customerRate`, `driverName`, `driverPhone`, `truckPlate`; shipments return `customerRate`, `margin`, driver/truck fields, `lastLocation` and `eta`.
- `GET /api/config` (public) returns `weightUnit`, `currency`, `equipment` and the sign-up mode.
- `POST /api/admin/users` (admin) adds a team member; `PATCH /api/admin/users/:id` changes `role` and/or `active`. Changes sign the user out immediately.
- `GET /api/shipments/search?page=&limit=&status=&q=&equipment=&sort=` returns one page (`items`, `total`, `pages`, `statusCounts`); `GET /api/alerts` returns the notification counts. Both are computed in SQL, so they stay correct at any volume.

## Two-factor authentication and devices (M1)

- `POST /api/login` with 2FA on answers `401 {mfaRequired:true, code:"MFA_REQUIRED", challenge}` and sets no cookie. `POST /api/login/mfa {challenge, code}` (6-digit code or backup code) then sets the session cookie. Errors: `MFA_CHALLENGE_INVALID` (401), `MFA_CODE_INVALID` (401), `MFA_LOCKED` (429, `Retry-After`). A used backup code adds `backupCodesLeft`.
- `GET /api/me/mfa` status; `POST /api/me/mfa/setup {currentPassword}` returns `secret`, `otpauthUrl`, `qrSvg` (not trusted until confirmed); `POST /api/me/mfa/confirm {code}` returns the 10 `backupCodes` once; `POST /api/me/mfa/backup-codes` and `POST /api/me/mfa/disable` need `{currentPassword, code}` (disable is refused with `MFA_REQUIRED_BY_POLICY` when 2FA is required).
- `GET /api/me/sessions`, `DELETE /api/me/sessions/:id`, `POST /api/me/sessions/revoke-others`: signed-in devices (own only).
- Administrators (`users:write`): `POST /api/admin/users/:id/mfa/reset {currentPassword}` (not on yourself, same company; a platform owner only by a platform owner), `GET /api/admin/users/:id/sessions`, `POST /api/admin/users/:id/sessions/revoke`.
- `GET/PUT /api/settings/security {requireMfa}` (`settings:write`): the company rule; switching on needs the administrator's own 2FA (`MFA_ADMIN_FIRST`, 409).
- When a person must have 2FA and has not set it up, every other endpoint answers `403 MFA_SETUP_REQUIRED`; `/api/me`, `/api/me/password` and `/api/me/mfa/*` stay open. `GET /api/me` returns `user.mfa {enabled, required, companyRequires, setupRequired}`.
## Inventory (module `inventory`)

Permissions: `inventory:read` (all roles), `inventory:write` (operations, admin), `inventory:adjust` (admin only: stock counts and stock below zero).

- `GET/POST /api/inventory/warehouses`, `PATCH /api/inventory/warehouses/:id` (`name`, `address`, `active`). A new warehouse gets a `MAIN` location.
- `GET/POST /api/inventory/warehouses/:id/locations` (`kind` zone|bin, `code`, `name`, `parentId` = a zone of the same warehouse).
- `GET/POST /api/inventory/products` (`sku`, `name`, `barcode`, `unit`, `lowStockThreshold`; `?q=` search), `PATCH /api/inventory/products/:id` (also `active`).
- `GET /api/inventory/lookup?code=`: a scanned code → `{ product, locations }` (barcode or SKU; location code).
- `POST /api/inventory/movements` with header `Idempotency-Key` (8-100 characters; the same key and body again → `200 {duplicate:true}` and nothing changes twice; the same key with another body → `409 IDEMPOTENCY_KEY_REUSED`). Body: `kind` in|out|transfer|adjust, `productId`, `quantity` (whole number ≥ 1), `toLocationId` / `fromLocationId`, for `adjust` `locationId` + `countedQuantity` + `reason`; optional `reason`, `reference`, `shipmentId` (`SHP-12` or 12), `allowNegative` (needs `inventory:adjust`). Not enough stock → `409 INSUFFICIENT_STOCK`. Answers `movement` and the `product` with `onHand` and `low`.
- `GET /api/inventory/labels?type=product&ids=1,2` or `type=location&warehouseId=3` (or `ids=`), optional `copies` (1-20): a PDF sheet (A4, 21 labels, at most 105 labels) with a QR code and a Code 128 barcode on each. A product label encodes its barcode (or SKU), a location label its code - exactly what `GET /api/inventory/lookup?code=` finds again after scanning. `inventory:read`; printing is written to the activity log.
- Reservations (stock set aside for an order or load; reserved stock cannot be shipped or moved by anyone else; products and the report show `onHand`, `reserved` and `available`):
  - `POST /api/inventory/reservations` (`inventory:write`, header `Idempotency-Key` as above). Body: `productId`, `locationId`, `quantity`, optional `shipmentId`, `reference`, `note`. Only free stock can be reserved, otherwise `409 INSUFFICIENT_STOCK`. Answers `reservation` and `product`.
  - `GET /api/inventory/reservations?status=active|fulfilled|released|all&productId=&shipmentId=&limit=`.
  - `POST /api/inventory/reservations/:id/release` (body `reason`): the stock is free again. `POST /api/inventory/reservations/:id/fulfil`: the reserved stock leaves the warehouse with one `out` movement (`reservation.movementId`). A closed reservation answers `409`; if a stock count left less on the shelf than reserved, shipping is refused until the stock is recounted or the reservation released.
- `GET /api/inventory/movements?productId=&warehouseId=&shipmentId=&kind=&limit=&before=`: history, newest first (`next` is the cursor for older ones).
- `GET /api/inventory/low-stock`; `GET /api/inventory/report?warehouseId=&format=csv`.

## Reports (permission `analytics:read`; money reports also `shipments:finance`)

Read only. Nothing is written except an audit entry when a CSV is downloaded. Always the caller's own company: there is no company parameter, and the platform owner sees only their own sign-in's company, never another company's money.

| Call | What it does |
| --- | --- |
| `GET /api/reports` | The report names this person may open: `overview`, `customers`, `carriers`, `lanes`, `receivables`, `operations`, `warehouse`. |
| `GET /api/reports/:name?from=YYYY-MM-DD&to=YYYY-MM-DD` | One report as `{ report }`: `period`, `currency`, `columns`, `rows`, `totals`, optional `details`, `formulas`, `notes`, `foreignCurrencies`. Default period is the last 30 days; at most two years. `receivables` ignores the period (it is what is owed today). `warehouse` needs `inventory:read` and the inventory module. |
| `...&format=csv` | The same report as a spreadsheet-safe CSV (UTF-8 with byte-order mark; cells that start with `=`, `+`, `-`, `@` are neutralised). Logged as `reports.exported`. |

How the numbers are made (also returned with every report, and written under every CSV):
- Revenue is the customer price of loads Delivered in the period. Carrier cost is the carrier price (for loads with several legs, the sum of the delivered legs when every leg is priced in one currency).
- Gross margin counts only loads that have both numbers; `coverage` says what share of loads that is. Loads in another currency are listed in `foreignCurrencies` and never converted. This is a gross margin, not profit: there is no expense data.
- The formulas have not yet been confirmed by an accountant, and every report says so.

## AI agents and integrations

| Agent | What it does | Needs |
|---|---|---|
| **FLOW** | `POST /api/agents/flow/parse` `{text}` turns a customer's email / WhatsApp message into a shipment draft (weight converted to the configured unit, missing fields listed, questions to ask). Nothing is saved: a person reviews the form and presses Create. | `GEMINI_API_KEY` |
| **SCOUT** | `GET /api/agents/scout/:id` ranks available carriers by trailer fit, deliveries on the same lane and past problems, and suggests a rate from lane history. Rules, not a language model: free, instant, explainable. | nothing |
| **RELAY** | `POST /api/shipments/:id/messages/draft` drafts a message to the driver, carrier or customer (English templates filled from the load's real data); `POST /api/shipments/:id/messages` sends it by SMS or WhatsApp. The number always comes from the load record. | Twilio settings to send; drafts and "Copy text" work without |
| **NEXUS** | Reacts to events and leaves **tasks** for a person under *Inbox & tasks*: review an order that arrived by email, book a carrier (SCOUT's top picks), approve drafted messages (booking, pickup details, delivered, "where are you?" for quiet trucks), check a document that differs from the load. It only prepares: nothing is sent, booked or changed until a person presses the button. | nothing (AI only for reading emails) |
| **VAULT** | `POST /api/shipments/:id/documents?type=cmr\|pod\|bill_of_lading\|air_waybill\|rail_waybill\|other&filename=` (raw PDF/JPEG/PNG/WebP body) stores a document; for CMR, proof of delivery, bill of lading, air waybill and rail notes an AI model reads it and plain rules compare weight (10% allowance), truck plate, loading and delivery place, customer and date with the load. Differences become a task; the load is never edited. Also `GET .../documents`, `GET .../documents/:docId/file` (always an attachment), `GET .../documents/:docId/download-url` (`{ mode: "presigned", url, expiresIn: 300 }` for unencrypted files in R2, otherwise `{ mode: "server", url }`; see SECURITY.md 1b), `POST .../documents/:docId/extract`, `DELETE`. The file type is checked from the first bytes, size is capped, files are kept per company (in the database by default, or in an encrypted Cloudflare R2 bucket if the server is set up for it: see DEPLOYMENT.md). | `GEMINI_API_KEY` (Gemini reads images and PDFs) |
| **Email inbox** | `POST /api/integrations/inbox/<company token>` receives incoming email (Postmark JSON, Mailgun and SendGrid Inbound Parse forms incl. multipart with files, generic JSON). Attached PDF/JPEG/PNG/WebP files are kept (type checked from the first bytes, signature logos dropped, files from blocked senders never stored): an email that names a load (`SHP-12` or its reference) puts them on that load and VAULT reads them; otherwise they wait with the email (`GET /api/inbox/:id/attachments/:fileId/file`, `POST /api/inbox/:id/attach {shipmentId}`) and move to the load created from it. Senders can be restricted to an allow-list; duplicates (same Message-ID) are stored once; FLOW reads the email and a task appears. Nothing becomes a load until a person presses *Create load*. Daily cap per company. | an email service that can POST to a URL |
| **ROUTE** | `GET /api/agents/route/:id`: typical transit time on the lane (median of the company's delivered loads), whether the promised dates are realistic, probable arrival, and trucks that unload near the pickup (return loads). Rules only; needs 3 delivered loads on the lane. No map service. | nothing |
| **PULSE** | `GET /api/agents/pulse/:id?rate=&customerRate=`: usual carrier and customer prices on the lane, a suggested customer price, and warnings (price 30%+ off the usual, thin margin, loss). Shown live in the dispatch window; booking at a warned price leaves a task. | nothing |
| **SENTINEL** | `GET /api/agents/sentinel`: open loads at risk (no truck and pickup near, pickup or delivery day passed, ETA after the promised day, missing driver phone / plate, silent truck, undelivered message). Runs every 10 minutes; one task per risk, closed automatically when the risk is gone. | nothing |
| **Delivery reports** | Twilio posts to `/api/integrations/twilio/status/<per-message secret>`; the request must carry a valid `X-Twilio-Signature` for that company's account. Messages show sent / delivered / read / not delivered; a failed message leaves a task. | `PUBLIC_URL` (automatic on Render and Railway) |
| **TRACE (GPS)** | `POST /api/integrations/gps` receives positions from a GPS provider (`Authorization: Bearer <company GPS token>`, body `{"positions":[{"truckPlate","lat","lng","speed","address"}]}`), matches them to the active load by truck plate and stores at most one point per `GPS_MIN_INTERVAL_MINUTES`. Admins create the token under Integrations. | a GPS provider that can POST JSON |

The AI gateway (`ai/gateway.js`) is the only code that talks to a model: Google Gemini only (`GEMINI_API_KEY`, model `gemini-2.5-flash-lite` unless `GEMINI_MODEL` says otherwise; see [AI.md](AI.md)), key in a header, no `HTTP-Referer` header, 20 s timeout, one retry, the company's AI data-sharing consent, a durable quota per company per day and per person per hour, an `ai_calls` ledger and the `agent_tasks` log (agent, model, tokens, time, result) — visible under Analytics → AI agents. Error codes: `403 AI_CONSENT_REQUIRED`, `429 AI_QUOTA_EXCEEDED` (with `Retry-After` and `details.scope`), `413 AI_INPUT_TOO_LONG` (more than 4000 characters; never cut), `502 AI_INVALID_OUTPUT`, `502 AI_PROVIDER_FAILED`, `503 AI_USAGE_UNAVAILABLE`. Consent: `GET/PUT /api/settings/ai-consent` (`{"consent": true|false}`, admins change it). Full rules: [AI.md](AI.md). Customer text is passed as untrusted data and the model's JSON is validated with the same rules as typed input. No new dependencies (built-in `fetch`).

Three actions (stage 2). The agents are unchanged; these routes put them behind actions, and nothing creates a load, changes a price or status, or sends a message without a person.
- **Analyse document**: `POST /api/ai/reviews` with `{"kind": "vault", "shipmentId", "documentId"}` (a document on a load, read by VAULT and compared with the load or its leg; needs `shipments:document`, the AI plan and the `vault_ai` module) or `{"kind": "flow", "text"}` / `{"kind": "flow", "inboxId"}` (an order text for a NEW load, read by FLOW; needs `shipments:create` and the AI plan). Consent and quota are checked first (`403 AI_CONSENT_REQUIRED`, `429 AI_QUOTA_EXCEEDED`, `503 AI_OFF`). The reading runs as a durable job: `202` with the review; the same source (document id + type + content hash, or the text's hash) returns the same review (`200`, `started: false`, no new AI call); `"force": true` reads it again. A failed reading is stored as `failed` and not retried automatically. `GET /api/ai/reviews/:id` (poll), `GET /api/ai/reviews` (latest), `POST /api/ai/reviews/:id/confirm` `{ "fields": {...} }` (VAULT only: the checked values are saved to the document, once; `400 FIELDS_INVALID` for values the rules cannot read; `409` if not ready or already confirmed), `POST /api/ai/reviews/:id/discard`. A FLOW review is never saved: its draft opens the New Shipment form. `GET /api/shipments/:id/documents/:docId/file?inline=1` shows the original inside ORBISYNC only.
- **Delay & risk**: `GET /api/shipments/:id/risk` (read only): SENTINEL's rules for the load, the last GPS position (`gps.status`: `fresh`, `stale` or `no_data` — no position is ever estimated) and the off-route check (`route.status`: `checked` or `no_data`); legs of a multi-leg load with their timing issues. `POST /api/shipments/:id/risk/task` `{ "type" }` (`shipments:status`): one follow-up task per load and risk.
- **Prepare message**: the RELAY routes above (`.../messages/draft` drafts only; `POST .../messages` sends, and the window calls it only after the person confirms the preview).

Module flags (stage 1): `GET /api/settings/modules` (anyone signed in) returns `enabled` (every key true/false), `legacy`, `modules` (label, core, requires, plan, planIncluded) and `canChange`; `PUT /api/settings/modules` (`settings:write`) with `{"modules": {"multi_leg": true, "ocean": true}}`. Core (always on): `shipments`, `tracking`, `quotes`, `carriers`, `inbox`, `analytics`. Optional: `multi_leg`, `rail`, `ocean`, `air`, `warehouse`, `last_mile` (these five need `multi_leg`), `cold_chain`, `compliance`, `vault_ai`, `automations`. A malformed body, an unknown key, a non-boolean value, switching a core module off, or a sub-module without its parent answer `400` (`MODULES_INVALID`). Every flag that changes is one activity-log line (`settings.module`). A company that existed before this feature has `legacy: true` (everything on); a new company starts with the core only. A switched-off module's routes answer `403 {"code": "MODULE_DISABLED", "module": "..."}` with "Module disabled — ask your administrator": legs (`/api/v2/legs/...`, multi-leg `POST /api/v2/shipments` and the mode of each leg), stops (`last_mile`), warehouse receive/release (`warehouse`), temperatures (`cold_chain`), customs (`compliance`), document AI reading (`vault_ai`; files stay core), Automation Studio, the AI Command Center and `PUT /api/settings/automations` (`automations`). The plan (`402`) is checked first and separately: a module that needs a plan capability (`vault_ai` → `ai`) works only when both allow it. `GET /api/me` returns `modules`.

Tasks: `GET /api/tasks`, `POST /api/tasks/:id/dismiss`, `POST /api/tasks/:id/approve` (sends the drafted message once, optionally edited). Inbox: `GET /api/inbox`, `POST /api/inbox/:id/parse|dismiss`. Settings (admin): `PUT/DELETE /api/settings/messaging` (the company's own Twilio account, checked with Twilio, stored AES-256-GCM encrypted, never returned), `POST /api/settings/inbox/token`, `PUT /api/settings/inbox` (allowed senders).

**Whose Twilio account sends?** A company that connected its own account always uses it. Otherwise only the first company may use the server-wide Twilio settings from the environment; other companies cannot send until they connect their own (or the owner sets `MESSAGING_SHARED_ALL_TENANTS=true`).

## Multiple companies (multi-tenant)

Every user, shipment and carrier belongs to one company (`tenant_id`); every query is scoped to the signed-in user's company and a missing company fails closed. Records of another company behave as if they do not exist (404). The platform owner (the first production admin) adds customer companies with their first administrator under **Companies** (`GET/POST /api/platform/tenants`); each company admin then adds their own team. Data from before this change belongs to company 1.

- `GET /api/carriers` lists carriers with load statistics (loads, active, delivered, exceptions, booked revenue, current load).
- `POST /api/carriers` adds a carrier (`name`, `mode`: Truckload, LTL, Expedited, Reefer, Flatbed, Intermodal; optional `phone`, `contactName`).
- `PATCH /api/carriers/:id/status` sets a carrier `Available` or `Inactive` (refused while the carrier has an active load).
- `GET /api/analytics?days=7|30|90` returns KPIs, daily volume, status pipeline, equipment mix, top lanes, top customers and carrier performance.

## Permissions

- `admin`: full access, including adding users, changing roles and disabling accounts.
- `operations`: dashboard/analytics access, team and shipment reads, shipment creation, status changes, carrier dispatch, location updates, and carrier reads and management.
- `operator` (dispatcher): shipment/dashboard reads, shipment creation, location updates and carrier reads. Analytics, team access, dispatch, and status changes are denied by the API.

Permissions are enforced server-side, and the role is read from the database on every request, so an admin's change applies immediately; hiding a UI panel is not the security boundary.

Who may use the newer features (`/api/v2` and settings):

| Action | Permission | Roles that have it |
|---|---|---|
| Read legs, trips, temperatures, customs record | `shipments:read` | admin, operations, operator |
| Create a multi-leg order | `shipments:create` | admin, operations, operator |
| Add or edit a leg, **book** a leg or a trip (and un-book or cancel a trip), create or change a trip and put loads on it | `shipments:dispatch` | admin, operations |
| Move a leg or a trip along (start, deliver, report a problem), set a temperature range, receive / release warehouse goods, add or change last-mile stops, save the customs record, deliver a load on a trip | `shipments:status` | admin, operations |
| Add a position to a leg or a trip, or a temperature reading | `shipments:track` | admin, operations, operator |
| File a document under a leg | `shipments:document` | admin, operations, operator |
| Mark a leg paid to its carrier | `shipments:finance` | admin, operations |
| Retention settings, automation switches, integrations | `settings:write` | admin |
| Download backups, add companies | platform owner only | the first administrator |

## The plan, for the screens

The screens hide what the company's plan does not include. This is only a hint for the screens: **the server still refuses
every call the plan does not allow** (`402`, see `needsPlan` in `server.js`), whatever a screen shows.

- `GET /api/me` also returns `plan`: `{ key, name, status, locked, capabilities }`, where `capabilities` is a list such as
  `["ai", "gps", "email", "messaging"]` (empty on Starter). `plan` is `null` only if the plan could not be read; the screens
  then treat the company as having no AI.
- `GET /api/billing/plan` returns the same capabilities as `{ ai: { on } , ... }` plus usage.
- `GET /api/shipments/:id/documents` returns `readsDocuments`: true only when the AI model is set up **and** the plan
  includes `ai`.
- `GET /api/ai/command-center` and `GET /api/automation/studio` mark the automations that call an AI model with
  `needsAi: true` (`readOrders`, `readDocuments`); screens of a plan without `ai` leave them out.
- Routes closed to plans without `ai`: `POST /api/agents/flow/parse`, `POST /api/inbox/:id/parse`,
  `POST /api/shipments/:id/documents/:docId/extract`, and NEXUS's automatic reading of emails and documents.

## Invoices (permissions `invoices:read`, `invoices:write`, `invoices:approve`)

Given to admin and operations. Amounts in the API are decimal strings or numbers in the invoice currency; the server computes every total (never trust a client total).
Money is stored in the smallest unit of the currency; quantity in thousandths; discount and tax rates in basis points. Rounding: half away from zero, per line.

- `GET /api/invoices?status=draft|approved|sent|cancelled`, `POST /api/invoices` (`customer {name,address,taxId,phone}`, `currency`, `issueDate`, `dueDate`, `notes`, `lines [{description, quantity, unitPrice, discountPercent, taxRate}]`, or `{ fromShipment: "SHP-12" }` to start from a load's customer price; 409 if it has none). Tax defaults to the company setting (0% until the company sets it).
- `GET /api/invoices/:id` (with `events`: history incl. send history), `PUT /api/invoices/:id` (drafts only; send `version`, a stale version → 409).
- `POST /api/invoices/:id/approve` (needs `invoices:approve`): gives the number `PREFIX-YEAR-000001`, unique per company and year, never reused. After this the invoice cannot be edited.
- `POST /api/invoices/:id/cancel` with `reason` (required). A draft: anyone who may write. An approved or sent invoice: `invoices:approve` only. Cancelled is final; numbers are not reused.
- `POST` or `GET /api/invoices/:id/pdf` (`?inline=1` to view): real PDF; draft and cancelled ones carry a watermark.
- `POST /api/invoices/:id/send` with `channel` manual|sms|whatsapp. SMS/WhatsApp go only to the phone written on the invoice, as a private link (valid 30 days, only its hash is stored). A failed send answers 502, is kept in the history and the status does not change.
- `GET/PUT /api/invoices/settings`: prefix, seller details, default tax rate and label, default due days, bank details, footer (PUT needs `invoices:approve`).
- Public: `GET /i/:token` gives the customer the PDF of that one invoice.

This is a commercial invoice, not an official electronic tax invoice (that integration comes later). Tax rules must be confirmed by a lawyer or accountant before use.

## Security events

- `GET /api/settings/security/events` (needs `settings:write`): two-factor and signed-in-device lines of the last 30 days for the caller's company, newest first: `action`, `detail`, `ip`, `device` (readable name), `actor`, `createdAt`. Older lines are removed automatically.
