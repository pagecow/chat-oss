// Regression tests for the onboarding screen (OllamaSetup):
//
// Task A — window drag on the Code app onboarding screen. The
// .code-setup-overlay covers the Code section's titlebar drag regions
// (.code-chat-titlebar / .code-tabstrip-drag), so the overlay must carry its
// own top drag strip with data-tauri-drag-region (Tauri's window-drag marker,
// the same attribute every other drag region in the app uses).
//
// Task B — onboarding is OLLAMA-FIRST (owner decision 2026-09-24: the Aug-14
// "Use ChatOSS Cloud vs Set up Ollama" chooser was reverted because pushing
// cloud sign-up at first run hurt, not helped). The screen gets Ollama
// installed/started so the user can chat with a free local model right away;
// the cloud upsell lives in the model picker instead (see
// cloudSignupBilling.test.ts). The brew install option stays gone — the only
// install path is the Download Ollama button (https://ollama.com/download).
//
// These are CSS/UI changes, so the test inspects the shipped source files for
// the exact markers that make the behavior real.
//
// Run: npx tsx src/components/onboardingSetup.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

const appTsx = read('../App.tsx');
const appCss = read('../App.css');
const ollamaSetup = read('./OllamaSetup.tsx');

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

console.log('Task A — Code onboarding overlay has a window-drag strip');
{
    const overlayIdx = appTsx.indexOf('className="code-setup-overlay"');
    ok(overlayIdx !== -1, 'App.tsx renders the .code-setup-overlay');
    const ollamaIdx = appTsx.indexOf('<OllamaSetup', overlayIdx);
    ok(ollamaIdx > overlayIdx, 'OllamaSetup renders inside the overlay');

    // The drag strip must be the overlay's FIRST child (the top strip), before
    // the chooser content, and carry Tauri's drag-region attribute.
    const overlayTop = appTsx.slice(overlayIdx, ollamaIdx);
    ok(overlayTop.includes('code-setup-drag'), 'overlay renders the .code-setup-drag strip');
    ok(overlayTop.includes('data-tauri-drag-region'), 'drag strip carries data-tauri-drag-region');
    ok(appTsx.indexOf('code-setup-drag', overlayIdx) < ollamaIdx, 'drag strip comes before the chooser content');

    // The CSS rule must exist and make the strip a real top-of-window drag
    // handle: sticky (stays grabbable when the chooser scrolls), 38px tall
    // (matching the Code titlebar it replaces), negative margin (overlays the
    // top edge without pushing the centered card down or adding a scrollbar).
    const overlayRuleIdx = appCss.indexOf('.code-setup-overlay {');
    const dragRuleIdx = appCss.indexOf('.code-setup-drag {');
    ok(overlayRuleIdx !== -1, 'App.css defines .code-setup-overlay');
    ok(dragRuleIdx > overlayRuleIdx, '.code-setup-drag rule follows the overlay rule');
    const dragRule = appCss.slice(dragRuleIdx, appCss.indexOf('}', dragRuleIdx) + 1);
    ok(dragRule.includes('position: sticky'), 'drag strip is sticky');
    ok(dragRule.includes('height: 38px'), 'drag strip is 38px tall (matches the Code titlebar)');
    ok(dragRule.includes('margin-bottom: -38px'), 'negative margin keeps the centered card layout unchanged');
}

console.log('Task B — the onboarding screen is Ollama-first');
{
    // The brew/secondary install paths stay gone.
    ok(!/brew/i.test(ollamaSetup), 'no "brew" anywhere in OllamaSetup.tsx');
    ok(!ollamaSetup.includes('Homebrew'), 'no Homebrew mention');
    ok(!ollamaSetup.includes('secondaryInstall'), 'secondary install paths removed');
    ok(!ollamaSetup.includes('install.sh'), 'no curl install script');
    ok(!ollamaSetup.includes('or install with'), 'no "or install with…" copy');

    // One focused screen per state: install → start → can't reach.
    ok(ollamaSetup.includes('Install Ollama to get started'), 'not-installed: "Install Ollama to get started"');
    ok(ollamaSetup.includes('onClick={onDownload}'), 'Download Ollama button remains');
    ok(ollamaSetup.includes('{downloadLabel}'), 'download button label remains (per-OS)');
    ok(ollamaSetup.includes('<h1>Start Ollama</h1>'), 'not-running: "Start Ollama"');
    ok(ollamaSetup.includes('onClick={onStart}'), 'Start Ollama button remains');
    ok(ollamaSetup.includes('Can&rsquo;t reach Ollama'), 'offline: "Can\'t reach Ollama"');
    ok(ollamaSetup.includes('onClick={onRecheck}'), 'Recheck connection remains');
    // The manual `ollama serve` copy command is used by the not-running/offline
    // states (it was never part of the brew path).
    ok(ollamaSetup.includes('serveCommand'), 'manual ollama serve command remains for not-running/offline');
    // The download button opens the Ollama download link.
    ok(appTsx.includes("openExternal('https://ollama.com/download')"), 'download button opens https://ollama.com/download');

    // No cloud sign-up pitch in onboarding — that lives in the model picker.
    ok(!ollamaSetup.includes('startCloudSignup'), 'no cloud sign-up button on the setup screen');
    ok(!ollamaSetup.includes('Use ChatOSS Cloud'), 'no "Use ChatOSS Cloud" choice card');
    ok(!ollamaSetup.includes('Sign up for Cloud'), 'no "Sign up for Cloud" button');
    ok(!ollamaSetup.includes('openCloudAccountPage'), 'no "Choose a plan" upsell on the setup screen');
    ok(!ollamaSetup.includes('$8'), 'no plan pricing on the setup screen');
    ok(!ollamaSetup.includes('setup-card--choice'), 'the two-card chooser layout is gone');
    // The one cloud mention: a quiet footnote so an EXISTING subscriber on a
    // fresh machine can sign in instead of installing Ollama.
    ok(ollamaSetup.includes('startCloudLogin'), 'existing-subscriber "Sign in" footnote present');
    ok(ollamaSetup.includes('className="setup-footnote"'), 'sign-in is a footnote, not a card');
    ok(ollamaSetup.includes('!cloudSignedIn && isCloudConfigured()'), 'footnote hidden once signed in');

    // BYOK-only users (API keys configured, no Ollama) keep their shortcut.
    ok(ollamaSetup.includes('customModelIds.length > 0'), 'BYOK shortcut card remains');
    ok(ollamaSetup.includes('onSelectCustomModel?.(id)'), 'BYOK models are selectable from the setup screen');
}

// Sanity: the assertions above actually read real content (guards against a
// silently empty read making every negative check pass).
assert.ok(appTsx.length > 1000, 'App.tsx read');
assert.ok(appCss.length > 1000, 'App.css read');
assert.ok(ollamaSetup.length > 1000, 'OllamaSetup.tsx read');

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll onboarding setup tests passed.');
