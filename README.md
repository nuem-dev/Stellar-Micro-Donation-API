# Stellar Micro-Donation API

[![CI](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/workflows/CI/badge.svg)](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/actions/workflows/ci.yml)
[![Security Scan](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/workflows/Security%20Scan/badge.svg)](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/actions/workflows/security-scan.yml)
[![Container Security](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/workflows/Container%20Image%20Vulnerability%20Scan/badge.svg)](https://github.com/Manuel1234477/Stellar-Micro-Donation-API/actions/workflows/container-scan.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A Node.js/Express backend for micro-donations on the Stellar network. It handles one-time and recurring donations, wallet management, donation analytics, Soroban smart contracts, and an admin plane. It exposes a versioned REST API, GraphQL, WebSockets, and Server-Sent Events (SSE).

- [Quick start](#quick-start)
- [Architecture](#architecture)
- [API surface](#api-surface)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)

## Quick start

Requires Node.js 24+ and npm 10+. With `MOCK_STELLAR=true` the API runs without a Stellar account or network access. This takes about five minutes on a clean checkout.

```bash
npm install
npm run generate-key          # prints a 64-hex ENCRYPTION_KEY
cp .env.example .env
```

Edit `.env` and set:

| Variable | Value |
|----------|-------|
| `MOCK_STELLAR` | `true` |
| `API_KEYS` | any local key, for example `dev_key_change_me` |
| `ENCRYPTION_KEY` | the value printed by `npm run generate-key` |

Then initialise the database, apply migrations, and start the server:

```bash
npm run init-db
npm run migrate
npm start
```

Use `npm run dev` instead of `npm start` for auto-reload. Verify the server is up:

```bash
curl http://localhost:3000/api/v1/health
```

Create a donation (replace `dev_key_change_me` with your `API_KEYS` value):

```bash
curl -X POST http://localhost:3000/api/v1/donations \
  -H "Content-Type: application/json" \
  -H "X-API-Key: dev_key_change_me" \
  -d '{
    "senderPublicKey": "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
    "recipientPublicKey": "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    "amount": "10.00"
  }'
```

The step-by-step guide, including troubleshooting, is in [docs/quickstart.md](docs/quickstart.md).

## Architecture

```
                 ┌──────────────────────────────────────────────┐
  Clients ──────▶│  Express app (src/)                          │
  (REST, GraphQL,│  ├─ routes/      REST v1 + v2, GraphQL, SSE   │
   WebSocket,    │  ├─ services/    donations, wallets, streams │
   SSE)          │  ├─ middleware/  auth, rate limit, errors    │
                 │  ├─ migrations/  SQLite schema               │
                 │  └─ admin/       admin plane                 │
                 └───────┬───────────────────────┬──────────────┘
                         │                       │
                 ┌───────▼───────┐       ┌───────▼──────────────┐
                 │ SQLite        │       │ Stellar / Soroban    │
                 │ (single file) │       │ Horizon + contracts  │
                 └───────────────┘       └──────────────────────┘
```

- **REST API**: versioned under `/api/v1` and `/api/v2`.
- **GraphQL**: schema-backed query endpoint for integrators.
- **WebSockets and SSE**: real-time donation and schedule updates.
- **Soroban contracts**: on-chain donation logic.
- **Admin plane**: operational endpoints behind elevated permissions.

Components and data flow are described in [docs/architecture/architecture.md](docs/architecture/architecture.md).

## API surface

Authenticate requests with the `X-API-Key` header. Use `npm run keys:create` to create database-backed keys and `npm run keys:list` to list them. Roles and permissions are covered in [docs/authentication.md](docs/authentication.md) and [docs/permissions.md](docs/permissions.md).

| Area | Endpoints |
|------|-----------|
| Donations | `POST /api/v1/donations`, `GET /api/v1/donations`, `GET /api/v1/donations/recent`, `GET /api/v1/donations/:id`, `POST /api/v1/donations/verify` |
| Wallets | `POST /api/v1/wallets`, `GET /api/v1/wallets`, `GET /api/v1/wallets/:id`, `GET /api/v1/wallets/:publicKey/transactions` |
| Recurring donations | `POST /api/v1/stream/create`, `GET /api/v1/stream/schedules`, `GET /api/v1/stream/schedules/:id`, `DELETE /api/v1/stream/schedules/:id` |
| Statistics | `GET /api/v1/stats/daily`, `GET /api/v1/stats/weekly`, `GET /api/v1/stats/summary`, `GET /api/v1/stats/donors`, `GET /api/v1/stats/recipients` |
| Transactions | `GET /api/v1/transactions`, `POST /api/v1/transactions/sync` |
| Health | `GET /api/v1/health` |

The v2 routes, GraphQL schema, WebSocket/SSE channels, and admin endpoints are documented in the references below.

- Endpoint reference: [docs/api-reference.md](docs/api-reference.md)
- Machine-readable OpenAPI spec: [docs/openapi.json](docs/openapi.json)
- Copy-paste examples: [docs/api-examples.md](docs/api-examples.md) and [examples/API_CURL_EXAMPLES.md](examples/API_CURL_EXAMPLES.md)
- Postman collection: [examples/Stellar-Micro-Donation-API.postman_collection.json](examples/Stellar-Micro-Donation-API.postman_collection.json)

## Configuration

Settings are read from `.env` in the project root. The full reference, with defaults and validation rules, is in [docs/configuration.md](docs/configuration.md).

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | No (`3000`) | HTTP port, 1–65535 |
| `API_KEYS` | Yes, unless you use database-backed keys | Comma-separated legacy keys. Rejected after `LEGACY_API_KEYS_DISABLED_AFTER` (default `2026-12-31`); see [docs/migration-legacy-api-keys.md](docs/migration-legacy-api-keys.md) |
| `ENCRYPTION_KEY` | Yes in production | 64 hex characters. Generate with `npm run generate-key`. Changing it makes previously encrypted data unreadable |
| `STELLAR_NETWORK` | No (`testnet`) | `testnet`, `mainnet`, or `futurenet` |
| `MOCK_STELLAR` | No (`false`) | `true` disables all outbound Stellar calls. Use it for local development and CI |
| `HORIZON_URL` | No | Overrides the Horizon endpoint for the selected network |
| `DB_PATH` | No (`./data/stellar_donations.db`) | Location of the SQLite database file |

Check your configuration before starting:

```bash
npm run validate-env
```

## Deployment

SQLite is a single-writer store. Run one API replica per database file. Do not share the database file across instances or place it on NFS or another network filesystem.

- Deployment topology: [docs/deployment.md](docs/deployment.md)
- Production checklist: [docs/production-deployment.md](docs/production-deployment.md)
- Development container: open this repository in GitHub Codespaces or VS Code with the Dev Containers extension to get the Node 24 environment. The container runs `npm ci` and forwards port 3000.

## Development

Run `npm run` to list every script. The commands contributors use most often are:

| Command | Purpose |
|---------|---------|
| `npm test` | Run the Jest test suite |
| `npm run test:coverage` | Run tests with coverage; `npm run check-coverage` enforces the thresholds |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run TypeScript type checking |
| `npm run migrate` | Apply pending database migrations |
| `npm run openapi:check` | Verify the committed OpenAPI spec matches the route annotations |
| `npm run examples:validate` | Validate the example requests in `examples/` |
| `npm run check:docs` | Verify README and docs links, script references, and API paths |

Project layout:

```
src/        Application code: routes, services, middleware, migrations, utils
tests/      Jest test suites
scripts/    Maintenance, validation, and generation scripts
docs/       Reference documentation (start at docs/README.md)
examples/   Curl examples and the Postman collection
monitoring/ Prometheus alert rules and Grafana dashboards
```

For coverage and test conventions, see [docs/coverage-guide.md](docs/coverage-guide.md). For CI, see [docs/ci-pipeline.md](docs/ci-pipeline.md). For load tests, run `npm run test:load` and see [docs/load-testing.md](docs/load-testing.md).

## Documentation

The full documentation index is at [docs/README.md](docs/README.md). Frequently used guides:

- [Quickstart](docs/quickstart.md): first run, end to end
- [Configuration](docs/configuration.md): every environment variable
- [Architecture](docs/architecture/architecture.md): components and data flow, including Mermaid diagrams for middleware order, the donation lifecycle (request to on-chain confirmation, webhook and receipt), and background jobs with leader election
- [Deployment](docs/deployment.md) and [Production deployment](docs/production-deployment.md)
- [Troubleshooting](docs/developer-troubleshooting-guide.md) and [quick reference](docs/troubleshooting-quick-reference.md)
- [API key rotation](docs/api-key-rotation.md)
- [Database schema](docs/database-schema.md)
- [Stellar concepts](docs/stellar-concepts.md) for contributors new to Stellar

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. All CI checks must pass before merge.

## Security

Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md); do not open public issues for them.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
