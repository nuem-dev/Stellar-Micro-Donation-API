# Architecture Overview

This document is the current map of the system. It is derived from
`src/bootstrap/middleware.js` (the request pipeline) and
`src/bootstrap/routes.js` (route registration). If you change either file,
update the diagrams below in the same pull request.

The system has four planes:

| Plane | Entry point | Purpose |
| --- | --- | --- |
| Public REST API | `/api/v1/*` | Donations, stats, receipts, webhooks |
| Admin plane | `/api/v1/admin/*` | Operator actions, RBAC-protected |
| GraphQL | `/api/v1/graphql` | Read-oriented query surface |
| Realtime | WebSocket + SSE | Live donation/status streams |

## High-Level System Architecture

```mermaid
flowchart TD
    Client["Clients: REST, GraphQL, WebSocket, SSE"] --> Edge["Express app (src/app.js)"]
    Edge --> MW["Middleware pipeline (src/bootstrap/middleware.js)"]
    MW --> Routes["Route registration (src/bootstrap/routes.js)"]
    Routes --> Public["Public REST /api/v1"]
    Routes --> Admin["Admin plane /api/v1/admin"]
    Routes --> GQL["GraphQL /api/v1/graphql"]
    Routes --> RT["WebSocket + SSE"]
    Routes --> Legacy["Legacy unversioned routes -> 308 redirect"]

    Public --> Services["Service layer"]
    Admin --> Services
    GQL --> Services
    Services --> Models["Model / repository layer"]
    Models --> SQLite[("SQLite")]
    Models --> Redis[("Redis: cache, quotas, dedupe, pub/sub")]
    Services --> Stellar["Stellar / Soroban RPC"]
    Services --> Webhooks["Webhook dispatcher"]
    Jobs["Background jobs + leader election"] --> Services
    Jobs --> Stellar
    Jobs --> Redis
```

## Middleware Order

Middleware is registered in `src/bootstrap/middleware.js` in the order below.
Order matters: each layer assumes the layers above it have already run.

```mermaid
flowchart TD
    A["1. Security headers / CORS / CSP"] --> B["2. Payload limits (body size, JSON depth)"]
    B --> C["3. Request ID + correlation context"]
    C --> D["4. Structured request logging"]
    D --> E["5. Abuse & replay detection"]
    E --> F["6. Auth: API key / JWT"]
    F --> G["7. RBAC (admin plane only)"]
    G --> H["8. Request signing verification"]
    H --> I["9. Quota / rate limiting"]
    I --> J["10. Metrics (latency, status, route)"]
    J --> K["11. Compression"]
    K --> L["12. Deduplication (idempotency keys)"]
    L --> M["13. Field filtering (response projection)"]
    M --> N["14. Timeouts"]
    N --> O["15. Payload validation"]
    O --> P["16. Schema versioning / negotiation"]
    P --> Q["Route handler"]
    Q --> R["Error handler (terminal)"]
```

| # | Layer | Responsibility |
| --- | --- | --- |
| 1 | Security headers / CORS / CSP | Sets `helmet`-style headers, CORS allowlist, CSP for browser-facing responses. |
| 2 | Payload limits | Caps request body size and JSON nesting depth; rejects oversized bodies with `413`. |
| 3 | Request ID | Assigns/propagates `X-Request-Id`; attaches correlation context used by logs, metrics and webhooks. |
| 4 | Logging | Structured access log with method, route, status, latency, request ID. |
| 5 | Abuse & replay detection | Detects repeated identical requests, suspicious bursts and replayed signed requests. |
| 6 | Auth | Resolves API key or JWT into `req.user` / `req.apiKey`. |
| 7 | RBAC | Enforces role/permission checks; applied to the admin plane. |
| 8 | Request signing | Verifies HMAC signatures on privileged or webhook-originated requests. |
| 9 | Quota | Per-key and per-IP rate limits backed by Redis. |
| 10 | Metrics | Records counters/histograms keyed by route and status. |
| 11 | Compression | Negotiates gzip/br for responses above a size threshold. |
| 12 | Deduplication | Honours `Idempotency-Key` to make donation creation safe to retry. |
| 13 | Field filtering | Projects response fields according to caller scope (e.g. hides PII). |
| 14 | Timeouts | Aborts long-running handlers and returns `504`. |
| 15 | Payload validation | Schema validation of params, query and body; returns `400` with field errors. |
| 16 | Schema versioning | Negotiates API/schema version and applies compatibility shims. |

