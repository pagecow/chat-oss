// Run: npx tsx src/lib/externalLinks.test.ts
//
// lib/externalLinks.ts is the page-level net that keeps a link click from navigating ChatOSS itself (the whole
// UI replaced by a website, no back button — reported 2026-10-22). The decision (`classifyHref`) is pure, and the
// DOM-facing pieces take a fake window / fake events, so all of it runs here without a browser. The real thing in
// a real layout engine is scripts/e2e-external-links.mjs.

import assert from 'node:assert/strict';
import {
    anchorFromEvent,
    classifyHref,
    dedupeKey,
    handleLinkEvent,
    installExternalLinkGuard,
    shouldSuppressDuplicateOpen,
    type GuardWindow,
    type LinkAction,
} from './externalLinks';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const BASE = 'tauri://localhost/';
const ORIGIN = 'tauri://localhost';
const classify = (href: string | null | undefined, appOrigin: string = ORIGIN): LinkAction => classifyHref(href, BASE, appOrigin);
const external = (url: string): LinkAction => ({ kind: 'external', url });
const INERT: LinkAction = { kind: 'inert' };
const NATIVE: LinkAction = { kind: 'native' };

// ── classifyHref ──────────────────────────────────────────────────────────────────────────────────────────────
{
    // the ordinary web links: external, normalised
    eq(classify('https://example.com/explicit'), external('https://example.com/explicit'), 'an https link is external');
    eq(classify('http://example.com'), external('http://example.com/'), 'a bare origin gets its trailing slash (so two spellings dedupe)');
    eq(classify('HTTPS://Example.com/Upper'), external('https://example.com/Upper'), 'an uppercase scheme/host is normalised');
    eq(classify('https://example.com/a%20b?x=1&y=2#frag'), external('https://example.com/a%20b?x=1&y=2#frag'), 'query + fragment survive');
    eq(classify('  https://example.com/padded  '), external('https://example.com/padded'), 'surrounding whitespace is trimmed');
    eq(classify('mailto:hi@example.com'), external('mailto:hi@example.com'), 'mailto: goes to the mail client');
    eq(classify('tel:+15551234567'), external('tel:+15551234567'), 'tel: goes to the OS');
    eq(classify('http://localhost:3000/dev'), external('http://localhost:3000/dev'), "the user's own dev server is external (a different origin from the app)");
    eq(classify('http://127.0.0.1:7070/health'), external('http://127.0.0.1:7070/health'), 'a loopback ip is external too');

    // protocol-relative
    eq(classify('//example.com/x'), external('https://example.com/x'), '//host/path is https');

    // scheme-less web links (what a model writes in a hurry): only with www., or a web TLD + a path/port
    eq(classify('example.com/noscheme'), external('https://example.com/noscheme'), 'host.com/path is a web link');
    eq(classify('wikipedia.org/wiki/Rust'), external('https://wikipedia.org/wiki/Rust'), 'host.org/path too');
    eq(classify('chatoss.ai/account?tab=benchmarks'), external('https://chatoss.ai/account?tab=benchmarks'), "the owner's own domain, scheme-less, with a path");
    eq(classify('www.example.xyz/x'), external('https://www.example.xyz/x'), 'www. makes any TLD a web link');
    eq(classify('www.example.com'), external('https://www.example.com/'), '…with or without a path');
    eq(classify('example.com:8080/x'), external('https://example.com:8080/x'), 'host:port/path is a web link (it also looks like a scheme)');
    eq(classify('example.com:8080'), external('https://example.com:8080/'), 'host:port alone too');
    // a bare host with NOTHING after it: only on a TLD that is practically never a file extension
    eq(classify('example.com'), external('https://example.com/'), 'a bare .com is a website');
    eq(classify('github.com'), external('https://github.com/'), '…github.com');
    eq(classify('nativenotify.com'), external('https://nativenotify.com/'), '…nativenotify.com');
    eq(classify('docs.example.io'), external('https://docs.example.io/'), '…a bare .io');
    eq(classify('vite.dev'), external('https://vite.dev/'), '…a bare .dev');
    eq(classify('localhost:3000/dev'), external('http://localhost:3000/dev'), 'localhost:port is the dev server, over http');
    eq(classify('127.0.0.1:8080'), external('http://127.0.0.1:8080/'), '127.0.0.1:port too');

    // …but a FILE name or a bundle path is not a website, even when its extension is a real TLD
    for (const file of [
        'README.md', 'main.py', 'build.zip', 'run.sh', 'lib.rs', 'src/app.ts', 'docs/guide', './x.html', '../y', '/Users/me/x.txt', 'v1.2.3', 'package.json',
        // a bare host on a TLD that IS a real file extension (org-mode, Illustrator, macOS bundles) is never guessed
        'todo.org', 'logo.ai', 'docs.python.org', 'notes.co', 'index.info', 'sound.au',
        // macOS bundle paths (`app` is a real TLD)
        'ChatOSS.app', 'ChatOSS.app/Contents/Info.plist', '/Applications/ChatOSS.app/Contents/MacOS/chat-oss',
    ]) {
        eq(classify(file), INERT, `"${file}" is a relative path / a file reference, not a website — cancelled, nothing opened`);
    }
    // file:line references parse as a (dotted) custom SCHEME — never opened in a browser (their TLDs are not on the list), and a
    // webview cannot load them either (an unsupported URL leaves the page where it is), so they are left alone.
    for (const ref of ['app.ts:42', 'main.rs:55', 'index.js:10']) {
        eq(classify(ref), NATIVE, `"${ref}" is a file:line reference — not a website, never opened in the browser`);
    }

    // would navigate the app to nothing useful → inert
    eq(classify(''), INERT, 'href="" would reload the app');
    eq(classify('   '), INERT, 'a blank href too');
    eq(classify(null), INERT, 'a missing href');
    eq(classify('?tab=2'), INERT, 'a query-only href reloads the app');
    eq(classify('file:///Users/me/x.html'), INERT, 'never navigate the app onto the filesystem');

    // not ours: left to the browser / the component that owns it
    eq(classify('#section'), NATIVE, 'a #hash link scrolls in place');
    eq(classify('#'), NATIVE, 'a bare # too');
    eq(classify('chatoss-file:///src/a.ts'), NATIVE, 'a chatoss-file: link belongs to the file-link handler');
    eq(classify('blob:tauri://localhost/abc'), NATIVE, 'blob: (a download)');
    eq(classify('data:text/plain,hello'), NATIVE, 'data:');
    eq(classify('javascript:void(0)'), NATIVE, 'javascript: is not a navigation we manage');
    eq(classify('vscode://file/x'), NATIVE, 'a custom scheme');

    // the app\'s own origin is not external (the dev server, a browser preview)
    eq(classify('http://localhost:5173/x', 'http://localhost:5173'), NATIVE, "a link into the app's own dev origin stays native");
    eq(classify('http://localhost:3000/x', 'http://localhost:5173'), external('http://localhost:3000/x'), 'another localhost port is still external');
    eq(classify('http://tauri.localhost/x', 'http://tauri.localhost'), NATIVE, "Windows' app origin is not external");
}

