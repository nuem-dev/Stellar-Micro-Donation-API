# API Flow Diagrams

> These diagrams describe the current request pipeline and background processing.
> For the full architecture overview (middleware order, data stores, leader election)
> see [`docs/architecture/`](./architecture/README.md).

## One-Time Donation Flow

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant MW as Middleware Pipeline
    participant API as Express API
    participant Service as Donation Service
    participant Soroban as Soroban / Stellar Service
    participant Horizon as Horizon API
    participant Stellar as Stellar Network
    participant DB as Database
    participant Hook as Webhook Dispatcher
    participant Receipt as Receipt Generator

    Client->>MW: POST /donations
    MW->>MW: requestId, logging, security headers, CORS
    MW->>MW: JSON body parser + validation
    MW->>MW: rate limiting + idempotency key check
    MW->>MW: authentication / API key
    MW->>API: Forward validated request
    API->>Service: createDonation(payload)
    Service->>DB: Insert donation (status = pending)
    DB-->>Service: donationId
    Service->>Soroban: Build + sign transaction
    Soroban->>Horizon: Submit transaction
    Horizon->>Stellar: Process on-chain
    Stellar-->>Horizon: Transaction confirmed
    Horizon-->>Soroban: Transaction result (hash, ledger)
    Soroban-->>Service: Confirmation
    Service->>DB: Update donation (status = confirmed, txHash)
    DB-->>Service: Success
    Service->>Receipt: generateReceipt(donationId)
    Receipt->>DB: Persist receipt record
    Receipt-->>Service: Receipt URL / payload
    Service->>Hook: enqueue donation.confirmed event
    Hook->>Client: POST webhook (signed, retried on failure)
    Service-->>API: Donation details + receipt
    API-->>Client: 201 Created (transaction ID, receipt)
```

## Recurring Donation Creation Flow

```mermaid
sequenceDiagram
    participant Client
    participant API as Express API
    participant DB as SQLite Database
    participant Scheduler as Recurring Scheduler

    Client->>API: POST /stream/create
    API->>API: Validate request
    API->>DB: Check donor exists
    DB-->>API: Donor found
    API->>DB: Check recipient exists
    DB-->>API: Recipient found
    API->>API: Calculate next execution date
    API->>DB: Insert schedule
    DB-->>API: Schedule created (ID)
    API-->>Client: 201 Created (schedule details)
    
    Note over Scheduler: Runs every 60 seconds
    Scheduler->>DB: Query due schedules
    DB-->>Scheduler: List of due schedules
    Scheduler->>Scheduler: Execute each donation
    Scheduler->>DB: Record transaction
    Scheduler->>DB: Update schedule
```

## Wallet Transaction Query Flow

```mermaid
sequenceDiagram
    participant Client
    participant API as Express API
    participant DB as SQLite Database

    Client->>API: GET /wallets/:publicKey/transactions
    API->>DB: Query user by publicKey
    DB-->>API: User data
    
    alt User found
        API->>DB: Query transactions (sent + received)
        DB-->>API: Transaction list
        API->>API: Format response
        API-->>Client: 200 OK (transactions)
    else User not found
        API-->>Client: 200 OK (empty array)
    end
```

## Recurring Donation Execution Flow

```mermaid
flowchart TD
    Start([Scheduler Timer: Every 60s]) --> Query[Query DB for due schedules]
    Query --> Check{Any due<br/>schedules?}
    
    Check -->|No| Wait[Wait for next cycle]
    Wait --> Start
    
    Check -->|Yes| Loop[For each schedule]
    Loop --> Execute[Execute donation via<br/>Stellar Service]
    Execute --> Record[Record transaction in DB]
    Record --> CalcNext[Calculate next<br/>execution date]
    CalcNext --> Update[Update schedule:<br/>- lastExecutionDate<br/>- nextExecutionDate<br/>- executionCount++]
    Update --> More{More<br/>schedules?}
    
    More -->|Yes| Loop
    More -->|No| Wait
    
    style Start fill:#e1f5ff
    style Execute fill:#fff4e1
    style Record fill:#e8f5e9
    style Update fill:#f3e5f5
```

## Error Handling Flow

```mermaid
flowchart TD
    Request[API Request] --> Validate{Valid<br/>Input?}
    
    Validate -->|No| Error400[400 Bad Request]
    Validate -->|Yes| Auth{Authorized?}
    
    Auth -->|No| Error401[401 Unauthorized]
    Auth -->|Yes| Process[Process Request]
    
    Process --> DBOp{Database<br/>Operation}
    DBOp -->|Error| Error500[500 Internal Server Error]
    DBOp -->|Success| StellarOp{Stellar<br/>Operation?}
    
    StellarOp -->|No| Success[200/201 Success]
    StellarOp -->|Yes| Stellar{Stellar<br/>Success?}
    
    Stellar -->|Error| Error500
    Stellar -->|Success| Success
    
    Error400 --> LogError[Log Error]
    Error401 --> LogError
    Error500 --> LogError
    LogError --> Return[Return Error Response]
    
    Success --> LogSuccess[Log Success]
    LogSuccess --> ReturnSuccess[Return Success Response]
    
    style Error400 fill:#ffebee
    style Error401 fill:#ffebee
    style Error500 fill:#ffebee
    style Success fill:#e8f5e9
