// Run: npx tsx src/lib/buildFingerprint.test.ts
//
// Locks the build-fingerprint fallback contract: outside Vite (bare node /
// tsx — exactly how this file runs) the `define` globals from vite.config.ts
// do not exist, so every field must fall back to 'dev' and the line must say
// so — honest, never fabricated. Inside a Vite build the globals are replaced
// verbatim and the fingerprint describes the bundle (verified end-to-end by
// scripts/prod-parity-repro.mjs, which fails if the page is not a Vite build).

import assert from 'node:assert/strict';
import { buildFingerprint, buildFingerprintLine } from './buildFingerprint';

const fp = buildFingerprint();
assert.equal(fp.source, 'dev', 'outside Vite the fingerprint source is "dev"');
assert.equal(fp.appVersion, 'dev', 'outside Vite the app version falls back to "dev"');
assert.equal(fp.buildTarget, 'dev', 'outside Vite the build target falls back to "dev"');
assert.equal(fp.viteVersion, 'dev', 'outside Vite the Vite version falls back to "dev"');
assert.ok(
    buildFingerprintLine().startsWith('dev (not a Vite build'),
    'the one-line rendering says it is not a Vite build',
);

console.log('All buildFingerprint tests passed.');