// ── the duplicate-open filter ─────────────────────────────────────────────────────────────────────────────────
{
    eq(dedupeKey('https://example.com'), 'https://example.com/', 'two spellings of one URL share a key');
    eq(dedupeKey('HTTPS://EXAMPLE.com/'), 'https://example.com/', '…regardless of case');
    eq(dedupeKey('not a url'), 'not a url', 'an unparseable string is its own key');
    const recent = new Map<string, number>();
    ok(!shouldSuppressDuplicateOpen(recent, 'k', 1000), 'the first open goes through');
    ok(shouldSuppressDuplicateOpen(recent, 'k', 1200), 'the same URL 200ms later is the duplicate');
    ok(shouldSuppressDuplicateOpen(recent, 'k', 1700), '…and 700ms later still');
    ok(!shouldSuppressDuplicateOpen(recent, 'k', 3000), 'a deliberate second click later is a new open');
    ok(!shouldSuppressDuplicateOpen(recent, 'other', 3050), 'a different URL is never suppressed');
    const big = new Map<string, number>();
    for (let i = 0; i < 50; i += 1) shouldSuppressDuplicateOpen(big, `k${i}`, 1000 + i);
    shouldSuppressDuplicateOpen(big, 'late', 1000 + 50_000);
    ok(big.size <= 2, `old entries are pruned (${big.size} left) — the map cannot grow without bound`);
}

// ── fake DOM bits ─────────────────────────────────────────────────────────────────────────────────────────────
interface FakeAnchor {
    localName: string;
    attrs: Record<string, string>;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
}
const anchor = (attrs: Record<string, string>, localName = 'a'): FakeAnchor => ({
    localName,
    attrs,
    getAttribute(name) {
        return name in attrs ? attrs[name] : null;
    },
    hasAttribute(name) {
        return name in attrs;
    },
});
interface FakeEvent {
    type: string;
    button: number;
    defaultPrevented: boolean;
    propagationStopped: boolean;
    target: unknown;
    composedPath?: () => unknown[];
    preventDefault(): void;
    stopPropagation(): void;
}
const fakeEvent = (over: Partial<FakeEvent> & { path?: unknown[] }): FakeEvent => {
    const event: FakeEvent = {
        type: over.type ?? 'click',
        button: over.button ?? 0,
        defaultPrevented: over.defaultPrevented ?? false,
        propagationStopped: false,
        target: over.target ?? null,
        composedPath: over.composedPath ?? (over.path ? () => over.path as unknown[] : undefined),
        preventDefault() {
            this.defaultPrevented = true;
        },
        stopPropagation() {
            this.propagationStopped = true;
        },
    };
    return event;
};
const asEvent = (event: FakeEvent): MouseEvent => event as unknown as MouseEvent;

