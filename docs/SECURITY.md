# Security: controls, checks done, and the external review

## Status at a glance

| Item | Status |
|---|---|
| Security controls built into the application (section 1) | In place and covered by automated tests |
| Automated security-related tests (section 2) | Pass on SQLite and PostgreSQL when this was written |
| Dependency check (`npm audit --omit=dev`) | 0 vulnerabilities on 2026-12-03 (re-run before every release) |
| **Independent external security review (step 6.4 of the roadmap)** | **NOT DONE.** Needs an outside reviewer (section 3) |
| External findings and their fixes | None recorded, because no external review has happened yet (section 4) |

**Do not describe Orbisync as "security audited" or "penetration tested"** until section 3 is finished and section 4 shows no
open Critical or High finding. Tests written by the people who built the system are useful, but they are not independent.

## 1. Controls in the application

- **React pages** (Shipments, AI Command Center; [FRONTEND.md](FRONTEND.md)): a same-origin module (`app/veyra-react.js`)
  and hashed chunks, no inline script and no `eval`, so the CSP stays `script-src 'self'`. They use the same HttpOnly cookie
  and keep no token; text is rendered by React (escaped), never as HTML. A test checks the sources and the built files.
- **XSS**: the frontend builds the page with `textContent` / `createElement` only (no `innerHTML`, `eval`, inline scripts or
  inline handlers); a test scans the sources for these. The Content-Security-Policy is `script-src 'self'` (plus Paddle's
  script host only when card payments are on).
- **Sign-in and sessions**: the token lives only in an HttpOnly, SameSite=Lax cookie (`Secure` in production). Sessions can be
  revoked on the server and are revoked when an administrator changes or disables the account. Login is rate-limited per IP,
  per account per IP and per account across all IPs. One bcrypt cost for all hashes, so accounts cannot be told apart by
  timing. Production never creates demo users; development listens on 127.0.0.1 only.
