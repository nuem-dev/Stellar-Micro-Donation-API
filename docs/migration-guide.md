# Database Migration Guide

This guide explains how schema changes are applied and rolled back in this
project. For how migrations are tested, see `docs/migration-testing.md`.

## The supported workflow

`src/migrations/` is the **only** place schema changes live. Each file is
named `<NNN>_<description>.js`, exports `up(db)` and `down(db)`, and is
recorded in the `schema_migrations` table once applied. Three npm scripts
drive it:

| Command                    | What it does                                           |
|----------------------------|--------------------------------------------------------|
| `npm run migrate`          | Apply every pending migration in order                 |
| `npm run migrate:status`   | List applied and pending migrations                    |
| `npm run migrate:rollback` | Roll back the most recently applied migration          |

All three open the database at `DB_PATH` (default
`<DATA_DIR>/stellar_donations.db`, see `src/config/paths.js`), so they always
migrate the same file the application uses. In the container that is
`/data/stellar_donations.db`.

To change the schema, add the next numbered file under `src/migrations/`. Do
not add one-off scripts under `src/scripts/`.

### Retired legacy scripts (#2207)

The old ad hoc scripts (`src/scripts/migrations/`, `addMemoColumn.js`,
`addRecurringDonationsTable.js`, `addIdempotencyTable.js`) and the
`migrate:memo` / `migrate:currency` npm aliases have been removed. They
hard-coded `<repo>/data/stellar_donations.db` and ignored `DB_PATH`, so on a
deployment with the database elsewhere they silently created and migrated a
second, empty database.

Every change they made is covered by a numbered migration:

| Legacy script                                  | Numbered migration                                  |
|------------------------------------------------|-----------------------------------------------------|
| `addMemoColumn.js` (`transactions.memo`)       | `001_initial_schema.js`                             |
| `addRecurringDonationsTable.js`                | `001_initial_schema.js`, `010_add_recurring_donation_columns.js` |
| `addIdempotencyTable.js`                       | `012_add_performance_indexes.js`, `018_idempotency_enhancements.js` |
| `src/scripts/migrations/*` (incl. `004_add_asset_issuance.js`, `005_add_smart_donation_routing.js`, `006_add_nft_certificates.js`, `addSubscriptionTiers.js`, `addSigningRequired.js`, `addCurrencyColumns.js`) | `064_legacy_script_schema.js` (#2101) |

The numbered migrations use `CREATE ... IF NOT EXISTS` and column checks, so a
database that already ran a legacy script is left unchanged when you run
`npm run migrate`.

## Overview

Every migration in `src/migrations/` must export both `up(db)` and
`down(db)`. `up()` applies the change; `down()` must reverse exactly what
`up()` did (drop an added column/table, restore a dropped one, remove an
added index, etc.).

## Rolling Back the Last Migration

```bash
npm run migrate:rollback
```

This rolls back the single most-recently-applied migration (the last row in
`schema_migrations`), running its `down(db)` and removing its tracking row.
To roll back multiple migrations, run this command repeatedly.

## Writing a down() Function

- Reverse only what the matching `up()` changed — nothing more.
- Use `IF EXISTS` / `IF NOT EXISTS` guards (`DROP TABLE IF EXISTS`,
  `DROP INDEX IF EXISTS`, checking `PRAGMA table_info` before an
  `ALTER TABLE ... DROP COLUMN`) so `down()` is idempotent: running it twice,
  or running it after the schema is already rolled back, must be a no-op
  rather than an error.
- Drop tables/indexes in the reverse order they were created in `up()`,
  especially when foreign keys are involved.
- If a change genuinely cannot be reversed (e.g. a lossy data backfill),
  document that explicitly in the migration file and in the PR description —
  don't leave `down()` unimplemented.

## CI Enforcement

`scripts/check-migration-down.js` (wired into
`.github/workflows/migration-down-check.yml`) fails CI if any migration file
does not export a `down` function. Run it locally with:

```bash
node scripts/check-migration-down.js
```

## Testing Rollback Locally

`tests/migration/up-down-reup-cycle.test.js` applies every migration's
`up()` in order on an in-memory database, rolls all of them back with
`down()` in reverse order, and re-applies `up()` again, plus a
double-rollback check to confirm `down()` is idempotent. Run it with:

```bash
npx jest tests/migration/up-down-reup-cycle.test.js
```

## Error-handling migrations

This section covers the error-handling schema changes that were previously
documented separately in `docs/guides/migration-guide.md`. That file is now a
pointer to this canonical guide; the content below is the single source of
truth for error-handling migrations.

### What changed

Error-handling support is delivered through numbered migrations under
`src/migrations/` (for example the error-tracking tables and indexes used by
the error handler and its retry/backoff logic). They follow the same
`up(db)` / `down(db)` contract described above and are applied by the same
`npm run migrate` / `npm run migrate:rollback` commands — there is no
separate error-handling migration command.

### Applying the error-handling migrations

```bash
npm run migrate:status   # confirm the error-handling migrations are pending
npm run migrate          # apply them in order
```

Because the migrations use `CREATE ... IF NOT EXISTS` and column checks, they
are safe to run against a database that already has partial error-handling
schema from an earlier release.

### Rolling back the error-handling migrations

```bash
npm run migrate:rollback
```

Run it repeatedly to roll back each error-handling migration in reverse
order. Each `down()` drops only the tables/indexes/columns its matching
`up()` created, guarded with `IF EXISTS`, so a repeated rollback is a no-op.

### Verifying error-handling migrations

The error-handling migrations are covered by the same rollback cycle test as
every other migration:

```bash
npx jest tests/migration/up-down-reup-cycle.test.js
```

If you are adding a new error-handling migration, follow the
[Writing a down() Function](#writing-a-down-function) rules above and make
sure `node scripts/check-migration-down.js` passes before opening a PR.

### Related docs

- `docs/migration-testing.md` — how migrations are tested.
- `docs/guides/migration-guide.md` — pointer to this canonical guide.
- `docs/README.md` — documentation index grouped by audience.