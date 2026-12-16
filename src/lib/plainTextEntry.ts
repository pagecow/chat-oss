// 🔴 CHAT INPUTS ARE RAW TEXT — the OS must never rewrite what the user typed.
//
// Every ChatOSS desktop build renders in macOS WKWebView, and WKWebView attaches the
// *native* text checker to every editable field. With the defaults it applies the system's
// "Capitalize words automatically" + "Correct spelling automatically" behaviour AS YOU TYPE:
// type `gideon-service` into a composer and the hyphen closes the word, so the checker
// replaces `gideon` with `Gideon` before the message is ever sent. Model ids, branch names,
// env keys and `ollama run qwen2.5-coder` get the same treatment. The owner reported it
// 2026-11-17 ("i try to type 'gideon-service', but the input auto capitalizes the name").
//
// There is NO webview-level switch for this — WKWebViewConfiguration exposes none, and
// Tauri/wry has no builder option for it — so the opt-out has to live in MARKUP:
// `autocorrect="off"`, `autocapitalize="none"`, `autocomplete="off"` and `spellcheck="false"`.
// WebKit honours `autocorrect=off` on macOS since the 2020 fix for webkit.org bug 151019
// (input AND textarea AND contenteditable); `spellcheck=false` is the belt-and-braces older
// Safari needed, and Chromium/WebKitGTK ignore both without complaining.
//
// This module is the ONE place that knows the incantation:
//   • PLAIN_TEXT_ENTRY_PROPS   — spread onto a React <textarea>/<input> so the attributes are
//                                there from first paint (every chat composer does this);
//   • installPlainTextEntry()  — the app-wide net, called once at boot in main.tsx. It tags
//                                what already exists and keeps tagging whatever React mounts
//                                later, so a composer inside a popover, modal or a surface
//                                added next year behaves like the main one without anyone
//                                remembering this file exists.
//
// 🔴 Do NOT add `autoCapitalize="sentences"`/`autoCorrect="on"` to a chat input "because it is
// prose". The composer's text is a MESSAGE: paths, identifiers and code fences are normal
// content, and a silent rewrite is worse than no spell check. The spell-check underlines are
// the price; raw text is the contract. `plainTextEntry.test.ts` asserts the five composers.

/** React props: the four opt-outs, ready to spread onto a text field. */
export const PLAIN_TEXT_ENTRY_PROPS = {
    autoComplete: 'off',
    autoCorrect: 'off',
    autoCapitalize: 'none',
    spellCheck: false,
} as const;

/** The same four opt-outs in DOM form (lowercase attribute names + string values). */
export const PLAIN_TEXT_ENTRY_ATTRS: ReadonlyArray<readonly [string, string]> = [
    ['autocomplete', 'off'],
    ['autocorrect', 'off'],
    ['autocapitalize', 'none'],
    ['spellcheck', 'false'],
];

/** `<input>` types that hold no typed text — they must not be touched (a checkbox with
 *  `autocapitalize` is noise, and `spellcheck` on `file`/`range` is meaningless). */
const NON_TEXT_INPUT_TYPES = new Set([
    'button',
    'checkbox',
    'color',
    'file',
    'hidden',
    'image',
    'radio',
    'range',
    'reset',
    'submit',
]);

/** Everything that takes typed text: form fields plus any editing host. */
export const PLAIN_TEXT_ENTRY_SELECTOR =
    'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

/** The minimum of an Element this module needs (so the logic is testable without a DOM). */
export interface TraitTarget {
    tagName: string;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
}

/**
 * Does this element take typed text — i.e. does it need the opt-outs?
 *
 * `<textarea>` always does. `<input>` does unless its type carries no text. A
 * `contenteditable` host (Monaco's hidden input aside, the `.aip` runtime and any rich
 * editor) does. Everything else is left alone.
 */
export function isPlainTextEntry(element: TraitTarget): boolean {
    const tag = (element.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
        const type = (element.getAttribute('type') ?? 'text').trim().toLowerCase();
        return !NON_TEXT_INPUT_TYPES.has(type);
    }
    const editable = element.getAttribute('contenteditable');
    return editable === '' || editable === 'true' || editable === 'plaintext-only';
}

