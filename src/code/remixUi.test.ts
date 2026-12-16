// Tests for the Remix UI layer: the pure text helpers (src/code/remixText.ts)
// and source-level guards for the wiring that regressed or could silently
// regress — the kind of thing tsc cannot see (a gate removed, a key drifted,
// a token that App.css never defined).
//
// Run: npx tsx src/code/remixUi.test.ts

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conflictPrompt, displayPath, parsePrDraft, PR_DRAFT_PROMPT, shortRepo, userRequestsFor } from './remixText';
import { REMIX_MODES, coerceRemixMode } from './codeEngineTypes';

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) console.log(`  ✓ ${label}`);
    else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(actual === expected, `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(here, '..', rel), 'utf8').replace(/\r\n/g, '\n');

console.log('remixText — display helpers');
{
    eq(shortRepo('https://github.com/acme/notes.git'), 'acme/notes', 'repo URL → owner/repo');
    eq(displayPath('/Users/me/short'), '~/short', 'home prefix shown as ~');
    const long = '/Users/me/Library/Application Support/com.chatoss.desktop/ChatOSS/Remixes/com.protoforge.studio';
    const shown = displayPath(long, 40);
    ok(shown.length <= 40, `long paths are shortened (${shown.length} chars)`);
    ok(shown.endsWith('com.protoforge.studio'), 'the END (the workspace folder) stays visible');
    ok(shown.includes('…'), 'the middle is elided');
}

console.log('remixText — PR draft parsing');
{
    const exact = parsePrDraft('TITLE: Add a search box\nBODY:\n- Adds search\n- Keeps filters');
    eq(exact.title, 'Add a search box', 'exact format title');
    eq(exact.body, '- Adds search\n- Keeps filters', 'exact format body');
    const bold = parsePrDraft('**TITLE:** Dark mode\n**BODY:**\n- Adds a theme toggle');
    eq(bold.title, 'Dark mode', 'bold labels tolerated');
    eq(bold.body, '- Adds a theme toggle', 'bold body tolerated');
    const fenced = parsePrDraft('```\nTITLE: Fix layout\nBODY:\nWraps the toolbar\n```');
    eq(fenced.title, 'Fix layout', 'code fences stripped');
    const loose = parsePrDraft('# Better sorting\n\nSorts notes by date.');
    eq(loose.title, 'Better sorting', 'no labels → first line is the title');
    eq(loose.body, 'Sorts notes by date.', '…and the rest is the body');
    ok(PR_DRAFT_PROMPT.includes('do NOT edit any files'), 'the draft request forbids edits');
}

console.log('remixText — the user’s requests (PR default body)');
{
    const same = (a?: string | null, b?: string | null) => !!a && a === b;
    const engine = {
        conversations: [
            {
                projectRoot: '/ws/a',
                messages: [
                    { role: 'user', content: 'make the header blue' },
                    { role: 'assistant', content: 'done' },
                    { role: 'user', content: conflictPrompt(['app.js']) },
                    { role: 'user', content: PR_DRAFT_PROMPT },
                    { role: 'user', content: 'add a search box\nwith fuzzy matching' },
                    { role: 'user', content: 'make the header blue' },
                ],
            },
            { projectRoot: '/ws/other', messages: [{ role: 'user', content: 'unrelated' }] },
        ],
    };
    const requests = userRequestsFor(engine, '/ws/a', same);
    eq(requests.join(' | '), 'make the header blue | add a search box', 'typed requests only, first line, deduped');
    eq(userRequestsFor(null, '/ws/a', same).length, 0, 'no engine → none');
    ok(conflictPrompt(['app.json']).includes("take upstream's version"), 'the conflict hand-off tells the agent to keep upstream’s version');
}

console.log('remix modes — no Orchestrate/Launch in a remix');
{
    ok(!REMIX_MODES.includes('orchestrate') && !REMIX_MODES.includes('launch'), 'delegating modes are not offered');
    eq(coerceRemixMode('launch'), 'agent', 'launch → agent');
    eq(coerceRemixMode('orchestrate'), 'agent', 'orchestrate → agent');
    eq(coerceRemixMode('plan'), 'plan', 'plan stays plan');
    const app = src('App.tsx');
    ok(/isRemix: true,[\s\S]{0,400}defaultMode: coerceRemixMode\(settings\.defaultCodeMode\)/.test(app), 'the remix engine’s default mode is coerced');
    const pane = src('code/CodeChatPane.tsx');
    ok(pane.includes('REMIX_MODES.includes(nextMode)'), 'a disallowed /mode is consumed, never sent as a message');
    const engineSrc = src('code/useChat.ts');
    ok((engineSrc.match(/isRemix \? coerceRemixMode\(/g) ?? []).length >= 4, 'the engine coerces stored modes at every resolution site');
}

console.log('drawer + titlebar wiring');
{
    const app = src('App.tsx');
    ok(app.includes('remixDrawerAppId && externalAppId === remixDrawerAppId'), 'the drawer renders only over ITS app (not over sections/other apps)');
    ok(app.includes('if (remixDrawerAppId && !openApps.includes(remixDrawerAppId)) setRemixDrawerAppId(null)'), 'closing the app closes its drawer');
    ok(!/const \[remixDrawerOpen, setRemixDrawerOpen\]/.test(app), 'the old always-open boolean is gone');
    const runtime = src('components/AppRuntimeView.tsx');
    ok(!runtime.includes('pullUpstreamIntoRemix'), 'the titlebar no longer runs git itself (the controller does, so conflicts reach the agent)');
    ok(runtime.includes('onRemixUpdate('), 'a remixed app’s Update goes through onRemixUpdate');
    ok(!/quit & reopen/i.test(runtime.replace(/\/\/.*$/gm, '')), 'no "quit & reopen" copy (the overlay remounts by itself)');
    const drawer = src('code/RemixDrawer.tsx');
    ok(drawer.includes('autoSelectedRef.current === appId'), 'the drawer re-selects its app at most once (no retry loop)');
    const css = src('code/remix.css');
    ok(/\.remix-drawer \{[\s\S]*?top: var\(--remix-app-titlebar-h\)/.test(css), 'the drawer sits below the app titlebar (Update / close stay reachable)');
}

console.log('controller rules');
{
    const controller = src('code/useRemixWorkspace.ts');
    ok(controller.includes('The remix agent is still working in this workspace'), 'git actions wait for a running agent turn');
    ok(controller.includes('Another remix action is still running'), 'one operation at a time');
    ok(controller.includes('pendingSelectRef.current?.appId === appId'), 'a second Remix click joins the in-flight setup');
    ok(controller.includes('samePath(activeConvo.projectRoot, pending.folder)'), 'agent prompts wait until the workspace chat is active');
}

console.log('crash recovery covers the remix view state');
{
    const boundary = src('RootErrorBoundary.tsx');
    const list = /const VIEW_STATE_KEYS = \[([\s\S]*?)\];/.exec(boundary)?.[1] ?? '';
    const codeViewKey = /const CODE_VIEW_KEY = '([^']+)'/.exec(src('code/CodeSection.tsx'))?.[1];
    const remixOpenKey = /openProjectKey: '(chatoss\.remix\.[^']+)'/.exec(src('App.tsx'))?.[1];
    const activeKey = /const ACTIVE_KEY = '([^']+)'/.exec(src('lib/remix.ts'))?.[1];
    ok(!!codeViewKey && list.includes(`'${codeViewKey}'`), `Reset view clears the Code|Create|Remix tab (${codeViewKey})`);
    ok(!!remixOpenKey && list.includes(`'${remixOpenKey}'`), `Reset view clears the Remix workspace (${remixOpenKey})`);
    ok(!!activeKey && list.includes(`'${activeKey}'`), `Reset view clears the active remix (${activeKey})`);
}

console.log('cross-window sync + disclosure + theme tokens');
{
    const sync = src('lib/singletonSync.ts');
    ok(/\| 'remixes'\s*\n\s*\| 'mcp';/.test(sync), "'remixes' is a singleton store (before 'mcp', which a test pins last)");
    const remixApp = src('lib/remixApp.ts');
    ok(remixApp.includes("broadcastSingleton('remixes')") && remixApp.includes("onSingletonChanged('remixes'"), 'records broadcast + reload across windows');
    const approvals = src('code/pane/MessageApprovals.tsx');
    ok((approvals.match(/MIT license/g) ?? []).length >= 2, 'both agent publish cards state the MIT license');
    const css = src('code/remix.css');
    const appCss = src('App.css');
    const used = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]))];
    const own = new Set([...css.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]));
    const undefinedTokens = used.filter((token) => !own.has(token) && !appCss.includes(`${token}:`));
    eq(undefinedTokens.join(','), '', 'remix.css only uses tokens App.css (or remix.css) defines — an undefined one falls back to a light-theme literal');
}

if (failures > 0) {
    console.error(`\n${failures} remix UI assertion(s) failed.`);
    process.exit(1);
}
console.log('\nremixUi.test.ts — all assertions passed.');
