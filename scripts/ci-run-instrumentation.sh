#!/usr/bin/env bash
# Boots an existing AVD (from the CI snapshot cache, or created by an earlier step) and runs
# the instrumentation tests on it.
#
# Replaces android-emulator-runner for the test run because of a race after a snapshot
# restore: sys.boot_completed is already 1 in the restored state, so the action sends its
# first `adb shell input keyevent 82` before system services are published again, and
# the step fails with "No service published for: input" before any test runs. Here the
# device counts as ready only once the services the tests rely on answer.
#
# Environment: AVD_NAME (default "test", the action's default), EMULATOR_PORT (default
# 5554), EMULATOR_OPTIONS (extra emulator flags), BOOT_TIMEOUT_SECONDS (default 600).
set -euo pipefail

AVD_NAME="${AVD_NAME:-test}"
PORT="${EMULATOR_PORT:-5554}"
SERIAL="emulator-$PORT"
BOOT_TIMEOUT_SECONDS="${BOOT_TIMEOUT_SECONDS:-600}"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?ANDROID_HOME or ANDROID_SDK_ROOT must be set}}"
EMULATOR="$SDK/emulator/emulator"
export ANDROID_SERIAL="$SERIAL"

adb start-server >/dev/null
# shellcheck disable=SC2086 # EMULATOR_OPTIONS is a list of flags
"$EMULATOR" -avd "$AVD_NAME" -port "$PORT" ${EMULATOR_OPTIONS:-} &
EMULATOR_PID=$!
stop_emulator() {
  adb -s "$SERIAL" emu kill >/dev/null 2>&1 || true
  # Give it the same grace period the action uses before forcing it.
  for _ in $(seq 20); do kill -0 "$EMULATOR_PID" 2>/dev/null || return 0; sleep 1; done
  kill -9 "$EMULATOR_PID" 2>/dev/null || true
}
trap stop_emulator EXIT

# The binder services the first adb commands and the test run use: `input` for the key
# event, `package` to install the APKs, `activity` and `window` to start and draw them
# (`settings put` also goes through `activity`). NOT_READY names what is still missing.
SERVICES=(input package activity window)
NOT_READY=""
ready() {
  local booted service
  booted="$(adb -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')"
  if [ "$booted" != 1 ]; then NOT_READY="sys.boot_completed='$booted'"; return 1; fi
  for service in "${SERVICES[@]}"; do
    if ! adb -s "$SERIAL" shell service check "$service" 2>/dev/null | grep -q ': found'; then
      NOT_READY="service $service"; return 1
    fi
  done
}

echo "Waiting for $SERIAL (up to ${BOOT_TIMEOUT_SECONDS}s)..."
deadline=$((SECONDS + BOOT_TIMEOUT_SECONDS))
next_report=$((SECONDS + 30))
until ready; do
  if ! kill -0 "$EMULATOR_PID" 2>/dev/null; then echo "Emulator exited before it was ready." >&2; exit 1; fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "Emulator not ready after ${BOOT_TIMEOUT_SECONDS}s (waiting on: ${NOT_READY:-adb})." >&2
    adb devices -l >&2 || true
    exit 1
  fi
  if [ "$SECONDS" -ge "$next_report" ]; then
    echo "  still waiting after ${SECONDS}s on: ${NOT_READY:-adb}"
    next_report=$((SECONDS + 30))
  fi
  sleep 2
done
echo "Emulator ready after ${SECONDS}s."

adb -s "$SERIAL" shell input keyevent 82
for setting in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb -s "$SERIAL" shell settings put global "$setting" 0.0
done

./gradlew connectedProdDebugAndroidTest --no-daemon
