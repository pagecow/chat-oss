#!/usr/bin/env bash
# The Tauri universal build (--target universal-apple-darwin) compiles every
# [[bin]] target of the crate for BOTH arches but only lipos the MAIN binary
# (chat-oss) into target/universal-apple-darwin/release/. The chatoss CLI
# binary must be lipo'd there too, or the bundler fails with:
#   Failed to copy binary from ".../target/universal-apple-darwin/release/chatoss": does not exist
#
# It must ALSO be Developer-ID signed here: the bundler copies it into
# ChatOSS.app/Contents/MacOS but never signs secondary binaries, so bundle
# signing fails with "code object is not signed at all / In subcomponent:
# .../chatoss" — and notarization would reject the unsigned binary anyway.
# A signature embedded in the file travels with it through the bundler's copy.
#
# Run this AFTER a universal build has produced the per-arch binaries, then
# re-run the tauri build (cargo is cached, so the second run just bundles).
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
A=target/aarch64-apple-darwin/release/chatoss
X=target/x86_64-apple-darwin/release/chatoss
[ -f "$A" ] || { echo "missing $A — run the universal tauri build first" >&2; exit 1; }
[ -f "$X" ] || { echo "missing $X — run the universal tauri build first" >&2; exit 1; }
# Each per-arch slice carries a linker ad-hoc signature; lipo'ing two signed
# slices yields a file codesign refuses to re-sign. Strip copies (leave the
# per-arch build outputs untouched), then lipo.
TMP_A="$(mktemp -t chatoss-a64)"
TMP_X="$(mktemp -t chatoss-x64)"
cp "$A" "$TMP_A"; cp "$X" "$TMP_X"
codesign --remove-signature "$TMP_A" 2>/dev/null || true
codesign --remove-signature "$TMP_X" 2>/dev/null || true
lipo -create "$TMP_A" "$TMP_X" -output target/universal-apple-darwin/release/chatoss
rm -f "$TMP_A" "$TMP_X"
# lipo's output can land with a non-executable mode (observed 0600); the
# bundler preserves that mode into ChatOSS.app/Contents/MacOS and the
# updater tarball, shipping a chatoss the user cannot execute. Force 755
# so "chatoss launch …" works from the installed app.
chmod 755 target/universal-apple-darwin/release/chatoss
# Developer-ID sign with hardened runtime so bundling + notarization both pass.
IDENTITY="${APPLE_SIGNING_IDENTITY:-Developer ID Application: Native Notify, INC (Q66FQ33N96)}"
codesign --force -s "$IDENTITY" --options runtime target/universal-apple-darwin/release/chatoss
# sed consumes the whole stream, so pipefail can't SIGPIPE-abort us here
# (head -4 closes the pipe early and killed this script once).
codesign -dv target/universal-apple-darwin/release/chatoss 2>&1 | sed -n '1,4p'
ls -la target/universal-apple-darwin/release/chatoss
test -x target/universal-apple-darwin/release/chatoss || { echo "chatoss is not executable — refusing" >&2; exit 1; }
echo "lipo'd + signed chatoss -> target/universal-apple-darwin/release/chatoss"