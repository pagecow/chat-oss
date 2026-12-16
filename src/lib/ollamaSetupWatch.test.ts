// Tests for onboarding auto-advance: while an Ollama setup screen is up, App.tsx
// quietly re-probes and runs the full checkOllama only when the answer changed
// (shouldRecheckOllama in lib/ollamaDetection.ts), so installing or starting
// Ollama moves the user on without a Recheck click — and a steady state (e.g. a
// leftover daemon with no install behind it) never loops the full check.
//
// Run: npx tsx src/lib/ollamaSetupWatch.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    decideOllamaStatus,
    isLocalOllamaHost,
    isOllamaSetupStatus,
    parseOllamaVersion,
    shouldRecheckOllama,
    type OllamaProbeInput,
    type OllamaStatus,
} from './ollamaDetection';

const here = path.dirname(fileURLToPath(import.meta.url));
const appTsx = readFileSync(path.join(here, '../App.tsx'), 'utf8');

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const SETUP: OllamaStatus[] = ['not-installed', 'not-running', 'offline'];

// ── The status decision the watch feeds (decideOllamaStatus) ─────────────────
const probe = (over: Partial<OllamaProbeInput>): OllamaProbeInput => ({
    versionProbe: 'ok',
    tagsProbe: 'ok',
    modelCount: 0,
    binaryFound: true,
    hostIsLocal: true,
    hasDesktopBridge: true,
    ...over,
});

check('decideOllamaStatus: running with models → online', () => {
    assert.equal(decideOllamaStatus(probe({ modelCount: 3 })), 'online');
    assert.equal(decideOllamaStatus(probe({ modelCount: 3, binaryFound: false })), 'online');
});

check('decideOllamaStatus: running with NO models → online (the download-a-model screen) only with a real install', () => {
    assert.equal(decideOllamaStatus(probe({})), 'online');
    // A leftover daemon with no install behind it → the install screen.
    assert.equal(decideOllamaStatus(probe({ binaryFound: false })), 'not-installed');
    // A remote host answers for itself; the browser preview can't check the binary.
    assert.equal(decideOllamaStatus(probe({ binaryFound: false, hostIsLocal: false })), 'online');
    assert.equal(decideOllamaStatus(probe({ binaryFound: false, hasDesktopBridge: false })), 'online');
});

check('decideOllamaStatus: unreachable → start / install / offline', () => {
    const down = { versionProbe: 'failed' as const, tagsProbe: 'skipped' as const };
    assert.equal(decideOllamaStatus(probe({ ...down, binaryFound: true })), 'not-running');
    assert.equal(decideOllamaStatus(probe({ ...down, binaryFound: false })), 'not-installed');
    assert.equal(decideOllamaStatus(probe({ ...down, hasDesktopBridge: false })), 'offline');
    // Reachable, but /api/tags failed → treated like not reachable.
    assert.equal(decideOllamaStatus(probe({ tagsProbe: 'failed', binaryFound: true })), 'not-running');
    // Something else on the port (not Ollama's /api/version payload).
    assert.equal(decideOllamaStatus(probe({ versionProbe: 'not-ollama', binaryFound: false })), 'not-installed');
});

check('parseOllamaVersion / isLocalOllamaHost', () => {
    assert.equal(parseOllamaVersion('{"version":"0.34.3"}'), '0.34.3');
    assert.equal(parseOllamaVersion('{"version":""}'), null);
    assert.equal(parseOllamaVersion('<html>'), null);
    assert.equal(isLocalOllamaHost('http://localhost:11434'), true);
    assert.equal(isLocalOllamaHost('http://127.0.0.1:11434'), true);
    assert.equal(isLocalOllamaHost('http://[::1]:11434'), true);
    assert.equal(isLocalOllamaHost('http://192.168.1.20:11434'), false);
});

// ── The watch ────────────────────────────────────────────────────────────────

check('only the three setup-screen statuses are watched', () => {
    for (const status of SETUP) assert.equal(isOllamaSetupStatus(status), true, status);
    for (const status of ['online', 'checking'] as OllamaStatus[]) {
        assert.equal(isOllamaSetupStatus(status), false, status);
        assert.equal(shouldRecheckOllama({ status, reachable: true, wasReachable: false, binaryFound: true }), false, status);
    }
});

