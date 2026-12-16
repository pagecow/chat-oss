// Run: npx tsx src/lib/externalLinksGuards.test.ts
//
// Source-level guards for "a link click never navigates ChatOSS". The behaviour is pinned elsewhere
// (externalLinks.test.ts for the decision + the guard, appBridgeProxy.test.ts for the app-frame half, nav_guard.rs's
// tests for the native policy, scripts/e2e-external-links.mjs against the built bundle in a real layout engine).
// What none of those can see is a refactor that quietly UNWIRES it — each of these regresses without a type error
// and without a failing unit test, and the user is back on a website with no way home:
//
//   A. main.tsx stops installing the page-level guard (or installs it after React could mount).
//   B. openExternal loses its duplicate filter → every markdown link opens TWO browser tabs.
//   C. PaneMessage loses the urlTransform → every file path in a tool line is a button that RELOADS the app.
//   D. the app-frame proxy loses its guard → an installed/Create app's plain link replaces the APP with the website.
//   E. the native net (nav_guard) is no longer registered / no longer acts on its own policy / is rebuilt on on_navigation.
//   F. lib/externalLinks.ts grows an import (desktop.ts imports it — a back-edge is an import cycle).
//
// Every pattern below is matched against COMMENT-STRIPPED source, so a line that was merely commented out (or a
// sentence in a doc comment that quotes the call) cannot satisfy a guard. Each was mutation-checked.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

const here = dirname(fileURLToPath(import.meta.url));
// `//` line comments and block comments out — the strings in these files never contain a bare `//` in a position
// these patterns look at (URLs live inside string literals the patterns do not touch).
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const read = (...parts: string[]): string => readFileSync(join(here, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');
const code = (...parts: string[]): string => stripComments(read(...parts));

const mainTsx = code('main.tsx');
const desktop = code('lib', 'desktop.ts');
const links = read('lib', 'externalLinks.ts');
const proxy = code('lib', 'appBridgeProxy.js');
const proxyRaw = read('lib', 'appBridgeProxy.js');
const paneMessage = code('code', 'pane', 'PaneMessage.tsx');
const mainRs = code('..', 'src-tauri', 'src', 'main.rs');
const navGuardRs = code('..', 'src-tauri', 'src', 'nav_guard.rs');

console.log('A. the page-level guard is installed first, in the desktop block');
{
    ok(/import \{ detectPlatform, openExternal \} from '\.\/lib\/desktop';/.test(mainTsx), 'main.tsx imports openExternal');
    ok(/import \{ installExternalLinkGuard, type GuardWindow \} from '\.\/lib\/externalLinks';/.test(mainTsx), '…and the installer');
    const call = /^\s*installExternalLinkGuard\(window as unknown as GuardWindow, openExternal\);\s*$/m.exec(mainTsx);
    ok(call !== null, 'main.tsx CALLS the installer with the real opener (a commented-out call does not count)');
    ok(/try \{\s*installExternalLinkGuard\([^)]*\);\s*\} catch/.test(mainTsx), '…inside a try/catch: a guard that cannot install must never stop the app booting');
    const block = mainTsx.indexOf('.__TAURI_INTERNALS__) {');
    const render = mainTsx.indexOf('ReactDOM.createRoot(');
    ok(call !== null && block !== -1 && call.index > block, '…inside the desktop-shell block (the guard needs the bridge: openExternal is the Tauri shell plugin there)');
    ok(call !== null && render !== -1 && call.index < render, '…and before React can mount (no click can beat it)');
}

console.log('B. openExternal drops the duplicate open');
{
    const open = desktop.slice(desktop.indexOf('export const openExternal = async'));
    ok(/shouldSuppressDuplicateOpen\(recentExternalOpens, dedupeKey\(url\), Date\.now\(\)\)\) return;/.test(open), 'openExternal asks the duplicate filter before it does anything');
    ok(open.indexOf('shouldSuppressDuplicateOpen') !== -1 && open.indexOf('shouldSuppressDuplicateOpen') < open.indexOf('hasDesktopBridge()'), '…first, before the bridge check');
    ok(/from '\.\/externalLinks'/.test(desktop), 'desktop.ts imports the filter from lib/externalLinks');
}

console.log("C. a tool line's file link survives react-markdown (it used to reload the app)");
{
    const uses = [...paneMessage.matchAll(/<ReactMarkdown\b[\s\S]*?>/g)].map((m) => m[0]);
    ok(uses.length === 2, `PaneMessage renders assistant text through two <ReactMarkdown> elements (${uses.length})`);
    ok(uses.every((tag) => /urlTransform=\{keepFileLinks\}/.test(tag)), '…and BOTH pass urlTransform={keepFileLinks} (react-markdown 9 blanks chatoss-file: to href="" otherwise)');
    ok(/import \{ keepFileLinks \} from '\.\/fileLinkUrl';/.test(paneMessage), '…imported from fileLinkUrl.ts');
}

