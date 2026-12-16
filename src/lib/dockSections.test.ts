// Run: npx tsx src/lib/dockSections.test.ts
//
// Unit tests for the pure dock "running" section selector (src/lib/dockSections.ts).
// The dock renders a pill for every installed app whose dockVisible is true. An
// external app that is OPEN (running) but hidden from the dock (dockVisible
// false) has no pill, so without this helper the user could not see or click
// back to it. These tests lock the exact selection: which open apps land in the
// divided "running" section, and which are deliberately excluded (no duplicate
// of an app that already has its own pill).
//
// The helper is dependency-free (no React, no stores), so it loads standalone
// under tsx — same pattern as src/code/turn/*.test.ts.

import assert from 'node:assert/strict';
import { openButNotDocked, type InstalledAppLike } from './dockSections';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.deepEqual(actual, expected, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

// A small registry builder. Only the fields the helper reads are required.
const app = (
    module: string,
    extra: Partial<InstalledAppLike> = {},
): InstalledAppLike => ({ module, dockVisible: true, ...extra });

console.log('openButNotDocked — empty inputs return an empty list (no divider renders)');
{
    eq(openButNotDocked([], []), [], 'no open apps + no installed apps → []');
    eq(openButNotDocked([], [app('com.x.a')]), [], 'open apps empty → [] even with installed apps');
}

console.log('openButNotDocked — a hidden external app that is open lands in the running section');
{
    const installed = [app('com.example.notepad', { origin: 'external', dockVisible: false, name: 'Notepad', icon: 'data:png' })];
    const out = openButNotDocked(['com.example.notepad'], installed);
    eq(out.length, 1, 'one running-section pill');
    eq(out[0].id, 'com.example.notepad', 'pill carries the app id');
    eq(out[0].name, 'Notepad', 'pill carries the display name');
    eq(out[0].icon, 'data:png', 'pill carries the icon data URL');
}

console.log('openButNotDocked — an open app that IS dockVisible is NOT duplicated (it has its own pill)');
{
    // The whole point: a visible, running app already renders a pill in the
    // regular section, so it must NOT also appear in the running section.
    const installed = [app('com.example.notepad', { origin: 'external', dockVisible: true, name: 'Notepad' })];
    eq(openButNotDocked(['com.example.notepad'], installed), [], 'dockVisible external is excluded (no duplicate)');
}

console.log('openButNotDocked — mixed open set: only the hidden externals are returned');
{
    const installed: InstalledAppLike[] = [
        app('com.a', { origin: 'external', dockVisible: true, name: 'Visible', icon: 'iA' }), // has a pill → skip
        app('com.b', { origin: 'external', dockVisible: false, name: 'HiddenB', icon: 'iB' }), // running+hidden → include
        app('com.c', { origin: 'external', dockVisible: false, name: 'HiddenC' }), // running+hidden → include
        app('code', { dockVisible: true }), // built-in, never "open" here
    ];
    const out = openButNotDocked(['com.a', 'com.b', 'com.c'], installed);
    eq(
        out.map((a) => a.id),
        ['com.b', 'com.c'],
        'only the hidden externals are returned; the visible one is not duplicated',
    );
    eq(out[0].icon, 'iB', 'icon preserved for the first hidden app');
    ok(out[1].icon === undefined, 'icon-less hidden app has no icon (caller renders the letter fallback)');
}

console.log('openButNotDocked — preserves openAppIds order (stable, deterministic)');
{
    // App.tsx appends newly opened apps to the end of `openApps`; the running
    // section should reflect that open-order, not registry order.
    const installed: InstalledAppLike[] = [
        app('com.first', { origin: 'external', dockVisible: false, name: 'First' }),
        app('com.second', { origin: 'external', dockVisible: false, name: 'Second' }),
        app('com.third', { origin: 'external', dockVisible: false, name: 'Third' }),
    ];
    // Opened in reverse registry order.
    const out = openButNotDocked(['com.third', 'com.first', 'com.second'], installed);
    eq(
        out.map((a) => a.id),
        ['com.third', 'com.first', 'com.second'],
        'open order is preserved, regardless of registry order',
    );
}

console.log('openButNotDocked — an open id with no registry entry is skipped (uninstalled while open)');
{
    // App.tsx prunes openApps when a record vanishes, but the helper must stay
    // defensive: a dangling id must not throw or produce a nameless pill.
    const installed = [app('com.real', { origin: 'external', dockVisible: false, name: 'Real' })];
    const out = openButNotDocked(['com.real', 'com.gone'], installed);
    eq(out.length, 1, 'the uninstalled id is dropped');
    eq(out[0].id, 'com.real', 'the installed id survives');
}

console.log('openButNotDocked — a built-in id in openAppIds is skipped (only externals can be hidden)');
{
    // Built-in sections are never "open" in the .aip sense (openApps only holds
    // external ids), but guard anyway: a built-in id must not produce a pill.
    const installed: InstalledAppLike[] = [
        app('code', { dockVisible: false }), // a hidden built-in (origin absent = builtin)
        app('com.ext', { origin: 'external', dockVisible: false, name: 'Ext' }),
    ];
    const out = openButNotDocked(['code', 'com.ext'], installed);
    eq(out.map((a) => a.id), ['com.ext'], 'built-in id is skipped; only the external hidden app is returned');
}

console.log('openButNotDocked — name falls back to the id when the registry has none');
{
    const installed = [app('com.noName', { origin: 'external', dockVisible: false })];
    const out = openButNotDocked(['com.noName'], installed);
    eq(out.length, 1, 'app without a name is still returned');
    eq(out[0].name, 'com.noName', 'name falls back to the id');
    ok(out[0].icon === undefined, 'no icon when the registry carries none');
}

console.log('openButNotDocked — handles a registry with duplicate-proof ids (Map, not object)');
{
    // A hypothetical id that collides with an Object.prototype name must still
    // resolve correctly (a plain-object index would misbehave here).
    const installed = [app('constructor', { origin: 'external', dockVisible: false, name: 'Tricky' })];
    const out = openButNotDocked(['constructor'], installed);
    eq(out.length, 1, 'id colliding with a prototype name resolves via the Map');
    eq(out[0].name, 'Tricky', 'the right app is found, not a prototype artifact');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll dockSections tests passed.');