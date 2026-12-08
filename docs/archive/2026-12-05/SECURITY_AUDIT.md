# Security & Privacy Audit

> Source-level review of authentication, authorization, input sanitization, client storage, telemetry, CSP, and CI/CD supply-chain controls.

## 1. Security Posture Summary

Ausgegeben already has a strong baseline security architecture:
- Strict owner-only Firestore rules (`/users/{uid}/**`) with email-verification gating on writes, field allowlists (`hasOnly`), numeric bounds (`< 1e9`), monotonic `updatedAt` enforcement, and server-side backup restore state machine validation.
- Strict Hosting CSP in `firebase.json` (no `'unsafe-inline'` in `style-src` or `script-src`).
- Firebase App Check enforced on production web builds (`web/vite.config.ts` fails closed if `VITE_FIREBASE_API_KEY` is set without `VITE_FIREBASE_APP_CHECK_KEY`) and verified on the Cloudflare Worker error endpoint (`tools/error-endpoint`).
- Telemetry throw-site guard (`npm run lint:telemetry`) and PII/secret redaction in both client (`errorSink.ts`) and Worker (`tools/error-endpoint/src/index.js`).

## 2. Verified Security & Privacy Improvements Shipped

| ID | Severity | Platform & Location | Finding | Remediation | Status |
|---|---|---|---|---|---|
| SEC-01 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/data/auth/AuthRepository.kt` | Non-isolated sign-out cleanup could leave Firestore offline cache populated if `clearAccountLocalState()` failed or the coroutine cancelled. | Executed both `clearAccountLocalState()` and `clearOfflineCache()` inside `NonCancellable` independent `runSuspendCatching` blocks. | **Fixed & Tested** |
| SEC-02 | **P1** | Web `web/src/utils/analytics.ts` & Android `app/src/main/java/com/aus/ausgegeben/util/ExportUtils.kt` | CSV formula-injection guard (`csvEscapeField`) checked only index `0` for `=`, `+`, `-`, `@`, `\t`, `\r`, missing leading whitespace followed by a formula trigger (e.g. `"  =SUM(A1:A2)"`) and leading `\n`. | Hardened both Web and Android `csvEscapeField` to prefix `'` whenever the raw or left-trimmed value starts with `=`, `+`, `-`, `@`, `\t`, `\r`, or `\n`. | **Fixed & Tested** |
| SEC-03 | **P1** | Web `web/src/utils/draftStorage.ts` | Unsaved transaction drafts persisted across navigation must never leak across accounts on a shared browser. | Scoped `sessionStorage` draft keys strictly by `uid` (`ausgegeben-txn-draft:<uid>`), enforced 24-hour TTL, and cleared on sign-out / account switch / successful save. | **Shipped & Tested** |
| SEC-04 | **P2** | Web & Android (All primary screens) | No quick visual privacy shield existed for viewing finances in public spaces. | Added local-only **Privacy mode** toggle (`p` shortcut + header button on Web, header button + Settings switch on Android) masking monetary amounts as `•••••` with explicit copy clarifying it is a visual screen shield, not encryption. | **Shipped & Verified** |
| SEC-05 | **P1** | `.github/workflows/release.yml` | Release workflow `gate-android-recovery-integration` omitted `python3 -B scripts/test_firestore_recovery_runner.py --integration` that `ci.yml` executes. | Added `--integration` acceptance step to `release.yml` for CI/Release gate parity. | **Fixed** |

## 3. Supply-Chain & CI Notes

- GitHub Actions in `.github/workflows/ci.yml` and `release.yml` pin actions to full commit SHAs, validate the Gradle wrapper jar (`gradle/actions/wrapper-validation`), run `npm audit --audit-level=high` on both `web/` and `tools/error-endpoint/`, and gate releases behind the `production-release` environment.
- **Advisory observation:** Local `keystore.properties` references a Windows path (`C:/Users/LENOVO/keystores/ausgegeben-release.jks`), triggering a harmless Gradle configuration warning on Linux debug builds. Release signing remains strictly isolated in CI secrets.
- **No `eval()` / dynamic code execution:** The new Web amount expression parser (`web/src/utils/amountExpression.ts`) uses explicit regex tokenization and two-pass arithmetic in integer minor units.
