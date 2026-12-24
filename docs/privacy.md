# Privacy & Data-Subject Requests

This document describes how the API handles data-subject access (export) and erasure (pseudonymisation) requests, which data is affected, and what cannot be erased.

## Overview

Personal data about a donor is spread across several tables:

| Table | Personal data |
| --- | --- |
| `donations` | donor identifier, donor email, memo, notes |
| `webhooks` | owner email, callback URL |
| `audit_logs` | IP address, actor identifier, request metadata |
| `idempotency_keys` | stored response bodies (may echo donor data) |
| `donor_profiles` | display name, email, contact details |

Two admin endpoints implement the flow:

- `GET /admin/privacy/donors/:donorId/export` — returns everything linked to a donor identifier as a single JSON document.
- `POST /admin/privacy/donors/:donorId/erase` — pseudonymises the donor across all tables in a single database transaction.

Both endpoints require admin authentication and are recorded in the audit log.

## Export

The export endpoint collects all rows referencing the donor identifier (and any linked email addresses) from the tables above and returns them as a JSON payload. The response includes:

- `donorId` — the original identifier
- `exportedAt` — ISO-8601 timestamp
- `donations`, `webhooks`, `auditLogs`, `idempotencyKeys`, `donorProfiles` — arrays of matching records

The export is read-only and does not modify any data. Operators should deliver the payload over a secure channel and delete their copy once the request is fulfilled.

## Erasure (pseudonymisation)

Erasure is implemented as **pseudonymisation**, not hard deletion. Amounts and timestamps are retained for accounting and reconciliation; identifiers and free-text fields are removed.

The pseudonym is a stable hash derived from the donor identifier and a server-side secret (`ANONYMIZATION_SECRET`). The same donor always maps to the same pseudonym, so accounting records remain linkable to each other without revealing the original identity.

### What is pseudonymised

- `donations.donor_id` → pseudonym
- `donations.donor_email` → `NULL`
- `donations.memo` → `NULL`
- `donations.notes` → `NULL`
- `webhooks.owner_email` → `NULL`
- `webhooks.owner_id` → pseudonym
- `donor_profiles` → row deleted
- `idempotency_keys.response_body` → `NULL` (key retained so replays still fail safely)

### What is retained

- Donation amounts, asset codes, timestamps and transaction hashes
- Webhook delivery status and timestamps
- Audit-log rows (rewritten, see below)

## What cannot be erased

### On-chain Stellar records

Donations are recorded on the Stellar network. Stellar ledgers are append-only and immutable: transaction memos, source accounts and amounts that have been submitted on-chain **cannot be deleted or modified** by this API or by anyone else. If a donor included personal data in an on-chain memo, that data remains visible on the public ledger permanently.

Operators should:

- Advise donors before donating not to put personal data in memos.
- Document in their own privacy notice that on-chain data is outside the API's control.
- Treat on-chain records as a separate processing activity with its own legal basis.

### Backups

Encrypted database backups are retained for the configured retention window (see `RetentionService`). A pseudonymisation performed today will not be reflected in backups taken before the request. Those backups expire on their normal schedule and are not restored except for disaster recovery; if a restore occurs, the erasure request must be re-applied. Backups are encrypted at rest and access is restricted to operators.

### Audit logs and hash-chain integrity

Audit rows are **rewritten in place** during pseudonymisation: the actor identifier is replaced with the pseudonym and the IP address and request metadata are removed. The row itself is kept so that the fact an action occurred remains auditable.

**Hash-chain implication:** if the audit log is hash-chained (each row's hash covers the previous row's hash), rewriting a row invalidates the chain from that point forward. The erasure routine therefore records a `redaction` marker on the rewritten row and recomputes the chain from that row onward, or — where the deployment uses an append-only external anchor — writes a compensating `redaction` entry rather than mutating history. Operators must choose one mode and document it in their own audit policy. In either mode, the audit trail shows *that* a redaction happened and *when*, without revealing the erased values.

## Operational checklist

1. Verify the requester's identity before running either endpoint.
2. Run the export first and deliver it securely.
3. Run the erasure endpoint; confirm the transaction committed.
4. Record the request and completion in your own request log.
5. Note in the donor's response that on-chain records and pre-existing backups cannot be erased, and state the backup expiry date.
6. Re-apply erasure if a backup restore occurs within the retention window.