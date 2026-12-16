// Run: npx tsx src/lib/webviewRestart.test.ts
//
// The user-facing half of "this window's web view restarted under it" (see
// src-tauri/src/webview_restart.rs for the cause): what a window reports as running,
// and the notice the reloaded page shows. Pure — no Tauri, no React.

import {
    MAX_LISTED_RUNS,
    MAX_REPORTED_RUNS,
    collectWindowRuns,
    describeWebviewRestart,
    publishWebviewRestart,
    resetWebviewRestartVerdictForTests,
    sectionName,
    whenWebviewRestartKnown,
    type WebviewRestart,
    type WindowRun,
} from './webviewRestart';

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);

const titles = (map: Record<string, string>) => (id: string) => map[id];

console.log('webviewRestart — collecting what a window has running');
{
    const runs = collectWindowRuns([
        { section: 'code', status: { orch: 'awaiting', a: 'running', b: 'running' }, titleOf: titles({ orch: 'Device attestation', a: 'GIDEON-663 BFF', b: 'GIDEON-662 Android' }) },
        { section: 'chat', status: { c1: 'running' }, titleOf: titles({ c1: 'Study session' }) },
    ]);
    eq(
        runs.map((run) => `${run.section}:${run.id}:${run.status}`),
        ['code:orch:awaiting', 'code:a:running', 'code:b:running', 'chat:c1:running'],
        'every running and parked chat is reported, in source order',
    );
    eq(runs[1].title, 'GIDEON-663 BFF', 'with its title');
}
{
    const runs = collectWindowRuns([{ section: 'code', status: { a: 'running' }, titleOf: titles({ a: '  Fix\n  the   build  ' }) }]);
    eq(runs[0].title, 'Fix the build', 'titles are whitespace-normalised (a newline must not break the notice)');
}
{
    const runs = collectWindowRuns([{ section: 'code', status: { a: 'running', b: 'running' }, titleOf: titles({ a: '   ' }) }]);
    eq(runs.map((run) => run.title), ['Untitled chat', 'Untitled chat'], 'a blank or missing title becomes "Untitled chat"');
}
{
    const runs = collectWindowRuns([
        { section: 'code', status: { a: 'running' }, titleOf: () => 'one' },
        { section: 'code', status: { a: 'running' }, titleOf: () => 'two' },
        { section: 'chat', status: { a: 'running' }, titleOf: () => 'three' },
    ]);
    eq(runs.map((run) => `${run.section}:${run.title}`), ['code:one', 'chat:three'], 'one entry per (section, id); the same id in another section is a different chat');
}
{
    const status: Record<string, 'running'> = {};
    for (let i = 0; i < MAX_REPORTED_RUNS + 25; i += 1) status[`id${i}`] = 'running';
    const runs = collectWindowRuns([{ section: 'code', status, titleOf: () => 't' }]);
    eq(runs.length, MAX_REPORTED_RUNS, 'a swarm is capped at what a window reports to Rust');
}
{
    const bogus = { a: 'idle' } as unknown as Record<string, 'running'>;
    eq(collectWindowRuns([{ section: 'code', status: bogus, titleOf: () => 't' }]), [], 'only running/awaiting count — an unknown status is not "running"');
    eq(collectWindowRuns([]), [], 'nothing running reports nothing');
}

