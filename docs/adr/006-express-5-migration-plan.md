# ADR-006: Migration Plan from Express 4 to Express 5

**Status:** Proposed
**Date:** 2026-12-19
**Deciders:** Backend team
**Issue:** [#2226](https://github.com/nuem-dev/Stellar-Micro-Donation-API/issues/2226)

## Context

The application currently depends on `express@^4.22.3`, while
`@types/express` is already at `^5.0.6`. Express 5 is the supported major,
and it adds native promise rejection forwarding while Express 4 requires
application code to forward rejected promises itself.

The repository has a custom `src/utils/asyncHandler.js` wrapper and many route
modules using it. It also contains scripts and tests that inspect Express
router internals, including `scripts/collect-routes.js` and
`tests/security/route-auth-policy.test.js`. These internals are Express 4
shape-dependent and must be migrated or made version-independent before a
runtime upgrade.

Express 5 uses path-to-regexp 8. Route strings must be reviewed for unnamed
wildcards and invalid parameter syntax. It also changes router internals, so
route collectors, auth-policy checks, and OpenAPI route inventory must not
depend on Express 4-only regexp or layer fields.

## Decision

Adopt Express 5 in a staged major-dependency PR, not as an incidental package
change. Keep the implementation behind a reviewable branch with baseline,
compatibility, migration, and cleanup commits.

1. **Inventory compatibility-sensitive code**
   - Run `scripts/collect-routes.js` before the upgrade and save the mounted
     route snapshot.
   - Search all route and mount definitions for wildcard, optional, and
     regex-style paths. Named parameters such as `:baseAsset` and
     `:counterAsset` are supported, but unnamed `*` wildcards require the
     Express 5 named syntax.
   - Search for removed or incompatible APIs such as `req.param()`,
     `app.del()`, `res.sendfile()`, and direct reads of `app._router` or
     `layer.regexp`.
   - Confirm no production code relies on Express 4 internals.

2. **Make route tooling version-independent**
   - Prefer Express public route metadata or the application's existing route
     tables as the source of truth.
   - Update `scripts/collect-routes.js` and
     `tests/security/route-auth-policy.test.js` to handle Express 5 layers
     without matching Express 4 regexp text.
   - Add or update tests for mounted sub-routers, parameter routes,
     not-found behavior, and 405 handling.

3. **Upgrade the runtime and types together**
   - Replace `express@^4.22.3` with an exact Express 5 major-minor version
     selected for the repository's Node 24 baseline.
   - Run `npm install` and commit both `package.json` and `package-lock.json`.
   - Keep `@types/express` aligned with Express 5 rather than leaving the
     runtime and type package on different majors.

4. **Adopt native async error forwarding incrementally**
   - Express 5 can forward rejected promises returned by async middleware and
     route handlers.
   - Remove `asyncHandler` wrappers only after the route inventory and tests
     confirm promise rejection behavior.
   - Do not remove the wrapper in the same PR as the runtime upgrade. It may
     remain temporarily as a compatibility shim and should be removed in a
     follow-up PR once no route imports it.
   - Update `docs/async-handler-migration.md` after the cleanup so it describes
     the final Express 5 pattern, not a future migration assumption.

5. **Test in two passes**
   - First run route and middleware-focused suites, boot guards, and OpenAPI
     checks.
   - Then run the full suite, coverage, smoke tests, and verification scripts.
   - Compare the route inventory with the pre-upgrade snapshot and require zero
     unexpected route or method changes.

## Migration sequence

| Phase | Change | Exit condition |
|---|---|---|
| 0. Baseline | Record route inventory and baseline test results on Express 4 | Route snapshot and CI baseline are available |
| 1. Tooling | Remove Express 4-specific route stack assumptions | Route inventory and auth-policy tests pass on Express 4 |
| 2. Async compatibility | Add direct Express 5 promise rejection tests while retaining the shim | Rejected async handlers reach the existing error handler in tests |
| 3. Upgrade | Change runtime and type dependencies together | App boots, routes match baseline, focused suites pass |
| 4. Cleanup | Remove `asyncHandler` wrappers and update migration docs | No production imports of `asyncHandler`; full verification passes |

Each phase is a separate commit or PR where practical. Phase 1 and the Express
5 upgrade should be reviewed separately if the resulting diff is large.

## Required verification

Run the smallest focused checks during the upgrade, then the aggregate checks:

```text
node scripts/collect-routes.js
npx jest tests/bootstrap/route-table.test.js tests/bootstrap/route-security.test.js tests/security/route-auth-policy.test.js
npm run test:smoke
npm run openapi:check
npm run boot-guard
npm test
npm run check-coverage
npm run verify
npm run lint
```

For this documentation plan, the repository baseline is considered complete
only after the applicable plan checks are run. The follow-up Express 5 PR must
report all command results and CI status instead of claiming success from a
planning diff.

## Rollback

- Dependency rollback: restore `express` and `@types/express` together in
  `package.json` and `package-lock.json`, reinstall, and rerun the boot and
  route suites.
- Route compatibility rollback: restore the Express 4 route collector and auth
  stack interpretation only when the matching runtime is also restored.
- Async cleanup rollback: reintroduce `asyncHandler` at affected route modules
  if native promise forwarding exposes an unhandled or differently formatted
  error.

Do not remove the type mismatch or runtime mismatch independently. Type and
runtime Express majors must stay aligned.

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Unnamed or incompatible route syntax | Routes fail to register or change URL matching | Baseline inventory, path syntax audit, route snapshot diff |
| Express 5 router internals differ | Security and OpenAPI tooling reports false results | Replace internal regexp parsing with public metadata or repository route tables |
| Async errors bypass the JSON error envelope | Clients receive wrong or missing error responses | Focused rejection tests plus the existing error-handler suite |
| Middleware or package compatibility drift | Partial boot or request failures | Upgrade Express and types together; full smoke and integration suites |
| Route behavior changes without route-table additions | Silent API regressions | Snapshot mounted routes and compare before/after |

## Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Big-bang dependency and async cleanup PR | Too difficult to isolate route syntax, runtime, and tooling regressions |
| Keep Express 4 and pin `@types/express` to v4 indefinitely | Unblocks mismatched types but defers security, maintenance, and native async improvements |
| Remove `asyncHandler` before the runtime upgrade | Express 4 would retain only explicit wrapper-based rejection handling, increasing regression risk |
| Use Express internals as a permanent route source | Internals differ across majors and are not a stable API |

## Consequences

**Positive:**
- The runtime and type definitions use the same Express major.
- Route tooling becomes less coupled to Express 4 internals.
- Async error forwarding is test-covered and application wrapper code becomes
  removable.
- The migration can be rolled back or split at clear boundaries.

**Negative / trade-offs:**
- The migration requires at least one tooling/test PR before the runtime
  upgrade.
- Express 5 route syntax and router metadata need explicit verification.
- The custom async wrapper may remain temporarily even after the runtime
  upgrade until cleanup is complete.

**Follow-on tasks:**
- [ ] Audit route syntax and save the pre-upgrade mounted-route inventory.
- [ ] Remove Express 4-specific assumptions from route collection and auth tests.
- [ ] Add rejected-promise coverage for async route handlers and middleware.
- [ ] Upgrade `express` and `@types/express` together.
- [ ] Remove `asyncHandler` wrappers incrementally and update migration docs.

---

*This ADR plans the migration; it does not change the running Express major.*
