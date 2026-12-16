// Scoped test for the tsx devDependency fix (esbuild arch-mismatch on `npx tsx`).
//
// Run: npx tsx tsxDevDependency.test.mjs
//
// The bug: `npx tsx <test>` resolved to the npx cache's tsx, which bundles ONE
// arch of esbuild (arm64), so the x64 node (/usr/local/bin/node) died with
// "You installed esbuild for macOS-arm64 but the current machine is x64".
//
// The fix: tsx is a local devDependency pinned to the 4.20.x line, whose
// esbuild range (~0.25.0) is satisfied by the project's TOP-LEVEL esbuild
// (0.25.x) — the exact package scripts/build-doctor.sh makes arch-proof by
// installing BOTH darwin-arm64 and darwin-x64 variants. `npx tsx` then
// resolves to node_modules/.bin/tsx and runs under ANY node on this machine.
//
// These assertions lock the invariant so a future dependency bump that
// re-nests a single-arch esbuild under node_modules/tsx fails here instead of
// in a sub-agent's shell.
//
// (Written as .mjs so it also runs in arch-limited shells where tsx cannot
// esbuild-transform .ts files — the assertions are pure JS.)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// This test file lives at the project root, so its own directory IS the root.
const root = dirname(fileURLToPath(import.meta.url));

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));

// 1. tsx is a devDependency (dev-only test runner — never ships in the app bundle).
assert.equal(pkg.devDependencies.tsx, '~4.20.6', 'package.json devDependencies must pin tsx ~4.20.6');
assert.equal(pkg.dependencies.tsx, undefined, 'tsx must NOT be a runtime dependency');

// 2. The lockfile carries tsx and its deps.
assert.equal(lock.packages['node_modules/tsx'].version, '4.20.6', 'lockfile tsx version');
assert.equal(lock.packages['node_modules/tsx'].dev, true, 'lockfile tsx must be dev');
assert.ok(lock.packages['node_modules/get-tsconfig'], 'lockfile must have get-tsconfig');
assert.ok(lock.packages['node_modules/resolve-pkg-maps'], 'lockfile must have resolve-pkg-maps');

// 3. THE arch-proof invariant: tsx's esbuild range must be satisfied by the
//    TOP-LEVEL esbuild (the one build-doctor.sh dual-arch installs). If a
//    future tsx bump wants a newer esbuild, npm nests a single-arch esbuild
//    under node_modules/tsx/node_modules/esbuild and the coin flip is back.
const tsxEsbuildRange = lock.packages['node_modules/tsx'].dependencies.esbuild;
const topEsbuild = lock.packages['node_modules/esbuild'];
assert.equal(tsxEsbuildRange, '~0.25.0', 'tsx must depend on esbuild ~0.25.0');
assert.ok(
    topEsbuild.version.startsWith('0.25.'),
    `top-level esbuild ${topEsbuild.version} must satisfy tsx's ${tsxEsbuildRange} (dedupe keeps tsx on the doctor-covered esbuild)`,
);
assert.equal(
    lock.packages['node_modules/tsx/node_modules/esbuild'],
    undefined,
    'tsx must NOT nest its own esbuild — it must dedupe onto the top-level one',
);

// 4. The npm test script no longer hardcodes the nvm v24 PATH workaround.
assert.ok(
    !pkg.scripts.test.includes('nvm'),
    'test script must not hardcode the nvm PATH workaround — local tsx is arch-proof',
);

// 5. AGENTS.md documents the new default and keeps the nvm fallback note.
const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
assert.ok(agents.includes('tsx is a local devDependency'), 'AGENTS.md must document local tsx');
assert.ok(agents.includes('Fallback if tsx is ever missing'), 'AGENTS.md must keep the nvm fallback note');

console.log('tsxDevDependency.test.mjs: all assertions passed');