## Route Table

Routes are registered in `src/bootstrap/routes.js`.

### Versioned API (`/api/v1`)

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/v1/donations` | Create donation; idempotent via `Idempotency-Key`. |
| `GET` | `/api/v1/donations` | List donations with pagination/filters. |
| `GET` | `/api/v1/donations/:id` | Fetch a single donation. |
| `GET` | `/api/v1/donations/:id/receipt` | Receipt for a confirmed donation. |
| `GET` | `/api/v1/stats/daily` | Daily aggregation. |
| `GET` | `/api/v1/stats/weekly` | Weekly aggregation. |
| `GET` | `/api/v1/stats/summary` | Summary aggregation. |
| `GET` | `/api/v1/stats/donors` | Donor aggregation. |
| `GET` | `/api/v1/stats/recipients` | Recipient aggregation. |
| `GET` | `/api/v1/health` | Liveness/readiness. |
| `POST` | `/api/v1/webhooks` | Register a webhook endpoint. |
| `GET` | `/api/v1/webhooks` | List registered webhooks. |
| `DELETE` | `/api/v1/webhooks/:id` | Remove a webhook. |

### Admin plane (`/api/v1/admin`)

Mounted behind auth + RBAC + request signing. Used for operator actions such as
reconciliation triggers, fee-bump controls, quota overrides and job status.

### GraphQL

`/api/v1/graphql` exposes a read-oriented query surface over the same service
layer. It shares auth, quota and field-filtering middleware with REST.

### Realtime

| Transport | Path | Purpose |
| --- | --- | --- |
| WebSocket | `/api/v1/ws` | Bidirectional subscription to donation and job events. |
| SSE | `/api/v1/events` | Server-sent stream of donation status updates. |

Both transports are fed by the Redis pub/sub bus, so events emitted by any
worker reach every connected client.

### Legacy unversioned routes

Unversioned paths (e.g. `/donations`, `/stats/daily`) are kept for backwards
compatibility. They are not served directly: a redirect middleware issues a
`308 Permanent Redirect` to the equivalent `/api/v1/...` path, preserving
method, query string and body. Clients should migrate to the versioned paths.

## Donation Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant MW as Middleware pipeline
    participant R as Donation route
    participant S as Donation service
    participant DB as SQLite
    participant ST as Stellar / Soroban
    participant W as Webhook dispatcher
    participant P as Redis pub/sub
    participant RC as Receipt generator

    C->>MW: POST /api/v1/donations
    MW->>MW: security, limits, request ID, logging
    MW->>MW: abuse/replay, auth, signing, quota
    MW->>MW: dedupe (Idempotency-Key), validation, schema version
    MW->>R: validated request
    R->>S: createDonation(payload)
    S->>DB: insert donation (status=pending)
    S->>ST: build + submit transaction (Soroban contract call)
    ST-->>S: transaction hash
    S->>DB: update donation (status=submitted, txHash)
    S->>P: publish donation.submitted
    P-->>C: SSE / WebSocket update
    ST-->>S: on-chain confirmation (poll / stream)
    S->>DB: update donation (status=confirmed, ledger, fee)
    S->>RC: generate receipt
    RC->>DB: persist receipt
    S->>W: dispatch donation.confirmed webhook
    W->>C: signed webhook delivery (retries on failure)
    S->>P: publish donation.confirmed
    P-->>C: SSE / WebSocket update
    R-->>C: 201 Created (donation + receipt reference)
```

Failure paths: validation errors return `400` before any chain interaction;
submission failures mark the donation `failed` and emit a
`donation.failed` event; confirmation timeouts are picked up by the
reconciliation job.

## Background Jobs and Leader Election

Background work runs in worker processes. Only the elected leader executes
singleton jobs; all workers may run idempotent, shardable work.

```mermaid
flowchart TD
    subgraph Election["Leader election (Redis lease)"]
        L1["Acquire lease key with TTL"] --> L2{"Lease acquired?"}
        L2 -- yes --> L3["This worker is leader"]
        L2 -- no --> L4["Standby: renew/watch lease"]
        L3 --> L5["Renew lease heartbeat"]
        L5 --> L6{"Lease lost?"}
        L6 -- yes --> L4
        L6 -- no --> L5
    end

    L3 --> J1["Recurring donation scheduler"]
    L3 --> J2["Reconciliation job"]
    L3 --> J3["Fee-bump job"]
    L3 --> J4["Balance monitor"]

    J1 -->|"due schedules"| SVC["Donation service"]
    J2 -->|"pending/submitted donations"| ST["Stellar / Soroban RPC"]
    J3 -->|"stuck transactions"| ST
    J4 -->|"account balances"| ST
    SVC --> DB[("SQLite")]
    J2 --> DB
    J3 --> DB
    J4 --> DB
    J1 --> PUB["Redis pub/sub"]
    J2 --> PUB
    J3 --> PUB
    J4 --> PUB
```

