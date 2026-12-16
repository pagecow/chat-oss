// Run: npx tsx src/lib/appWindow.test.ts
//
// Floating .aip app windows (the manifest `window` block + the app-window label
// contract). Pure logic only — no React, no Tauri bridge.
//
// What this pins, in the order the feature can break:
//   1. A manifest with NO `window` block keeps TODAY'S inline behaviour exactly
//      (valid, and resolves to "no window") — the whole feature is opt-in, and
//      that is the assertion that has to survive every later change.
//   2. A valid block parses, and every optional field lands on its documented
//      default when omitted.
//   3. A malformed block is REJECTED with an error naming the field — a bad
//      block would otherwise produce a real OS window the user has to deal with
//      (a 12x12 always-on-top sliver with no close button).
//   4. `floating` + `supersedes` is a contradiction and is refused both at
//      validation time and (never-trust-the-record) at resolution time.
//   5. The app-window label prefix stays inside the two globs that make a shell
//      window work at all: the `main-*` capability glob (IPC) and Rust's
//      is_shell_window_label (the quit-flush handshake).

import assert from 'node:assert/strict';
import {
    APP_WINDOW_MAX_DIM,
    APP_WINDOW_MAX_TITLE,
    APP_WINDOW_MIN_DIM,
    DEFAULT_APP_WINDOW_HEIGHT,
    DEFAULT_APP_WINDOW_MIN_HEIGHT,
    DEFAULT_APP_WINDOW_MIN_WIDTH,
    DEFAULT_APP_WINDOW_WIDTH,
    floatingWindowSpecOf,
    normalizeManifest,
    opensInOwnWindow,
    resolveAppWindow,
    validateManifest,
    type AppManifest,
    type AppWindowDecl,
} from './appManifest';
import { APP_WINDOW_LABEL_PREFIX, isAppWindowLabel } from './appWindowMode';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const baseManifest = (): AppManifest => ({
    id: 'com.example.term',
    name: 'Term Coder',
    version: '1.0.0',
    description: 'A terminal app.',
    entry: 'index.html',
    capabilities: ['terminal'],
    dataStoreRequests: [],
    toolsStoreRequests: [],
    scopedDataKeys: [],
    scopedTools: [],
});

const withWindow = (windowDecl: unknown): AppManifest =>
    ({ ...baseManifest(), window: windowDecl } as unknown as AppManifest);

/** The joined errors, so an assertion can check the message actually names the
 *  field the author has to fix. */
const errorsOf = (manifest: unknown): string => validateManifest(manifest).errors.join(' | ');

// ── 1. No `window` block = today's behaviour, untouched ─────────────────────
{
    console.log('\nno "window" block — the inline behaviour must be untouched');
    const plain = baseManifest();
    eq(validateManifest(plain).valid, true, 'a manifest with no "window" block is valid');
    eq(floatingWindowSpecOf(plain), null, 'no "window" block ⇒ no floating window (opens inline)');
    eq(opensInOwnWindow(plain), false, 'opensInOwnWindow is false with no declaration');
    eq(normalizeManifest(plain).window, undefined, 'normalizeManifest does not invent a "window" block');
    // Explicitly inline: the author said no. Same result, but a legal statement.
    const inline = withWindow({ floating: false, width: 900 });
    eq(validateManifest(inline).valid, true, '{ floating: false } is a legal, explicit "inline" declaration');
    eq(floatingWindowSpecOf(inline), null, '{ floating: false } opens inline');
}

