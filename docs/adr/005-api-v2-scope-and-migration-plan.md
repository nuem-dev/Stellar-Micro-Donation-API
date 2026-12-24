# ADR-005: Scope and migration plan for `/api/v2`

**Status:** Accepted  
**Date:** 2026-11-18  
**Updated:** 2026-12-17 (#2269)  
**Deciders:** Backend team  
**Issues:** [#1958](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/issues/1958), [#2269](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/issues/2269)

---

## Context

The API is served at `/api/v1` (229 routes as of this ADR, enumerated by
`scripts/collect-routes.js`). Unversioned paths redirect to `/api/v1` and that
redirect is scheduled to stop on 2027-01-01 (#1802).

The issue that prompted this ADR describes a `/api/v2` surface covering donations,
wallets and corporate matching, with a standardised error envelope. **In this
checkout that surface does not exist:** there is no `src/routes/v2/`, the route
collector finds no `/api/v2` mounts, and git history contains no such files. The
plan below therefore starts from zero. The standard envelope that v2 was meant to
introduce now lives in `src/utils/errors.js` and applies to all of `/api/v1`
(see #1957).

Without a written plan, a partial v2 would become a second, permanently
half-maintained API: clients that adopt it for the envelope would still have to
speak v1 for most of their integration and handle both shapes.

### Current `/api/v2` surface (as of #2269)

`/api/v2` is now mounted and consists of three small route files (279 lines in
total):

| File | Mounted at | Resources |
|---|---|---|
| `src/routes/v2/index.js` | `/api/v2` | Router composition, health/version discovery |
| `src/routes/v2/donations.js` | `/api/v2/donations` | Donations (partial) |
| `src/routes/v2/wallets.js` | `/api/v2/wallets` | Wallets (partial) |
| `src/routes/v2/corporate-matching.js` | `/api/v2/corporate-matching` | Corporate matching |

These routes are a **seed, not a complete surface**. They do not yet satisfy the
"full surface, not an opt-in overlay" rule in the Decision below, and clients
cannot tell from the API alone which resources are available in v2 or whether v1
is deprecated. The generated matrix in `docs/VERSIONING_STRATEGY.md` (between the
`API_VERSION_MATRIX` markers, produced by `scripts/generate-api-version-matrix.js`)
is the authoritative answer to "is resource X in v2 yet?".

## Decision

1. **v2 is a full surface, not an opt-in overlay.** Each resource is either
   migrated completely to `/api/v2` or left in v1 with a recorded waiver. No
   resource gets a partial v2 (for example, only `GET` endpoints).

2. **v2 conventions**
   - Envelope: the envelope from `src/utils/errors.js` (`buildErrorEnvelope`),
     with `error.code` drawn from `docs/ERROR_CODES.md`. Success bodies use
     `{ success: true, data, meta }`.
   - Pagination: cursor-based, as described in `docs/CURSOR_PAGINATION_GUIDE.md`.
     Offset pagination is not carried into v2.
   - Money: amounts are XLM decimal strings with at most 7 decimal places, never
     JSON numbers. Internally they remain integer stroops (ADR-004).
   - Errors: 400 for malformed or invalid request fields; 422 for requests that
     are well-formed but violate a business rule. This rule is documented in
     `docs/ERROR_CODES.md` and applies to v2 from the first resource.

3. **Resource order** (by client dependency, not by size):
   1. donations
   2. wallets
   3. transactions
   4. recurring donations
   5. campaigns and pledges
   6. webhooks
   7. API keys (admin)
   8. everything else

   Each step is one release. A step is not done until its v1 routes carry a
   `Deprecation` header pointing to the v2 equivalent.

   ### In-scope resources, owners and parity criteria

   "Parity" means every v1 route for the resource has a v2 equivalent with the
   v2 conventions above (envelope, cursor pagination, string amounts, 400/422
   split), and the v1 route carries a `Deprecation` header pointing at it.

   | # | Resource | v1 router(s) | Owner | Parity criteria |
   |---|---|---|---|---|
   | 1 | donations | `src/routes/donations.js` | Backend — donations | All CRUD + list routes in v2; cursor pagination on list; amounts as XLM strings; 400/422 split; OpenAPI entries; v1 routes send `Deprecation` |
   | 2 | wallets | `src/routes/wallets.js` | Backend — wallets | All wallet CRUD, balance and transaction-history routes in v2; cursor pagination; string amounts; 400/422 split; OpenAPI entries; v1 routes send `Deprecation` |
   | 3 | transactions | `src/routes/transactions.js` | Backend — ledger | All transaction read/list routes in v2; cursor pagination; string amounts; 400/422 split; OpenAPI entries; v1 routes send `Deprecation` |
   | 4 | campaigns | `src/routes/campaigns.js` | Backend — campaigns | All campaign CRUD, pledge and progress routes in v2; cursor pagination; string amounts; 400/422 split; OpenAPI entries; v1 routes send `Deprecation` |
   | 5 | recurring donations | `src/routes/recurring-donations.js` | Backend — donations | Same criteria as donations |
   | 6 | webhooks | `src/routes/webhooks.js` | Backend — platform | Same criteria; v2 webhook payloads use the v2 envelope |
   | 7 | API keys (admin) | `src/routes/api-keys.js` | Backend — platform | Same criteria; admin auth unchanged |
   | 8 | everything else | remaining v1 routers | Backend — platform | Migrated or waived with a recorded reason in this ADR |

   The four **core** resources — donations, wallets, transactions and campaigns —
   gate the v1 deprecation timeline (see item 5). The remaining resources may
   ship after deprecation is announced, but must be migrated or waived before the
   Sunset date.

4. **Status is generated, not hand-maintained.** The table in
   `docs/VERSIONING_STRATEGY.md` between the `API_VERSION_MATRIX` markers is
   generated from the mounted route table by `scripts/generate-api-version-matrix.js`.
   CI runs `--check` so the table cannot drift from the routes. The matrix is the
   published, client-facing answer to "which resources exist in v1 and v2?".

5. **v1 deprecation policy.** v1 is deprecated (Deprecation and Sunset headers
   sent on every v1 response) only when all of the following hold:
   - **Core parity:** donations, wallets, transactions and campaigns have reached
     parity in v2 (see the table in item 3);
   - every v1 resource is either migrated to v2 or has a recorded waiver;
   - the v2 envelope and error codes are documented in the OpenAPI spec;
   - **traffic threshold:** v1 traffic, as measured by `api_key_usage`, has stayed
     below 5% of requests for four consecutive weeks;
   - **sunset window:** the Sunset date is at least four weeks after the
     deprecation announcement, per `docs/VERSIONING_STRATEGY.md`.

   Until core parity is reached, v1 routes must **not** send `Deprecation` or
   `Sunset` headers, and no sunset date is published. Clients should treat v1 as
   supported and watch the generated matrix for per-resource v2 availability.

## Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Opt-in overlay: v2 only adds the envelope to v1 routes | The envelope already applies to v1 (#1957), so the overlay would add little. It also cannot carry the other v2 contracts (cursor pagination, string amounts) without changing v1 behaviour. |
| Big-bang v2 release for all resources | Too large to review or test; blocks the resources that are ready. |
| Remove v1 envelope variants and keep one URL version | Breaks existing clients with no migration window, which `VERSIONING_STRATEGY.md` forbids for MAJOR changes. |

## Consequences

**Positive:**
- One answer to "what is v2?" for every resource, in one generated table.
- Clients get a clear per-resource migration path and a documented sunset rule.

**Negative / trade-offs:**
- v2 has no users until its first resource ships, so the envelope gains nothing
  for clients in the short term. The #1957 envelope already applies to v1.
- Generating the table requires booting the app in CI, so the check depends on
  the app loading (it already does in `test:coverage:ci`).

**Follow-on tasks:**
- Bring the seeded `src/routes/v2/donations.js` and `wallets.js` routers to full parity (step 1 and 2).
- Add the `Deprecation` and `Sunset` headers to v1 donation routes once step 1 ships.
- Wire `scripts/generate-api-version-matrix.js --check` into `.github/workflows/ci.yml`.
- Publish the generated matrix in `docs/VERSIONING_STRATEGY.md` and link it from the API docs.

---

*ADRs are lightweight and intentionally short.*
