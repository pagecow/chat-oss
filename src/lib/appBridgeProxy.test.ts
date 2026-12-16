// Run: npx tsx src/lib/appBridgeProxy.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/lib/appBridgeProxy.js. It must never
// re-implement the logic it checks.
//
// The previous version of this file did exactly that ("Simulate the sanitize
// logic…") and so it passed green while the shipped proxy was fatally broken:
// commit 147138b added a catch-all `else if (value)` to sanitize()'s
// AbortSignal chain, which replaced EVERY bridge call's arguments array with
// `{ __chatossError: … }`. The host then ran `(data.args ?? []).map(...)` on a
// plain object, threw inside its own message handler, and never settled the
// promise — so every `await window.chatoss.*` in every .aip app hung forever.
//
// What this test does instead: it evaluates the actual proxy file in a fake
// iframe window, captures what it posts to `parent`, and asserts the wire
// message is the shape the host can consume. Anything that breaks argument
// marshalling fails here.
//
// Both load paths use this same file — src-tauri/src/aip.rs include_str!s it
// for the aip:// desktop path, and appRuntime.ts inlines it for the srcdoc /
// preview path — so one test covers both.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const PROXY_PATH = join(process.cwd(), 'src/lib/appBridgeProxy.js');

interface Posted {
    __chatoss?: string;
    callId?: string;
    namespace?: string;
    method?: string;
    args?: unknown;
    abort?: string;
}

/** Load the real appBridgeProxy.js into a fake iframe window.
 *
 *  🔴 `run(code)` evaluates code INSIDE the sandbox realm. Every argument the
 *  test passes to a bridge method must be constructed there: sanitize() checks
 *  `value instanceof AbortSignal` and
 *  `Object.getPrototypeOf(value) === Object.prototype`, and both are false
 *  across realms. A test that builds its arguments out here would silently
 *  exercise the "unknown object" path instead of the real one. In the browser
 *  the app and the proxy always share one realm, which is what `run` models. */
const loadProxy = (): {
    posted: Posted[];
    win: Record<string, any>;
    run: (code: string) => unknown;
    /** What the proxy registered with window.addEventListener (the external-link guard listens here, in the CAPTURE phase). */
    winListeners: Array<{ type: string; fn: (event: any) => void; capture: unknown }>;
    /** document.getElementsByName(name) → these fake elements (the app's own named frames). */
    namedElements: Record<string, Array<{ tagName: string }>>;
} => {
    const source = readFileSync(PROXY_PATH, 'utf8');
    const posted: Posted[] = [];
    const winListeners: Array<{ type: string; fn: (event: any) => void; capture: unknown }> = [];
    const namedElements: Record<string, Array<{ tagName: string }>> = {};
    const win: Record<string, any> = {
        addEventListener: (type: string, fn: (event: any) => void, capture?: unknown) => {
            winListeners.push({ type, fn, capture });
        },
        removeEventListener: () => {},
        postMessage: () => {},
        parent: { postMessage: (msg: Posted) => posted.push(msg) },
        location: { href: 'about:srcdoc' },
        navigator: { userAgent: 'node' },
        document: {
            createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {} },
            addEventListener: () => {},
            getElementsByName: (name: string) => namedElements[name] ?? [],
            readyState: 'complete',
            getElementById: () => null,
            querySelectorAll: () => [],
        },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        AbortSignal,
    };
    win.window = win;
    win.self = win;
    win.top = win;
    win.globalThis = win;
    const ctx = vm.createContext(win);
    vm.runInContext(source, ctx, { filename: 'appBridgeProxy.js' });
    assert.ok(win.chatoss, 'the proxy must define window.chatoss');
    return { posted, win, run: (code: string) => vm.runInContext(code, ctx), winListeners, namedElements };
};

/** Compare across the realm boundary: structural equality on plain data,
 *  ignoring which realm built the Array/Object. */
const sameData = (actual: unknown, expected: unknown, msg: string): void =>
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);

/** The host's own argument handling, copied from appRuntime.ts:308 — this is
 *  the line that throws when `args` is not an array. Kept as one expression so
 *  the failure mode under test is exactly the production one. */
