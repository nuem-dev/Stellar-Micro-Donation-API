# Documentation Index

Welcome to the Stellar Micro-Donation API documentation. Every document in `docs/` is listed below, grouped by audience.

> **Canonical documents:** [quickstart.md](quickstart.md) is the single getting-started guide, and [migration-guide.md](migration-guide.md) is the single migration guide. The files under `guides/` that previously duplicated them are now one-line pointers.

## 📁 Directory Structure

```
docs/
├── adr/                # Architecture decision records
├── architecture/       # System architecture and design
├── deployment/         # Deployment and operations
├── features/           # Feature documentation
├── guides/             # How-to guides and tutorials
├── security/           # Security audits and guidelines
├── summaries/          # Project summaries and status
├── templates/          # Document templates
└── testing/            # Testing documentation
```

---

## 🔌 API Consumers

Start here if you are integrating with the API.

- [Quick Start](quickstart.md) ⭐ canonical — get a local instance running in mock Stellar mode
- [API Documentation](api.md) — endpoint reference
- [SEP Compliance (SEP-10, SEP-2)](sep-compliance.md) — authentication and interoperability
- [Database Schema & ER Diagram](database-schema.md) — data model behind the API
- [Versioning Strategy](versioning-strategy.md) — SemVer rules, API URL versioning, deprecation policy
- [Idempotency](features/IDEMPOTENCY.md) — duplicate-prevention semantics
- [Analytics Fee](features/ANALYTICS_FEE_FEATURE.md) — fee calculation
- [Transaction Memos](features/MEMO_FEATURE.md) — memo support
- [Memo Quick Reference](guides/MEMO_QUICK_REFERENCE.md) — memo field cheat sheet
- [Memo Feature Overview](features/README_MEMO_FEATURE.md)
- [Network Switching](features/NETWORK_SWITCHING.md) — testnet/mainnet
- [Recent Donations Endpoint](features/RECENT_DONATIONS_ENDPOINT.md)
- [Stats API](features/STATS_API.md) — statistics and analytics
- [Transaction Sync Consistency](features/TRANSACTION_SYNC_CONSISTENCY.md)
- [Logging](features/LOGGING_FEATURE.md)
- [Scheduler Resilience](features/SCHEDULER_RESILIENCE_FEATURE.md) — recurring donations

---

## 🛠️ Operators

Start here if you deploy, run or monitor the service.

- [Migration Guide](migration-guide.md) ⭐ canonical — database and upgrade migrations
- [Pre-Deployment Checklist](guides/pre-deployment-checklist.md)
- [Delivery Checklist](deployment/DELIVERY_CHECKLIST.md)
- [Memo Deployment](deployment/MEMO_DEPLOYMENT.md)
- [Kubernetes Liveness & Readiness Probes](kubernetes-probes.md)
- [CI Pipeline](ci-pipeline.md)
- [Feature Flags at Runtime](feature-flags-runtime.md)
- [Push Instructions](deployment/PUSH_INSTRUCTIONS.md)
- [Manual Push Steps](deployment/MANUAL_PUSH_STEPS.md)
- [Pull Troubleshooting](deployment/PULL_TROUBLESHOOTING.md)
- [Security Policy](../SECURITY.md) — vulnerability reporting & disclosure
- [Authentication Requirements](security/authentication-required.md)
- [Memo Security](security/memo-security.md)
- [Error Handling](security/error-handling.md)
- [Stellar Error Handling](security/stellar-error-handling.md)
- [Unified Error Handling Summary](security/unified-error-handling-summary.md)
- [Donation Flow Security Audit](security/DONATION_FLOW_SECURITY_AUDIT.md)
- [Security Fixes Implementation Plan](security/SECURITY_FIXES_IMPLEMENTATION_PLAN.md)

---

## 👩‍💻 Contributors

Start here if you are working on the codebase.

- [Architecture Overview](architecture/architecture.md)
- [API Flow Diagram](architecture/API%20flow%20diagram.txt)
- [Architecture Decision Records](adr/README.md)
- [Mock Stellar Guide](guides/mock-stellar-guide.md) — testing without a live network
- [Testing: Permissions](testing/permissions.md)
- [Permission Audit Summary](testing/PERMISSION_AUDIT_SUMMARY.md)
- [Test Coverage Report](testing/TEST_COVERAGE_REPORT.md)
- [Pull Request Template](templates/PULL_REQUEST_TEMPLATE.md)
- [Branch Ready Summary](summaries/BRANCH_READY_SUMMARY.md)
- [Changelog: Memo](summaries/CHANGELOG_MEMO.md)
- [Files Delivered](summaries/FILES_DELIVERED.md)
- [Final Status](summaries/FINAL_STATUS.md)
- [Implementation Summary](summaries/IMPLEMENTATION_SUMMARY.md)
- [Memo Implementation Summary](summaries/MEMO_IMPLEMENTATION_SUMMARY.md)

---

## 📝 Documentation Standards

### File Naming
- Use descriptive names that indicate content
- Include the feature name in feature docs
- Keep one canonical document per topic; replace duplicates with a one-line pointer

### Structure
- Start with an overview/summary
- Include a table of contents for long documents
- Use clear headings and sections
- Include code examples where applicable
- Add diagrams for complex concepts

### Maintenance
- Update documentation with code changes
- Keep examples current
- Review and update quarterly
- Archive outdated documents

---

## 🤝 Contributing

When adding new documentation:

1. Choose the appropriate directory
2. Follow naming conventions
3. Add it to the matching audience section in this index
4. Add cross-references
5. Run `npm run check:docs` to verify links

---

## 📅 Last Updated

**Date**: February 22, 2026  
**Version**: 1.0.0  
**Maintainer**: Development Team

---

## 📧 Contact

For documentation questions or suggestions:
- Create an issue in the repository
- Contact the development team
- Submit a pull request with improvements
