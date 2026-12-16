// Regression test for the cloud sign-up → billing push.
//
// Owner decision (2026-09-24): onboarding is Ollama-first, and the cloud upsell
// is a set of "little things" instead — chiefly the model picker, which shows
// cloud models GREYED OUT to anyone who can't run them yet, with a push to
// create an account and choose a paid plan. After sign-up the web app lands the
// new account on the Billing tab (cloud plan or BYOK plan). What must hold:
//
//   1. "Create account" opens chatoss.ai/signup?desktop=1 (startCloudSignup) —
//      the desktop intent makes /account hand the session back after checkout.
//   2. Every "Choose a plan" / "Upgrade" action opens the BILLING tab
//      (openCloudAccountPage → /account?tab=billing), not the account overview.
//   3. The picker's locked group carries both pushes (signed out → Create
//      account + Sign in; signed in → Choose a plan) and says a PAID plan is
//      needed while local models stay free.
//   4. The login sheet offers "Create an account" to a signed-out user (the web
//      login rejects unknown emails) and its plan buttons open Billing.
//
// cloud.ts imports the desktop bridge, so — like the sibling
// onboardingSetup.test.ts — this inspects the shipped source for the exact
// markers that make the behavior real, rather than rendering components.
//
// Run: npx tsx src/components/cloudSignupBilling.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

const cloudSrc = read('../lib/cloud.ts');
const appTsx = read('../App.tsx');
const selector = read('./ModelSelector.tsx');
const loginSheet = read('./CloudLoginSheet.tsx');

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

// The body of `export const <name> = async …` up to its closing `};`, so a URL
// elsewhere in cloud.ts can't mask a regression in this function.
const fnBody = (name: string): string => {
    const start = cloudSrc.indexOf(`export const ${name} = async`);
    assert.ok(start !== -1, `${name} exists in cloud.ts`);
    const end = cloudSrc.indexOf('};', start);
    assert.ok(end > start, `${name} body is well-formed`);
    return cloudSrc.slice(start, end + 2);
};

console.log('1 — "Create account" opens the web sign-up with the desktop intent');
{
    const body = fnBody('startCloudSignup');
    ok(body.includes('/signup?desktop=1'), 'startCloudSignup opens /signup?desktop=1');
    ok(body.includes('getWebUrl()'), 'URL is built from getWebUrl()');
}

console.log('2 — "Choose a plan" / "Upgrade" open the Billing tab');
{
    const body = fnBody('openCloudAccountPage');
    ok(body.includes('account?tab=billing'), 'openCloudAccountPage opens /account?tab=billing');
    ok(!/`\$\{getWebUrl\(\)\}\/account`/.test(body), 'no bare /account in openCloudAccountPage');

    // App.tsx's shared upgrade handler (every onUpgrade in the app) routes
    // through it — not an inline openExternal to the bare account page.
    const handlerIdx = appTsx.indexOf('const handleCloudUpgrade = useCallback(');
    assert.ok(handlerIdx !== -1, 'handleCloudUpgrade exists');
    const handler = appTsx.slice(handlerIdx, appTsx.indexOf('}, []);', handlerIdx));
    ok(handler.includes('openCloudAccountPage()'), 'handleCloudUpgrade opens the Billing tab');
    ok(!handler.includes('/account`'), 'handleCloudUpgrade no longer opens the bare /account');
    ok(cloudSrc.includes('export const CLOUD_UPGRADE_URL = `${WEB_URL}/account?tab=billing`;'), 'CLOUD_UPGRADE_URL points at Billing');
}

console.log('3 — the model picker greys cloud models out with the unlock push');
{
    // Who sees the locked group: Cloud filter on, can't run cloud, cloud configured.
    ok(
        selector.includes('const showLockedCloud = cloudEnabled && !canRunCloud && isCloudConfigured();'),
        'locked group gated on !canRunCloud (signed out / free / BYOK plan)',
    );
    ok(selector.includes("const canRunCloud = cloudSignedIn && cloudGate !== 'none';"), 'canRunCloud = signed in + paid gate');
    ok(selector.includes('lockedCloudPreview(cloudModels, cloudFullCatalog)'), 'locked rows = saved + curated catalog preview');
    ok(selector.includes('className={`model-row cloud-row disabled locked-row'), 'locked rows are greyed (cloud-row disabled)');
    ok(selector.includes('aria-disabled="true"'), 'locked rows are not selectable');
    // Runnable-list gating: cloud rows only for users who can run them, and
    // Ollama Cloud tags move to the locked group for everyone else.
    ok(selector.includes('cloudEnabled && canRunCloud\n'), 'saved cloud rows join the runnable list only when runnable');
    // Ollama Cloud tags are FREE (no ChatOSS plan) — they are never locked.
    ok(!selector.includes('isOllamaCloudRow'), 'Ollama Cloud tags are never moved to the locked group');
    ok(!selector.includes('lockedOllamaCloud'), 'there is no locked Ollama Cloud group');

    // The pushes.
    const unlockIdx = selector.indexOf('<div className="model-cloud-unlock">');
    assert.ok(unlockIdx !== -1, 'the push card renders');
    const unlock = selector.slice(unlockIdx, selector.indexOf('{/* Discovery lives in the Models app', unlockIdx));
    ok(unlock.includes('Create account'), 'signed out: "Create account"');
    ok(unlock.includes('onClick={unlockCreateAccount}'), '"Create account" wired');
    ok(unlock.includes('Sign in'), 'signed out: "Sign in"');
    ok(unlock.includes('onClick={unlockSignIn}'), '"Sign in" wired');
    ok(unlock.includes('Choose a plan'), 'signed in: "Choose a plan"');
    ok(unlock.includes('onClick={unlockChoosePlan}'), '"Choose a plan" wired');
    ok(unlock.includes('paid plan'), 'copy says a paid plan is needed');
    ok(unlock.includes('Ollama Cloud'), 'copy reassures local, Ollama Cloud and API-key models stay free');
    ok(selector.includes('void startCloudSignup();'), 'Create account → startCloudSignup');
    ok(selector.includes('if (onUpgrade) onUpgrade();\n        else void openCloudAccountPage();'), 'Choose a plan → onUpgrade (Billing), with a direct fallback');
    ok(selector.includes('if (onCloudSignIn) onCloudSignIn();\n        else void startCloudLogin();'), 'Sign in → the login sheet, with a direct fallback');

    // The old signed-out explainer box is gone (replaced by the group).
    ok(!selector.includes('model-cloud-help'), 'old "Sign in to use cloud models" box removed');
}

console.log('4 — the login sheet: "Create an account" + plan buttons open Billing');
{
    ok(loginSheet.includes('startCloudSignup()'), 'signed out: "Create an account" → startCloudSignup');
    ok(loginSheet.includes('Create an account'), '"Create an account" label present');
    ok(loginSheet.includes('openCloudAccountPage()'), 'plan buttons → openCloudAccountPage');
    ok(!loginSheet.includes('/account`'), 'no bare /account link left in the login sheet');
    ok(loginSheet.includes('Choose a plan'), 'free account: "Choose a plan"');
}

// Sanity: the reads actually returned real content (guards against a silently
// empty read making every negative check vacuously pass).
assert.ok(cloudSrc.length > 1000, 'cloud.ts read');
assert.ok(appTsx.length > 1000, 'App.tsx read');
assert.ok(selector.length > 1000, 'ModelSelector.tsx read');
assert.ok(loginSheet.length > 1000, 'CloudLoginSheet.tsx read');

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll cloud-signup billing tests passed.');