```

## System Startup Flow

```mermaid
flowchart TD
    Start([npm start]) --> Node[Run node src/app.js]
    Node --> Checks[Run startup checks once<br/>src/utils/startupChecks.js]
    Checks --> CheckOK{Checks pass?}
    CheckOK -->|No| Exit([Exit with error])
    CheckOK -->|Yes| LoadEnv[Load environment variables]
    LoadEnv --> InitExpress[Initialize Express app]
    InitExpress --> LoadMiddleware[Load middleware pipeline<br/>see docs/architecture]
    LoadMiddleware --> RegisterRoutes[Register routes:<br/>REST, GraphQL, WebSocket, SSE, admin]
    RegisterRoutes --> ConnectDB[Connect to data stores]
    ConnectDB --> StartServer[Start HTTP server]
    StartServer --> StartJobs[Start background jobs<br/>+ leader election]
    StartJobs --> Ready([API Ready])

    style Start fill:#e1f5ff
    style Ready fill:#e8f5e9
    style StartJobs fill:#fff9c4
    style Exit fill:#ffebee
```

> `npm start` and the Docker image both run `node src/app.js`; startup checks are
> executed exactly once inside the app. Use `npm run check` to run them on demand.

## Database Initialization Flow

```mermaid
flowchart TD
    Start([npm run init-db]) --> CheckDir{Data directory<br/>exists?}
    
    CheckDir -->|No| CreateDir[Create data/ directory]
    CreateDir --> CheckDB
    
    CheckDir -->|Yes| CheckDB{Database<br/>exists?}
    
    CheckDB -->|Yes| Skip[Skip - Already initialized]
    Skip --> End
    
    CheckDB -->|No| CreateDB[Create stellar_donations.db]
    CreateDB --> CreateUsers[Create users table]
    CreateUsers --> CreateTx[Create transactions table]
    CreateTx --> CreateRecurring[Create recurring_donations table]
    CreateRecurring --> InsertSample[Insert sample data]
    InsertSample --> Verify[Verify tables created]
    Verify --> Success([✓ Initialization Complete])
    
    style Start fill:#e1f5ff
    style Success fill:#e8f5e9
    style Skip fill:#fff9c4
```

## Request/Response Lifecycle

```mermaid
flowchart LR
    Client[Client Request] --> ReqId[Request ID / Logging]
    ReqId --> Security[Security Headers + CORS]
    Security --> Parser[JSON Parser]
    Parser --> RateLimit[Rate Limiting]
    RateLimit --> Auth[Authentication / API Key]
    Auth --> Router[Express Router]
    Router --> Route{Route<br/>Match?}

    Route -->|No| NotFound[404 Handler]
    Route -->|Yes| Handler[Route Handler]

    Handler --> Service[Service Layer]
    Service --> DB[(Database)]
    Service --> Stellar[Soroban / Stellar Network]

    DB --> Response[Build Response]
    Stellar --> Response

    Response --> ErrorCheck{Error?}
    ErrorCheck -->|Yes| ErrorHandler[Error Handler]
    ErrorCheck -->|No| Success[Success Response]

    ErrorHandler --> Client
    Success --> Client
    NotFound --> Client

    style Client fill:#e1f5ff
    style Success fill:#e8f5e9
    style ErrorHandler fill:#ffebee
    style NotFound fill:#ffebee
```

## Admin Plane Flow

```mermaid
sequenceDiagram
    participant Admin
    participant API as Express API
    participant Auth as Admin Auth Middleware
    participant AdminSvc as Admin Service
    participant DB as Database
    participant Audit as Audit Log

    Admin->>API: Request /admin/*
    API->>Auth: Verify admin credentials / role
    alt Unauthorized
        Auth-->>Admin: 401 / 403
    else Authorized
        Auth->>AdminSvc: Dispatch admin operation
        AdminSvc->>DB: Read / mutate state
        DB-->>AdminSvc: Result
        AdminSvc->>Audit: Record admin action
        AdminSvc-->>API: Response payload
        API-->>Admin: 200 OK
    end
```

## GraphQL, WebSocket and SSE Surfaces

```mermaid
flowchart TD
    Client[Client] --> REST[REST API]
    Client --> GQL[GraphQL Endpoint]
    Client --> WS[WebSocket Server]
    Client --> SSE[SSE Stream]

    GQL --> Resolvers[GraphQL Resolvers]
    Resolvers --> Services[Service Layer]

    WS --> WSAuth[WS Auth + Subscription Registry]
    WSAuth --> PubSub[(Pub/Sub Bus)]

    SSE --> SSEAuth[SSE Auth + Event Stream]
    SSEAuth --> PubSub

    Services --> DB[(Database)]
    Services --> Stellar[Soroban / Stellar]
    Services --> PubSub

    PubSub --> WS
    PubSub --> SSE

    style Client fill:#e1f5ff
    style PubSub fill:#fff9c4
```

## Background Jobs and Leader Election

```mermaid
flowchart TD
    Start([Job Runner Tick]) --> Elect{Acquire / renew<br/>leader lock?}
    Elect -->|No| Standby[Standby: skip jobs]
    Standby --> Wait[Wait for next tick]

    Elect -->|Yes| Leader[Leader instance]
    Leader --> Recurring[Recurring donation scheduler]
    Leader --> Webhooks[Webhook retry dispatcher]
    Leader --> Reconciler[On-chain reconciliation /<br/>confirmation poller]
    Leader --> Cleanup[Cleanup / expiry jobs]

    Recurring --> DB[(Database)]
    Webhooks --> DB
    Reconciler --> Horizon[Horizon API]
    Reconciler --> DB
    Cleanup --> DB

    Recurring --> PubSub[(Pub/Sub Bus)]
    Reconciler --> PubSub
    PubSub --> Clients[WebSocket / SSE clients]

    Leader --> Wait
    Wait --> Start

    style Start fill:#e1f5ff
    style Leader fill:#e8f5e9
    style Standby fill:#fff9c4
```