console.log('D. the .aip app frame never navigates to a website');
{
    ok(/window\.addEventListener\('click', onClick, true\);/.test(proxy) && /window\.addEventListener\('auxclick', onClick, true\);/.test(proxy), 'the proxy listens for click + auxclick on the window in the CAPTURE phase (a stopPropagation() anywhere on a link\'s path — a link inside a clickable card — would hide the click from a bubble-phase guard and the frame would navigate)');
    ok(/if \(event\.defaultPrevented\) return;/.test(proxy), '…and leaves a click something earlier already cancelled alone');
    ok(/a\.closest\('\[data-chatoss-link="app"\]'\)\) return;/.test(proxy), '…and a link marked data-chatoss-link="app" is left to the app');
    ok(/call\('openExternal', 'open', \[url\]\)/.test(proxy), 'a link goes through the capability-gated openExternal.open (allowlist + capability enforced by the host)');
    ok(/function ownsFrameNamed\(name\)/.test(proxy) && /document\.getElementsByName\(name\)/.test(proxy) && !/window\.frames\[/.test(proxy), "a link that targets one of the app's own named iframes keeps loading into it (looked up through the DOM — window.frames[name] also matches element ids and globals)");
    ok(/function isDuplicateOpen\(/.test(proxy) && /isDuplicateOpen\(openKey\)\) return Promise\.resolve\(\);/.test(proxy), 'two openExternal.open calls for one URL are one message to the host');
    ok(/delete recentOpens\[openKey\];/.test(proxy), '…and a REJECTED open is forgotten (a retry must reach the host, not turn into a silent success)');
    ok(/window\.open = function \(url\)/.test(proxy), 'window.open("https://…") is routed the same way');
    ok((proxyRaw.match(/<\/script/gi) ?? []).length === 1, 'the proxy still contains no NEW closing-script sequence (its header comment names it once; the srcdoc path inlines the file)');
    ok(!/=>|`/.test(proxy), 'and stays ES5-ish (no arrows / template literals)');
}

console.log('E. the native net is registered, acts on its own policy, and is built on on_page_load');
{
    ok(/^mod nav_guard;$/m.test(mainRs), 'main.rs declares mod nav_guard');
    ok(/\.plugin\(nav_guard::init\(is_shell_window_label\)\)/.test(mainRs), '…and registers it with the SAME shell-window predicate the quit handshake uses');
    ok(/\.on_page_load\(/.test(navGuardRs), 'nav_guard hooks on_page_load (main frame only)');
    ok(!/\.on_navigation\(/.test(navGuardRs), '…and NOT on_navigation (wry reports sub-frame navigations too — it would blank every iframe that embeds a website)');
    ok(/match decide\(is_shell_label\(webview\.label\(\)\), event, url\) \{/.test(navGuardRs), 'the hook asks decide() — with the shell-window predicate — for every event');
    ok(/Decision::Recover\(escape\) => recover\(webview, url, escape\),/.test(navGuardRs), '…and RECOVERS when it says so');
    ok(/Decision::RememberHome => \{[\s\S]{0,260}\.insert\(webview\.label\(\)\.to_string\(\), url\.clone\(\)\);/.test(navGuardRs), '…and remembers the finished app page as the way home');
    ok(/Some\(home\) => webview\.navigate\(home\)\.is_ok\(\),/.test(navGuardRs), 'recovery sends the window back to that page');
    ok(/if escape == Escape::PublicWebsite \{\s*open_in_default_browser\(&webview, &external\);\s*\}/.test(navGuardRs), '…and opens only a public WEBSITE in the browser (a dropped file is never "opened")');
    ok(/matches!\(url\.scheme\(\), "http" \| "https"\)/.test(navGuardRs) && /host == "localhost" \|\| host\.ends_with\("\.localhost"\)/.test(navGuardRs), 'the classifier is http(s) only and exempts localhost / *.localhost (tauri.localhost, the dev server)');
    ok(/url\.scheme\(\) == "file"/.test(navGuardRs) && /Escape::LocalFile/.test(navGuardRs), 'a main frame on a LOCAL FILE (a file dropped on the window) is sent home too');
    ok(/allow_recovery\(/.test(navGuardRs) && /Duration::from_secs\(10\)/.test(navGuardRs), 'a circuit breaker stops a navigation loop');
    ok(!/eprintln!\([^;]*\{external\}/.test(navGuardRs) && !/eprintln!\([^;]*\{url\}/.test(navGuardRs), 'no log line prints a full URL (a query string can carry a token) — only scheme://host');
}

console.log('F. lib/externalLinks.ts imports nothing');
{
    ok(!/^import /m.test(links), 'externalLinks.ts has no imports (desktop.ts imports it; a back-edge would be a cycle)');
}

if (failures > 0) {
    console.error(`\n${failures} externalLinksGuards assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll externalLinksGuards tests passed.');
