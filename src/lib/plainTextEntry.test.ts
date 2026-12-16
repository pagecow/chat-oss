// 🧪 Raw text entry (lib/plainTextEntry.ts) — the owner-reported 2026-11-17 bug:
// typing `gideon-service` into ANY ChatOSS chat input became `Gideon-service`, because macOS
// WKWebView's native text checker auto-capitalizes and auto-corrects as you type. This file
// pins the two halves of the fix:
//
//   • the DOM logic (tag exactly the fields that take typed text, idempotently, and keep
//     tagging ones React mounts later) — driven through plain object doubles, no DOM needed;
//   • the SOURCE contract — all five chat composers carry the opt-outs, main.tsx installs the
//     app-wide net, and nobody "helpfully" turns text assistance back on for a composer
//     "because it is prose" (that is how the bug comes back).
//
// Run: npx tsx src/lib/plainTextEntry.test.ts

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    applyPlainTextEntry,
    installPlainTextEntry,
    isPlainTextEntry,
    PLAIN_TEXT_ENTRY_ATTRS,
    PLAIN_TEXT_ENTRY_PROPS,
    PLAIN_TEXT_ENTRY_SELECTOR,
    sweepPlainTextEntry,
} from './plainTextEntry';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── An element double: attributes in a Map, nothing else ────────────────────
interface Fake {
    tagName: string;
    nodeType: number;
    attrs: Map<string, string>;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    writes: number;
}
const fake = (tagName: string, attrs: Record<string, string> = {}): Fake => {
    const map = new Map(Object.entries(attrs));
    const el: Fake = {
        tagName,
        nodeType: 1,
        attrs: map,
        writes: 0,
        getAttribute: (name) => map.get(name) ?? null,
        setAttribute: (name, value) => {
            el.writes += 1;
            map.set(name, value);
        },
    };
    return el;
};
const hasOptOuts = (el: Fake): boolean =>
    PLAIN_TEXT_ENTRY_ATTRS.every(([name, value]) => el.attrs.get(name) === value);

// ── 1. The prop bundle and the attribute list say the SAME four things ──────
{
    eq(
        Object.keys(PLAIN_TEXT_ENTRY_PROPS).map((k) => k.toLowerCase()).sort(),
        PLAIN_TEXT_ENTRY_ATTRS.map(([name]) => name).sort(),
        'the React props and the DOM attributes describe the same four opt-outs',
    );
    eq(PLAIN_TEXT_ENTRY_PROPS.autoCapitalize, 'none', 'autocapitalize is off (not "sentences"/"words")');
    eq(PLAIN_TEXT_ENTRY_PROPS.autoCorrect, 'off', 'autocorrect is off');
    eq(PLAIN_TEXT_ENTRY_PROPS.spellCheck, false, '🔴 spellcheck is false — WebKit on macOS gates autocorrection behind it');
    eq(PLAIN_TEXT_ENTRY_PROPS.autoComplete, 'off', 'autocomplete is off too (no suggestion pill over the composer)');
}

// ── 2. Which elements take typed text ───────────────────────────────────────
{
    ok(isPlainTextEntry(fake('TEXTAREA')), 'a textarea takes typed text');
    ok(isPlainTextEntry(fake('INPUT')), 'an <input> with no type defaults to text');
    ok(isPlainTextEntry(fake('INPUT', { type: 'text' })), 'input[type=text]');
    ok(isPlainTextEntry(fake('INPUT', { type: 'search' })), 'input[type=search]');
    ok(isPlainTextEntry(fake('INPUT', { type: 'number' })), 'input[type=number] (a model id can be numeric-ish)');
    ok(isPlainTextEntry(fake('DIV', { contenteditable: 'true' })), 'a contenteditable host');
    ok(isPlainTextEntry(fake('DIV', { contenteditable: '' })), 'contenteditable="" is an editing host too');
    ok(isPlainTextEntry(fake('DIV', { contenteditable: 'plaintext-only' })), 'contenteditable=plaintext-only');

    for (const type of ['checkbox', 'radio', 'file', 'range', 'color', 'button', 'submit', 'reset', 'hidden', 'image']) {
        ok(!isPlainTextEntry(fake('INPUT', { type })), `input[type=${type}] holds no typed text — left alone`);
    }
    ok(!isPlainTextEntry(fake('DIV')), 'a plain div');
    ok(!isPlainTextEntry(fake('DIV', { contenteditable: 'false' })), 'contenteditable=false');
}

