// Unit tests for loadSection — the pure decision behind which app the shell
// boots into (see src/lib/sectionState.ts, used by App.tsx). The Code app is
// the default landing section: a fresh install (nothing stored), a stored
// 'chat' (deliberately not a restore target), garbage values, and a throwing
// storage all fall back to 'code', while a stored built-in section restores.
//
// Run: npx tsx src/lib/sectionState.test.ts

import assert from 'node:assert/strict';
import { loadSection, SECTION_KEY } from './sectionState';

// Minimal localStorage stand-in so the pure loader can be exercised in node.
// The loader reads the global at CALL time, so swapping the fake between
// assertions is enough to simulate different stored states.
const setStorage = (getItem: () => string | null): void => {
    Object.defineProperty(globalThis, 'localStorage', {
        value: { getItem },
        configurable: true,
    });
};

// 1. Fresh install — nothing stored → the Code app is the default landing section.
setStorage(() => null);
assert.equal(loadSection(), 'code', 'fresh install (no stored section) must land on Code');

// 2. A stored built-in section is restored as-is.
for (const section of ['kanban', 'code', 'models', 'connect', 'apps', 'docs']) {
    setStorage(() => section);
    assert.equal(loadSection(), section, `stored '${section}' must restore`);
}

// 3. 'chat' is not a restore target — a user last on Chat lands on Code.
setStorage(() => 'chat');
assert.equal(loadSection(), 'code', "stored 'chat' must fall back to Code");

// 3b. 🔴 The DELETED Auto app (removed 2026-08-21) must not be restorable. A user
// who was last on Auto has 'auto' persisted under SECTION_KEY forever; if the
// allowlist still accepted it the shell would boot into a section that no longer
// renders anything (a blank app-shell), which is exactly the silent-misroute
// failure mode the allowlist checklist in AGENTS.md warns about. Removing an app
// means removing it from THIS allowlist too.
setStorage(() => 'auto');
assert.equal(loadSection(), 'code', "stored 'auto' (the deleted Auto app) must fall back to Code");

// 4. Garbage / malformed stored values fall back to Code.
setStorage(() => 'garbage');
assert.equal(loadSection(), 'code', 'garbage stored value must fall back to Code');

// 5. A throwing storage (private mode / unavailable) falls back to Code.
setStorage(() => {
    throw new Error('storage denied');
});
assert.equal(loadSection(), 'code', 'throwing storage must fall back to Code');

// 6. The loader reads the app's section key (the value App.tsx persists).
assert.equal(SECTION_KEY, 'chatoss.section.v1', 'SECTION_KEY must stay the persisted key');

console.log('sectionState.test.ts: all assertions passed');
