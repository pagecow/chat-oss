// Run: npx tsx src/lib/appTheme.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/lib/appTheme.css, src/lib/appUi.css AND the
// real assembleAppHtml out of src/lib/appRuntime.ts. It must never re-implement
// what it checks — that anti-pattern is why the .aip style bugs shipped green.
//
// appRuntime.ts cannot simply be imported here: it uses Vite's `?raw` import
// suffix, which `npx tsx` cannot resolve. So the module is transpiled with the
// project's own esbuild and evaluated in a vm with the `?raw` imports fed the
// ACTUAL file bytes — exactly what Vite does at build time. The function under
// test is therefore the shipped one, not a copy.
//
// What it guards:
//   1. The token contract — appTheme.css defines the SAME token set for light
//      and dark, and the dark palette is identical in its two places (the OS
//      media query and the explicit [data-theme="dark"] stamp).
//   2. The light-wins guard — the dark media query is scoped
//      :root:not([data-theme="light"]), which is what stops an explicitly
//      light host on a dark-mode OS from rendering every app dark.
//   3. No component in appUi.css references a token appTheme.css doesn't
//      define. (The Connect .aip shipped with exactly that bug; a missing
//      custom property silently resolves to nothing.)
//   4. appUi.css carries the `[hidden] { display: none !important }` rule —
//      without it `.overlay { display: flex }` beats the UA sheet and every
//      app's hidden modals render open.
//   5. assembleAppHtml emits the style layers in the contract order:
//      tokens → platform components → the app's own stylesheet.
//   6. The frame is stamped with the HOST's theme, not the OS's.
//   7. appendPreviewIssue folds the diagnostic stream into the user-facing
//      issue list the preview surfaces render.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const ROOT = process.cwd();
const THEME_PATH = join(ROOT, 'src/lib/appTheme.css');
const UI_PATH = join(ROOT, 'src/lib/appUi.css');
const RUNTIME_PATH = join(ROOT, 'src/lib/appRuntime.ts');

const THEME_CSS = readFileSync(THEME_PATH, 'utf8');
const UI_CSS = readFileSync(UI_PATH, 'utf8');

// ── CSS helpers ──────────────────────────────────────────────────────────────

/** The body of the first rule whose selector matches `head`, brace-balanced so
 *  a nested rule (the dark media query) comes back whole. */
const ruleBody = (css: string, head: RegExp): string => {
    const match = head.exec(css);
    assert.ok(match, `no rule matching ${head} in the stylesheet`);
    const open = css.indexOf('{', match.index);
    assert.ok(open >= 0, `rule ${head} has no body`);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
        if (css[i] === '{') depth += 1;
        else if (css[i] === '}') {
            depth -= 1;
            if (depth === 0) return css.slice(open + 1, i);
        }
    }
    throw new Error(`unbalanced braces after ${head}`);
};

/** Every custom property DECLARED in a chunk of CSS, sorted. */
const declaredTokens = (css: string): string[] =>
    [...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort();

/** Every custom property REFERENCED via var() in a chunk of CSS, deduped. */
const referencedTokens = (css: string): string[] =>
    [...new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1]))].sort();

/** name → value for one rule body, so two palettes can be compared exactly. */
const tokenValues = (css: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
    return out;
};