console.log('webviewRestart — the notice');
const FIXED_TIME = (ms: number): string => `T${ms}`;
const run = (section: string, title: string, status: 'running' | 'awaiting' = 'running'): WindowRun => ({ section, id: `${section}-${title}`, title, status });
const restart = (over: Partial<WebviewRestart> = {}): WebviewRestart => ({ atMs: 1234, count: 1, runs: [], ...over });
{
    const { title, message } = describeWebviewRestart(restart(), FIXED_TIME);
    eq(title, 'ChatOSS reloaded this window', 'a plain title');
    ok(message.includes('stopped unexpectedly') && message.includes('reloaded it at T1234'), 'it says what happened and when');
    ok(message.includes('Your chats, boards and files are safe'), 'and reassures about data');
    ok(!message.includes('were running') && !message.includes('pick it up again'), 'with nothing running there is no interrupted list');
    ok(!message.includes('times since'), 'and no repeat warning the first time');
}
{
    const { message } = describeWebviewRestart(restart({ atMs: 0 }), FIXED_TIME);
    ok(!message.includes(' at T'), 'with no timestamp it does not invent one');
}
{
    const { message } = describeWebviewRestart(
        restart({ runs: [run('code', 'GIDEON-663 BFF'), run('code', 'Device attestation', 'awaiting'), run('chat', 'Study session')] }),
        FIXED_TIME,
    );
    ok(message.includes('• Code — GIDEON-663 BFF (was running)'), 'a running chat is listed with its section and title');
    ok(message.includes('• Code — Device attestation (was waiting)'), 'a parked orchestrator is listed as waiting');
    ok(message.includes('• Chat — Study session (was running)'), 'every section is named');
    ok(message.includes('send that chat a message to pick it up again'), 'and it says what to do for a chat that was mid-answer');
    ok(message.includes('continues those sub-agents on its own') && message.includes('Resume button'), 'and that a parked orchestrator is picked back up by ChatOSS (or offers a Resume button) — it must not tell the user to do it by hand');
    ok(!message.includes('will not resume by themselves'), 'the old "will not resume by themselves" promise is gone: it is false for a parked orchestrator');
    ok(message.includes('worktree folder'), 'and that a sub-agent’s unmerged work is still on disk');
}
{
    const runs = Array.from({ length: MAX_LISTED_RUNS + 5 }, (_, i) => run('code', `agent ${i}`));
    const { message } = describeWebviewRestart(restart({ runs }), FIXED_TIME);
    eq((message.match(/^• Code/gm) ?? []).length, MAX_LISTED_RUNS, 'the list is capped');
    ok(message.includes('…and 5 more'), 'and says how many it left out');
}
{
    const long = 'x'.repeat(200);
    const { message } = describeWebviewRestart(restart({ runs: [run('code', long)] }), FIXED_TIME);
    ok(!message.includes(long) && message.includes('…'), 'a very long title is clipped');
}
{
    ok(describeWebviewRestart(restart({ count: 2 }), FIXED_TIME).message.includes('restarted 2 times since ChatOSS launched'), 'a repeat is called out, with the count');
    ok(!describeWebviewRestart(restart({ count: 1 }), FIXED_TIME).message.includes('times since'), 'the first one is not');
}
{
    eq(sectionName('apps'), 'Create', 'the Apps engine is "Create" to the user');
    eq(sectionName('somethingNew'), 'somethingNew', 'an unknown section falls through unchanged');
}

console.log('webviewRestart — the verdict the engines wait for');
const verdictTests = async (): Promise<void> => {
    resetWebviewRestartVerdictForTests();
    const early = whenWebviewRestartKnown(5000);
    publishWebviewRestart(restart({ count: 3 }));
    eq((await early)?.count, 3, 'an engine that asked BEFORE the answer arrives gets it');
    eq((await whenWebviewRestartKnown(5000))?.count, 3, 'one that asks after gets the same answer immediately');
    publishWebviewRestart(null);
    eq((await whenWebviewRestartKnown(5000))?.count, 3, 'the first answer stands (a second publish — React strict-mode double run — cannot change it)');

    resetWebviewRestartVerdictForTests();
    publishWebviewRestart(null);
    eq(await whenWebviewRestartKnown(5000), null, 'a normal launch is published as null');

    resetWebviewRestartVerdictForTests();
    const started = Date.now();
    eq(await whenWebviewRestartKnown(40), null, 'an answer that never arrives resolves to null (the SAFE answer: a card, not agents started for the user)');
    ok(Date.now() - started < 1000, 'and does not hang');
    resetWebviewRestartVerdictForTests();
};

verdictTests().then(() => {
    if (failures > 0) {
        console.error(`\n${failures} webviewRestart assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll webviewRestart tests passed.');
});