// ── 3. Applying is complete and idempotent ──────────────────────────────────
{
    const area = fake('TEXTAREA');
    ok(applyPlainTextEntry(area), 'a fresh textarea is changed');
    ok(hasOptOuts(area), 'all four opt-outs land on it');
    eq(area.writes, PLAIN_TEXT_ENTRY_ATTRS.length, 'exactly four writes — nothing else is touched');

    ok(!applyPlainTextEntry(area), '🔴 a second pass is a no-op (returns false, writes nothing)');
    eq(area.writes, PLAIN_TEXT_ENTRY_ATTRS.length, '…the observer re-visiting a field costs zero writes');

    // An element React already tagged through PLAIN_TEXT_ENTRY_PROPS needs no imperative write.
    const reactTagged = fake('TEXTAREA', {
        autocomplete: 'off',
        autocorrect: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
    });
    ok(!applyPlainTextEntry(reactTagged), 'a composer that spread the props is already correct');
    eq(reactTagged.writes, 0, 'the boot sweep does not touch it');

    // A field with SOME of the traits gets the rest — never a partial opt-out.
    const partial = fake('INPUT', { type: 'text', spellcheck: 'true' });
    ok(applyPlainTextEntry(partial), 'a partially-tagged field is fixed');
    ok(hasOptOuts(partial), '…and ends fully opted out');

    const checkbox = fake('INPUT', { type: 'checkbox' });
    ok(!applyPlainTextEntry(checkbox), 'a checkbox is never tagged');
    eq(checkbox.writes, 0, '…not one attribute write');
}

// ── 4. A sweep tags what exists; the observer tags what arrives later ───────
{
    const existing = [fake('TEXTAREA'), fake('INPUT', { type: 'text' }), fake('INPUT', { type: 'checkbox' })];
    const later = [fake('TEXTAREA', { spellcheck: 'true' })];

    let observedTarget: unknown = null;
    let observedOptions: unknown = null;
    let emit: ((records: ReadonlyArray<{ addedNodes: ArrayLike<unknown> }>) => void) | null = null;
    const root = {
        querySelectorAll: (selector: string): ArrayLike<Fake> => {
            eq(selector, PLAIN_TEXT_ENTRY_SELECTOR, 'the sweep asks for exactly the editable elements');
            return existing;
        },
    };

    const uninstall = installPlainTextEntry(root, (callback) => {
        emit = callback;
        return {
            observe: (target, options) => {
                observedTarget = target;
                observedOptions = options;
            },
            disconnect: () => {
                observedTarget = null;
            },
        };
    });

    ok(existing[0] && hasOptOuts(existing[0]), 'the boot sweep tags the composer that already exists');
    ok(hasOptOuts(existing[1] as Fake), '…and every other text field');
    eq((existing[2] as Fake).writes, 0, '…but not the checkbox');
    eq(observedTarget, root, 'the observer watches the document');
    eq(observedOptions, { childList: true, subtree: true }, '🔴 childList+subtree — a popover/modal composer mounts later');

    // React opens a modal: the added subtree is a container with a textarea inside it.
    const container = {
        tagName: 'DIV',
        nodeType: 1,
        firstElementChild: { tagName: 'TEXTAREA' },
        getAttribute: () => null,
        setAttribute: () => undefined,
        querySelectorAll: (selector: string): ArrayLike<Fake> =>
            selector === PLAIN_TEXT_ENTRY_SELECTOR ? later : [],
    };
    const textNode = { nodeType: 3 };
    assert.ok(emit, 'the observer callback was registered');
    (emit as (records: ReadonlyArray<{ addedNodes: ArrayLike<unknown> }>) => void)([
        { addedNodes: [container, textNode] },
    ]);
    n += 1;
    ok(later[0] && hasOptOuts(later[0]), '🔴 a textarea mounted AFTER boot (a modal/popover composer) is tagged too');

    // A directly-added textarea (no container) is tagged as well.
    const direct = fake('TEXTAREA');
    (emit as (records: ReadonlyArray<{ addedNodes: ArrayLike<unknown> }>) => void)([{ addedNodes: [direct] }]);
    n += 1;
    ok(hasOptOuts(direct), 'a textarea added directly (not wrapped) is tagged');

    // A fragment / text node / null must not throw.
    assert.doesNotThrow(() =>
        (emit as (records: ReadonlyArray<{ addedNodes: ArrayLike<unknown> }>) => void)([
            { addedNodes: [null, undefined, textNode] },
            { addedNodes: [] },
        ]),
    );
    n += 1;

    uninstall();
    eq(observedTarget, null, 'uninstall disconnects the observer');

    // No MutationObserver available (an old webview, or a bare test) → still sweeps, never throws.
    const solo = [fake('TEXTAREA')];
    const stop = installPlainTextEntry({ querySelectorAll: () => solo }, null);
    ok(hasOptOuts(solo[0] as Fake), 'without an observer the boot sweep still runs');
    assert.doesNotThrow(() => stop());
    n += 1;

    // A root whose querySelectorAll throws must not take the app down.
    assert.doesNotThrow(() => sweepPlainTextEntry(null as unknown as { querySelectorAll: () => [] }));
    n += 1;
}

