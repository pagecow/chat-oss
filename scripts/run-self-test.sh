#!/usr/bin/env bash
# run-self-test.sh — the packaged-app self-test release gate (postmortem card 2).
#
# The two-day OpenCode freeze shipped through four releases that were each
# "verified" while the primary repro was still red — because the only
# end-to-end verifier was the user, re-testing every shipped build by hand.
# This script makes the packaged app verify ITSELF before a release ships:
# it builds the universal binary if needed, launches it with `--self-test`,
# waits for the JSON report, and exits with the app's own code — a nonzero
# exit FAILS the release (see RELEASE.md step 2b).
#
# What the app does in that mode (src-tauri/src/self_test.rs +
# src/lib/selfTest.ts): spawns each installed coding CLI (opencode, claude,
# codex; skip + note missing) through the real launch pipeline, replays the
# golden CLI boot fixtures (including the wedged-session repro), asserts TUI
# paint + task delivery + zero captured webview errors, writes
# self-test-report.json into the app data dir, and exits nonzero on any
# failure. A hang is a FAIL, never a wait-forever: the app's own watchdog
# exits nonzero after 10 minutes, and this script has its own deadline on top.
#
# Usage:
#   scripts/run-self-test.sh                 # build if needed, run, gate on the exit code
#   CHATOSS_APP_BIN=/path/to/chat-oss scripts/run-self-test.sh   # use an existing binary
#
# 🔴 GATE ONLY. This never tags, publishes, notarizes, or mirrors a release.

set -u

# Resolve the repo/worktree root (this script lives in <root>/scripts).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

log()  { printf '\033[1;36m[run-self-test]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[run-self-test]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[run-self-test] %s\033[0m\n' "$*" >&2; exit 1; }

# The universal release binary (the same artifact RELEASE.md step 2 builds).
APP_BIN="${CHATOSS_APP_BIN:-src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app/Contents/MacOS/chat-oss}"
# The report the app writes before exiting (self_test.rs SELF_TEST_REPORT_FILE).
REPORT="$HOME/Library/Application Support/com.chatoss.desktop/self-test-report.json"
# This script's own deadline: the app's watchdog fails the run at 10 minutes;
# 12 gives it margin to print its failure and exit.
SCRIPT_DEADLINE_S=720

# 1) Build the universal binary if it is missing (the release flow builds it
#    anyway — this is the belt-and-braces for a gate run on a fresh checkout).
if [ ! -x "$APP_BIN" ]; then
    log "$APP_BIN missing — building the universal binary (needs the updater signing env)"
    export TAURI_SIGNING_PRIVATE_KEY="${TAURI_SIGNING_PRIVATE_KEY:-$(cat "$HOME/.tauri/chatoss-updater.key" 2>/dev/null || true)}"
    export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
    if [ -z "$TAURI_SIGNING_PRIVATE_KEY" ]; then
        die "no updater signing key — export TAURI_SIGNING_PRIVATE_KEY (see RELEASE.md 'Local build environment')"
    fi
    npm run tauri build -- --target universal-apple-darwin || die "the build failed — fix it before gating a release"
fi

# 2) Clear any stale report so a crash can never be read as a pass.
rm -f "$REPORT"

# 3) Launch the packaged binary in self-test mode. It runs the suite in the
#    webview, writes the report, and exits with the gate's code. Run it in the
#    background so this script can enforce its own deadline on top of the
#    app's watchdog.
# 🔴 The suite spawns `chatoss launch <cli>` by NAME through the app's PATH
# resolution (inherited PATH first, dev dirs appended). Put the bundle's OWN
# `chatoss` first so the gate exercises the CLI that ships in THIS build —
# not whatever `/usr/local/bin/chatoss` points at (a symlink into the
# INSTALLED, possibly older ChatOSS.app). That skew is exactly how the gate's
# first real catch happened: the installed CLI rejected the new `claude` id
# with "Unknown target" while the built app was fine.
APP_BIN_DIR="$(cd "$(dirname "$APP_BIN")" && pwd)"
if [ -x "$APP_BIN_DIR/chatoss" ]; then
    export PATH="$APP_BIN_DIR:$PATH"
    log "using the bundled CLI $APP_BIN_DIR/chatoss for the live spawns"
else
    warn "no chatoss CLI next to $APP_BIN — the live spawns will use whichever chatoss is on PATH ($(command -v chatoss || echo none))"
fi
log "launching $APP_BIN --self-test"
"$APP_BIN" --self-test &
APP_PID=$!

# 4) Wait for the report (the app writes it BEFORE exiting), bounded by the
#    script deadline and the process itself.
deadline=$(( $(date +%s) + SCRIPT_DEADLINE_S ))
while [ ! -f "$REPORT" ] && kill -0 "$APP_PID" 2>/dev/null && [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 2
done

# 5) Reap the process and take its code as the verdict.
wait "$APP_PID"
CODE=$?

if [ ! -f "$REPORT" ]; then
    die "FAIL — the app exited $CODE without writing a report at $REPORT (a crash or a wedged bundle; the watchdog should have failed it)"
fi

# 6) The report is the evidence — never trust the exit code alone. A window
#    closed mid-run (or any other exit path that bypasses self_test_finish)
#    exits 0 without the gate's verdict, so re-check the report's own verdicts.
if grep -q '"verdict": "fail"\|"verdict": "timeout"' "$REPORT"; then
    die "FAIL — the report carries a fail/timeout verdict; read $REPORT and do NOT tag"
fi

log "report written to $REPORT"
if [ "$CODE" -eq 0 ]; then
    log "PASS — the packaged app verified itself; the release may proceed"
else
    die "FAIL — the packaged self-test exited $CODE; read $REPORT for the per-CLI / per-fixture verdicts and do NOT tag"
fi
exit "$CODE"
