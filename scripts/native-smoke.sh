#!/usr/bin/env bash
# native-smoke.sh — build the packaged ChatOSS.app and install it to /Applications
# for REAL-HARDWARE testing of native surfaces.
#
# Native surfaces (embedded webviews, notifications, clipboard, global shortcuts,
# host HTTP, tray, …) cannot be verified by `tsc` or the Vite/browser preview —
# only the packaged WKWebView app proves them. This makes that loop one command.
#
# 🔴 BUILD + INSTALL ONLY. This never tags, publishes, notarizes, or mirrors a
# release — that auto-updates every user within minutes and stays a deliberate,
# owner-approved step (see AGENTS.md "Cutting a release"). It signs the local
# updater artifact (the build requires it) but ships nothing anywhere.
#
# Usage:
#   scripts/native-smoke.sh                 # tsc → build → install → package self-test → next steps
#   scripts/native-smoke.sh --no-tsc        # skip the standalone type-check (the build still runs tsc)
#   scripts/native-smoke.sh --selftest-only # just (re)package dev/native-selftest.aip and exit
#
# See docs/native-surfaces-phase0-trust-model.md §4.

set -euo pipefail

# Resolve the repo/worktree root (this script lives in <root>/scripts).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APP_SRC="src-tauri/target/release/bundle/macos/ChatOSS.app"
APP_DST="/Applications/ChatOSS.app"
BUILD_LOG="$(mktemp -t native-smoke-build.XXXXXX.log)"

log()  { printf '\033[1;36m[native-smoke]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[native-smoke]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[native-smoke] %s\033[0m\n' "$*" >&2; exit 1; }

# Package every dev app folder (dev/<name>/ with an app.json) into a drag-in .aip
# (a .aip is just a zip of the app folder). Junk/dotfiles excluded — the parser
# strips them anyway, but a clean zip is tidier.
pack_dev_apps() {
  [ -d dev ] || return 0
  command -v zip >/dev/null 2>&1 || { warn "no 'zip' on PATH — skipping dev app packaging"; return 0; }
  for dir in dev/*/; do
    [ -f "${dir}app.json" ] || continue
    name="$(basename "$dir")"
    out="dev/${name}.aip"
    rm -f "$out"
    ( cd "$dir" && zip -q -r -X "$ROOT/$out" . -x '.*' -x '*/.*' -x '__MACOSX' )
    log "packaged $name → $out"
  done
  log "drag any dev/*.aip onto the Apps app to test (e.g. dev/native-selftest.aip, dev/pagecow.aip)"
}

if [ "${1:-}" = "--selftest-only" ] || [ "${1:-}" = "--pack-only" ]; then
  pack_dev_apps
  exit 0
fi

# 1) Type-check first for fast feedback (the build runs tsc too, but this fails sooner).
if [ "${1:-}" != "--no-tsc" ]; then
  log "type-checking (npx tsc --noEmit)…"
  npx tsc --noEmit || die "tsc failed — fix type errors before building."
fi

# 2) Updater signing env — the build signs ChatOSS.app.tar.gz and FAILS without it.
#    Signs the LOCAL bundle only; publishes nothing.
KEY="$HOME/.tauri/chatoss-updater.key"
[ -f "$KEY" ] || die "missing updater signing key at $KEY (see AGENTS.md 'Cutting a release')."
export TAURI_SIGNING_PRIVATE_KEY
TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY")"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
# Deliberately NOT exporting APPLE_ID/APPLE_PASSWORD/APPLE_TEAM_ID → no notarization,
# so this stays a fast (~1 min) local build, not the ~15-min release path.

# 3) Build with CARGO_TARGET_DIR pinned so the install copies the bundle we just
#    built (AGENTS.md: a sandboxed shell can redirect Cargo's target dir and leave
#    src-tauri/target/... stale).
build() {
  set -o pipefail
  CARGO_TARGET_DIR="$ROOT/src-tauri/target" npm run tauri build 2>&1 | tee "$BUILD_LOG"
}