check('Ollama coming up (unreachable → reachable) triggers the full check on every setup screen', () => {
    for (const status of SETUP) {
        assert.equal(shouldRecheckOllama({ status, reachable: true, wasReachable: false, binaryFound: null }), true, status);
    }
});

check('a steady state never re-runs the full check', () => {
    for (const status of SETUP) {
        // Still down.
        assert.equal(shouldRecheckOllama({ status, reachable: false, wasReachable: false, binaryFound: null }), false);
        // Still up (a leftover daemon the full check already judged 'not-installed').
        assert.equal(shouldRecheckOllama({ status, reachable: true, wasReachable: true, binaryFound: null }), false);
        // Went down — nothing to advance to.
        assert.equal(shouldRecheckOllama({ status, reachable: false, wasReachable: true, binaryFound: null }), false);
    }
});

check('installed-but-not-started advances "Install Ollama" (binary found on focus)', () => {
    assert.equal(
        shouldRecheckOllama({ status: 'not-installed', reachable: false, wasReachable: false, binaryFound: true }),
        true,
    );
    assert.equal(
        shouldRecheckOllama({ status: 'not-installed', reachable: false, wasReachable: false, binaryFound: false }),
        false,
    );
    // Already on "Start Ollama": a found binary is old news.
    assert.equal(
        shouldRecheckOllama({ status: 'not-running', reachable: false, wasReachable: false, binaryFound: true }),
        false,
    );
});

check('App.tsx wires the watch: cheap probe, change-only full check, paused when busy/paid', () => {
    // The full check records reachability so the watch can compare against it.
    const checkIdx = appTsx.indexOf('const checkOllama = useCallback(');
    assert.ok(checkIdx !== -1);
    const checkBody = appTsx.slice(checkIdx, appTsx.indexOf('[findReachableHost, loadModels]', checkIdx));
    assert.ok(checkBody.includes('lastOllamaReachableRef.current = !!working;'), 'checkOllama records reachability');

    // The watch effect.
    assert.ok(
        appTsx.includes(
            'const ollamaSetupWatch = isOllamaSetupStatus(ollamaStatus) && !isPaidCloudUser(cloudSignedIn, cloudGate);',
        ),
        'watch only while a setup screen can show (never for paid cloud users)',
    );
    const effectIdx = appTsx.indexOf('if (!ollamaSetupWatch || ollamaBusy) return;');
    assert.ok(effectIdx !== -1, 'paused during a manual Start/Recheck (ollamaBusy)');
    const effect = appTsx.slice(effectIdx, appTsx.indexOf('}, [ollamaSetupWatch,', effectIdx));
    assert.ok(effect.includes('await isOllamaReachableQuick(settings.ollamaHost)'), 'cheap HTTP probe each tick');
    assert.ok(effect.includes('shouldRecheckOllama({'), 'full check only on a change');
    assert.ok(effect.includes('await checkOllama(settings.ollamaHost);'), 'runs the real checkOllama');
    assert.ok(effect.includes("document.visibilityState === 'hidden'"), 'no probing while the window is hidden');
    assert.ok(effect.includes('window.setInterval(() => void tick(false), 3000)'), 'polls every 3s');
    assert.ok(effect.includes("window.addEventListener('focus', onFocus)"), 're-checks on window focus');
    assert.ok(effect.includes('await detectOllamaInstalled()'), 'focus tick checks for the ollama binary');
    assert.ok(effect.includes('window.clearInterval(id)'), 'cleans up its interval');

    // The cheap probe spawns nothing: /api/version only, no port scan.
    const quickIdx = appTsx.indexOf('const isOllamaReachableQuick = async');
    assert.ok(quickIdx !== -1);
    const quick = appTsx.slice(quickIdx, appTsx.indexOf('};', quickIdx));
    assert.ok(quick.includes('probeOllamaVersion(host, 1200)'), 'probes /api/version with a short timeout');
    assert.ok(!quick.includes('detectOllamaPorts'), 'no lsof/netstat port scan in the cheap probe');
});

console.log(`\nAll ${passed} Ollama setup-watch checks passed.`);
