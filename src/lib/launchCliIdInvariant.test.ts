// Run: npx tsx src/lib/launchCliIdInvariant.test.ts
//
// 🚀 Postmortem card 14 — the id == binary invariant, pinned.
//
// WHY THIS TEST EXISTS. The launch CLI ids used to drift from the binaries they
// name: the catalog id was "claude-code" while the binary on PATH is `claude`.
// Nothing failed loudly — the CLI still launched (the Rust side had a private
// id→binary map) — but every availability check that probed PATH for THE ID
// answered "not installed", and each new seam had to remember the private
// mapping or silently break (the packaged self-test hit exactly that). The
// fix is the INVARIANT: the id IS the binary name, everywhere, with the legacy
// spelling kept as an explicit alias.
//
// This file pins BOTH halves of the system to each other:
//   • the webview catalog (LAUNCH_CLIS in src/lib/launchTools.ts) — what the
//     tool schemas advertise, what Launch mode spawns;
//   • the Rust launch CLI (LAUNCH_TARGETS + target_binary +
//     LAUNCH_TARGET_ALIASES in src-tauri/src/launch.rs) — what `chatoss
//     launch <id>` accepts and what binary it resolves on PATH.
//
// Reading the Rust source from disk (the same source-pinning trick
// launch.rs's own tests use with include_str!) means a rename on either side
// without the other fails THIS test — the drift that motivated card 14 can
// never ship silently again.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LAUNCH_CLIS, LAUNCH_CLI_ALIASES, normalizeLaunchCli, type LaunchCli } from './launchTools';
import { SELF_TEST_CLIS, selfTestCliBinary } from './selfTest';

const RUST_LAUNCH_RS = fileURLToPath(new URL('../../src-tauri/src/launch.rs', import.meta.url));
const rust = readFileSync(RUST_LAUNCH_RS, 'utf8');

// ── Parse the Rust side ──────────────────────────────────────────────────────

const rustTargets = (() => {
    const match = rust.match(/pub const LAUNCH_TARGETS:\s*\[&str;\s*\d+\]\s*=\s*\[([^\]]*)\]/);
    assert.ok(match, 'LAUNCH_TARGETS is defined in launch.rs');
    return match[1]
        .split(',')
        .map((entry) => entry.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
})();

const rustAliases: Array<[string, string]> = (() => {
    const match = rust.match(/pub const LAUNCH_TARGET_ALIASES:\s*\[\(&str,\s*&str\);\s*\d+\]\s*=\s*\[([^\]]*)\]\s*;/);
    assert.ok(match, 'LAUNCH_TARGET_ALIASES is defined in launch.rs');
    const pairs = match[1].match(/\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\)/g) ?? [];
    return pairs.map((pair) => {
        const [alias, canonical] = (pair.match(/"([^"]+)"/g) ?? []).map((s) => s.slice(1, -1));
        return [alias, canonical] as [string, string];
    });
})();

const rustTargetBinary = (target: string): string => {
    const body = rust.slice(
        rust.indexOf('pub fn target_binary'),
        rust.indexOf('pub fn target_install_hint'),
    );
    const arms = [...body.matchAll(/(.+?)\s*=>\s*"([^"]*)"/g)];
    for (const arm of arms) {
        const left = [...arm[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        if (left.includes(target)) return arm[2];
    }
    return '';
};

// ── 1. The catalog ids ARE the binary names ──────────────────────────────────
//
// For every catalog entry: the id must resolve to ITSELF as its binary. This
// is the invariant — availability checks (the packaged self-test's probe,
// anything else that asks "is <id> installed?") may use the id verbatim and
// stay correct.

assert.deepEqual(
    LAUNCH_CLIS.map((cli) => cli.id),
    ['opencode', 'claude', 'codex'],
    'the catalog lists the three coding CLIs under their binary names',
);
for (const cli of LAUNCH_CLIS) {
    assert.equal(
        cli.launchTarget,
        cli.id,
        `"${cli.id}": the launch target is the id (no private id→target map)`,
    );
    assert.equal(
        rustTargetBinary(cli.id),
        cli.id,
        `"${cli.id}" resolves to ITSELF on PATH in launch.rs target_binary — id == binary (card 14)`,
    );
    assert.equal(
        normalizeLaunchCli(cli.id),
        cli.id,
        `"${cli.id}" round-trips through normalizeLaunchCli`,
    );
}

// ── 2. The two catalogs describe the same set of CLIs ────────────────────────
//
// The webview catalog and the Rust LAUNCH_TARGETS must never diverge: a CLI
// the schemas advertise that `chatoss launch` refuses is the term-coder bug
// (a dropdown listing tools the launcher cannot start), and a Rust target
// with no catalog entry has no install hint, label, or Settings option.

assert.deepEqual(
    rustTargets,
    [...LAUNCH_CLIS.map((cli) => cli.id)],
    'launch.rs LAUNCH_TARGETS and the webview LAUNCH_CLIS list the same ids in the same order',
);

// The self-test spawns by id; those ids must be exactly the catalog ids.
assert.deepEqual(
    [...SELF_TEST_CLIS],
    [...LAUNCH_CLIS.map((cli) => cli.id)],
    'SELF_TEST_CLIS spawn the catalog ids (the suite spawns by id, card 14)',
);

// ── 3. Every alias resolves, on BOTH sides, onto a canonical id ─────────────
//
// The alias is the compat contract: `chatoss launch claude-code`, a saved
// Settings preference, a model that names the old id — all must resolve onto
// the SAME CLI, and never onto a binary that does not exist.

assert.deepEqual(
    Object.entries(LAUNCH_CLI_ALIASES).map(([alias, canonical]) => [alias, canonical] as [string, string]),
    rustAliases,
    'the TS alias map and the Rust LAUNCH_TARGET_ALIASES are the same mapping',
);
for (const [alias, canonical] of rustAliases) {
    assert.ok(
        LAUNCH_CLIS.some((cli) => cli.id === canonical),
        `alias "${alias}" points at a real catalog entry ("${canonical}")`,
    );
    assert.equal(
        rustTargetBinary(alias),
        rustTargetBinary(canonical),
        `the alias "${alias}" resolves the SAME binary as "${canonical}"`,
    );
    assert.equal(normalizeLaunchCli(alias), canonical, `normalizeLaunchCli("${alias}") → "${canonical}"`);
    // The availability seam: probing the alias must ask PATH for the real
    // binary, never a binary literally named after the old id.
    assert.equal(selfTestCliBinary(canonical as LaunchCli), rustTargetBinary(alias), 'the self-test binary probe agrees');
}

console.log(
    `launchCliIdInvariant: id == binary holds for ${LAUNCH_CLIS.length} CLIs across both catalogs` +
        ` (+${rustAliases.length} alias${rustAliases.length === 1 ? '' : 'es'} resolving)`,
);