const LIGHT_BODY = ruleBody(THEME_CSS, /:root,\s*\[data-theme='light'\]\s*\{/);
const MEDIA_BODY = ruleBody(THEME_CSS, /@media \(prefers-color-scheme: dark\)\s*\{/);
const MEDIA_DARK_BODY = ruleBody(MEDIA_BODY, /:root:not\(\[data-theme='light'\]\)\s*\{/);
const ATTR_DARK_BODY = ruleBody(THEME_CSS, /(^|\n)\[data-theme='dark'\]\s*\{/);

// ── The real appRuntime module ───────────────────────────────────────────────

interface RuntimeModule {
    assembleAppHtml: (
        html: string,
        bridgeScript: string,
        assets: Map<string, string>,
        binaryAssets: Map<string, string>,
        withDiagnostics?: boolean,
        theme?: 'light' | 'dark',
    ) => string;
    appendPreviewIssue: (
        issues: { kind: string; text: string; count: number }[],
        diag: Record<string, unknown>,
    ) => { kind: string; text: string; count: number }[];
    previewIssueFrom: (diag: Record<string, unknown>) => { kind: string; text: string } | null;
}

/** Transpile + evaluate the REAL appRuntime.ts. The `?raw` specifiers are fed
 *  the actual file bytes (what Vite does), so the assembled HTML this test
 *  inspects contains the actual appTheme.css / appUi.css shipping today. */
const loadAppRuntime = (): RuntimeModule => {
    const js = transformSync(readFileSync(RUNTIME_PATH, 'utf8'), {
        loader: 'ts',
        format: 'cjs',
        target: 'es2022',
    }).code;
    const stubs: Record<string, unknown> = {
        './appBridge': { __esModule: true, buildAppBridge: () => ({}) },
        './appManifest': {
            __esModule: true,
            normalizeManifest: (m: unknown) => m,
            validateManifest: () => ({ valid: true, errors: [] }),
        },
        './desktop': { __esModule: true, hasDesktopBridge: () => false },
        './appBridgeProxy.js?raw': {
            __esModule: true,
            default: readFileSync(join(ROOT, 'src/lib/appBridgeProxy.js'), 'utf8'),
        },
        './appTheme.css?raw': { __esModule: true, default: THEME_CSS },
        './appUi.css?raw': { __esModule: true, default: UI_CSS },
        './terminalAssets': { __esModule: true, XTERM_ASSETS_SCRIPT: '<script data-chatoss-xterm></script>' },
    };
    const mod = { exports: {} as Record<string, unknown> };
    const ctx = vm.createContext({
        require: (id: string) => {
            const stub = stubs[id];
            assert.ok(stub, `appRuntime.ts imports "${id}", which this test does not stub — add it`);
            return stub;
        },
        module: mod,
        exports: mod.exports,
        console,
    });
    vm.runInContext(js, ctx, { filename: 'appRuntime.ts' });
    const loaded = mod.exports as unknown as RuntimeModule;
    assert.ok(typeof loaded.assembleAppHtml === 'function', 'appRuntime.ts must export assembleAppHtml');
    return loaded;
};

// ── Harness ──────────────────────────────────────────────────────────────────

let failures = 0;
const check = (name: string, fn: () => void): void => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
};

console.log('appTheme.css — the token contract');

check('light and dark define exactly the same token set', () => {
    const light = declaredTokens(LIGHT_BODY);
    const dark = declaredTokens(ATTR_DARK_BODY);
    const missingInDark = light.filter((t) => !dark.includes(t));
    const missingInLight = dark.filter((t) => !light.includes(t));
    assert.deepEqual(missingInDark, [], `defined for light but not dark: ${missingInDark.join(', ')}`);
    assert.deepEqual(missingInLight, [], `defined for dark but not light: ${missingInLight.join(', ')}`);
    assert.ok(light.length > 20, `expected a real token set, got ${light.length} tokens`);
});

check('the two dark palettes (OS media query + explicit stamp) are identical', () => {
    // If they drift, switching the host theme visibly restyles the app — the
    // stamped palette must be the same palette the OS preference resolves to.
    assert.deepEqual(tokenValues(MEDIA_DARK_BODY), tokenValues(ATTR_DARK_BODY));
});

check('the dark media query is scoped :root:not([data-theme="light"])', () => {
    // 🔴 The confirmed bug: appTheme.css v1 switched on prefers-color-scheme
    // alone, so a host explicitly in LIGHT mode on a dark-mode OS rendered
    // every .aip app dark, against AGENTS.md rule 3.
    assert.match(
        MEDIA_BODY,
        /:root:not\(\[data-theme='light'\]\)/,
        'the dark media query must exclude an explicitly light-stamped root, or explicit light mode loses to the OS',
    );
});

check('the base palette is the LIGHT one (light-first, per AGENTS.md rule 3)', () => {
    const light = tokenValues(LIGHT_BODY);
    assert.equal(light['--bg'], '#ffffff', `unstyled/unstamped apps must default to a light background, got ${light['--bg']}`);
});

check('every old v1 token name still resolves (apps in the wild use them)', () => {
    const light = tokenValues(LIGHT_BODY);
    for (const name of [
        '--bg',
        '--surface',
        '--surface-2',
        '--text',
        '--text-2',
        '--accent',
        '--accent-fg',
        '--border',
        '--border-strong',
        '--danger',
        '--shadow',
    ]) {
        assert.ok(light[name], `${name} was in appTheme.css v1 and must keep working`);
    }
});

check('the palette IS the host\'s palette in src/App.css (not a lookalike)', () => {
    // 🔴 The whole point of v3: a previous round of agents produced a clean,
    // coherent, COMPLETELY DIFFERENT design because nobody compared against the
    // running app. These greys are copied out of App.css's :root; if App.css
    // moves and this file doesn't, .aip apps stop matching the section beside them.
    const host = readFileSync(join(ROOT, 'src/App.css'), 'utf8');
    const hostLight = tokenValues(ruleBody(host, /(^|\n):root\s*\{/));
    const hostDark = tokenValues(ruleBody(host, /:root\[data-theme="dark"\]\s*\{/));
    const light = tokenValues(LIGHT_BODY);
    const dark = tokenValues(ATTR_DARK_BODY);
    for (const name of [
        '--bg',
        '--bg-sidebar',
        '--surface',
        '--surface-2',
        '--surface-3',
        '--elevated',
        '--border',
        '--border-strong',
        '--text',
        '--text-2',
        '--muted',
        '--faint',
        '--accent',
        '--accent-fg',
        '--code-bg',
        '--green',
        '--amber',
        '--danger',
        '--blue',
        '--purple',
        '--fire',
        '--link',
        '--focus-ring',
        '--focus-border',
        '--scrollbar',
        '--scrollbar-hover',
        '--token-track',
    ]) {
        assert.equal(light[name], hostLight[name], `${name} drifted from App.css's light :root`);
        assert.equal(dark[name], hostDark[name], `${name} drifted from App.css's dark :root`);
    }
});

check('defines the geometry + layout constants the components need', () => {
    const light = tokenValues(LIGHT_BODY);
    for (const name of [
        '--radius',
        '--radius-sm',
        '--radius-lg',
        '--radius-xl',
        '--sidebar-w',
        '--aside-w',
        '--content-w',
        '--shadow-raise',
        '--accent-soft',
        '--danger-soft',
        '--overlay',
        '--sans',
        '--mono',
    ]) {
        assert.ok(light[name], `${name} is referenced by appUi.css components and must exist`);
    }
});

console.log('appUi.css — the component layer');

check('references no token appTheme.css does not define', () => {
    // 🔴 The exact bug the Connect .aip shipped: a component painted with a
    // custom property that exists nowhere resolves to nothing at all.
    const defined = new Set(declaredTokens(LIGHT_BODY));
    const missing = referencedTokens(UI_CSS).filter((t) => !defined.has(t));
    assert.deepEqual(missing, [], `appUi.css uses undefined token(s): ${missing.join(', ')}`);
});

check('covers every component the built-in sections are made of', () => {
    // 🔴 The four .aip apps are restyled against THIS vocabulary. A class that
    // is documented in the header but never defined silently does nothing.
    for (const cls of [
        // shell + the collapsible sidebar
        '.app-shell', '.app-shell--two', '.app-shell--plain', '.app-shell--collapsed',
        '.app-sidebar', '.app-sidebar-top', '.app-sidebar-toggle', '.app-sidebar-title',
        '.app-sidebar-count', '.app-sidebar-sub', '.app-sidebar-label', '.app-sidebar-scroll',
        '.app-sidebar-foot', '.app-main', '.app-aside', '.app-titlebar', '.app-title',
        '.app-body', '.app-footer', '.toolbar', '.spacer', '.row', '.col',
        // the icon+label menu and the segmented toggle
        '.sidebar-menu', '.sidebar-menu-row', '.sidebar-menu-icon',
        '.seg', '.seg--sm', '.seg-item', '.switch',
        // content pane
        '.page', '.page-title', '.page-lede', '.section-title', '.section-note', '.grid',
        // controls
        '.btn', '.btn-primary', '.btn-danger', '.btn-ghost', '.btn-sm', '.btn-icon',
        '.btn-row', '.text-btn', '.caret',
        '.field', '.field-row', '.label', '.hint', '.input', '.textarea', '.select',
        '.checkbox', '.search',
        '.list', '.list-row', '.list-row-title', '.list-row-meta', '.table',
        // chat + THE COMPOSER CARD
        '.chat', '.msg', '.msg-role', '.bubble', '.msg-body',
        '.composer', '.composer-input', '.composer-row', '.composer-tools',
        '.composer-actions', '.composer-icon', '.composer-model', '.composer-send',
        '.composer-hint', '.gauge', '.suggestions', '.suggestion',
        '.tool', '.tool-head', '.tool-name', '.tool-status', '.tool-body',
        // indicators + overlays + emptiness
        '.badge', '.badge-success', '.badge-warn', '.badge-danger', '.badge-info',
        '.chip', '.chip-dot', '.chip-name', '.statusline', '.spinner',
        '.card', '.card-head', '.card-title', '.card-text',
        '.overlay', '.modal', '.modal-head', '.modal-body', '.modal-foot', '.modal-close',
        '.empty', '.empty-title', '.empty-text', '.empty--inline', '.code-block',
        '.muted', '.faint', '.mono', '.truncate', '.nowrap',
    ]) {
        assert.match(
            UI_CSS,
            new RegExp(`(^|[,\\s>])\\${cls}[\\s,:.[{]`, 'm'),
            `${cls} is in the published vocabulary but has no rule in appUi.css`,
        );
    }
});

check('the composer card, the sidebar menu and the empty state carry the host’s real numbers', () => {
    // Spot-checks on the three most recognisable pieces of ChatOSS chrome, taken
    // from the 1500x950 reference renders of the running app.
    const rule = (head: RegExp) => ruleBody(UI_CSS, head);
    const composer = rule(/(^|\n)\.composer \{/);
    assert.match(composer, /border-radius: var\(--radius-xl\)/, 'the composer card is an 18px round-rect');
    assert.match(composer, /border: 1px solid var\(--border-strong\)/, 'its hairline is the STRONG one');
    assert.match(composer, /width: min\(100%, var\(--content-w\)\)/, 'it shares the 760px reading width');
    const send = rule(/(^|\n)\.composer-send \{/);
    assert.match(send, /border-radius: 999px/, 'the send button is CIRCULAR, not a rectangle');
    assert.match(send, /background: var\(--accent\)/);
    const row = rule(/(^|\n)\.sidebar-menu-row \{/);
    assert.match(row, /height: 34px/, 'the sidebar menu row is 34px tall in every built-in section');
    assert.match(row, /justify-content: flex-start/, 'rows are LEFT-aligned — the bare button rule centres them');
    const title = rule(/(^|\n)\.empty-title \{/);
    assert.match(title, /font-size: 22px/, 'the "<App> Agent" heading is 22px');
});

check('carries the [hidden] override with !important', () => {
    // 🔴 `.overlay { display: flex }` beats the UA sheet's `[hidden]`, which is
    // why the shipped Code and Create .aip apps opened under stacked modals.
    assert.match(
        UI_CSS,
        /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/,
        'appUi.css must force [hidden] to win over app display rules',
    );
});

check('respects prefers-reduced-motion', () => {
    assert.match(UI_CSS, /@media \(prefers-reduced-motion: reduce\)/);
});

check('has no dark-mode media query of its own (dark comes from the tokens)', () => {
    assert.ok(
        !/prefers-color-scheme/.test(UI_CSS),
        'appUi.css must be theme-agnostic — a colour decision here cannot follow the host theme',
    );
});

check('documents every class it defines (the header IS the app-author contract)', () => {
    // Everything before the first RULE is documentation (the `[hidden]` rule is
    // deliberately the first one in the file).
    const header = UI_CSS.slice(0, /\[hidden\]\s*\{/.exec(UI_CSS)?.index ?? 0);
    // Top-level class selectors, ignoring state/modifier suffixes documented inline.
    const classes = new Set(
        [...UI_CSS.matchAll(/^\.([a-z][a-z0-9-]*)/gm)].map((m) => m[1]).filter((c) => !c.startsWith('badge-')),
    );
    const undocumented = [...classes].filter((c) => !header.includes(`.${c}`));
    assert.deepEqual(undocumented, [], `not listed in the vocabulary header: ${undocumented.join(', ')}`);
});

console.log('assembleAppHtml — the injected style contract (the real function)');

const APP_HTML = '<html><head><link rel="stylesheet" href="app.css"></head><body><div id="root"></div></body></html>';
const APP_ASSETS = new Map([['app.css', '.mine { color: red }']]);

check('injects tokens, then components, then the app’s own stylesheet', () => {
    const { assembleAppHtml } = loadAppRuntime();
    const out = assembleAppHtml(APP_HTML, '/* proxy */', APP_ASSETS, new Map());
    const theme = out.indexOf('<style data-chatoss-theme>');
    const ui = out.indexOf('<style data-chatoss-ui>');
    const own = out.indexOf('data-asset="app.css"');
    assert.ok(theme >= 0, 'the theme <style> must be injected');
    assert.ok(ui >= 0, 'the appUi <style> must be injected');
    assert.ok(own >= 0, "the app's own stylesheet must still be inlined");
    assert.ok(theme < ui, 'tokens must come BEFORE the components that use them');
    assert.ok(ui < own, "the platform sheet must come BEFORE the app's CSS so the app can override it");
});

check('the injected sheets are the real file bytes', () => {
    const { assembleAppHtml } = loadAppRuntime();
    const out = assembleAppHtml(APP_HTML, '/* proxy */', APP_ASSETS, new Map());
    assert.ok(out.includes('--border-strong'), 'the real appTheme.css must be inlined, not a placeholder');
    assert.ok(out.includes('.app-shell'), 'the real appUi.css must be inlined, not a placeholder');
});

check('stamps the HOST theme into the frame, both ways', () => {
    const { assembleAppHtml } = loadAppRuntime();
    const dark = assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map(), false, 'dark');
    assert.ok(dark.includes('<script data-chatoss-theme-sync>'), 'the theme bootstrap must be injected');
    assert.ok(dark.includes("apply('dark')"), 'a dark host must stamp data-theme="dark" on the app document');
    assert.ok(!dark.includes('__THEME__'), 'the theme placeholder must be substituted');
    const light = assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map(), false, 'light');
    assert.ok(light.includes("apply('light')"), 'a light host must stamp data-theme="light" — this is the whole bug fix');
});

check('defaults to light when no theme is passed', () => {
    const { assembleAppHtml } = loadAppRuntime();
    assert.ok(assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map()).includes("apply('light')"));
});

check('the theme bootstrap listens for the host’s live theme message', () => {
    const { assembleAppHtml } = loadAppRuntime();
    const out = assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map());
    assert.ok(out.includes("addEventListener('message'"), 'the frame must accept live theme changes');
    assert.ok(out.includes('themeRequest'), 'the frame must be able to ask for the theme it may have missed');
});

check('the diagnostic reporter is injected ONLY when a consumer listens', () => {
    const { assembleAppHtml } = loadAppRuntime();
    const off = assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map(), false);
    const on = assembleAppHtml(APP_HTML, '', APP_ASSETS, new Map(), true);
    assert.ok(!off.includes('data-chatoss-diag'), 'a docked app must not pay for the reporter');
    assert.ok(on.includes('data-chatoss-diag'), 'a preview surface must get the reporter');
});

console.log('appendPreviewIssue — the preview error strip’s input (the real function)');

check('surfaces console errors and counts repeats instead of flooding', () => {
    const { appendPreviewIssue } = loadAppRuntime();
    let issues = appendPreviewIssue([], { kind: 'console', level: 'error', text: 'boom' });
    issues = appendPreviewIssue(issues, { kind: 'console', level: 'error', text: 'boom' });
    issues = appendPreviewIssue(issues, { kind: 'console', level: 'error', text: 'boom' });
    assert.equal(issues.length, 1, 'a repeating error must collapse into one row');
    assert.equal(issues[0].count, 3);
    assert.equal(issues[0].kind, 'error');
});

check('a console warning is a warning, not an error', () => {
    const { previewIssueFrom } = loadAppRuntime();
    assert.equal(previewIssueFrom({ kind: 'console', level: 'warn', text: 'meh' })?.kind, 'warn');
});

check('uncaught errors, rejections and failed resources all surface', () => {
    const { previewIssueFrom } = loadAppRuntime();
    assert.equal(previewIssueFrom({ kind: 'error', text: 'x is not a function' })?.kind, 'error');
    assert.match(String(previewIssueFrom({ kind: 'rejection', text: 'nope' })?.text), /Unhandled promise rejection/);
    assert.equal(previewIssueFrom({ kind: 'resource', text: 'IMG failed to load: logo.png' })?.kind, 'error');
});

check('a blank frame is only reported once it has SETTLED', () => {
    const { previewIssueFrom } = loadAppRuntime();
    // Blank at 'load' is normal — scripts have not painted yet.
    assert.equal(previewIssueFrom({ kind: 'snapshot', phase: 'load', blank: true }), null);
    assert.equal(previewIssueFrom({ kind: 'snapshot', phase: 'settled', blank: true })?.kind, 'blank');
    // A frame that rendered is not a problem at all.
    assert.equal(previewIssueFrom({ kind: 'snapshot', phase: 'settled', blank: false, textLen: 40 }), null);
});

check('a clean app produces an EMPTY issue list (the strip stays invisible)', () => {
    const { appendPreviewIssue } = loadAppRuntime();
    let issues: { kind: string; text: string; count: number }[] = [];
    for (const diag of [
        { kind: 'snapshot', phase: 'load', blank: true },
        { kind: 'snapshot', phase: 'settled', blank: false, textLen: 120, elements: 40 },
        { kind: 'snapshot', phase: 't1500', blank: false, textLen: 120, elements: 40 },
    ]) {
        issues = appendPreviewIssue(issues, diag);
    }
    assert.deepEqual(issues, [], 'a healthy app must not render an error strip');
});

check('returns the SAME array for noise, so React re-renders nothing', () => {
    const { appendPreviewIssue } = loadAppRuntime();
    const before: { kind: string; text: string; count: number }[] = [];
    assert.equal(appendPreviewIssue(before, { kind: 'snapshot', phase: 'load', blank: false }), before);
});

check('the issue list is capped so a runaway app cannot grow it forever', () => {
    const { appendPreviewIssue } = loadAppRuntime();
    let issues: { kind: string; text: string; count: number }[] = [];
    for (let i = 0; i < 200; i += 1) {
        issues = appendPreviewIssue(issues, { kind: 'error', text: `error ${i}` });
    }
    assert.ok(issues.length <= 40, `expected a capped list, got ${issues.length}`);
    assert.equal(issues[issues.length - 1].text, 'error 199', 'the newest issues must be the ones kept');
});

if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
}
console.log('\nall appTheme / appUi / app-frame style checks passed');