const hostReadsArgs = (message: Posted): unknown[] => (message.args as unknown[] ?? []).map((a) => a);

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
// Same, for a check that has to wait for microtasks (a promise the proxy settles from the host's reply). The summary
// at the bottom waits for every one of them.
const pendingChecks: Array<Promise<void>> = [];
const checkAsync = (name: string, fn: () => Promise<void>): void => {
    pendingChecks.push(
        fn().then(
            () => console.log(`  ✓ ${name}`),
            (err: unknown) => {
                failures += 1;
                console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
            },
        ),
    );
};

console.log('appBridgeProxy — argument marshalling (the real file)');

check('a call with a string argument posts an ARRAY the host can map over', () => {
    const { posted, run } = loadProxy();
    run("chatoss.files.readFile('/Users/me/proj/AGENTS.md')");
    assert.equal(posted.length, 1, 'exactly one message posted');
    const msg = posted[0];
    assert.equal(msg.namespace, 'files');
    assert.equal(msg.method, 'readFile');
    assert.ok(Array.isArray(msg.args), `args must be an ARRAY, got ${JSON.stringify(msg.args)}`);
    assert.equal(hostReadsArgs(msg)[0], '/Users/me/proj/AGENTS.md');
});

check('a zero-argument call posts an empty array, not an error marker', () => {
    const { posted, run } = loadProxy();
    run('chatoss.background.isHeadlessRun()');
    assert.ok(Array.isArray(posted[0].args), `args must be an ARRAY, got ${JSON.stringify(posted[0].args)}`);
    assert.equal(hostReadsArgs(posted[0]).length, 0, 'no phantom arguments');
});

check('plain-object and number arguments survive intact', () => {
    const { posted, run } = loadProxy();
    run("chatoss.apps.call('com.chatoss.engine', 'runTurn', { conversationId: 'c1', messages: [] }, { timeoutMs: 1800000 })");
    const args = hostReadsArgs(posted[0]) as unknown[];
    assert.equal(args[0], 'com.chatoss.engine');
    assert.equal(args[1], 'runTurn');
    sameData(args[2], { conversationId: 'c1', messages: [] }, 'the args object must arrive unchanged');
    sameData(args[3], { timeoutMs: 1800000 }, 'the options object must arrive unchanged');
});

check('nested arrays and objects round-trip', () => {
    const { posted, run } = loadProxy();
    run("chatoss.chat.runTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'read_file' }] })");
    const args = hostReadsArgs(posted[0]) as Array<Record<string, unknown>>;
    sameData(args[0].messages, [{ role: 'user', content: 'hi' }], 'nested message array');
    sameData(args[0].tools, [{ name: 'read_file' }], 'nested tool array');
});

console.log('appBridgeProxy — AbortSignal handling (the behaviour the guard was for)');

check('a real AbortSignal becomes a __chatossSignal marker, not a clone attempt', () => {
    const { posted, run } = loadProxy();
    run("globalThis.__c = new AbortController(); chatoss.terminal.exec('git status', { signal: __c.signal })");
    const args = hostReadsArgs(posted[0]) as Array<Record<string, unknown>>;
    assert.equal(args[0], 'git status');
    const marker = (args[1] as { signal?: { __chatossSignal?: string } }).signal;
    assert.ok(marker && typeof marker.__chatossSignal === 'string', `expected a signal marker, got ${JSON.stringify(marker)}`);
});

check('aborting fires an abort message to the host', () => {
    const { posted, run } = loadProxy();
    run("globalThis.__c = new AbortController(); chatoss.terminal.exec('sleep 60', { signal: __c.signal })");
    const sigId = ((hostReadsArgs(posted[0]) as Array<Record<string, any>>)[1].signal as { __chatossSignal: string })
        .__chatossSignal;
    assert.ok(sigId, 'a signal marker is required before the abort can be observed');
    run('__c.abort()');
    assert.ok(
        posted.some((m) => m.abort === sigId),
        'aborting the caller signal must post an abort message for that signal id',
    );
});

check('a NON-signal passed as `signal` does not crash and does not eat the other args', () => {
    // The original bug report: `signal.removeEventListener is not a function`.
    // A bogus signal must be tolerated AND must not corrupt the rest of the call.
    const { posted, run } = loadProxy();
    run("chatoss.terminal.exec('git status', { signal: {}, cwd: '/tmp' })");
    const args = hostReadsArgs(posted[0]) as Array<Record<string, unknown>>;
    assert.equal(args[0], 'git status', 'the command argument must survive a bogus signal');
    assert.equal((args[1] as { cwd?: string }).cwd, '/tmp', 'sibling options must survive a bogus signal');
});