// ── anchorFromEvent ───────────────────────────────────────────────────────────────────────────────────────────
{
    const a = anchor({ href: 'https://example.com' });
    const child = { localName: 'b' };
    eq(anchorFromEvent(asEvent(fakeEvent({ path: [child, a, { localName: 'div' }] }))), a as never, 'finds the anchor above the clicked child');
    eq(anchorFromEvent(asEvent(fakeEvent({ path: [child, { localName: 'div' }] }))), null, 'null when there is no anchor in the path');
    eq(anchorFromEvent(asEvent(fakeEvent({ path: [anchor({ name: 'top' })] }))), null, 'an anchor with no href is not a link');
    const viaClosest = fakeEvent({ target: { closest: (selector: string) => (selector === 'a[href]' ? a : null) } });
    eq(anchorFromEvent(asEvent(viaClosest)), a as never, 'falls back to closest("a[href]") when composedPath is unavailable');
    eq(anchorFromEvent(asEvent(fakeEvent({ target: null }))), null, 'no path, no target: null');
}

// ── handleLinkEvent ───────────────────────────────────────────────────────────────────────────────────────────
{
    const opened: string[] = [];
    const env = { baseHref: BASE, appOrigin: ORIGIN, open: (url: string) => void opened.push(url) };
    const run = (event: FakeEvent) => handleLinkEvent(asEvent(event), env);
    const click = (attrs: Record<string, string>, extra: Partial<FakeEvent> = {}) => fakeEvent({ path: [anchor(attrs)], ...extra });

    let e = click({ href: 'https://example.com/a' });
    eq(run(e), 'external', 'an external link is handled');
    ok(e.defaultPrevented, '…the navigation is cancelled');
    eq(opened, ['https://example.com/a'], '…and the URL is handed to the opener');

    opened.length = 0;
    e = click({ href: 'https://example.com/b', target: '_blank' });
    run(e);
    ok(e.defaultPrevented && opened.length === 1, 'target=_blank is handled the same way');
    ok(e.propagationStopped, '…and its propagation is STOPPED: tauri-plugin-shell injects a <body> click listener that opens every _blank link again (it ignores defaultPrevented) — two browser tabs');
    e = click({ href: 'https://example.com/B', target: '_BLANK' });
    run(e);
    ok(e.propagationStopped, '…whatever the case of the attribute');
    e = click({ href: 'https://example.com/plain' });
    run(e);
    ok(!e.propagationStopped, 'a link WITHOUT target=_blank keeps propagating (a component\'s own onClick still runs)');
    e = click({ href: 'docs/readme', target: '_blank' });
    run(e);
    ok(e.defaultPrevented && e.propagationStopped, 'an inert _blank link is also kept away from the shell plugin\'s listener');
    e = click({ href: '#top', target: '_blank' });
    run(e);
    ok(!e.defaultPrevented && !e.propagationStopped, 'a native (#hash) link is not touched, _blank or not');

    opened.length = 0;
    e = click({ href: 'https://example.com/m' }, { type: 'auxclick', button: 1 });
    eq(run(e), 'external', 'a MIDDLE click (auxclick, button 1) is handled');
    ok(e.defaultPrevented && opened.length === 1, '…and cancelled');

    opened.length = 0;
    e = click({ href: 'https://example.com/r' }, { type: 'auxclick', button: 2 });
    eq(run(e), 'skipped', 'a RIGHT click also fires auxclick — that belongs to the context menu');
    ok(!e.defaultPrevented && opened.length === 0, '…untouched');

    e = click({ href: 'https://example.com/x' }, { button: 2 });
    eq(run(e), 'skipped', 'a click event with a non-primary button is skipped');

    opened.length = 0;
    e = click({ href: 'https://example.com/pre' }, { defaultPrevented: true });
    eq(run(e), 'skipped', 'a click somebody already cancelled is theirs');
    eq(opened, [], '…nothing opened');

    for (const [href, outcome] of [
        ['blob:tauri://localhost/abc', 'native'],
        ['data:text/plain,hello', 'native'],
        ['./export.txt', 'skipped'],
        ['export.txt', 'skipped'],
    ] as const) {
        e = click({ href, download: 'x.txt' });
        eq(run(e), outcome, `a download of "${href}" is a download, not a navigation`);
        ok(!e.defaultPrevented && !e.propagationStopped, '…left alone');
    }
    opened.length = 0;
    e = click({ href: 'https://example.com/dl', download: 'x.txt' });
    eq(run(e), 'external', 'a `download` link to ANOTHER SITE is not a download (browsers ignore the attribute cross-origin: it navigates) — it is handled');
    ok(e.defaultPrevented && opened.length === 1, '…cancelled and opened in the default browser');

    e = click({ href: '#top' });
    eq(run(e), 'native', 'a #hash link is left to the browser');
    ok(!e.defaultPrevented, '…not cancelled');

    e = click({ href: 'chatoss-file:///x' });
    eq(run(e), 'native', 'chatoss-file: is left to its component');
    ok(!e.defaultPrevented, '…not cancelled');

    opened.length = 0;
    e = click({ href: 'docs/readme' });
    eq(run(e), 'inert', 'a relative href is cancelled');
    ok(e.defaultPrevented && opened.length === 0, '…without opening anything');

    opened.length = 0;
    e = click({ href: 'example.com/noscheme' });
    run(e);
    eq(opened, ['https://example.com/noscheme'], 'a scheme-less web link opens as https');

    eq(run(fakeEvent({ path: [{ localName: 'div' }] })), 'skipped', 'a click that is not on a link is skipped');

    // an opener that throws or rejects must not let the navigation through
    const thrower = { ...env, open: () => { throw new Error('boom'); } };
    e = click({ href: 'https://example.com/throw' });
    handleLinkEvent(asEvent(e), thrower);
    ok(e.defaultPrevented, 'a throwing opener still cancels the navigation');
    const rejecter = { ...env, open: () => Promise.reject(new Error('nope')) };
    e = click({ href: 'https://example.com/reject' });
    handleLinkEvent(asEvent(e), rejecter);
    ok(e.defaultPrevented, 'a rejecting opener still cancels the navigation');
}

