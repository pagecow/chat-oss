#!/bin/bash
# build-doctor.sh — make node-native tooling ARCH-PROOF on this machine.
#
# THE DISEASE (why agents kept losing sessions to this): this Mac has MULTIPLE
# Node installs with DIFFERENT CPU architectures on various PATHs — nvm v24/v22
# are arm64, nvm v12 and /usr/local/bin/node are Intel x64 (Rosetta). esbuild
# (used by tsx) and @tauri-apps/cli load a NATIVE package that must match the
# arch of the node PROCESS that runs them (`node -p process.arch`), NOT the
# machine. Different agent surfaces resolve different nodes, and a plain
# `npm install`/`npm ci` keeps only the current node's arch — so node_modules
# flip-flops with whoever installed last, and the next session dies with
# `MODULE_NOT_FOUND` in @tauri-apps/cli (instant, unexplained exit 1) or
# esbuild's "installed for another platform" error.
#
# THE CURE: install BOTH darwin-arm64 AND darwin-x64 native packages for
# esbuild + @tauri-apps/cli + rollup (version-matched to what's in node_modules). With
# both present, EVERY node on this machine works, no matter which agent or
# shell ran npm last. The natives are fetched as tarballs and UNPACKED in
# place — deliberately not `npm install`: npm re-resolves the WHOLE tree on
# every install, and with --no-package-lock it ignores the committed
# lockfile, which silently drifted node_modules ahead of package-lock.json
# (react 19.3.0 vs 19.2.7; @tauri-apps 2.12 vs the 2.11 Rust crates — the
# latter hard-fails `tauri build`'s version preflight). Pack+unpack touches
# only the target folder. A fresh NPM_CONFIG_CACHE still avoids the
# x64-poisoned default cache (see AGENTS.md).
#
# Idempotent and fast (<2s when healthy). Runs automatically before every
# `npm run tauri …` (the "pretauri" script). Run it manually after any
# `npm install` / `npm ci` (they prune the extra arch) and before `npx tsx`
# test runs in a fresh session:   bash scripts/build-doctor.sh
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail() { echo "build-doctor: ERROR — $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "no node on PATH"
command -v npm >/dev/null 2>&1 || fail "no npm on PATH"
ARCH="$(node -p process.arch)"
echo "build-doctor: node $(command -v node) (process.arch: $ARCH, machine: $(uname -m))"
[ -d node_modules ] || fail "node_modules missing — run 'npm install' in $ROOT first"

# ensure_native <version-source-pkg> <native-pkg-stem>
# Ensures BOTH <stem>-arm64 and <stem>-x64 are present, version-matched to the
# installed base package. NOTE the two families compose differently:
#   esbuild →  @esbuild/darwin-arm64      (scoped, slash)
#   tauri   →  @tauri-apps/cli-darwin-arm64 (dash)
# so the stem includes everything up to the final -<arch>.
# fetch_native <scoped-pkg@version> <dest-dir>
# Fetch ONE native package as a tarball and unpack it into place. NOT
# `npm install`: installing re-resolves the WHOLE tree (and with
# --no-package-lock it ignores the lockfile), which drifted node_modules past
# package-lock.json and broke `tauri build` (2026-09-30). Pack+unpack touches
# only the destination folder.
fetch_native() {
    local pkg="$1" dest="$2" tmp
    tmp="$(mktemp -d)"
    if ! NPM_CONFIG_CACHE="$(mktemp -d)" npm pack "$pkg" --pack-destination "$tmp" --silent >/dev/null; then
        rm -rf "$tmp"
        fail "npm pack ${pkg} failed — check network, then re-run"
    fi
    rm -rf "$dest"
    mkdir -p "$dest"
    tar -xzf "$tmp"/*.tgz -C "$dest" --strip-components 1
    rm -rf "$tmp"
    [ -f "$dest/package.json" ] || fail "unpack of ${pkg} produced no package.json"
}

ensure_native() {
    local base="$1" stem="$2" ver pkg dest
    ver="$(node -p "require('./node_modules/${base}/package.json').version" 2>/dev/null || true)"
    if [ -z "$ver" ]; then
        echo "build-doctor: ${base} not installed here — skipping"
        return 0
    fi
    for a in arm64 x64; do
        pkg="${stem}-${a}"
        dest="node_modules/${pkg}"
        if [ ! -d "$dest" ]; then
            echo "build-doctor: adding ${pkg}@${ver} (pack + unpack — npm install would re-resolve the tree)"
            fetch_native "${pkg}@${ver}" "$dest"
        fi
    done
    echo "build-doctor: ${base}@${ver} — darwin-arm64 + darwin-x64 present"
}

ensure_native "esbuild" "@esbuild/darwin"
ensure_native "@tauri-apps/cli" "@tauri-apps/cli-darwin"
# rollup has the SAME npm optional-dependency disease, and it bites the DEV
# SERVER rather than the build: `npm run dev` dies with "Cannot find module
# @rollup/rollup-darwin-arm64" the moment node_modules was last installed by
# the other arch. Same cure.  →  @rollup/rollup-darwin-arm64 (dash)
ensure_native "rollup" "@rollup/rollup-darwin"

# Prove both tools actually load under THIS node (the coin-flip's victims).
"./node_modules/.bin/esbuild" --version >/dev/null 2>&1 || fail "esbuild still won't run under $ARCH node"
npx --no-install tauri --version >/dev/null 2>&1 || fail "@tauri-apps/cli still won't load under $ARCH node"

echo "build-doctor: OK — toolchain is arch-proof for every node on this machine"
