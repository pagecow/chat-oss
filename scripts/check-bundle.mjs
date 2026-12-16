// Post-build integrity check for the production bundle.
//
// Fails the build if any emitted chunk contains a "dead-store-eliminated enum
// IIFE": `(void 0 || (x = {}))`. That shape is what esbuild's minifier produces
// when a lowered `x ||= {}` loses its `let x` — an assignment to an undeclared
// identifier that throws ReferenceError at runtime in strict-mode ESM. It shipped
// once (v1.15.0–v1.15.2) inside xterm.js's requestMode() and wedged every
// terminal that received a DECRQM query; see build.target in vite.config.ts.
//
// Plain Node, no dependencies, no shell — runs the same on macOS, Windows, Linux.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dist = process.argv[2] ?? 'dist';
const assets = join(dist, 'assets');
const minified = /\(void 0\|\|\(([A-Za-z_$][\w$]*)=\{\}\)\)/g;
const readable = /\(void 0 \|\| \(([A-Za-z_$][\w$]*) = \{\}\)\)/g;

let files;
try {
    files = readdirSync(assets).filter((name) => name.endsWith('.js'));
} catch (error) {
    console.error(`check-bundle: cannot read ${assets}: ${error.message}`);
    process.exit(1);
}

const failures = [];
for (const name of files) {
    const source = readFileSync(join(assets, name), 'utf8');
    const hits = [...source.matchAll(minified), ...source.matchAll(readable)].map((m) => m[1]);
    if (hits.length) failures.push(`${name}: assignment to undeclared ${[...new Set(hits)].join(', ')}`);
}

if (failures.length) {
    console.error('check-bundle: the production bundle contains a broken enum IIFE — it will throw ReferenceError at runtime:');
    for (const line of failures) console.error(`  ${line}`);
    console.error('check-bundle: see the build.target note in vite.config.ts. Refusing to ship this bundle.');
    process.exit(1);
}
console.log(`check-bundle: ${files.length} chunks clean.`);
