# Production audit remediation status

This file tracks remediation of F1–F12 from the production audit performed against
commit `c33bbb9d98c05ebe9de8346ad4f3f41818a54e01`. “Implemented” means present and tested
in this working tree; it does not mean deployed.

| Finding | Status | Result |
|---|---|---|
| F1/F2 | Implemented within Spark constraints; deployment required | Rules require recent reauthentication to create a permanent write-freeze marker. Both clients delete known collections with server-only pagination, verify empty, and only then delete Auth. Clients cannot clear the marker. |
| F3 | Implemented | Category type changes use a staged, resumable migration; both clients resume interrupted work and rules validate every transition. |
| F4 | Implemented | Android DataStore and web IndexedDB retain an opaque pending `operationId` and timestamp (no financial payload or fingerprint) across restart to reconcile ambiguous commits via server reads. |
| F5 | Implemented within platform limits | Web persistence is trusted-device opt-in; cross-tab termination and retry are used on erase. Android and web propagate cleanup failure. Neither claims secure overwrite. |
| F6 | Implemented | Orphan repair is document-ID paginated, checkpoints progress, distinguishes terminal errors, and marks the version complete only on a terminal page. |
| F7 | Implemented | Fork PRs use an isolated CI Firebase config and always execute R8 and instrumentation; release tags rerun the gates for the exact SHA. |
| F8 | Implemented | Preference writes are transactions, clocks are monotonic, and rules reject equal/older or far-future revisions. |
| F9 | Implemented compatibly | Rules reject sub-cent writes; Android/web aggregate in integer cents and normalize exports. Existing Firestore `amount` remains numeric for old-client compatibility. |
| F10 | Implemented | Client deletion has no fixed total-record ceiling, uses repeatable 400-document server pages, and verifies all known collections are empty before Auth deletion. |
| F11 | Implemented; deployment required | The PWA attaches Firebase App Check, the Worker verifies RS256/JWKS/issuer/audience/expiry/App ID, rate-limit failures fail closed, and CI tests/audits the Worker. |
| F12 | Implemented with upstream exceptions | Patched high-severity build dependencies are locked and full-tree high-severity audit gates run in CI/release. Remaining npm advisories are moderate upstream transitive issues described below. |

## Required rollout order

1. Upgrade clients (web and Android) to versions that co-update `meta/restoreOperation` on fenced restore batches (`AUS-A01`), emit mandatory `updatedAt` on category/expense updates (`AUS-A03`), and support resumable account deletion.
2. Deploy Firestore rules and indexes together (`firebase deploy --only firestore:rules,firestore:indexes`) so restore fencing, snapshot chunk/index caps (`AUS-A02`), and category migration/deletion mutual exclusion (`AUS-A05`) take effect without breaking in-flight older restore clients.
3. Configure the Worker Firebase project number/App-ID allowlist, deploy the updated Worker (with pre-auth rate limiting and in-isolate `*.workers.dev` backstop, `AUS-A13`), and smoke-test a real App Check report.

If deploying only account-deletion hardening to fresh clients, rules must precede or accompany client rollout because they enforce the recent-auth marker and cross-client write freeze.

## Residual dependency advisories

- The web runtime bundle audit is clean. The web development tree has three moderate advisories
  under `@opentelemetry/core <2.8.0` (transitive via `firebase-tools` → `@google-cloud/pubsub`);
  forcing a `1.x → 2.x` major override breaks `@google-cloud/pubsub`. These packages are
  dev-only and never ship in the PWA bundle.
- High and critical advisories in `web/` and `tools/error-endpoint/` are zero (`npm audit --audit-level=high` passes in both trees).
- The Cloudflare Worker tree has zero npm advisories.

CI and release workflows fail on every high or critical npm advisory in the web and Worker trees (`npm audit --audit-level=high`) and on high/critical PR dependency review alerts (`dependency-review-action`).
Moderate dev-only advisories remain visible in job logs and should be cleared when upstream `firebase-tools` updates `@google-cloud/pubsub`.
