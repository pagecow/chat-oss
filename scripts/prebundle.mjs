// tauri.conf.json `build.beforeBundleCommand` — runs after cargo builds and
// BEFORE the bundler copies binaries into ChatOSS.app.
//
// 🔴 Why this exists: the Tauri universal build (--target universal-apple-darwin)
// compiles every [[bin]] target for both arches but only lipos the MAIN binary
// (chat-oss) into target/universal-apple-darwin/release/. The `chatoss` CLI has
// to be lipo'd + Developer-ID signed there by scripts/lipo-chatoss-universal.sh.
// That used to be a MANUAL step nobody invoked, so the bundler silently copied
// whatever stale `chatoss` happened to be sitting in that directory from an
// earlier build — v1.14.2 and the first v1.14.3 build both shipped a CLI binary
// from a previous day, with none of the current source in it. Wiring the step
// here makes it part of every build instead of something to remember.
//
// Cross-platform by design (golden rule 9): this runs on the Windows and Linux
// release runners too, where there is nothing to lipo — it no-ops there rather
// than failing the build. Node (not bash) because node is guaranteed present in
// every build environment; the macOS work stays in the tested bash script.

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const srcTauri = join(repo, 'src-tauri');

const log = (message) => console.log(`[prebundle] ${message}`);

if (process.platform !== 'darwin') {
    log(`platform ${process.platform} — nothing to do`);
    process.exit(0);
}

// Only the universal build needs the lipo: a plain `tauri build` bundles from
// target/release/, which cargo just rebuilt itself.
const perArch = [
    join(srcTauri, 'target/aarch64-apple-darwin/release/chatoss'),
    join(srcTauri, 'target/x86_64-apple-darwin/release/chatoss'),
];
if (!perArch.every(existsSync)) {
    log('not a universal build (per-arch chatoss binaries absent) — nothing to do');
    process.exit(0);
}

log('universal build — lipo + sign the chatoss CLI so the bundle gets THIS build');
const result = spawnSync('bash', [join(here, 'lipo-chatoss-universal.sh')], {
    stdio: 'inherit',
    cwd: repo,
});
if (result.error) {
    console.error(`[prebundle] could not run the lipo script: ${result.error.message}`);
    process.exit(1);
}
// 🔴 Fail the build rather than bundle a stale CLI. Shipping a silently
// out-of-date `chatoss` is worse than a red build: the app looks fine and the
// CLI is missing whatever the release was for.
process.exit(result.status ?? 1);