// ── 2. A valid block parses; omitted fields take their documented defaults ──
{
    console.log('\na valid "window" block parses');
    const full: AppWindowDecl = {
        floating: true,
        width: 720,
        height: 460,
        minWidth: 360,
        minHeight: 220,
        alwaysOnTop: true,
        decorations: false,
        resizable: true,
        skipTaskbar: true,
        title: 'Terminal',
    };
    const manifest = withWindow(full);
    const result = validateManifest(manifest);
    eq(result.valid, true, 'the fully-specified block is valid: ' + result.errors.join(' | '));
    const spec = floatingWindowSpecOf(manifest);
    ok(spec !== null, 'floating: true resolves to a window spec');
    eq(spec?.width, 720, 'width is carried through');
    eq(spec?.height, 460, 'height is carried through');
    eq(spec?.minWidth, 360, 'minWidth is carried through');
    eq(spec?.minHeight, 220, 'minHeight is carried through');
    eq(spec?.alwaysOnTop, true, 'alwaysOnTop is carried through');
    eq(spec?.decorations, false, 'decorations: false is carried through');
    eq(spec?.skipTaskbar, true, 'skipTaskbar is carried through');
    eq(spec?.title, 'Terminal', 'the declared title wins');
    eq(opensInOwnWindow(manifest), true, 'opensInOwnWindow is true for a floating app');
    eq(normalizeManifest(manifest).window?.floating, true, 'normalizeManifest preserves the block');

    console.log('omitted fields fall back to the documented defaults');
    const minimal = withWindow({ floating: true });
    eq(validateManifest(minimal).valid, true, '{ floating: true } alone is valid');
    const defaults = floatingWindowSpecOf(minimal);
    eq(defaults?.width, DEFAULT_APP_WINDOW_WIDTH, `width defaults to ${DEFAULT_APP_WINDOW_WIDTH}`);
    eq(defaults?.height, DEFAULT_APP_WINDOW_HEIGHT, `height defaults to ${DEFAULT_APP_WINDOW_HEIGHT}`);
    eq(defaults?.minWidth, DEFAULT_APP_WINDOW_MIN_WIDTH, 'minWidth defaults');
    eq(defaults?.minHeight, DEFAULT_APP_WINDOW_MIN_HEIGHT, 'minHeight defaults');
    eq(defaults?.alwaysOnTop, false, 'alwaysOnTop defaults to false — floating, not intrusive');
    // 🔴 Decorations default to TRUE: an undecorated window has no system close
    // button, so the default must be the one that always has a way out.
    eq(defaults?.decorations, true, 'decorations default to true (the window keeps a system close button)');
    eq(defaults?.resizable, true, 'resizable defaults to true');
    eq(defaults?.skipTaskbar, false, 'skipTaskbar defaults to false');
    eq(defaults?.title, 'Term Coder', "the title defaults to the app's name");
}

// ── 3. A malformed block is rejected, with the field named ──────────────────
{
    console.log('\na malformed "window" block is rejected with a clear error');
    for (const junk of ['yes', 42, true, [], null] as unknown[]) {
        const errors = errorsOf(withWindow(junk));
        eq(validateManifest(withWindow(junk)).valid, false, `window: ${JSON.stringify(junk)} is rejected`);
        ok(errors.includes('"window" must be an object'), `the error says it must be an object: ${errors}`);
    }

    eq(validateManifest(withWindow({})).valid, false, 'a block with no "floating" is rejected (ambiguous)');
    ok(errorsOf(withWindow({})).includes('floating'), 'the error names "floating"');
    eq(validateManifest(withWindow({ floating: 'true' })).valid, false, 'floating must be a real boolean');

    // Dimensions: below the usable minimum, above the sanity ceiling, and not a
    // number at all. A 12x12 window cannot even render the app's own titlebar.
    for (const bad of [12, 0, -400, APP_WINDOW_MAX_DIM + 1, Number.NaN, Number.POSITIVE_INFINITY, '720']) {
        const manifest = withWindow({ floating: true, width: bad });
        eq(validateManifest(manifest).valid, false, `width ${String(bad)} is rejected`);
        ok(errorsOf(manifest).includes('"window".width'), 'the error names "window".width');
    }
    eq(
        validateManifest(withWindow({ floating: true, height: APP_WINDOW_MIN_DIM - 1 })).valid,
        false,
        `height below ${APP_WINDOW_MIN_DIM} is rejected`,
    );
    eq(
        validateManifest(withWindow({ floating: true, width: APP_WINDOW_MIN_DIM, height: APP_WINDOW_MAX_DIM })).valid,
        true,
        'the extremes of the accepted range are accepted',
    );

    // A minimum larger than the initial size is a contradiction.
    const contradiction = withWindow({ floating: true, width: 400, minWidth: 900 });
    eq(validateManifest(contradiction).valid, false, 'minWidth > width is rejected');
    ok(errorsOf(contradiction).includes('cannot be larger than'), 'the error explains the contradiction');
    eq(
        validateManifest(withWindow({ floating: true, height: 300, minHeight: 700 })).valid,
        false,
        'minHeight > height is rejected',
    );

    for (const field of ['alwaysOnTop', 'decorations', 'resizable', 'skipTaskbar']) {
        const manifest = withWindow({ floating: true, [field]: 'yes' });
        eq(validateManifest(manifest).valid, false, `${field} must be a boolean`);
        ok(errorsOf(manifest).includes(`"window".${field}`), `the error names "window".${field}`);
    }

    eq(validateManifest(withWindow({ floating: true, title: '' })).valid, false, 'an empty title is rejected');
    eq(validateManifest(withWindow({ floating: true, title: 7 })).valid, false, 'a non-string title is rejected');
    eq(
        validateManifest(withWindow({ floating: true, title: 'x'.repeat(APP_WINDOW_MAX_TITLE + 1) })).valid,
        false,
        'an absurdly long title is rejected',
    );

    // Forward compatibility: an unknown key inside the block must NOT fail the
    // install, or an older ChatOSS refuses an app a newer build understands.
    eq(
        validateManifest(withWindow({ floating: true, transparencyMode: 'vibrant' })).valid,
        true,
        'an unknown key inside "window" is tolerated (forward compatible)',
    );
}

