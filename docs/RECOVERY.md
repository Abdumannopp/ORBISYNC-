# Recovery and load runbook

Part of the documentation set: see [INDEX.md](INDEX.md). Database background: [DATABASE.md](DATABASE.md).

Two drills to run **before real customers** and then regularly (at least once a month, and after every big upgrade).
Neither touches the live database.

## 1. Restore drill: can a backup really be brought back?

A backup you have never restored is only a hope. The drill copies a backup, upgrades the copy to the current
version and checks it.

**SQLite (one file):**

```bash
npm run restore:drill -- path/to/veyra-YYYYMMDD-HHMMSS.db
```

With no path it takes the newest file in `BACKUP_DIR`. The backup file is copied first and never changed.

**PostgreSQL (Railway):**

1. In Railway, restore the latest database backup into a **new, separate** database (never over the live one).
2. Run the drill with that copy's address:

```bash
RESTORE_DATABASE_URL=postgres://... npm run restore:drill
```

The drill refuses to run if `RESTORE_DATABASE_URL` is the same as the live `DATABASE_URL`. It upgrades the copy,
so the copy cannot be used for anything else afterwards; delete it when the drill is done.

**What it checks** (each line says PASS or FAIL):

- the database opens and upgrades to this version (all migrations);
- integrity and foreign keys (SQLite);
- there are companies and users, and every company has an administrator;
- a sample of document files can be read and decrypted (with `DOCUMENT_STORAGE=r2`, from the bucket, and
  `DOCUMENT_ENCRYPTION_KEY` must be set exactly as in production).

It ends with `Restore drill PASSED.` (exit code 0) or `FAILED.` (exit code 1). Write down the date, the backup
used, the result and how long the restore took: that is your real recovery time.

**If it fails:** do not delete older backups. Check the message: a wrong or missing `DOCUMENT_ENCRYPTION_KEY`
makes encrypted files unreadable; a missing administrator means someone must be given the admin role before
customers rely on that company.

## 2. Load test: how many people at once?

Run it against a **staging copy**, not production (it is meant to find the limits). It only reads; it creates
nothing.

```bash
LOAD_TEST_URL=https://staging.example LOAD_TEST_EMAIL=... LOAD_TEST_PASSWORD=... LOAD_TEST_USERS=20 LOAD_TEST_SECONDS=30 npm run load:test
```

Use a dispatcher account made for the test; never paste a real person's password into chat or a document.
The staging server's `API_RATE_LIMIT_MAX` limits one **internet address** (not one account) to that many requests a
minute (default 120); raise it on staging for the test, otherwise most requests are refused (429) by design. The same
limit applies in production to a whole office behind one address: see the office check below.

It reports requests per second, the error rate (it exits with 1 above 1%), and response times: the median and
the 95th and 99th percentile. As a rule of thumb for a dispatcher screen: 95% under 500 ms is good, over
1500 ms people will notice. Increase `LOAD_TEST_USERS` step by step (20, 50, 100) to find where it slows down.

### Without a staging server: `npm run load:local`

`scripts/load-test-local.js` starts its own throw-away server (development mode, demo data, `127.0.0.1` only), adds
300 loads and 40 dispatcher accounts, and then measures stages of 10, 25, 50, 100 and 200 people at once (20 s each,
10% of requests write a location update, the rest open the dashboard, lists, search, one load, alerts and analytics).
Each simulated person sends the next request as soon as the previous one answered, so 50 here is far heavier than 50
real people. It also measures a sign-in burst (30 at once) and an **office check**: 15 people behind one address,
each clicking every 3 seconds, against the request limit as shipped. Options are at the top of the script
(`LOAD_STAGES`, `LOAD_STAGE_SECONDS`, `LOAD_TEST_DATABASE_URL` for PostgreSQL, ...). The report is printed and saved
as `load-test-report.json`; the command fails if 50 people at once see more than 1% errors or 95% of answers take
longer than 2 s.

On GitHub: *Actions → Load test → Run workflow* runs it on SQLite and on PostgreSQL and shows the table in the run's
summary. This measures the code on one machine; it does **not** replace a test of the real hosted copy (O-4), which
also has the real network, database server and instance size.

## Drill log (roadmap item O-3)

One row per restore drill. Only a row with "Yes" under "Real hosted copy?" and "Passed" closes O-3.

| Date | Backup used | Database | Real hosted copy? | Result | Time to restore | Notes |
|---|---|---|---|---|---|---|
| 2026-11-23 | A backup made by the test suite | SQLite, in the development environment | No | Passed | seconds | `test/recovery.test.js`. This proves the drill script works; it is **not** a drill on the real hosted database, so O-3 stays open. |

## Load-test log (roadmap item O-4)

| Date | Target | Real hosted copy? | Users × seconds | Requests / s | Errors | Median / 95% / 99% (ms) | Notes |
|---|---|---|---|---|---|---|---|
| 2026-11-23 | Local test server (development environment) | No | 4 × 1 | n/a | 0% | n/a | `test/recovery.test.js` checks the script only; it is **not** a load test of a hosted copy, so O-4 stays open. |
| 2026-12-11 | `npm run load:local`, GitHub runner, SQLite, before the formatter fix | No | 50 × 20 | 128 | 0% | 370 / 642 / 712 | 200 people: 122/s, 95% under 2406 ms. CPU profile: 69% of the time making date formatters (lib/time.js). Not a hosted copy, so O-4 stays open. |
| 2026-12-11 | Same, PostgreSQL 16 on the runner, before the fix | No | 50 × 20 | 92 | 0% | 514 / 839 / 922 | 200 people: 92/s, 95% under 3259 ms. |
| 2026-12-11 | Same, SQLite, after the fix (formatters kept) | No | 50 × 20 | 433 | 0% | 110 / 171 / 182 | 200 people: 424/s, 95% under 672 ms. Sign-in burst: 30 at once took 9.5 s. Office check: 15 people behind one address, a click every 3 s: 107 of 225 requests refused (429) from 21 s on. |
| 2026-12-11 | Same, PostgreSQL 16, after the fix | No | 50 × 20 | 312 | 0% | 150 / 229 / 242 | 200 people: 305/s, 95% under 925 ms. The server was busy only 39% of the time: the database round trips are the limit here. |

## 2a. Locked out of two-factor (module M1)

| Situation | What to do |
|---|---|
| A team member lost the phone | Another administrator opens *Team → 2FA on → Reset* (needs the administrator's own password). The person signs in with the password and sets it up again. |
| The person has backup codes | They can sign in with one (each works once) and then make new codes in *Security*. |
| The only administrator lost the phone and all backup codes | On the server: `npm run mfa:reset -- --email <person>` shows what would happen; then `npm run mfa:reset -- --email <person> --apply --confirm <person>`. Nothing is printed except a result line; the action is written to the activity log as `mfa.reset_cli`. |
| The platform owner is locked out in production | The same command. They can then only set 2FA up again. |
| The migration must be rolled back | `npm run migrate` down to 0020 removes the 2FA tables. Everyone then signs in with the password alone. Restore from the backup taken before the deploy if the rollback is not enough. |

There is deliberately no environment switch that turns 2FA off for everyone.

## 3. Not covered here

- **An external security review** (penetration test) by an independent specialist: see [SECURITY.md](SECURITY.md), section 3. Orbisync's own tests check the
  rules (company isolation, permissions, input checks) but are no substitute.
- Restoring Cloudflare R2: R2 does not keep old versions by default; keep a copy of the bucket elsewhere if files
  must survive an accidental deletion.
