// BYOK-aware surfaces — source-assertion pins.
//
// BYOK is a PAID plan whose cloud models are intentionally locked (the user
// runs their own API keys) and which has NO cloud usage (usageCapUsd is null).
// Every surface that keys off gate 'none' / a null usage cap must therefore
// distinguish BYOK from the free tier, or a BYOK customer sees the free-tier
// "upgrade" CTA — misleading, and it pushes them toward Plus/Max they
// deliberately didn't buy.
//
// Pinned here (so a regression fails a test instead of a user):
//   • The three cloud-usage popovers (ContextGauge, ModelsChatPane, ChatPanel)
//     render a "BYOK plan — no cloud usage" row INSTEAD of the upgrade CTA.
//   • CloudLoginSheet excludes BYOK from the free-tier "Pick a plan" CTA and
//     shows BYOK copy + a "Manage plan" button instead.
//   • Settings → Usage shows BYOK copy instead of the usage bar.
//
// Run: npx tsx src/components/byokSurfaces.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(HERE, rel), 'utf8');

const contextGauge = read('../code/pane/ContextGauge.tsx');
const modelsChatPane = read('../models/ModelsChatPane.tsx');
const chatPanel = read('./ChatPanel.tsx');
const cloudLoginSheet = read('./CloudLoginSheet.tsx');
const settingsModal = read('./SettingsModal.tsx');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. The three cloud-usage popovers: BYOK row, not the upgrade CTA ────────
// The popover is copy-pasted in three files; each must branch on tier.id ===
// 'byok' BEFORE the free-tier CTA, or a BYOK user (paid, gate 'none', cap null)
// falls into "Cloud usage is a paid feature" + Upgrade.
for (const [name, source] of [
    ['ContextGauge', contextGauge],
    ['ModelsChatPane', modelsChatPane],
    ['ChatPanel', chatPanel],
] as const) {
    const byokBranch = source.indexOf("cloudStatus?.tier.id === 'byok'");
    const cta = source.indexOf('ctxpop-cloud-cta');
    ok(byokBranch !== -1, `${name}: the popover must branch on tier.id === 'byok'`);
    ok(
        byokBranch !== -1 && cta !== -1 && byokBranch < cta,
        `${name}: the BYOK branch must come BEFORE the upgrade CTA, or a BYOK user ` +
            '(paid, gate none, cap null) falls into the free-tier upgrade prompt',
    );
    ok(source.includes('BYOK plan'), `${name}: the BYOK row must label the plan`);
    ok(
        source.includes('no cloud usage'),
        `${name}: the BYOK row must say "no cloud usage" (mirrors Settings → Usage)`,
    );
    ok(
        source.includes('ctxpop-cloud-upgrade'),
        `${name}: the free-tier Upgrade button must still exist (free users keep the upgrade path)`,
    );
}

// ── 2. CloudLoginSheet: BYOK is not the free tier ───────────────────────────
{
    ok(
        cloudLoginSheet.includes("cloudModelGate === 'none' && !isByok"),
        'CloudLoginSheet: isFree must exclude BYOK, or a BYOK user gets the ' +
            '"Pick a plan to unlock cloud models" CTA',
    );
    ok(
        cloudLoginSheet.includes('Your BYOK plan runs on your own API keys — no cloud usage.'),
        'CloudLoginSheet: the BYOK hint copy must be present',
    );
    ok(
        cloudLoginSheet.includes('Manage plan'),
        'CloudLoginSheet: BYOK users get a "Manage plan" button (not "Choose a plan")',
    );
    ok(
        cloudLoginSheet.includes('None (your own keys)'),
        'CloudLoginSheet: the cloud-models row must say "None (your own keys)" for BYOK ' +
            '(userkey:: models are not local)',
    );
    ok(
        cloudLoginSheet.includes("isByok ? 'Renews' : 'Usage resets'"),
        'CloudLoginSheet: the period row must say "Renews" for BYOK (there is no usage to reset)',
    );
}

// ── 3. Settings → Usage: BYOK copy instead of the usage bar ─────────────────
{
    ok(
        settingsModal.includes("tier.id === 'byok'"),
        'SettingsModal: the Usage tab must branch on tier.id === \'byok\'',
    );
    ok(
        settingsModal.includes('BYOK plan — no cloud usage'),
        'SettingsModal: the Usage tab must show "BYOK plan — no cloud usage" instead of the usage bar',
    );
}

console.log(`All ${n} BYOK-surface checks passed`);