| Job | Trigger | Responsibility |
| --- | --- | --- |
| Recurring donation scheduler | Interval (leader only) | Materialises due recurring donations and submits them. |
| Reconciliation | Interval (leader only) | Re-checks submitted donations against chain state; finalises or fails them. |
| Fee-bump | Interval (leader only) | Wraps stuck transactions in fee-bump transactions. |
| Balance monitor | Interval (leader only) | Tracks hot-wallet balances and raises alerts. |
| Leader election | Continuous | Redis lease with TTL + heartbeat; guarantees a single active leader. |

## Data Stores

```mermaid
flowchart LR
    API["API / workers"] --> SQLite[("SQLite: donations, users, receipts, webhooks, schedules")]
    API --> Redis[("Redis")]
    Redis --> Cache["Cache: stats, lookups"]
    Redis --> Quota["Quota / rate-limit counters"]
    Redis --> Dedupe["Idempotency / dedupe keys"]
    Redis --> Lease["Leader election lease"]
    Redis --> PubSub["Pub/sub: donation + job events"]
    PubSub --> WS["WebSocket gateway"]
    PubSub --> SSE["SSE gateway"]
    PubSub --> Workers["Background workers"]
```

- **SQLite** is the system of record for donations, users, receipts, webhook
  registrations and recurring schedules.
- **Redis** provides caching, quota counters, idempotency/dedupe keys, the
  leader-election lease and the pub/sub bus that fans events out to WebSocket,
  SSE and worker consumers.

## Data Flow

### Creating a Donation
```
POST /api/v1/donations
    │
    ▼
Middleware pipeline (see Middleware Order)
    │
    ▼
donation route handler
    │
    ├─ Validate input
    ├─ Check required fields
    │
    ▼
Donation service
    │
    ├─ Persist donation (pending)
    ├─ Submit Stellar/Soroban transaction
    ├─ Await confirmation
    ├─ Generate receipt
    ├─ Dispatch webhook
    │
    ▼
Return 201 Created
```

### Getting Daily Stats
```
GET /api/v1/stats/daily?startDate=...&endDate=...
    │
    ▼
stats route handler
    │
    ├─ Validate query parameters
    ├─ Parse dates
    ├─ Validate date range
    │
    ▼
StatsService.getDailyStats()
    │
    ├─ Load transactions (cache, then SQLite)
    ├─ Filter by date range
    ├─ Group by calendar day
    ├─ Calculate totals
    │
    ▼
Return aggregated data
    │
    ▼
Return 200 OK with JSON response
```

## Request/Response Flow

### Daily Stats Request
```
Request:
GET /stats/daily?startDate=2024-02-12&endDate=2024-02-22

Processing:
1. Parse query parameters
2. Validate dates
3. Load transactions from JSON
4. Filter transactions in date range
5. Group by day (YYYY-MM-DD)
6. Calculate daily totals
7. Sort chronologically

Response:
{
  "success": true,
  "data": [
    {
      "date": "2024-02-12",
      "totalVolume": 125,
      "transactionCount": 2,
      "transactions": [...]
    },
    ...
  ],
  "metadata": {
    "dateRange": {...},
    "totalDays": 11,
    "aggregationType": "daily"
  }
}
```

### Weekly Stats Request
```
Request:
GET /stats/weekly?startDate=2024-02-12&endDate=2024-02-22

Processing:
1. Parse query parameters
2. Validate dates
3. Load transactions from JSON
4. Filter transactions in date range
5. Group by ISO 8601 week
6. Calculate weekly totals
7. Sort by year and week

Response:
{
  "success": true,
  "data": [
    {
      "week": 7,
      "year": 2024,
      "weekStart": "2024-02-12",
      "weekEnd": "2024-02-18",
      "totalVolume": 550,
      "transactionCount": 7,
      "transactions": [...]
    },
    ...
  ],
  "metadata": {...}
}
```

