#!/usr/bin/env bash
# Requires Python 3.10+, Node, npm ci --prefix web, JDK 21 (Gradle), JDK 25+ on PATH (emulators), and the Android SDK.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) exec python -B scripts/firestore_recovery_runner.py "$@" ;;
  *) exec python3 -B scripts/firestore_recovery_runner.py "$@" ;;
esac