check('a function argument becomes a __chatossCb marker', () => {
    const { posted, run } = loadProxy();
    run("chatoss.data.onChanged('engine.progress', function () {})");
    const args = hostReadsArgs(posted[0]) as unknown[];
    assert.equal(args[0], 'engine.progress');
    assert.ok(
        (args[1] as { __chatossCb?: string })?.__chatossCb,
        `expected a callback marker, got ${JSON.stringify(args[1])}`,
    );
});

console.log('appBridgeProxy — external links never navigate the app frame');

// A fake click on an <a> (what the frame-side guard reads: composedPath / target.closest, getAttribute / hasAttribute).
const linkClick = (
    attrs: Record<string, string>,
    over: { type?: string; button?: number; defaultPrevented?: boolean; ownedByApp?: boolean } = {},
): { type: string; button: number; defaultPrevented: boolean; composedPath: () => unknown[]; preventDefault: () => void } => {
    const a = {
        localName: 'a',
        getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
        hasAttribute: (name: string) => name in attrs,
        // the opt-out: the link or a container carries data-chatoss-link="app"
        closest: (selector: string) => (over.ownedByApp && selector === '[data-chatoss-link="app"]' ? { fake: 'owner' } : null),
    };
    const event = {
        type: over.type ?? 'click',
        button: over.button ?? 0,
        defaultPrevented: over.defaultPrevented ?? false,
        composedPath: () => [{ localName: 'b' }, a, { localName: 'div' }],
        preventDefault() {
            event.defaultPrevented = true;
        },
    };
    return event;
};
const listenerFor = (winListeners: ReturnType<typeof loadProxy>['winListeners'], type: string) => {
    const hit = winListeners.find((l) => l.type === type && l.capture === true);
    assert.ok(hit, `the proxy must listen for "${type}" on the window in the CAPTURE phase`);
    return hit;
};
const openedUrls = (posted: Posted[]): string[] =>
    posted.filter((m) => m.namespace === 'openExternal' && m.method === 'open').map((m) => (m.args as string[])[0]);

check("the guard listens for click and auxclick on the window in the CAPTURE phase (it must beat a handler that stops propagation)", () => {
    const { winListeners } = loadProxy();
    listenerFor(winListeners, 'click');
    listenerFor(winListeners, 'auxclick');
});

check('a click on an https link is cancelled and sent through openExternal.open', () => {
    const { posted, winListeners } = loadProxy();
    const event = linkClick({ href: 'https://example.com/docs' });
    listenerFor(winListeners, 'click').fn(event);
    assert.ok(event.defaultPrevented, 'the frame must not navigate');
    assert.equal(posted.length, 1, 'exactly one message to the host');
    assert.equal(posted[0].namespace, 'openExternal');
    assert.equal(posted[0].method, 'open');
    assert.equal(JSON.stringify(posted[0].args), JSON.stringify(['https://example.com/docs']));
});

check('mailto: and protocol-relative links are routed too; a middle click as well, a right click not', () => {
    const { posted, winListeners } = loadProxy();
    const click = listenerFor(winListeners, 'click').fn;
    const aux = listenerFor(winListeners, 'auxclick').fn;
    click(linkClick({ href: 'mailto:hi@example.com' }));
    click(linkClick({ href: '//cdn.example.com/x' }));
    aux(linkClick({ href: 'https://example.com/mid' }, { type: 'auxclick', button: 1 }));
    const right = linkClick({ href: 'https://example.com/right' }, { type: 'auxclick', button: 2 });
    aux(right);
    assert.equal(JSON.stringify(openedUrls(posted)), JSON.stringify(['mailto:hi@example.com', 'https://cdn.example.com/x', 'https://example.com/mid']));
    assert.ok(!right.defaultPrevented, 'a right click belongs to the context menu');
});

