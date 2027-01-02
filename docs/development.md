# Development guide

How to build, run and test Ausgegeben locally. The [README](../README.md) explains what the
project is and why it is built the way it is; this page is the operational side.

## Toolchain

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 or newer (CI uses 22, `.node-version`) | web client, Firestore rules/emulator tests, error endpoint |
| JDK | 21 | Android build |
| JDK | 25 | Firebase emulators (`firebase-tools` 16 and later refuse an older one) |
| Android SDK | platform 37, build tools from `app/build.gradle.kts` | Android client |
| Python | 3.10+ | the Android emulator recovery runner (`scripts/firestore_recovery_runner.py`) |

Android Studio specifics live in [ANDROID_STUDIO.md](../ANDROID_STUDIO.md); Firebase project
setup and rule deployment in [FIREBASE_SETUP.md](../FIREBASE_SETUP.md).

## Web client

```bash
cd web
npm ci
cp .env.example .env.local   # your own Firebase web config, or use emulator mode below
npm run dev
```

Quality gates (the same ones CI runs):

```bash
npm run lint            # TypeScript typecheck
npm run lint:hooks      # ESLint (React hooks)
npm run lint:css        # every class used in TSX exists in the stylesheets
npm run lint:telemetry  # no raw throw sites that would bypass error redaction
npm run test:prod-env   # production env guard
npm test                # Vitest unit, parity and benchmark suites
npm run build           # tsc -b && vite build (PWA)
npm audit --audit-level=high
```

Emulator-backed suites (start their own emulators through `firebase emulators:exec`):

```bash
npm run test:rules      # Firestore security rules
npm run test:emulator   # repository, restore and recurring integration tests
npm run test:e2e        # Playwright against the Vite dev server + Auth/Firestore emulators
```

## Running against local emulators

Nothing in development needs the production Firebase project.

```bash
# terminal 1 (repo root or web/)
npx firebase emulators:start --only auth,firestore --config ../firebase.emulator.json --project demo-ausgegeben

# terminal 2
cd web
node scripts/seed-demo-data.mjs     # demo@ausgegeben.app / demo-password-123, three months of synthetic data
node scripts/seed-qa-data.mjs       # optional: empty account + a 300-row German stress dataset
npx vite --mode emulator
```

### When ports 9099/8080 are already taken

The default emulator ports collide with any other Firebase project running locally. Every
client and test reads the standard `FIREBASE_AUTH_EMULATOR_HOST` / `FIRESTORE_EMULATOR_HOST`
variables (which `firebase emulators:exec` exports itself), and the dev server reads
`VITE_FIREBASE_AUTH_EMULATOR_HOST` / `VITE_FIRESTORE_EMULATOR_HOST`. `firebase.emulator.alt.json`
starts the emulators on 9399/8380 instead:

```bash
npx firebase emulators:start --only auth,firestore --config ../firebase.emulator.alt.json --project demo-ausgegeben
export FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9399 FIRESTORE_EMULATOR_HOST=127.0.0.1:8380
node scripts/seed-demo-data.mjs
VITE_FIREBASE_AUTH_EMULATOR_HOST=$FIREBASE_AUTH_EMULATOR_HOST VITE_FIRESTORE_EMULATOR_HOST=$FIRESTORE_EMULATOR_HOST npx vite --mode emulator
npx vitest run --config vitest.rules.config.ts      # rules suite against the running emulator
npx playwright test                                 # e2e (stop any other Vite dev server for web/ first)
```

## Android client

```bash
cp app/google-services.ci.json app/google-services.json   # placeholder; real config needed for sign-in
./gradlew testProdDebugUnitTest lintProdDebug assembleProdDebug
./gradlew assembleProdRelease                              # R8; signed only when keystore.properties exists
```

`FirestoreEmulatorRecoveryTest` (15 scenarios) is opt-in: it runs when
`RECOVERY_INTEGRATION_REQUIRED=true` or `FIRESTORE_EMULATOR_HOST` is set, and skips otherwise.
The canonical runner starts the emulators, refuses occupied ports and fails if the suite was
skipped:

```bash
bash scripts/run-firestore-recovery-tests.sh
# or, against emulators already running on the alternate ports:
FIRESTORE_EMULATOR_HOST=127.0.0.1:8380 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9399 RECOVERY_INTEGRATION_REQUIRED=true \
  ./gradlew testProdDebugUnitTest --tests '*FirestoreEmulatorRecoveryTest*'
```

A debug build talks to the emulators only when asked, never in release builds:

```bash
adb -s emulator-5554 shell setprop debug.ausgegeben.fb_emulators 1   # 10.0.2.2:9099 / :8080
# alternate ports (firebase.emulator.alt.json):
adb -s emulator-5554 shell setprop debug.ausgegeben.fb_auth_port 9399
adb -s emulator-5554 shell setprop debug.ausgegeben.fb_firestore_port 8380
# Android 17+ (targetSdk 37): 10.0.2.2 counts as a local-network address, so grant the
# debug-only local network permission once per install, or every request times out:
adb -s emulator-5554 shell pm grant com.aus.ausgegeben android.permission.ACCESS_LOCAL_NETWORK
```

The Android app reads its project id from `app/google-services.json`, so seed the emulator
under that id: `PROJECT_ID=<project_id> node web/scripts/seed-demo-data.mjs`. The data stays
in the local emulator; nothing reaches the real project.

Pin `ANDROID_SERIAL` to a virtual device before any `connected*` task; Gradle otherwise runs
against every attached device, including a physical phone.

## Screenshots

```bash
cd web
node scripts/seed-demo-data.mjs
npx vite --mode emulator --port 5173      # second terminal
node scripts/capture-screenshots.mjs      # README web screenshots (docs/screenshots/web)
```

Android screenshots: `node scripts/capture-android-screenshots.mjs` (see the script header).
All screenshots use the synthetic demo account; no real financial data is ever captured.

## Error endpoint

`tools/error-endpoint` is a Cloudflare Worker that receives redacted crash reports.

```bash
cd tools/error-endpoint
npm ci && npm test && npm audit --audit-level=high
```

## Release

The release process, rollout order and rollback are in [maintenance.md](maintenance.md) and
the current release candidate's notes in [releases/](releases/).