// ── installExternalLinkGuard ──────────────────────────────────────────────────────────────────────────────────
{
    type Listener = (event: any) => void;
    const listeners: Array<{ type: string; fn: Listener; capture: unknown }> = [];
    const nativeOpens: unknown[][] = [];
    const win = {
        document: { baseURI: BASE },
        location: { origin: ORIGIN },
        addEventListener: (type: string, fn: Listener, options?: unknown) => void listeners.push({ type, fn, capture: options }),
        removeEventListener: (type: string, fn: Listener) => {
            const at = listeners.findIndex((l) => l.type === type && l.fn === fn);
            if (at >= 0) listeners.splice(at, 1);
        },
        open: (...args: unknown[]) => {
            nativeOpens.push(args);
            return { fake: 'popup' };
        },
    };
    const originalOpen = win.open;
    const opened: string[] = [];
    const uninstall = installExternalLinkGuard(win as unknown as GuardWindow, (url) => void opened.push(url));

    eq(listeners.map((l) => l.type).sort(), ['auxclick', 'click'], 'listens for click and auxclick');
    ok(listeners.every((l) => l.capture === true), '…in the CAPTURE phase (it must beat a handler that stops propagation)');

    const second = installExternalLinkGuard(win as unknown as GuardWindow, () => {});
    eq(listeners.length, 2, 'a second install on the same window adds nothing (HMR / StrictMode safe)');
    second();

    // window.open
    eq(win.open('https://example.com/wo', '_blank'), null, 'window.open(external) returns null (no popup)');
    eq(opened, ['https://example.com/wo'], '…and hands the URL to the default browser');
    eq(win.open('docs/relative'), null, 'window.open(relative) is cancelled');
    eq(opened.length, 1, '…and opens nothing');
    eq(nativeOpens.length, 0, 'neither reached the native window.open');
    const blank = win.open();
    eq(blank, { fake: 'popup' } as never, 'window.open() with no URL (a library that fills the popup itself) stays native');
    win.open('blob:tauri://localhost/x', '_blank');
    eq(nativeOpens.length, 2, 'window.open(blob:) stays native too');

    // a real click through the installed listener
    opened.length = 0;
    const clickListener = listeners.find((l) => l.type === 'click')!.fn;
    const ev = fakeEvent({ path: [anchor({ href: 'https://example.com/live' })] });
    clickListener(ev);
    ok(ev.defaultPrevented && opened.length === 1 && opened[0] === 'https://example.com/live', 'the installed click listener cancels + opens');
    clickListener({ type: 'click', button: 0, get defaultPrevented(): boolean { throw new Error('listener bug'); } });
    ok(true, 'an exception inside the listener never escapes (a guard must not break a click)');

    uninstall();
    eq(listeners.length, 0, 'uninstall removes both listeners');
    ok(win.open === originalOpen, '…and restores window.open');
    const again = installExternalLinkGuard(win as unknown as GuardWindow, () => {});
    eq(listeners.length, 2, 'after an uninstall the guard can be installed again');
    again();
}

console.log(`externalLinks: ${n} assertions passed.`);