check("an app's own pages, #hash links, blob:/data:/relative downloads, other schemes and already-cancelled clicks are left alone", () => {
    const { posted, winListeners } = loadProxy();
    const click = listenerFor(winListeners, 'click').fn;
    const untouched: Array<Record<string, string>> = [
        { href: 'page2.html' },
        { href: './sub/index.html' },
        { href: '/abs/path' },
        { href: '#section' },
        { href: 'blob:null/abc', download: 'x.txt' },
        { href: 'data:text/plain,hi', download: 'x.txt' },
        { href: 'export.csv', download: 'x.csv' },
        { href: 'data:text/plain,hi' },
        { href: 'javascript:void(0)' },
        { href: 'ftp://example.com/x' },
        { href: 'tel:+15551234567' },
    ];
    for (const attrs of untouched) {
        const event = linkClick(attrs);
        click(event);
        assert.ok(!event.defaultPrevented, `${JSON.stringify(attrs)} must keep its normal behaviour`);
    }
    const handled = linkClick({ href: 'https://example.com/handled' }, { defaultPrevented: true });
    click(handled);
    assert.equal(posted.length, 0, 'nothing was routed to the host');
});

check('data-chatoss-link="app" hands a link (or a container\'s links) back to the app: the guard leaves it entirely alone', () => {
    const { posted, winListeners } = loadProxy();
    const owned = linkClick({ href: 'https://example.com/the-app-decides' }, { ownedByApp: true });
    listenerFor(winListeners, 'click').fn(owned);
    assert.ok(!owned.defaultPrevented, 'not cancelled — the app handles it');
    assert.equal(posted.length, 0, 'nothing sent to the host');
});

check('an external link with a `download` attribute is still routed (browsers ignore `download` cross-origin: it would NAVIGATE the frame)', () => {
    const { posted, winListeners } = loadProxy();
    const event = linkClick({ href: 'https://example.com/file.zip', download: 'file.zip' });
    listenerFor(winListeners, 'click').fn(event);
    assert.ok(event.defaultPrevented);
    assert.equal(JSON.stringify(openedUrls(posted)), JSON.stringify(['https://example.com/file.zip']));
});

check('a link that targets an <iframe name="…"> the app owns keeps loading into it — and only a real frame counts (not an element id or a global)', () => {
    const { posted, winListeners, win, namedElements } = loadProxy();
    namedElements.viewer = [{ tagName: 'IFRAME' }];
    namedElements.pane = [{ tagName: 'frame' }]; // lower case: tagName is compared upper-cased
    namedElements.widget = [{ tagName: 'OBJECT' }];
    namedElements.box = [{ tagName: 'DIV' }]; // <div name="box"> is not a frame
    // `window.frames[name]` would match element ids and globals (window.top, window.document): the guard must not use it
    win.frames = { box: { window: {} }, top: {}, document: {} };
    const click = listenerFor(winListeners, 'click').fn;
    for (const owned of ['viewer', 'pane', 'widget']) {
        const named = linkClick({ href: 'https://example.com/into-the-frame', target: owned });
        click(named);
        assert.ok(!named.defaultPrevented, `target="${owned}" is a frame the app owns: it loads the site there on purpose`);
    }
    assert.equal(posted.length, 0);
    for (const target of ['_blank', '_self', '_top', '_parent', 'nonexistent', 'box', 'top', 'document']) {
        const event = linkClick({ href: 'https://example.com/x', target });
        click(event);
        assert.ok(event.defaultPrevented, `target="${target}" is NOT a frame the app owns — it is routed to the default browser`);
    }
});