/**
 * Write the four opt-outs onto one element. Idempotent — returns false when every
 * attribute was already right, so the boot scan and the observer cost nothing on a
 * field that has been tagged once.
 */
export function applyPlainTextEntry(element: TraitTarget): boolean {
    if (!element || typeof element.setAttribute !== 'function') return false;
    if (!isPlainTextEntry(element)) return false;
    let changed = false;
    for (const [name, value] of PLAIN_TEXT_ENTRY_ATTRS) {
        if (element.getAttribute(name) !== value) {
            element.setAttribute(name, value);
            changed = true;
        }
    }
    return changed;
}

/** Just enough of a Document for the installer (and for a test double). */
export interface PlainTextEntryRoot {
    querySelectorAll(selector: string): ArrayLike<TraitTarget>;
}

/** Just enough of a MutationObserver for the installer (and for a test double). */
export interface PlainTextEntryObserver {
    observe(target: unknown, options: { childList: boolean; subtree: boolean }): void;
    disconnect(): void;
}

export type PlainTextEntryObserverFactory = (
    callback: (records: ReadonlyArray<{ addedNodes: ArrayLike<unknown> }>) => void,
) => PlainTextEntryObserver;

/** The slice of a DOM node the observer callback inspects. */
interface AnyNode extends Partial<TraitTarget> {
    nodeType?: number;
    firstElementChild?: unknown;
    querySelectorAll?: (selector: string) => ArrayLike<TraitTarget>;
}

/** Tag every text field under `root`. Returns how many elements changed. */
export function sweepPlainTextEntry(root: PlainTextEntryRoot): number {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    const found = root.querySelectorAll(PLAIN_TEXT_ENTRY_SELECTOR);
    let changed = 0;
    for (let i = 0; i < found.length; i += 1) {
        if (applyPlainTextEntry(found[i])) changed += 1;
    }
    return changed;
}

const defaultObserverFactory = (): PlainTextEntryObserverFactory | null =>
    typeof MutationObserver === 'undefined'
        ? null
        : (callback) =>
              new MutationObserver((records) => callback(records)) as unknown as PlainTextEntryObserver;

/**
 * 🔴 The app-wide net, called ONCE from main.tsx before React mounts.
 *
 * Tags every text field present now, then keeps tagging the ones that arrive later — a
 * composer inside a modal, a popover, a Kanban card editor or a `.aip` runtime pane only
 * exists once the user opens it. `createObserver` is injectable purely so `plainTextEntry.test.ts`
 * can drive the "later" path without a DOM.
 *
 * Returns an uninstall function (stops watching). Callers normally ignore it — an app-wide
 * opt-out is meant to outlive every component.
 */
export function installPlainTextEntry(
    root: PlainTextEntryRoot,
    createObserver: PlainTextEntryObserverFactory | null = defaultObserverFactory(),
): () => void {
    try {
        sweepPlainTextEntry(root);
    } catch (error) {
        // A root that cannot be queried must never take the app down — the observer (below)
        // still tags every field React mounts from here on.
        console.warn('[chatoss] plain-text entry sweep failed', error);
    }
    if (!createObserver) return () => undefined;

    let observer: PlainTextEntryObserver;
    try {
        observer = createObserver((records) => {
            for (const record of records) {
                const added = record?.addedNodes;
                if (!added) continue;
                for (let i = 0; i < added.length; i += 1) {
                    const node = added[i] as AnyNode;
                    if (!node || node.nodeType !== 1) continue;
                    // The node itself, then anything it brought with it. `firstElementChild`
                    // keeps the streaming hot path cheap: markdown churn appends thousands of
                    // leaf elements, and a leaf can never contain a text field.
                    if (node.tagName) applyPlainTextEntry(node as TraitTarget);
                    if (typeof node.querySelectorAll === 'function' && node.firstElementChild) {
                        sweepPlainTextEntry(node as PlainTextEntryRoot);
                    }
                }
            }
        });
        observer.observe(root, { childList: true, subtree: true });
    } catch (error) {
        // A webview without MutationObserver (or a fake root in a test) must never stop the
        // app from booting — the fields that exist at boot are already tagged.
        console.warn('[chatoss] plain-text entry observer could not be installed', error);
        return () => undefined;
    }

    return () => observer.disconnect();
}