## Configuration Flow

```mermaid
flowchart TD
    ENV[".env / environment variables"] --> CFG["Config module"]
    CFG --> APP["app.js (PORT, middleware toggles)"]
    CFG --> DB["SQLite (DB_PATH)"]
    CFG --> REDIS["Redis (REDIS_URL)"]
    CFG --> STELLAR["Stellar / Soroban (network, secret, RPC URL)"]
    CFG --> JOBS["Background jobs (intervals, lease TTL)"]
    CFG --> SEC["Auth / signing / quota secrets"]
```

## Error Handling Flow

```
Request
    │
    ▼
Route Handler
    │
    ├─ Validate input
    │   ├─ Missing params? → 400 Bad Request
    │   ├─ Invalid format? → 400 Bad Request
    │   └─ Invalid range? → 400 Bad Request
    │
    ├─ Call Service
    │   ├─ Service error? → 500 Internal Error
    │   └─ Success? → Continue
    │
    ▼
Return Response
    ├─ Success: 200/201 with data
    └─ Error: 400/404/500 with message
```

## Aggregation Algorithm

### Daily Aggregation
```
Input: transactions[], startDate, endDate

1. Filter transactions by date range
2. Create Map<dateKey, dailyStats>
3. For each transaction:
   - Extract date (YYYY-MM-DD)
   - Add to corresponding day bucket
   - Accumulate volume
   - Increment count
4. Convert Map to Array
5. Sort by date
6. Return results
```

### Weekly Aggregation
```
Input: transactions[], startDate, endDate

1. Filter transactions by date range
2. Create Map<weekKey, weeklyStats>
3. For each transaction:
   - Calculate ISO 8601 week number
   - Add to corresponding week bucket
   - Accumulate volume
   - Increment count
4. Convert Map to Array
5. Sort by year, then week
6. Return results
```

## Performance Characteristics

### Time Complexity
- Daily Stats: O(n) where n = transactions in range
- Weekly Stats: O(n) where n = transactions in range
- Summary Stats: O(n) where n = transactions in range
- Donor Stats: O(n) where n = transactions in range
- Recipient Stats: O(n) where n = transactions in range

### Space Complexity
- O(n) for storing results
- O(d) for daily aggregation where d = days in range
- O(w) for weekly aggregation where w = weeks in range

### Scalability
- Current: Suitable for up to 100k transactions
- Bottleneck: File I/O and in-memory aggregation
- Solution: Implement database indexing for larger datasets

## Extension Points

### Adding New Aggregation Types
```javascript
// In StatsService.js
static getMonthlyStats(startDate, endDate) {
  // Similar pattern to daily/weekly
  // Group by month (YYYY-MM)
  // Return monthly aggregation
}
```

### Adding New Endpoints
```javascript
// In stats.js
router.get('/monthly', (req, res) => {
  // Similar pattern to existing endpoints
  // Call StatsService.getMonthlyStats()
  // Return response
});
```

### Switching to Database
```javascript
// Replace Transaction.js with database queries
// Update StatsService to use database
// No changes needed to routes
```

## Security Considerations

### Current Implementation
- Security headers, CORS allowlist and CSP (middleware layer 1)
- Payload size and JSON depth limits (layer 2)
- Request IDs and structured logging (layers 3–4)
- Abuse and replay detection (layer 5)
- API key / JWT authentication (layer 6) and RBAC on the admin plane (layer 7)
- Request signing for privileged and webhook-originated requests (layer 8)
- Per-key and per-IP quotas backed by Redis (layer 9)
- Idempotency-key deduplication for donation creation (layer 12)
- Response field filtering to hide PII (layer 13)
- Handler timeouts (layer 14)
- Payload validation and schema version negotiation (layers 15–16)
- Error messages don't expose internals

### Future Enhancements
- Expand RBAC coverage beyond the admin plane
- Automated secret rotation for signing keys
- Per-tenant quota tiers

## Monitoring & Logging

### Current Implementation
- Structured request logging with request IDs (middleware layer 4)
- Metrics middleware recording latency, status and route (layer 10)
- Error logging in the terminal error handler
- Health endpoint at `/api/v1/health`
- Job and leader-election events published on Redis pub/sub

### Future Enhancements
- Distributed tracing across API, workers and Stellar calls
- Error tracking (Sentry)
- Alerting on balance-monitor and reconciliation failures
- Database query logging