// ── 4. floating + supersedes is a contradiction ─────────────────────────────
{
    console.log('\n"floating" cannot be combined with "supersedes"');
    const clash = { ...withWindow({ floating: true }), supersedes: ['code'] } as unknown as AppManifest;
    eq(validateManifest(clash).valid, false, 'floating + supersedes is rejected');
    ok(errorsOf(clash).includes('supersedes'), 'the error names supersedes: ' + errorsOf(clash));
    // Never trust the record: a hand-edited manifest that carries both degrades
    // to INLINE (the built-in slot it claims must keep working) rather than
    // producing a floating window with a superseded section behind it.
    eq(floatingWindowSpecOf(clash), null, 'a stored clash degrades to inline, not to a broken dock');
    // A superseding app with no window block is of course still fine.
    const superseder = { ...baseManifest(), supersedes: ['code'] } as unknown as AppManifest;
    eq(validateManifest(superseder).valid, true, 'supersedes alone is still valid');
}

// ── 5. Never trust the record: resolution clamps instead of throwing ────────
{
    console.log('\nresolveAppWindow clamps a junk record instead of throwing');
    const junk = resolveAppWindow(
        {
            floating: true,
            width: 5,
            height: -3,
            minWidth: 99999,
            minHeight: 99999,
            title: 'x'.repeat(400),
        } as AppWindowDecl,
        'Fallback Name',
    );
    eq(junk.width, APP_WINDOW_MIN_DIM, 'an absurdly small width clamps up to the usable minimum');
    eq(junk.height, APP_WINDOW_MIN_DIM, 'a negative height clamps up to the usable minimum');
    ok(junk.minWidth <= junk.width, 'minWidth never exceeds width after clamping');
    ok(junk.minHeight <= junk.height, 'minHeight never exceeds height after clamping');
    eq(junk.title.length, APP_WINDOW_MAX_TITLE, 'an over-long title is truncated, not rejected, at resolve time');
    const overSized = resolveAppWindow({ floating: true, width: 99999, height: 99999 }, 'X');
    eq(overSized.width, APP_WINDOW_MAX_DIM, 'an absurd width clamps down to the ceiling');
    eq(overSized.height, APP_WINDOW_MAX_DIM, 'an absurd height clamps down to the ceiling');
    eq(resolveAppWindow(undefined, 'Only A Name').title, 'Only A Name', 'an absent decl still yields a usable spec');
    eq(resolveAppWindow(undefined, '').title, 'App', 'a nameless app still gets a window title');
    // A junk block (not even an object) must resolve to "inline", never throw.
    eq(floatingWindowSpecOf(withWindow('yes')), null, 'a junk stored block degrades to inline');
    eq(floatingWindowSpecOf(withWindow([])), null, 'an array stored block degrades to inline');
}

// ── 6. The label contract ───────────────────────────────────────────────────
{
    console.log('\nthe app-window label stays inside the shell-window globs');
    // 🔴 Both of these are enforced elsewhere in code we cannot import here:
    //   • capabilities glob ["main", "main-*"] — IPC, without which the bridge
    //     cannot work at all; and
    //   • main.rs is_shell_window_label() — the quit-flush handshake.
    // Assert the prefix satisfies both rules as they are written there.
    ok(APP_WINDOW_LABEL_PREFIX.startsWith('main-'), 'the prefix is inside the "main-*" capability glob (IPC)');
    // The Rust rule, applied verbatim: label == "main" || label.starts_with("main-").
    const isShellWindowLabel = (label: string): boolean => label === 'main' || label.startsWith('main-');
    ok(
        isShellWindowLabel(`${APP_WINDOW_LABEL_PREFIX}2`),
        'an app-window label satisfies is_shell_window_label (so it flushes on close/quit)',
    );
    ok(!isShellWindowLabel('chatoss-webview-3'), 'the same rule excludes the IPC-less child web views');
    eq(isAppWindowLabel('main-app-2'), true, 'main-app-2 is an app window');
    eq(isAppWindowLabel('main-app-17'), true, 'main-app-17 is an app window');
    eq(isAppWindowLabel('main'), false, 'the leader window is not an app window');
    eq(isAppWindowLabel('main-2'), false, 'a plain ⌘⇧N shell is not an app window');
    eq(isAppWindowLabel('main-app-'), false, 'the bare prefix is not a label');
    eq(isAppWindowLabel('chatoss-webview-3'), false, 'an IPC-less child web view is not an app window');
    eq(isAppWindowLabel('' as string), false, 'an empty label is not an app window');
    eq(isAppWindowLabel(undefined as unknown as string), false, 'a missing label is not an app window');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nappWindow (floating .aip app windows): all passed');
