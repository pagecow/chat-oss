// Run: npx tsx src/code/viewSwitchGuards.test.ts
//
// Source-level guards for "ChatOSS moved me somewhere I did not go" (2026-10). Two
// independent causes, each of which silently regresses because tsc cannot see it:
//
//   A. A background merge yanked the user into another project.
//      `mergeWorktree` activates the Merge agent's new conversation on a conflict
//      unless told `background`; the engine's auto-merge once passed that flag and a
//      later merge dropped it. In Code the open project follows the active chat, so a
//      sub-agent in another repo's folder took the user with it.
//
//   B. A web-view RESTART booted like a fresh launch. On macOS the OS can kill a
//      window's web content process and Tauri reloads the page silently; every
//      running turn dies, and the page came back on the section of the localStorage
//      key all windows share (another window's — Code turned into Kanban) and the
//      newest chat across every project. Rust still held the window's last-pushed
//      context; nothing read it back, and a boot-time push of defaults would have
//      overwritten it before it could be.
//
// What each guard protects is stated beside it. Behavioural halves live in
// turn/mergeFocus.test.ts, lib/webviewRestart.test.ts and the cargo tests in
// src-tauri/src/webview_restart.rs.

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
const read = (...parts: string[]): string => readFileSync(join(here, ...parts), 'utf8').replace(/\r\n/g, '\n');
const engine = read('useChat.ts');
const worktreeOps = read('useWorktreeOps.ts');
const app = read('..', 'App.tsx');
const windowState = read('..', 'lib', 'windowState.ts');
const mainRs = read('..', '..', 'src-tauri', 'src', 'main.rs');
const restartRs = read('..', '..', 'src-tauri', 'src', 'webview_restart.rs');

console.log('A. a background merge never moves the user');
{
    const segments = engine.split('mergeWorktreeRef.current(').slice(1);
    ok(segments.length >= 3, `the engine merges through mergeWorktreeRef at ${segments.length} sites (2 auto-merge + the merge_worktree tool)`);
    segments.forEach((segment, index) => {
        ok(/^[^;]{0,420}background/.test(segment), `merge call site ${index + 1} states a \`background\` option — a merge with no stated focus rule activates a Merge agent's conversation`);
    });
    const autoMerges = engine.match(/mergeWorktreeRef\.current\(subId, \{ background: true \}\)/g) ?? [];
    ok(autoMerges.length === 2, `both engine auto-merges (the 'done' path and the settled-with-work path) pass { background: true } (${autoMerges.length} of 2)`);
    ok(/mergeStaysInBackground\(\{/.test(engine) && /from '\.\/turn\/mergeFocus'/.test(engine), 'the merge_worktree tool decides through turn/mergeFocus.ts (sub-agents and chats off-screen stay in the background)');
}
{
    const activations = worktreeOps.match(/setActiveConversationId\(mergeConversation\.id\)/g) ?? [];
    ok(activations.length === 1, 'mergeWorktree activates the Merge agent conversation in exactly one place');
    ok(/if \(!opts\?\.background\) \{\s*setActiveConversationId\(mergeConversation\.id\);/.test(worktreeOps), 'and only when the merge is NOT in the background');
    ok(/mergeWorktreeRef: React\.MutableRefObject<[\s\S]{0,260}opts\?: \{ background\?: boolean \}/.test(worktreeOps), 'the ref the engine merges through accepts the option (a type that dropped it would let the flag be silently omitted again)');
}

console.log('B. a web-view restart lands the user back where they were');
{
    const restoreAt = app.indexOf('const live = await readLiveWindowContext();');
    const durableAt = app.indexOf('await restoreWindowsIfNeeded()');
    ok(restoreAt !== -1 && durableAt !== -1 && restoreAt < durableAt, 'the restore effect reads the window’s LIVE context before it consults the durable window-state file');
    ok(/const restored = live \?\? \(leader \? await restoreWindowsIfNeeded\(\) : await consumeRestoredSection\(\)\);/.test(app), 'and the live context WINS (it is fresher than any file by construction), with the old paths as the fallback');
}
{
    ok(/useEffect\(\(\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(!codeViewRestoreSettled\) return;\s*const pushContext = \(\) =>/.test(app), 'the context push does nothing until this window’s restore has resolved (a boot-time push of defaults would overwrite what a reload must read back)');
    const deps = app.slice(app.indexOf('const pushContext = () =>'));
    ok(/codeView,\s*codeViewRestoreSettled,\s*\]\);/.test(deps.slice(0, 2200)), 'and the push re-runs when the restore settles');
    const callSites = app.match(/\bsetWindowContext\(/g) ?? [];
    ok(callSites.length === 1, `setWindowContext has ONE caller in App.tsx (${callSites.length}) — a second, ungated one would clobber the live context on boot`);
}
{
    ok(/'read_window_context'/.test(windowState) && /'set_window_runs'/.test(windowState) && /'take_webview_restart'/.test(windowState), 'the frontend invokes the three restart commands');
    ok(/\n\s+read_window_context,/.test(mainRs), 'read_window_context is registered in generate_handler!');
    ok(/webview_restart::set_window_runs,/.test(mainRs) && /webview_restart::take_webview_restart,/.test(mainRs), 'so are set_window_runs and take_webview_restart');
    ok(/fn read_window_context\(window: tauri::Window\)/.test(mainRs), 'read_window_context identifies the window by the INVOKING window, never by an argument');
    ok(/webview_restart::install\(tauri::Builder::default\(\)\)/.test(mainRs), 'the app builder is wrapped by webview_restart::install');
    ok(/^mod webview_restart;/m.test(mainRs), 'and the module is declared');
}
{
    const hook = restartRs.slice(restartRs.indexOf('pub fn install'));
    ok(/#\[cfg\(target_os = "macos"\)\][\s\S]{0,200}on_web_content_process_terminate/.test(hook), 'the hook is macOS-only (it does not exist elsewhere)');
    ok(/webview\.reload\(\)/.test(hook), 'the hook RELOADS: setting any hook replaces Tauri’s default reload, and without it the window would stay blank');
    ok(/#\[cfg\(not\(target_os = "macos"\)\)\][\s\S]{0,80}builder/.test(hook), 'other platforms return the builder untouched');
}
{
    ok(/takeWebviewRestart\(\)/.test(app) && /describeWebviewRestart\(/.test(app), 'the reloaded page tells the user what happened');
    ok(/collectWindowRuns\(/.test(app) && /setWindowRuns\(runs\)/.test(app), 'and each window reports what it has running, so the notice can say what was interrupted');
    ok(/hideCancel: true/.test(app.slice(app.indexOf('describeWebviewRestart('), app.indexOf('describeWebviewRestart(') + 600)), 'as an info dialog (no Cancel — there is nothing to decide)');
}

if (failures > 0) {
    console.error(`\n${failures} viewSwitchGuards assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll viewSwitchGuards tests passed.');
