// Regression test for the Ollama download link in Settings → Local servers.
//
// The Local Servers panel's "Ollama server URL" field should carry a small
// helper line — "Don't have Ollama? Download it here ↗" — linking to
// https://ollama.com/download, opened through the app's external-link handler
// (openExternal from lib/desktop), matching how every other external link in
// the app opens (e.g. the onboarding Download Ollama button, the Models
// "Browse ollama.com ↗" link).
//
// This is a CSS/UI addition rendered inside the Tauri/WKWebView host (no
// jsdom/Tauri in a pure unit test), so — like onboardingSetup.test.ts — the
// test inspects the shipped source files for the exact markers that make the
// behavior real: the link copy + URL + openExternal handler in
// SettingsModal.tsx, and the inline-link style in App.css.
//
// Run: npx tsx src/components/settingsOllamaDownloadLink.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

const settingsModal = read('./SettingsModal.tsx');
const appCss = read('../App.css');

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

console.log('Settings → Local servers: Ollama download link');
{
    // The link must live inside the Local Servers panel (renderLocalServers),
    // within the "Ollama server URL" field — i.e. after the field label and
    // before the Local OpenAI-compatible servers section.
    const localIdx = settingsModal.indexOf("label: 'Local servers'");
    ok(localIdx !== -1, 'SettingsModal defines the Local servers section');

    const ollamaUrlLabelIdx = settingsModal.indexOf('Ollama server URL', localIdx);
    ok(ollamaUrlLabelIdx > localIdx, '"Ollama server URL" field exists in Local Servers');

    const openAiServersIdx = settingsModal.indexOf('Local OpenAI-compatible servers', ollamaUrlLabelIdx);
    ok(openAiServersIdx > ollamaUrlLabelIdx, 'Local OpenAI-compatible servers section follows');

    // The helper copy + link must sit between the URL field and the next section.
    const fieldSlice = settingsModal.slice(ollamaUrlLabelIdx, openAiServersIdx);
    ok(fieldSlice.includes("Don’t have Ollama?"), 'helper copy "Don’t have Ollama?" present under the URL field');
    ok(fieldSlice.includes('Download it here'), '"Download it here" link text present');
    ok(
        fieldSlice.includes("openExternal('https://ollama.com/download')"),
        'link opens https://ollama.com/download via openExternal',
    );

    // The link must be a real button (the app's inline-link pattern, e.g.
    // ConnectSection's "Get a token ↗"), not a bare <a> that would navigate
    // the webview instead of handing off to the default browser.
    ok(fieldSlice.includes('<button'), 'link is a <button> (inline-link pattern), not a navigating <a>');

    // It must reuse the shared openExternal import already in the file
    // (lib/desktop) — the same handler every other external link uses.
    ok(
        settingsModal.includes("openExternal") && settingsModal.includes("from '../lib/desktop'"),
        "SettingsModal imports openExternal from lib/desktop",
    );
}

console.log('App.css: inline-link style for the helper link');
{
    const ruleIdx = appCss.indexOf('.settings-inline-link {');
    ok(ruleIdx !== -1, 'App.css defines .settings-inline-link');
    const rule = appCss.slice(ruleIdx, appCss.indexOf('}', ruleIdx) + 1);
    // A borderless, transparent, link-colored button — matches the existing
    // connect-sheet-help button inline-link style.
    ok(rule.includes('border: none'), 'borderless (link look, not a button look)');
    ok(rule.includes('background: transparent'), 'transparent background');
    ok(rule.includes('color: var(--blue)'), 'uses the app link color (--blue)');
    ok(rule.includes('cursor: pointer'), 'clickable');
}

// Sanity: the assertions above actually read real content (guards against a
// silently empty read making every negative/positive check pass vacuously).
assert.ok(settingsModal.length > 1000, 'SettingsModal.tsx read');
assert.ok(appCss.length > 1000, 'App.css read');

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll Settings Ollama download link tests passed.');