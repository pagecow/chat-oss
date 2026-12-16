// The BYOK plan is RETIRED (v1.38.0) — source-assertion pins.
//
// Bring-your-own-key is part of the free, open-source app, so there is no "BYOK
// plan" to show anywhere. The web app still reports tier 'byok' for its few legacy
// holders (older desktop builds depend on it); lib/cloud.ts normalizeAccountStatus
// turns that into a plain Free account (cloudAccountStatus.test.ts). These pins make
// sure no surface grows a BYOK-plan branch back, and that the Free-tier upgrade
// path (for ChatOSS Cloud) is still there:
//   • The three cloud-usage popovers (ContextGauge, ModelsChatPane, ChatPanel) have
//     no "BYOK plan" row — a Free user gets the Upgrade CTA for ChatOSS Cloud.
//   • CloudLoginSheet has no BYOK copy / "Manage plan" branch.
//   • Settings → Usage / the account block have no BYOK, lifetime or device-limit UI.
//   • Nothing in src/ reads `tier.id === 'byok'` or the retired `byok` status payload.
//
// Run: npx tsx src/components/byokSurfaces.test.ts

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const read = (rel: string): string => readFileSync(join(HERE, rel), 'utf8');

const contextGauge = read('../code/pane/ContextGauge.tsx');
const modelsChatPane = read('../models/ModelsChatPane.tsx');
const chatPanel = read('./ChatPanel.tsx');
const cloudLoginSheet = read('./CloudLoginSheet.tsx');
const settingsModal = read('./SettingsModal.tsx');
const cloudTs = read('../lib/cloud.ts');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. The three cloud-usage popovers: the free-tier Upgrade CTA only ───────
for (const [name, source] of [
    ['ContextGauge', contextGauge],
    ['ModelsChatPane', modelsChatPane],
    ['ChatPanel', chatPanel],
] as const) {
    ok(!source.includes("'byok'"), `${name}: no BYOK-plan branch in the usage popover`);
    ok(!source.includes('BYOK plan'), `${name}: nothing labels a "BYOK plan"`);
    ok(
        source.includes('ctxpop-cloud-cta') && source.includes('ctxpop-cloud-upgrade'),
        `${name}: the free-tier Upgrade CTA (for ChatOSS Cloud) must still exist`,
    );
}

// ── 2. CloudLoginSheet ──────────────────────────────────────────────────────
ok(!cloudLoginSheet.includes('isByok'), 'CloudLoginSheet: no BYOK branch');
ok(
    !cloudLoginSheet.includes('Your BYOK plan') && !cloudLoginSheet.includes('your own keys)'),
    'CloudLoginSheet: no BYOK-plan copy',
);
ok(
    cloudLoginSheet.includes("const isFree = status?.tier.cloudModelGate === 'none';"),
    'CloudLoginSheet: a gate-none account is simply Free (gets the "Choose a plan" CTA)',
);
ok(cloudLoginSheet.includes('Choose a plan'), 'CloudLoginSheet: Free users still get "Choose a plan"');

// ── 3. Settings → Usage + the sidebar account block ─────────────────────────
for (const needle of ['byok', 'BYOK plan', 'BYOK Lifetime', 'device limit', 'Manage devices', 'deviceLimit']) {
    ok(
        !new RegExp(needle, 'i').test(
            // The API Keys panel legitimately says "bring your own API keys"; only
            // the plan/usage/account code is checked, so cut that panel out.
            settingsModal.replace(/const renderApiKeys[\s\S]*?\n    };\n/, ''),
        ),
        `SettingsModal: no "${needle}" in the plan/usage/account UI`,
    );
}

// ── 4. The wire boundary retires the plan; nothing else reads it ────────────
ok(cloudTs.includes("export type TierId = 'free' | 'plus' | 'max';"), "TierId has no 'byok' member");
ok(cloudTs.includes("byok: 'free'"), "normalizeAccountStatus maps the retired 'byok' plan to 'free'");

const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full, out);
        else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.ts$/.test(entry)) out.push(full);
    }
    return out;
};
const offenders = walk(SRC).filter((file) => {
    const text = readFileSync(file, 'utf8');
    return /tier\.id === 'byok'|\.byok\?\.|status\.byok\b|cloudStatus\??\.byok\b/.test(text);
});
ok(offenders.length === 0, `no source file reads the retired BYOK plan/payload (found: ${offenders.join(', ')})`);

console.log(`All ${n} retired-BYOK-plan checks passed`);