// ── 5. SOURCE CONTRACT — every chat composer, and the boot install ──────────
{
    const HERE = dirname(fileURLToPath(import.meta.url));
    const SRC = join(HERE, '..');
    const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
            const full = join(dir, name);
            return statSync(full).isDirectory() ? (name === 'node_modules' ? [] : walk(full)) : [full];
        });
    const rel = (f: string): string => relative(SRC, f).split(sep).join('/');
    const read = (p: string): string => readFileSync(join(SRC, p), 'utf8');

    // Every surface with a chat composer (the same list autosizeTextarea.test.ts pins).
    const COMPOSERS = [
        'code/pane/Composer.tsx',
        'components/ChatPanel.tsx',
        'kanban/KanbanChatPane.tsx',
        'models/ModelsChatPane.tsx',
        'connect/ConnectChatPane.tsx',
    ];
    for (const composer of COMPOSERS) {
        const source = read(composer);
        ok(
            /import \{[^}]*PLAIN_TEXT_ENTRY_PROPS[^}]*\} from '(\.\.\/)+lib\/plainTextEntry'/.test(source),
            `${composer} imports the opt-out props`,
        );
        ok(source.includes('{...PLAIN_TEXT_ENTRY_PROPS}'), `${composer} spreads the opt-outs onto its field`);
        // The spread must be inside a <textarea>, not just anywhere in the file.
        ok(
            /<textarea\b[\s\S]{0,200}\{\.\.\.PLAIN_TEXT_ENTRY_PROPS\}/.test(source),
            `${composer} puts the opt-outs on the TEXTAREA itself`,
        );
    }

    // 🔴 The regression this file exists to stop: no chat surface may opt back IN.
    const offenders: string[] = [];
    for (const file of walk(SRC).filter((f) => f.endsWith('.tsx'))) {
        const source = readFileSync(file, 'utf8');
        const isComposer = COMPOSERS.includes(rel(file));
        if (!isComposer) continue;
        if (/autoCapitalize=["'](sentences|words|characters)["']/.test(source)) offenders.push(`${rel(file)}: autoCapitalize`);
        if (/autoCorrect=["']on["']/.test(source)) offenders.push(`${rel(file)}: autoCorrect`);
        if (/spellCheck=\{true\}/.test(source)) offenders.push(`${rel(file)}: spellCheck`);
    }
    eq(offenders, [], '🔴 no chat composer re-enables text assistance (that is the reported bug)');

    // The app-wide net must be installed at boot, before React mounts.
    const main = read('main.tsx');
    ok(/import \{[^}]*installPlainTextEntry[^}]*\} from '\.\/lib\/plainTextEntry'/.test(main), 'main.tsx imports the installer');
    ok(/installPlainTextEntry\(document\)/.test(main), '🔴 main.tsx installs it on the document');
    const installAt = main.indexOf('installPlainTextEntry(document)');
    const mountAt = main.indexOf('ReactDOM.createRoot(');
    ok(installAt > -1 && mountAt > -1 && installAt < mountAt, 'it runs BEFORE the first React mount');

    // The terminal + Monaco bring their own hidden textareas; the net must not skip them, and
    // it must not be narrowed to `.composer-input` (that is how the next input gets missed).
    ok(!PLAIN_TEXT_ENTRY_SELECTOR.includes('.composer-input'), '🔴 the net is not scoped to one class');
    ok(PLAIN_TEXT_ENTRY_SELECTOR.includes('textarea'), '…it covers textareas');
    ok(PLAIN_TEXT_ENTRY_SELECTOR.includes('contenteditable'), '…and contenteditable hosts');
}

console.log(`plainTextEntry.test — ${n} checks OK`);
