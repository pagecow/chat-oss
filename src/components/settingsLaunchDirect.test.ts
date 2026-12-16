// Regression test: Settings → Launch model switches are unavailable for a
// DIRECT default CLI.
//
// A direct CLI (e.g. "Claude Code (direct)") runs the CLI itself with its own
// sign-in and models — a Claude membership, a ChatGPT plan — so ChatOSS cannot
// enumerate or pin its models. The owner's rule: when the default coding CLI is
// a direct flavor, the two ChatOSS model switches ("Always use this chat's
// model…" and "Auto-select … by complexity") must be forced OFF and dimmed, and
// the spawn card must not offer a model selector for a direct CLI (the CLI's
// own picker decides, inside the terminal).
//
// This is rendered inside the Tauri/WKWebView host (no jsdom/Tauri in a pure
// unit test), so — like settingsOllamaDownloadLink.test.ts — the test inspects
// the shipped source files for the exact markers that make the behavior real.
//
// Run: npx tsx src/components/settingsLaunchDirect.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

const settingsModal = read('./SettingsModal.tsx');
const appCss = read('../App.css');
const spawnCard = read('../code/pane/TerminalSpawnCard.tsx');

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

console.log('Settings → Launch: model switches unavailable for a direct default CLI');
{
    // The shared delegation-fields component must accept the disabled mode.
    ok(settingsModal.includes('disabled?: boolean'), 'renderDelegationModelFields accepts a disabled option');
    ok(settingsModal.includes('disabledHint?: string'), '…and a disabledHint');

    // Both switches must render inert + dimmed while disabled.
    ok(
        settingsModal.includes('className={`field ${opts.disabled ? \'field--unavailable\' : \'\'}`}'),
        'both switch fields carry the field--unavailable dim class while disabled',
    );
    ok(
        settingsModal.includes('aria-checked={opts.disabled ? false : draft[opts.alwaysKey]}'),
        'the always-use switch reports OFF while disabled',
    );
    ok(
        settingsModal.includes('aria-checked={opts.disabled ? false : draft[opts.autoKey]}'),
        'the auto-select switch reports OFF while disabled',
    );
    ok(
        settingsModal.includes('disabled={opts.disabled}'),
        'the switches are actually disabled (cannot be turned on)',
    );

    // The complexity tier dropdowns only exist to feed auto-select — they must
    // hide while disabled too.
    ok(
        settingsModal.includes('draft[opts.autoKey] &&\n                    !opts.disabled &&'),
        'the complexity tier dropdowns do not render while disabled',
    );

    // The Launch tab must derive "direct" from the stored default CLI.
    ok(
        settingsModal.includes("draft.launchDefaultCli !== 'ask' && launchCliFlavor(draft.launchDefaultCli).direct"),
        'the Launch tab derives direct from launchDefaultCli via launchCliFlavor',
    );

    // Choosing a direct CLI must force both switches OFF in the draft.
    const onChangeSlice = settingsModal.slice(
        settingsModal.indexOf('onChange={(event) => {\n                        const next = event.target.value as LaunchCliOption'),
        settingsModal.indexOf('</select>', settingsModal.indexOf('Default coding CLI')),
    );
    ok(
        onChangeSlice.includes('launchAlwaysDefaultModel: false, launchAutoSelectModels: false'),
        'choosing a direct CLI forces both model switches OFF in the draft',
    );

    // Saving must normalize too — a stale stored ON from before this rule must
    // not survive a save while the UI shows the switches unavailable.
    ok(
        settingsModal.includes('launchAlwaysDefaultModel: false, launchAutoSelectModels: false'),
        'the Save handler normalizes both switches OFF when the default is direct',
    );

    // The reason must be said in the UI, not just enforced silently.
    ok(
        settingsModal.includes('Not available for a direct CLI'),
        'the disabled hint explains why (direct CLI owns its models)',
    );
}

console.log('App.css: the dimmed state');
{
    const ruleIdx = appCss.indexOf('.field--unavailable {');
    ok(ruleIdx !== -1, 'App.css defines .field--unavailable');
    const rule = appCss.slice(ruleIdx, appCss.indexOf('}', ruleIdx) + 1);
    ok(rule.includes('opacity: 0.55'), 'the unavailable field is dimmed (faint), not hidden');
    ok(appCss.includes('.switch:disabled {'), 'a disabled switch shows a not-allowed cursor');
}

console.log('TerminalSpawnCard: no model selector for a direct CLI');
{
    // The spawn card is the "CLI + model selector container" the owner means:
    // for a direct CLI the MODEL selector must not appear — the CLI's own picker
    // decides inside the terminal.
    ok(
        spawnCard.includes('const direct = launchCliFlavor(cli).direct;'),
        'the spawn card derives direct from the chosen CLI',
    );
    ok(
        spawnCard.includes('{!direct && (') && spawnCard.includes('subagent-spawn-field-label">Model<'),
        'the Model selector is hidden for a direct CLI',
    );
    ok(
        spawnCard.includes('model: direct ? null : model'),
        'a direct CLI answers with a null model (never a ChatOSS pin)',
    );
    // 🔴 The EFFORT is different since 2026-09-22: it reaches a direct Claude
    // Code / Codex through the CLI's own flag (directEffortFlags), so the card
    // offers it there — and hides it only where no flag exists (direct OpenCode).
    ok(
        spawnCard.includes('if (!launchCliCarriesEffort(forCli)) return [];'),
        'the Effort selector is offered only where the effort can reach the CLI',
    );
    ok(
        spawnCard.includes('effort: effort && levels.includes(effort) ? effort : null'),
        'the card answers with an effort only from the levels it offered',
    );
}

// Sanity: the assertions above actually read real content (guards against a
// silently empty read making every check pass vacuously).
assert.ok(settingsModal.length > 1000, 'SettingsModal.tsx read');
assert.ok(appCss.length > 1000, 'App.css read');
assert.ok(spawnCard.length > 1000, 'TerminalSpawnCard.tsx read');

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll Settings Launch direct-CLI tests passed.');
