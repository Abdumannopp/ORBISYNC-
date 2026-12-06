# Handoff: where the project stands (2026-12-06)

Everything below is merged into `main`. **Nothing is deployed to production.**

## Done in the last session
| PR | What |
|---|---|
| #55 | Invoicing backend: numbering, taxes, PDF, approve/send/cancel, history (migration 0023) |
| #56 | 2FA finish: device in the activity log, 30-day security events, platform owner 2FA (migration 0024) |
| #57 | Invoice screens: list, editor, PDF preview, send, history, template settings |
| #58 | Stock reservations: reserve, release, ship; reserved stock cannot be moved by others (migration 0025) |
| #59 | QR and barcode labels for products and locations (no migration; `lib/codes.js`, `lib/labels.js`) |
| #60 | Product renamed to **Orbisync** (visible text only; internal names kept on purpose) |

## Before deploying to production
1. **Take a database backup** (migrations 0021-0025 are new).
2. Add `DOCUMENT_ENCRYPTION_KEY` in Railway.
3. Test the Docker image on a test service first.
4. Open an invoice PDF in a normal browser (the headless test browser has no PDF viewer).
5. An accountant confirms the tax rates.
6. Print one label sheet and scan it with a phone.
7. Outside the code: domain, Paddle product name and the company name in the legal pages still say the old name or need updating.

## Open decisions (waiting for the owner)
- **Reports / analytics:** 7 questions with recommended answers (build v2 beside the old `/api/analytics`; show formula coverage; label margin as gross margin; no driver efficiency in v1; platform owner does not see other companies' finances; CSV + print-to-PDF; include warehouse data). Not started.
- **New logo** for Orbisync (the "V" mark is still the old one).
- **Notifications** need the SMS/email provider decision.
- Four old branches hold commits that are not in `main` (`claude/ai-provider-per-company`, `claude/ai-three-actions`, `claude/enabled-modules`, `claude/flow-long-emails`): decide to merge or delete.
- Board advice: focus on the load-to-payment flow and find 3 pilot customers before building the customer portal, routing and the AI assistant.

## Standing rules
No merge to `main` and no production deploy without the owner's separate permission. No real customer data touched. No fake tracking, AI or payment results shown as real. No secrets in code. Nothing is called done until its tests pass (SQLite and PostgreSQL).

## How to run the checks
`npm test` (SQLite). PostgreSQL tests run in CI (`test-postgres`) and locally with a PostgreSQL container. New migrations must use `transactional: false`.