log "building the packaged app (npm run tauri build)… (~1 min; no notarization)"
if ! build; then
  # Known arch mismatch: this machine runs BOTH x64 and arm64 nodes (per shell),
  # and the native @tauri-apps/cli / esbuild package must match the RUNNING node
  # → MODULE_NOT_FOUND in requireNative. scripts/build-doctor.sh installs BOTH
  # arch variants (arch-proof); run it and retry ONCE. (The pretauri hook
  # normally prevents this — this is the belt-and-braces path.)
  if grep -q "MODULE_NOT_FOUND" "$BUILD_LOG" 2>/dev/null; then
    warn "native-module arch mismatch — running scripts/build-doctor.sh, then retrying…"
    bash "$ROOT/scripts/build-doctor.sh" || die "build-doctor could not repair the toolchain — see its output."
    build || die "build still failing after build-doctor — see $BUILD_LOG."
  else
    die "build failed — see $BUILD_LOG."
  fi
fi

[ -d "$APP_SRC" ] || die "build succeeded but $APP_SRC is missing — check the build log's printed bundle path ($BUILD_LOG); Cargo's target dir may have been redirected (AGENTS.md)."

# 4) Install via the rename dance. macOS holds a write lock on a RUNNING app's
#    binary; renaming the old bundle aside first lets the fresh copy land. NEVER
#    cp/rm over the running app (AGENTS.md build/deploy step 1).
#
#    🔴 Do NOT `rm -rf` the .old bundle while the app is still running from it.
#    After the mv, the running process is backed by $APP_DST.old on disk. Deleting
#    that bundle leaves the process with NO resolvable code identity
#    (errSecCSUnsigned / "Failed to copy signing info"), and macOS's System Policy
#    check can then no longer match the app against its TCC grant for ~/Documents.
#    The kernel denies the protected folder to the app AND to every process it
#    spawns, so PTY shells get EPERM from getcwd(): the zsh prompt degrades to "."
#    and git fails with "Unable to read current working directory". Confirmed
#    2026-09-16 from kernel "System Policy: zsh(pid) deny(1) file-read-data
#    /Users/…/Documents" denials; it survives a relaunch and only clears when the
#    bundle identity is re-validated. The .old bundle is instead reaped at the
#    START of the next deploy (below), when nothing is executing from it.
if pgrep -f "/Applications/ChatOSS.app" >/dev/null 2>&1; then
  warn "ChatOSS is running — the rename dance handles the lock, but you MUST ⌘Q and relaunch afterward to run the new binary."
fi
log "installing → $APP_DST (rename dance)…"
[ -d "$APP_DST.old" ] && rm -rf "$APP_DST.old"
[ -d "$APP_DST" ] && mv "$APP_DST" "$APP_DST.old"
# ditto (not cp -R) is Apple's supported way to copy a signed bundle: it preserves
# xattrs, ACLs and resource forks, so the signature envelope stays intact.
ditto "$APP_SRC" "$APP_DST"
if [ -d "$APP_DST.old" ]; then
  if pgrep -f "/Applications/ChatOSS.app" >/dev/null 2>&1; then
    warn "leaving $APP_DST.old in place — the running app is still backed by it; deleting it now would cut off its ~/Documents access. It is removed at the start of the next deploy."
  else
    rm -rf "$APP_DST.old"
  fi
fi

pack_dev_apps

VERSION="$(/usr/bin/mdls -name kMDItemVersion -raw "$APP_DST" 2>/dev/null || echo '?')"
log "DONE — installed ChatOSS $VERSION to $APP_DST"
warn "Next: fully QUIT ChatOSS (⌘Q) and relaunch — macOS keeps the old binary running otherwise."
log  "Then exercise native surfaces (drag dev/native-selftest.aip or dev/pagecow.aip onto the Apps app)."
