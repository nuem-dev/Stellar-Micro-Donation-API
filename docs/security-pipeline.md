# Security Pipeline

This document describes the order in which security checks run on an incoming request, which middleware and service implement each check, and whether they can block a request.

## Order of checks

Checks run in the following order. Each stage is implemented by a thin middleware that delegates to a single service.

1. **Request signing / nonce replay check**
   - Middleware: `src/middleware/requestSigning.js`
   - Service / store: `src/utils/nonceStore.js`
   - Purpose: verifies request signatures (when signing is enabled) and rejects replayed nonces.
   - Blocking: can reject requests with `401`/`403` when signing is enabled and verification fails. When signing is disabled, this stage is a no-op.

2. **Replay detection**
   - Middleware: `src/middleware/replayDetection.js`
   - Service: `src/utils/replayDetector.js`
   - Purpose: detects duplicate or replayed requests beyond the nonce store (e.g. repeated payloads within a time window).
   - Blocking: observability-only by default. It records replay events and emits metrics/logs; it only blocks when explicitly configured to do so.

3. **Abuse / suspicious-pattern detection**
   - Middleware: `src/middleware/abuseDetection.js` and `src/middleware/suspiciousPatternDetection.js`
   - Service: `src/services/AbuseDetectionService.js` (backed by `src/utils/abuseDetector.js` and `src/utils/suspiciousPatternDetector.js`)
   - Purpose: tracks per-client request rates and matches suspicious request patterns (e.g. probing, enumeration, malformed input bursts).
   - Blocking: observability-only by default. Events are recorded and surfaced via logs/metrics; blocking (e.g. `429`) only occurs when the corresponding thresholds are configured to enforce.

4. **Anomaly detection**
   - Service: `src/services/AnomalyDetectionService.js`
   - Purpose: aggregates signals from the earlier stages and flags statistically unusual behaviour.
   - Blocking: observability-only. It records anomalies and emits alerts/metrics; it does not block requests.

## Notes

- All stages after request signing are **observability-only unless configured to block**. Their default behaviour is to record events, emit metrics, and log, without altering the response.
- Because the stages are ordered, a request rejected by request signing never reaches replay, abuse, or anomaly detection.
- Each concern is implemented by exactly one service plus one thin middleware, so there is a single place to reason about and fix each check.