- **Permissions**: checked on the server for every request, and the role is read from the database each time, so a change
  applies at once. Hiding a button is never the boundary. Roles and what they may do: [API_V1.md](API_V1.md#permissions).
- **Company isolation**: every query is scoped to the signed-in user's company, and a missing company fails closed. Another
  company's record behaves as if it did not exist (404). On PostgreSQL the database enforces the same with row level
  security ([DATABASE.md](DATABASE.md#6-company-isolation-in-the-database-postgresql)). In production this **fails closed**: the
  server does not start if row level security is not fully in place (section 1a). Tests guess another company's ids and links
  for loads, documents (details and file bytes), legs, trips, email files, jobs, tasks, tracking, settings and customer links
  (`test/tenant-isolation.test.js`, and at the database level `test/rls.test.js`).
- **Input checks**: strict IDs, ISO dates, positive bounded numbers, a 50 kb JSON limit; malformed input returns 400, never
  500. Identifier formats (container, AWB, wagon, UN number, HS code) are checked before saving.
- **Errors**: a global handler returns generic messages; details are logged on the server only.
- **Bookings and status changes** run in a single database transaction, so two operators cannot book the same carrier or load.
- **Secrets at rest**: a company's Twilio token and mailbox password are stored AES-256-GCM encrypted with `SECRETS_KEY` (required in production, 32+ characters, never equal to `JWT_SECRET`; `npm run secrets:rotate` moves old records)
  and never returned. Document files can be encrypted the same way with `DOCUMENT_ENCRYPTION_KEY`.
- **Uploaded files**: the type is checked from the first bytes, size is capped, files are kept per company, and downloads are
  always an attachment. Files from blocked email senders are never stored.
- **Webhooks**: Twilio reports must carry a valid `X-Twilio-Signature` and a per-message secret; Paddle webhooks must be
  correctly signed (5-minute window) and carry an `event_id`: each event is handled once (a repeat answers `duplicate`,
  section 1c), and an older change never overwrites a newer one; the inbound-email address contains a secret and can be restricted to allowed senders;
  GPS posts need the company's bearer token.
- **Outbound requests**: the mailbox reader refuses private-network servers unless you allow them; the map only sends place
  names to the servers you configure.
- **AI provider** ([AI.md](AI.md)): data goes to the AI provider, Google (Gemini API), only after the company's administrator switches on "AI data
  sharing" (off by default, every change in the activity log). Every model call goes through one gateway that takes a
  durable per-company and per-person quota in the database first, removes passwords, keys and tokens from the **text** (document files — PDF and images — are sent unchanged; see AI.md), logs
  the call (tokens, model, status) without prompts or secrets, and accepts only an answer of the expected shape.
- **Document viewer**: the Content-Security-Policy allows `frame-src 'self'` only so ORBISYNC can show an uploaded PDF next to its fields. Only the file route with `?inline=1` (PDF, JPEG, PNG, WebP, which are the only types stored) answers with `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`; every other page keeps `frame-ancestors 'none'` and `DENY`.
- **Module flags** (Team & settings → Modules): a switched-off module's write routes are refused on the server (`403 MODULE_DISABLED`), not only hidden on the screen. They are a product setting, not a permission: roles and the plan are still checked separately.
- **Activity log**: administrators see who changed accounts, passwords, integrations, payments, customer links, backups and
  data removal.
- **Data removal**: companies choose how long old detail is kept ([USER_GUIDE.md](../USER_GUIDE.md)). Nothing is removed until
  an administrator sets it and confirms.
- **Production start**: `NODE_ENV=production`, `JWT_SECRET` and (first start only) `INITIAL_ADMIN_NAME/EMAIL/PASSWORD`
  (12+ characters) are required; the server refuses to start without them. The document-storage settings are checked at start-up too.

### 1d. Cross-site writes and token algorithm (hardening stage)

- A write (POST/PUT/PATCH/DELETE) that carries the session cookie is refused with 403 unless its `Origin` host equals this
  site's `Host` or `ALLOWED_ORIGIN`. `Origin: null`, another host and a sibling subdomain are refused. With no `Origin`, it is
  refused only when `Sec-Fetch-Site` is `cross-site` or `same-site`. Requests with no session cookie (login, webhooks, curl) are
  unaffected. Tested in `test/csrf-jwt.test.js`.
- Session tokens: HS256 only, `exp`, `jti` required, issuer `veyra`, audience `veyra:session`. Mail-connection state tokens use
  audience `veyra:mail-oauth`, so one cannot be used as the other. `alg:none`, HS512, wrong issuer/audience, no `exp` and an
  expired token are refused. Tested. Old tokens without issuer/audience stop working (one new login).
- Start-up (production): `JWT_SECRET` and `SECRETS_KEY` must exist, be 32+ characters and differ (`lib/startup-checks.js`).
  `SECRETS_KEY` no longer falls back to `JWT_SECRET`; old records stay readable until `npm run secrets:rotate -- --apply`.

### 1e. Password rule for new passwords (stage 6)

- Applies when a password is set: public sign-up, company creation, adding a team member, an admin reset, changing your own.
  At least 12 characters (at most 72 bytes), a letter and a number; common passwords ("Password1234", "qwerty…"), keyboard or
  alphabet runs, repeated characters and the user's own email are refused. The password is never echoed back.
- Existing passwords are not forced to change: login only compares with the stored bcrypt hash. Tested in `test/password-policy.test.js`.

### 1f. Two-factor authentication (module M1)

- **What it is:** a 6-digit code from an authenticator app (TOTP, RFC 6238: SHA-1, 30 seconds, one step of clock drift allowed), asked after the password. The key is encrypted with `SECRETS_KEY` (AES-256-GCM) and never shown again after setup. Each code works once (`last_used_step` is claimed atomically, so two requests cannot both use it).
- **Backup codes:** 10 single-use codes (`XXXX-XXXXX-XXXXX`), shown once, stored only as bcrypt hashes. Making new ones invalidates the old ones. A used code is refused.
- **Two-step sign-in:** a correct password with 2FA on returns `401 MFA_REQUIRED` and a 5-minute pass (JWT, audience `veyra:mfa-challenge`), no session cookie. The pass cannot be used as a session and a session cannot be used as a pass; it dies when the password changes. A wrong password never reveals whether 2FA is on.
- **Lock:** 5 wrong codes in 15 minutes lock that person's code step (even for the right code) for the rest of the window, whatever address the guesser uses. Plus 30 attempts per 15 minutes per address.
- **Risky actions need the password again** (and a code where it removes protection): set up, new backup codes, turn off, administrator reset. An administrator cannot reset their own 2FA through the API (a stolen session cannot remove it).
- **Company rule** (`Security` window, administrators): "everyone must use 2FA". It can only be switched on by an administrator who already has it. Someone without 2FA is not locked out: every request except the setup screens answers `403 MFA_SETUP_REQUIRED` until they set it up. While the rule is on nobody can turn their own 2FA off.
- **Platform owners** (`is_platform_admin`) must have 2FA when `NODE_ENV=production`; on the first production sign-in they can only set it up.
- **No global bypass switch exists.** If the only administrator loses both phone and backup codes, a person with access to the server runs `npm run mfa:reset -- --email <person>` (dry run) and then `--apply --confirm <email>`; it signs the person out everywhere and writes `mfa.reset_cli` to the activity log. See [RECOVERY.md](RECOVERY.md).
- **Signed-in devices:** every session stores its IP address, a readable device name ("Chrome on Windows") and last use. People can list and sign out their own devices; administrators can sign out a person everywhere. Expired session rows are purged after a day. Session cookies issued before this release keep working (they just do not appear in the list).
- **Security events** (`mfa.*`, `session.*`): the log line also holds the device (User-Agent cut to 200 characters) and the IP. They are kept 30 days and then removed every day for every company (`purgeSecurityEvents`, run by the NEXUS sweep); other log lines are not touched. Administrators (`settings:write`) read the last 30 days of their own company at `GET /api/settings/security/events` (`Security` window, "Security events"); the raw User-Agent is not sent, only a readable name such as "Chrome on Windows".
- **Activity log:** `mfa.setup_started`, `mfa.enabled`, `mfa.disabled`, `mfa.login`, `mfa.login_failed`, `mfa.backup_codes_renewed`, `mfa.reset`, `mfa.reset_cli`, `security.require_mfa`. No key, code or hash is ever written.
- **QR code:** drawn by the project's own encoder (`lib/qr.js`); the key is never sent to an outside QR service.
- Tested in `test/mfa-totp.test.js` (RFC vectors, QR checked against an independent decoder), `test/mfa-flow.test.js` (on SQLite and PostgreSQL, including row level security), `test/mfa-production.test.js` and `test/mfa-browser.test.js`.
- **Not covered yet:** hardware keys / passkeys, SMS codes, "remember this device for 30 days". A manual check with a real authenticator app on a phone is still needed before relying on it.

### 1a. Row level security fails closed (PostgreSQL)

The mechanism is unchanged: after migrating, the app works as the login-less role `veyra_app` (`SET ROLE`), and every query
carries `veyra.tenant_id` / `veyra.system` (`set_config(..., false)` on the app's own connection). Stage 4 adds the start-up rule:

| Situation | `NODE_ENV=production` | development / test |
|---|---|---|
| Everything in place (role, no superuser/BYPASSRLS, forced RLS and the `tenant_isolation` policy on every company table) | Starts | Starts |
| `veyra_app` role missing (database user cannot create roles) | **Does not start** | Starts with a warning |
| A company table without forced RLS or without its policy | **Does not start**, names the tables | Starts with a warning |
| `DB_RLS=off` | **Does not start** (also on staging or an empty `NODE_ENV`) | Allowed: local debugging only |

Tested in `test/rls-startup.test.js` (one policy is removed through a separate owner connection and a production start must fail).

### 1b. Short download links for documents in R2

Only when `DOCUMENT_STORAGE=r2`. `GET /api/shipments/:id/documents/:docId/download-url` (sign-in and `shipments:read`):

- The load and the document are checked for the signed-in user's company first; the storage key, bucket and file name are read
  from the database. Nothing in the request (company id, key, bucket, path) is used. Another company's document is `404`.
- The link is a query-signed S3 SigV4 GET that expires in **at most 300 seconds** (a longer time is refused in code). The signed
  link also fixes `Content-Disposition: attachment`, a safe content type (PDF, JPEG, PNG, WebP; anything else
  `application/octet-stream`) and `Cache-Control: private, no-store`; changing any of them breaks the signature.
- Files encrypted with `DOCUMENT_ENCRYPTION_KEY` cannot be opened by the browser straight from R2, so for them (and for database
  storage) the answer is `{ "mode": "server" }` with the existing server download link, which checks access on every request.
- The link, its signature and the file bytes are not written to logs, the activity log or analytics; the answer is
  `Cache-Control: private, no-store`. A test checks the logs and the activity log.

**R2 CORS** (only needed if the browser fetches the link with `fetch()`/XHR; a plain link or redirect needs none). In Cloudflare →
R2 → bucket → Settings → CORS policy:

```json
[{ "AllowedOrigins": ["https://<your Orbisync domain>"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": [], "MaxAgeSeconds": 300 }]
```

Never `*` as the origin, never PUT/POST/DELETE, and keep the bucket **private** (no public access, no r2.dev URL). Uploads still
go through the server.

### 1c. Paddle webhooks are handled once

The existing check (`verifySignature`: HMAC-SHA256, constant-time compare, 5-minute window) is unchanged. After it, the event's
`event_id` (`evt_...`, required) is written to `paddle_events` (primary key, migration 0020). A repeat of the same event, even at
the same moment, answers `200 { duplicate: true }` and changes nothing. If handling fails, the row is released so Paddle's retry
can try again. Events that arrive out of order are stored as `stale` and do not overwrite a newer subscription state
(compared by the subscription's `updated_at`, or the event's `occurred_at`). Tested in `test/paddle.test.js`.

## 2. Checks done by the project itself

- `npm test`: the full automated suite. A few tests (row level security and the SQLite-to-PostgreSQL copy) need PostgreSQL and are
  skipped on SQLite; CI runs everything on both engines for every pull request. The files
  most relevant to security: `hardening`, `validation-security`, `auth-rate-limits`, `user-admin`, `production-mode`,
  `multi-tenant`, `rls`, `messaging-tenant`, `paddle`, `document-storage`, `shipment-transactions`, `security-audit`.
- `test/security-audit.test.js` sweeps the whole API: every `/api` route outside a short, reasoned public list must run the
  session check and answer 401 without a session, and every platform-owner route must refuse a company administrator.
  A new route that forgets either fails the suite.
- `npm audit --omit=dev`: **0 vulnerabilities on 2026-11-23**, again 0 (all dependencies) on 2026-12-11. Run it again before every release and after adding a dependency.
- `npm run db:check`: integrity and foreign-key check of a SQLite file.
- `npm run restore:drill`, `npm run load:test` and `npm run load:local` ([RECOVERY.md](RECOVERY.md)): recovery and load, not security.

What these do **not** prove: that the rules are free of mistakes nobody thought to test, how the system behaves behind your
real hosting and network, or how it holds up against someone actively trying to break it. That is what an outside review is for.

## 3. The independent external review (open)

**Status: not started.** Orbisync's authors cannot do this step. It needs a security specialist or firm that did not build
the system.

**How to run it**
1. Choose a reviewer and agree the scope and dates **in writing**.
2. Give them a **staging copy** with test data only (never production data or real customers). Use
   [RECOVERY.md](RECOVERY.md) to build it from a restored backup if you want realistic volumes, with personal data removed.
3. Ask for a written report with a severity for every finding and a way to reproduce it.
4. Record every finding in section 4, fix them (section 5), and ask the reviewer to **retest** the fixes.

**Suggested scope**
- Sign-in, sessions, password reset by administrators, rate limits.
- **Company isolation on every route** (`/api/*` and `/api/v2/*`): try to read or change another company's loads, legs, trips,
  documents, tasks, settings and backups; try to bypass PostgreSQL row level security.
- Input handling and injection, including the SQL translation layer in `lib/postgres.js`.
- File upload and download (types, size, storage keys, the R2 path, decryption failures).
- Webhooks and inbound addresses: Twilio, Paddle, inbound email, GPS; replay and tampering.
- Server-side request risks: the IMAP host, the map and traffic URLs.
- Secrets handling: `JWT_SECRET`, `SECRETS_KEY`, `DOCUMENT_ENCRYPTION_KEY`, environment variables, logs.
- Roles and permissions: what each role can do through the API compared with the screens.
- Security headers, CORS, cookies, HTTPS configuration of the real hosting.
- The data-removal (retention) and backup features: can they be abused to destroy or leak data?
- A dependency review beyond `npm audit`.

**Go-live gate:** do not accept real customers' data until the review is finished and section 4 has **no open Critical or
High finding**. Medium findings need a dated plan.

## 4. Findings register

Add one row per finding. Keep fixed ones in the table, marked "Fixed and retested".

| ID | Date found | Severity | Area | Finding (short) | Status | Fixed in (PR) | Retested by / date |
|---|---|---|---|---|---|---|---|
| | | | | *No external review has been done yet, so there are no external findings.* | | | |
| INT-1 | 2026-12-11 | High | Team admin | Internal audit (not the external review): a company administrator in the platform owner's own company could give the owner a new password, demote the owner or switch the owner's account off. If the owner had not set up two-factor yet, the new password plus two-factor setup was a full takeover of the platform. The two-factor and device routes already refused this; `POST /api/admin/users/:id/password` and `PATCH /api/admin/users/:id` did not. Now only a platform owner can change a platform owner. | Fixed and retested | #65 | `test/security-audit.test.js`, 2026-12-11 |

Severity: **Critical** (data of other companies exposed, account takeover, remote code), **High** (serious abuse that needs
some conditions), **Medium** (limited impact or hard to exploit), **Low** (hardening, best practice).
Status values: Open, In progress, Fixed (waiting for retest), Fixed and retested, Accepted risk (needs the owner's written reason).

## 5. Fixing findings

Proposed targets (the platform owner should confirm or change them):

| Severity | Plan made | Fix released |
|---|---|---|
| Critical | Within 1 day | Before go-live, or within 7 days if already live (switch the affected feature off meanwhile) |
| High | Within 3 days | Before go-live, or within 14 days |
| Medium | Within 14 days | Within 30 days |
| Low | At the next planning | Next release |

For each finding: write a test that fails because of it, fix it in its own pull request, link the pull request in section 4,
ask the reviewer to retest, then change the status. Findings about leaked secrets also need the secret **replaced**, not only
the code fixed. Never put the details of an open Critical or High finding in a public place.

## 6. Reporting a problem

Send security reports to the platform owner (the address in `LEGAL_EMAIL` on the server). Include what you did, what you
expected and what happened. Do not test against other companies' real data.

## Docker image (P0-2)

- The image runs as the unprivileged `node` user, not root. App files are root-owned and read-only; only `/app/data` (SQLite file and
  backups) is writable. A `HEALTHCHECK` calls `/api/health`.
- `.dockerignore` keeps `.env*`, keys, databases, backups, `.git` and tests out of the image.
- **Railway volumes:** a volume mounted at runtime is owned by root, so the `node` user cannot write to it (SQLite only; PostgreSQL is
  unaffected). If you use SQLite on a volume, set the variable `RAILWAY_RUN_UID=0` or move to PostgreSQL. Check this on a test service first.
## Mandatory document encryption (P0-1)

- In production (`NODE_ENV` is anything but `development`) `DOCUMENT_ENCRYPTION_KEY` is **required**: 32 bytes, base64 or 64 hex
  characters, kept only in the hosting secrets. If it is missing or has the wrong length the server does not start, and the code
  refuses to store a document unencrypted. Every new document (database and R2) is AES-256-GCM encrypted.
- A wrong key never returns garbage and never overwrites a file: the download fails with a clear error and the file stays as it is.
- **Old unencrypted files:** `node scripts/encrypt-documents.js` is a dry run (changes nothing, writes a JSON report).
  `node scripts/encrypt-documents.js --apply --backup-file <backup>` encrypts them; it refuses to run without an existing backup file,
  verifies every file by reading it back, restores the original if a check fails, and exits with code 1 if any file failed or could not
  be read. Take a database backup (and an R2 copy) first. Safe to run again.
- **Key rotation:** set the new key as `DOCUMENT_ENCRYPTION_KEY` and the old one as `DOCUMENT_ENCRYPTION_KEY_PREVIOUS` (comma separated for
  several). Files stay readable; run the script with `--apply` to re-encrypt them with the new key; remove the old key only when the report
  shows nothing left to rotate.
- **Lost key:** files that no key can open are listed as `unreadable` in the report and are never changed. Restore the key from your copy
  or restore the backup; there is no way to recover them without the key. Keep an offline copy of the key.
## Outbound requests / SSRF (P0-3)

- The only address a company can type in is its IMAP mail server. `lib/ssrf.js` refuses private, loopback, link-local, cloud-metadata
  (169.254.169.254), NAT64, 6to4, Teredo, multicast and reserved ranges in every spelling (for example `::ffff:7f00:1`). The host is
  resolved once and the checked address is the one connected to, so DNS rebinding cannot swap it.
- Only port 993 (IMAP over TLS) is allowed, so the setting cannot be used to scan ports. `IMAP_ALLOWED_PORTS` (comma separated) widens
  it; `IMAP_ALLOW_PRIVATE=true` allows a mail server in a private network. Leave both unset unless you need them.
- All other outbound calls (Gemini, Twilio, Paddle, Google/Microsoft mail, TomTom, Nominatim/OSRM, R2, Mindee) go to fixed hosts or
  hosts set only in hosting variables, never from user input.

## Company isolation sweep (P0-4)

- `test/tenant-route-sweep.test.js` builds the same records for two companies and tries **every** API route that takes an id
  as company B with company A's ids (84 of the 95 routes with an id; the other 11 are exempt with a reason; 71 have a proven body). For each route it first proves the request really works on B's own record (2xx),
  so a pass is not just a rejected body; then the same request with A's id must answer 400/403/404/409/415/422 and must not contain
  A's data. Afterwards every row A owns, in every table with `tenant_id`, is compared byte for byte with the state before the sweep.
- A new route with an id makes the test fail until it is added to the sweep or to `EXEMPT` with a reason (public token links,
  provider webhooks, platform-owner routes). Routes that cannot show success without an outside service are listed in `UNPROVEN`
  with a reason; they are still tried with A's ids.
- Checked by breaking isolation on purpose (a carrier update and a quote read without the company filter): the test failed both times.
- Runs on SQLite and on PostgreSQL (with row level security underneath).
- Fix found by the sweep: `GET /api/shipments/:id/events` returned an empty list for another company's load; it now answers 404.

## Driver link

- The driver link `/d/:token` holds 192 random bits; only the SHA-256 is stored. It names one load of one company, expires (3 days by default, at most 14), dies when a new link is made, when it is removed and when the load is cancelled, and is refused for loads with several legs or on a trip.
- The link is looked up as the server, then every read and write runs as that link's company (row level security on PostgreSQL). The driver sees the route, dates, status and truck plate of that one load: no prices, customer, phone numbers or carrier.
- Making or removing a link needs `shipments:status`, because the driver's taps move the load (Dispatched → In Transit → Delivered, through the normal transition rules; no cancel, price, carrier or date change). Both are in the activity log.
- Each tap carries a client id, unique per link, so a tap repeated after a dead zone is applied once. Tap times from the future or from before the link are replaced by the server time.
- POD photos: JPEG, PNG or WebP only, checked by their first bytes, at most 10 per link and the usual per-load document limit; stored as the load's POD document (VAULT reads it if the company has Document reading on).
- Rate limits: 120 requests a minute per address, 30 taps and 10 photos a minute per link. Only the driver page sends `Permissions-Policy` allowing location and camera; every other page still refuses location.
- Tests: driver-links.test.js (SQLite and PostgreSQL); the public routes are on the security sweep's public list and the route sweep's exempt list.

## Invoices

- The server computes all amounts in whole minor units (no floating point); the client's totals are ignored.
- An approved invoice cannot be edited (conditional update on status and version). The number is taken from a per-company, per-year counter inside the same transaction as the approval, plus a unique index.
- Only `invoices:approve` can approve, cancel an approved invoice or change the invoice settings. A cancelled invoice cannot be revived.
- The customer link `/i/:token` holds 192 random bits, only the SHA-256 is stored, it expires after 30 days, is rate limited, and dies when the invoice is cancelled. SMS/WhatsApp go only to the phone saved on the invoice.
- All five tables have row level security; the route sweep covers every invoice id route.
- Not done: official e-invoice integration, credit notes, email sending. Tax rates are set by each company; they must be confirmed by an accountant.

