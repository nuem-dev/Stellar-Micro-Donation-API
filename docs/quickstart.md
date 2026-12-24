# Quickstart Guide

Get the Stellar Micro-Donation API running locally in under 10 minutes.

> This is the single canonical getting-started guide. If you arrived here from `docs/guides/quick-start.md`, that file is now a pointer to this document.

## Prerequisites

- **Node.js v24 or higher** (`node --version` must print `v24.x.x` or later)
- **npm v10 or higher**
- **Git**
- **SQLite3** (usually pre-installed on macOS and most Linux distributions)

> **Verify your Node version:**
> ```bash
> node --version   # must be ≥ v24.0.0
> npm --version    # must be ≥ v10.0.0
> ```

---

## 1. Clone & Install

```bash
git clone https://github.com/Manuel1234477/Stellar-Micro-Donation-API.git
cd Stellar-Micro-Donation-API
npm install
```

---

## 2. Generate an Encryption Key

The API requires a 64-character hex encryption key for memo encryption and sensitive data at rest.

```bash
npm run generate-key
```

Copy the printed value — you will need it in the next step.

---

## 3. Configure Environment

```bash
cp .env.example .env
```

Open `.env` and set at minimum:

```env
PORT=3000
STELLAR_NETWORK=testnet
MOCK_STELLAR=true
API_KEYS=dev_key_123
ENCRYPTION_KEY=<paste the 64-char hex value from step 2 here>
```

`MOCK_STELLAR=true` skips all real blockchain calls — no Stellar account or funded wallet is needed for local development.

---

## 4. Initialize & Migrate the Database

**Initialize** (creates the database file and base tables):

```bash
npm run init-db
```

**Run migrations** (applies all incremental schema changes):

```bash
npm run migrate
```

Both commands are idempotent — safe to re-run.

### Optional: Seed Demo Data

To populate a fresh database with realistic demo data (wallets, donations across currencies and dates, campaigns with milestones, recurring schedules, and API keys with different roles), run:

```bash
npm run seed
```

Seeding requires `MOCK_STELLAR=true` in your `.env` — it will refuse to run against a real Stellar network. It is intended for **local development only** and should never be run against production data.

The volume of generated data is configurable for performance testing:

```bash
npm run seed -- --donations 100000
```

Other supported flags include `--wallets`, `--campaigns`, `--schedules`, and `--api-keys` (run `npm run seed -- --help` for the full list).

---

## 5. Start the Server

```bash
npm start
```

The API is now available at `http://localhost:3000`. All endpoints are served under `/api/v1`.

Expected output:
```
Server running on port 3000
Mock Stellar mode: enabled
```

> For development with auto-reload on file changes, use `npm run dev` instead.

---

## 6. Verify It Works

```bash
curl http://localhost:3000/api/v1/health
```

Expected response:

```json
{ "status": "ok" }
```

---

## 7. Make Your First Donation

```bash
curl -s -X POST http://localhost:3000/api/v1/donations \
  -H "Content-Type: application/json" \
  -H "X-API-Key: dev_key_123" \
  -d '{
    "senderPublicKey": "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
    "recipientPublicKey": "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    "amount": "10.00"
  }' | jq .
```

A successful response returns HTTP 201 with the created donation object:

```json
{
  "id": 1,
  "senderPublicKey": "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
  "recipientPublicKey": "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
  "amount": 10,
  "status": "completed",
  ...
}
```

> **Note:** Every endpoint is versioned. Use `/api/v1/donations`, `/api/v1/wallets`, `/api/v1/health`, and so on. Unversioned paths are no longer served.

---

## 8. Run the Test Suite

```bash
npm test
```

All tests use an isolated in-memory SQLite database — no cleanup needed between runs.

---

## Sample Data

The repository ships with a small seed dataset for local exploration. After running `npm run init-db && npm run migrate`, you can load it with:

```bash
npm run seed
```

The seed creates a handful of demo wallets and donations (including a mix of `pending` and `completed` statuses) so you can exercise list, filter, and detail endpoints without crafting requests by hand. Seeded records use the same testnet-style public keys shown in the examples above and are safe to delete at any time — re-running `npm run seed` recreates them.

---

## Rate Limiting

The API applies rate limiting to all `/api/v1` routes. In local development the defaults are generous, but you should be aware of them when scripting against the server:

- Limits are applied per API key (falling back to client IP when no key is supplied).
- Exceeding a limit returns HTTP `429 Too Many Requests` with a `Retry-After` header.
- Rate-limit headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`) are included on responses.
- Limits can be tuned via environment variables in `.env` (see `.env.example` for the current names and defaults).

If you hit `429` while running a script, add a short delay between requests or raise the limit in your local `.env`.

---

## Next Steps

- [API Reference](./api-reference.md) — all endpoints with request/response examples
- [API Examples](./api-examples.md) — copy-paste curl commands for every flow
- [Authentication Guide](./authentication.md) — API key setup and RBAC
- [Architecture Overview](./architecture/architecture.md) — how the system fits together
- [SEP Compliance](./sep-compliance.md) — SEP-10 web auth and federation
- [Database Schema](./database-schema.md) — ER diagram and per-table column reference
- [Stellar Concepts](./stellar-concepts.md) — blockchain background for new contributors
- [Deployment Guide](./deployment.md) — Docker, bare metal, and cloud
- [Migration Guide](./migration-guide.md) — upgrading an existing database or deployment

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `node: version must be ≥ 24` | Install Node.js 24+ from https://nodejs.org |
| Port in use | Set `PORT=3001` in `.env` |
| `API_KEYS` missing error | Add `API_KEYS=dev_key_123` to `.env` |
| `ENCRYPTION_KEY is required` | Run `npm run generate-key` and add the value to `.env` |
| `SQLITE_ERROR: no such table` | Run `npm run init-db && npm run migrate` |
| Stellar network errors | Set `MOCK_STELLAR=true` in `.env` |
| Dependency issues | `rm -rf node_modules && npm install` |
| `npm start` exits immediately | Run `npm run validate-env` to see which variables are missing |
| `404` on an unversioned path | Prefix the path with `/api/v1` (e.g. `/api/v1/health`) |
| `429 Too Many Requests` | Slow down requests or raise the rate limit in `.env` |
| Seed data missing | Run `npm run seed` after migrating |

For a comprehensive troubleshooting guide, see [docs/developer-troubleshooting-guide.md](./developer-troubleshooting-guide.md).