checkAsync("the app's own openExternal.open and the guard never open one URL twice; a REJECTED open can be retried", async () => {
    const { posted, winListeners, run, win } = loadProxy();
    // the guard goes first (capture), then the app's own handler asks for the same URL
    listenerFor(winListeners, 'click').fn(linkClick({ href: 'https://example.com/both' }));
    run("chatoss.openExternal.open('https://example.com/both')");
    assert.equal(JSON.stringify(openedUrls(posted)), JSON.stringify(['https://example.com/both']), 'one message to the host');
    // …a different URL is never suppressed, and other namespaces never are
    run("chatoss.openExternal.open('https://example.com/other')");
    run("chatoss.files.readFile('/a'); chatoss.files.readFile('/a')");
    assert.equal(openedUrls(posted).length, 2);
    assert.equal(posted.filter((m) => m.namespace === 'files').length, 2, 'only openExternal.open has a duplicate filter');
    // the host DENIES an open (capability off / host not on the allowlist): the same URL must reach the host again
    run("window.__denied = chatoss.openExternal.open('https://example.com/denied'); window.__denied.catch(function () {});");
    const lastOpen = (): Posted => {
        const opens = posted.filter((m) => m.namespace === 'openExternal');
        return opens[opens.length - 1];
    };
    const deniedCall = lastOpen();
    const message = winListeners.find((l) => l.type === 'message');
    assert.ok(message, 'the proxy listens for the host\'s replies');
    message.fn({ source: win.parent, data: { __chatoss: 'v1', callId: deniedCall.callId, result: { __error: 'not allowed' } } });
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the proxy's rejection handler run
    run("chatoss.openExternal.open('https://example.com/denied').catch(function () {})");
    assert.equal(openedUrls(posted).filter((u) => u === 'https://example.com/denied').length, 2, 'a rejected open is forgotten: the retry reaches the host');
    // …whereas a SUCCESSFUL open within the window is still one tab
    const okCall = lastOpen();
    message.fn({ source: win.parent, data: { __chatoss: 'v1', callId: okCall.callId, result: null } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    run("chatoss.openExternal.open('https://example.com/denied')");
    assert.equal(openedUrls(posted).filter((u) => u === 'https://example.com/denied').length, 2, 'an accepted open is not repeated within 800ms');
});

check('a click that is not on a link (or a malformed event) never throws and posts nothing', () => {
    const { posted, winListeners } = loadProxy();
    const click = listenerFor(winListeners, 'click').fn;
    click({ type: 'click', button: 0, defaultPrevented: false, composedPath: () => [{ localName: 'div' }] });
    click({ type: 'click', button: 0, defaultPrevented: false });
    click({});
    assert.equal(posted.length, 0);
});

check('window.open("https://…") is routed the same way; every other call reaches the NATIVE window.open', () => {
    const source = readFileSync(PROXY_PATH, 'utf8');
    const native: unknown[][] = [];
    const posted: Posted[] = [];
    const win: Record<string, any> = {
        addEventListener: () => {},
        removeEventListener: () => {},
        postMessage: () => {},
        parent: { postMessage: (msg: Posted) => posted.push(msg) },
        location: { href: 'about:srcdoc' },
        navigator: { userAgent: 'node' },
        document: { createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }), head: { appendChild: () => {} }, body: { appendChild: () => {} }, addEventListener: () => {}, readyState: 'complete', getElementById: () => null, querySelectorAll: () => [] },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        AbortSignal,
        open: (...args: unknown[]) => {
            native.push(args);
            return { fake: 'popup' };
        },
    };
    win.window = win;
    win.self = win;
    win.top = win;
    win.globalThis = win;
    const ctx = vm.createContext(win);
    vm.runInContext(source, ctx, { filename: 'appBridgeProxy.js' });
    assert.equal(vm.runInContext("window.open('https://example.com/popup', '_blank')", ctx), null, 'no popup');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].namespace, 'openExternal');
    assert.equal(JSON.stringify(posted[0].args), JSON.stringify(['https://example.com/popup']));
    assert.equal(native.length, 0, 'the external URL never reached the native window.open');
    const relative = vm.runInContext("window.open('page2.html', 'side')", ctx) as { fake?: string };
    assert.equal(relative.fake, 'popup', 'a relative URL reaches the NATIVE window.open and gets its result back');
    assert.equal(JSON.stringify(native), JSON.stringify([['page2.html', 'side']]), '…with the original arguments');
    vm.runInContext('window.open()', ctx);
    assert.equal(native.length, 2, 'a blank window.open() too');
    assert.equal(posted.length, 1, 'and none of them were sent to the host');
});

console.log('appBridgeProxy — source-level guard');

check('sanitize() has no catch-all else on the AbortSignal chain', () => {
    // Belt and braces: the behavioural tests above are the real protection, but
    // this pins the exact shape that broke so a re-introduction is unmistakable.
    const source = readFileSync(PROXY_PATH, 'utf8');
    assert.ok(
        !/__chatossError/.test(source),
        'appBridgeProxy.js must not return a __chatossError marker from sanitize() — every non-signal value has to fall through to the array/object recursion',
    );
});

void Promise.all(pendingChecks).then(() => {
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nall appBridgeProxy checks passed');
});
