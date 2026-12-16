// Unit tests for the Create agent's tools (publish_app, publish_to_store,
// search_docs, preview_check).
//
// Run: npx tsx src/code/turn/createHandlers.test.ts
//
// publish_app / publish_to_store are the two that most need this: they PAUSE for
// a confirmation card, and every pause has three failure modes the type system
// can't see — forgetting to clear the card (the amber ask_question card then
// stays stuck open because the render falls through to pendingQuestion),
// forgetting to restore 'running', and pausing at all inside an autonomous
// sub-agent, where nobody can answer.

import {
    handlePreviewCheck,
    handlePublishApp,
    handlePublishToStore,
    handleSearchDocs,
    type CreateToolContext,
    type PreviewOutcome,
    type PublishOutcome,
    type StorePublishOutcome,
} from './createHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

type StorePublishArgs = Parameters<CreateToolContext['storePublish']>[0];

interface Spies {
    published: string[];
    storePublishes: StorePublishArgs[];
    queries: { query: string; limit: number }[];
    previews: string[];
}

interface Wiring {
    publish?: PublishOutcome;
    publishError?: string;
    storePublish?: StorePublishOutcome;
    storePublishError?: string;
    docs?: { title: string; excerpt: string }[];
    preview?: PreviewOutcome;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const spies: Spies = { published: [], storePublishes: [], queries: [], previews: [] };
    const full: CreateToolContext = {
        ...ctx,
        searchDocs: (query, limit) => {
            spies.queries.push({ query, limit });
            return wiring.docs ?? [];
        },
        previewCheck: async (folder) => {
            spies.previews.push(folder);
            return wiring.preview ?? { report: 'rendered', summary: 'rendered OK' };
        },
        publishApp: async (folder) => {
            spies.published.push(folder);
            if (wiring.publishError) throw new Error(wiring.publishError);
            return wiring.publish ?? { name: 'Timer', id: 'timer', fresh: true, fileName: 'timer.aip' };
        },
        storePublish: async (input) => {
            spies.storePublishes.push(input);
            if (wiring.storePublishError) throw new Error(wiring.storePublishError);
            return (
                wiring.storePublish ?? {
                    decision: 'approved',
                    verdict: 'Focused and compliant.',
                    notes: [],
                    appId: 'timer',
                    cloudStatus: 'published',
                }
            );
        },
    };
    return { ctx: full, rec, spies };
};

console.log('publish_app — the read-only backstop');
{
    const { ctx, rec, spies } = build({
        toolName: 'publish_app',
        args: { folder: 'app' },
        mode: 'plan',
        readOnly: true,
    });
    eq(await handlePublishApp(ctx), 'endTurn', 'a mutating OS action stops a read-only turn');
    eq(spies.published.length, 0, 'nothing installed');
    eq(rec.readOnlyBlocks[0], 'publish the app', 'the banner offers the Agent-mode switch');
    expectOneResult(rec, 'publish_app', eq, 'read-only publish');
    includes(rec.results[0]?.content ?? '', 'was not run', 'the model is told it did not happen');
}

console.log('publish_app — no project, and the sub-agent auto-cancel');
{
    const { ctx, rec, spies } = build({ toolName: 'publish_app', args: {}, projectRoot: null });
    eq(await handlePublishApp(ctx), 'next', 'recoverable');
    eq(spies.published.length, 0, 'nothing installed');
    includes(rec.results[0]?.content ?? '', 'no project folder is open', 'says why');
}
{
    // 🎼 There is no user behind a sub-agent, so pausing would strand it at
    // 'awaiting' forever and block its orchestrator's auto-resume.
    const { ctx, rec, spies } = build({
        toolName: 'publish_app',
        args: { folder: '.' },
        conversation: { orchestratorId: 'orch-1' },
    });
    eq(await handlePublishApp(ctx), 'next', 'auto-cancels instead of pausing');
    eq(rec.asks.length, 0, 'no card shown');
    eq(spies.published.length, 0, 'nothing installed');
    includes(rec.results[0]?.content ?? '', 'let the orchestrator publish', 'tells it what to do instead');
}

console.log('publish_app — the confirmation card');
{
    const { ctx, rec, spies } = build(
        { toolName: 'publish_app', args: { folder: 'timer-app' }, answers: ['Publish'] },
        { publish: { name: 'Timer', id: 'timer', fresh: true, fileName: 'timer.aip' } },
    );
    eq(await handlePublishApp(ctx), 'next', 'installs and continues');
    eq(rec.asks.length, 1, 'the card was shown');
    includes(rec.asks[0]?.question ?? '', 'timer-app', 'naming the folder');
    eq(JSON.stringify(rec.asks[0]?.options), '["Publish","Cancel"]', 'with Publish/Cancel');
    eq(spies.published[0], 'timer-app', 'the folder is installed');
    // 🔴 BOTH the dedicated card AND askUser's amber-card fields must clear, or
    // the render falls through to pendingQuestion and the amber card sticks open.
    const cleared = rec.patches.find((p) => 'pendingPublish' in p && p.pendingPublish === undefined);
    assert(Boolean(cleared), 'pendingPublish is cleared');
    assert(cleared !== undefined && 'pendingQuestion' in cleared, 'and pendingQuestion with it');
    eq(rec.setRunningCalls, 1, "restores 'running' after the pause");
    eq(rec.runningTools[0], 'publish_app', 'the install runs behind the spinner');
    includes(rec.acc, 'installed "Timer"', 'annotated as installed');
    includes(rec.acc, '(as timer.aip)', 'with the .aip filename');
    includes(rec.results[0]?.content ?? '', "it's now in your dock", 'and the model is told');
}
{
    // A detected source repo (the folder's git origin) is reported so the model
    // can tell the user the app will get update checks — the same tracking a
    // Store install records.
    const { ctx, rec } = build(
        { toolName: 'publish_app', args: { folder: '.' }, answers: ['Publish'] },
        {
            publish: {
                name: 'Timer',
                id: 'timer',
                fresh: true,
                sourceRepoUrl: 'https://github.com/u/timer-app',
            },
        },
    );
    await handlePublishApp(ctx);
    includes(rec.results[0]?.content ?? '', 'https://github.com/u/timer-app', 'the recorded source repo reaches the model');
    includes(rec.results[0]?.content ?? '', 'update checks', 'framed as update tracking');
}
{
    const { ctx, rec } = build(
        { toolName: 'publish_app', args: { folder: '.' }, answers: ['yes'] },
        { publish: { name: 'Timer', id: 'timer', fresh: false } },
    );
    await handlePublishApp(ctx);
    // A loose "yes" counts as approval, same as the run_command card.
    includes(rec.acc, 'updated "Timer"', 'a re-publish reads as updated, not installed');
    includes(rec.results[0]?.content ?? '', 'in place', 'and says it replaced the existing app');
    assert(!rec.acc.includes('(as '), 'no filename clause when the pipeline reported none');
}
{
    const { ctx, rec, spies } = build({ toolName: 'publish_app', args: { folder: '.' }, answers: ['Cancel'] });
    eq(await handlePublishApp(ctx), 'next', 'a cancel continues the turn');
    eq(spies.published.length, 0, 'nothing installed');
    includes(rec.acc, 'cancelled by user', 'annotated as cancelled');
    includes(rec.results[0]?.content ?? '', 'Do not publish it unless they ask again', 'told not to retry');
}
{
    // Free text instead of a button is a REDIRECT and must reach the model verbatim.
    const { ctx, rec, spies } = build({
        toolName: 'publish_app',
        args: { folder: '.' },
        answers: ['no, add the settings screen first'],
    });
    eq(await handlePublishApp(ctx), 'next', 'a redirect continues the turn');
    eq(spies.published.length, 0, 'nothing installed');
    includes(rec.results[0]?.content ?? '', 'add the settings screen first', 'the words survive');
    includes(rec.results[0]?.content ?? '', 'taking priority', 'framed as the next instruction');
}
{
    const { ctx, rec, spies } = build({ toolName: 'publish_app', args: { folder: '.' }, answers: [null] });
    eq(await handlePublishApp(ctx), 'endTurn', 'Stop during the card ends the turn');
    eq(spies.published.length, 0, 'nothing installed');
    expectOneResult(rec, 'publish_app', eq, 'stopped publish');
}
{
    const { ctx, rec } = build(
        { toolName: 'publish_app', args: { folder: '.' }, answers: ['Publish'] },
        { publishError: 'manifest.json is missing "id"' },
    );
    eq(await handlePublishApp(ctx), 'next', 'a failed install is recoverable, not fatal');
    includes(rec.acc, 'failed: manifest.json is missing', 'the failure is visible');
    includes(rec.results[0]?.content ?? '', 'call publish_app again', 'and the model is told it may retry');
    // 🔴 The spinner must clear even though the installer threw.
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the running-tool spinner is cleared on the throw path',
    );
}

console.log('publish_to_store — the read-only backstop');
{
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: {
            name: 'Timer',
            description: 'A focus timer.',
            category: 'Productivity',
            repoUrl: 'https://github.com/u/timer',
        },
        mode: 'plan',
        readOnly: true,
    });
    eq(await handlePublishToStore(ctx), 'endTurn', 'a mutating OS action stops a read-only turn');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    eq(rec.readOnlyBlocks[0], 'publish the app to the Store', 'the banner offers the Agent-mode switch');
    expectOneResult(rec, 'publish_to_store', eq, 'read-only store publish');
    includes(rec.results[0]?.content ?? '', 'was not run', 'the model is told it did not happen');
}

console.log('publish_to_store — missing fields, and the sub-agent auto-cancel');
{
    const { ctx, rec, spies } = build({ toolName: 'publish_to_store', args: { name: 'Timer' } });
    eq(await handlePublishToStore(ctx), 'next', 'recoverable');
    eq(rec.asks.length, 0, 'no card for an incomplete submission');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    includes(rec.results[0]?.content ?? '', 'description', 'names the missing description');
    includes(rec.results[0]?.content ?? '', 'never guess a repo URL', 'and forbids inventing the repo link');
}
{
    // 🎼 There is no user behind a sub-agent — and even if there were, the review
    // is charged to the account. Pausing would strand it at 'awaiting' forever.
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: {
            name: 'Timer',
            description: 'A focus timer.',
            category: 'Productivity',
            repoUrl: 'https://github.com/u/timer',
        },
        conversation: { orchestratorId: 'orch-1' },
    });
    eq(await handlePublishToStore(ctx), 'next', 'auto-cancels instead of pausing');
    eq(rec.asks.length, 0, 'no card shown');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    includes(rec.results[0]?.content ?? '', 'let the orchestrator publish it', 'tells it what to do instead');
}

console.log('publish_to_store — the confirmation card');
{
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: {
            name: 'Timer',
            description: 'A focus timer.',
            category: 'Productivity',
            repoUrl: 'https://github.com/u/timer',
        },
        answers: ['Publish to Store'],
    });
    eq(await handlePublishToStore(ctx), 'next', 'submits and continues');
    eq(rec.asks.length, 1, 'the card was shown');
    includes(rec.asks[0]?.question ?? '', 'Timer', 'naming the app');
    includes(rec.asks[0]?.question ?? '', 'charged', 'warning that the review is charged to the account');
    eq(JSON.stringify(rec.asks[0]?.options), '["Publish to Store","Cancel"]', 'with Publish to Store/Cancel');
    // 🔴 The dedicated card AND askUser's amber-card fields must both clear, or
    // the render falls through to pendingQuestion and the amber card sticks open
    // — the exact bug publish_app hit.
    const pending = rec.patches.find((p) => p.pendingStorePublish !== undefined);
    eq(
        JSON.stringify(pending?.pendingStorePublish),
        JSON.stringify({ name: 'Timer', category: 'Productivity', repoUrl: 'https://github.com/u/timer' }),
        'the card carries name/category/repo',
    );
    const cleared = rec.patches.find((p) => 'pendingStorePublish' in p && p.pendingStorePublish === undefined);
    assert(Boolean(cleared), 'pendingStorePublish is cleared');
    assert(cleared !== undefined && 'pendingQuestion' in cleared, 'and pendingQuestion with it');
    eq(rec.setRunningCalls, 1, "restores 'running' after the pause");
    eq(spies.storePublishes[0]?.repoUrl, 'https://github.com/u/timer', 'the real pipeline runs with the form fields');
    eq(spies.storePublishes[0]?.category, 'Productivity', 'category included');
    eq(rec.runningTools[0], 'publish_to_store', 'the submission runs behind the spinner');
    includes(rec.acc, 'live in the Store', 'annotated as live');
    includes(rec.results[0]?.content ?? '', 'LIVE in the shared ChatOSS App Store', 'the model is told it is live');
    includes(rec.results[0]?.content ?? '', 'https://github.com/u/timer', 'and where users download it');
}
{
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
        answers: ['Cancel'],
    });
    eq(await handlePublishToStore(ctx), 'next', 'a cancel continues the turn');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    includes(rec.acc, 'cancelled by user', 'annotated as cancelled');
    includes(rec.results[0]?.content ?? '', 'Do not submit it unless they ask again', 'told not to retry');
}
{
    // Free text instead of a button is a REDIRECT and must reach the model verbatim.
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
        answers: ['wait, describe it as a pomodoro app'],
    });
    eq(await handlePublishToStore(ctx), 'next', 'a redirect continues the turn');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    includes(rec.results[0]?.content ?? '', 'describe it as a pomodoro app', 'the words survive');
    includes(rec.results[0]?.content ?? '', 'taking priority', 'framed as the next instruction');
}
{
    const { ctx, rec, spies } = build({
        toolName: 'publish_to_store',
        args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
        answers: [null],
    });
    eq(await handlePublishToStore(ctx), 'endTurn', 'Stop during the card ends the turn');
    eq(spies.storePublishes.length, 0, 'nothing submitted');
    expectOneResult(rec, 'publish_to_store', eq, 'stopped store publish');
}

console.log('publish_to_store — the review outcomes');
{
    const { ctx, rec } = build(
        {
            toolName: 'publish_to_store',
            args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
            answers: ['Publish to Store'],
        },
        {
            storePublish: {
                decision: 'approved',
                verdict: 'Focused and compliant.',
                notes: [],
                appId: 'timer',
                cloudStatus: 'signed-out',
            },
        },
    );
    await handlePublishToStore(ctx);
    includes(rec.acc, 'saved locally (signed out)', 'annotated as device-only');
    includes(rec.results[0]?.content ?? '', 'sign in and publish it again', 'the model is told how to share it');
}
{
    const { ctx, rec } = build(
        {
            toolName: 'publish_to_store',
            args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
            answers: ['Publish to Store'],
        },
        {
            storePublish: {
                decision: 'approved',
                verdict: 'Focused and compliant.',
                notes: [],
                appId: 'timer',
                cloudStatus: 'failed',
            },
        },
    );
    await handlePublishToStore(ctx);
    includes(rec.results[0]?.content ?? '', 'unreachable', 'the model is told the shared Store was down');
}
{
    const { ctx, rec } = build(
        {
            toolName: 'publish_to_store',
            args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
            answers: ['Publish to Store'],
        },
        {
            storePublish: {
                decision: 'changes_needed',
                verdict: 'The description is thin.',
                notes: ['Say what the app does', 'Name the audience'],
            },
        },
    );
    await handlePublishToStore(ctx);
    includes(rec.acc, 'changes needed before approval', 'annotated as changes-needed');
    includes(rec.results[0]?.content ?? '', 'Say what the app does', 'each note reaches the model');
    includes(rec.results[0]?.content ?? '', 'Address each note', 'and it is told to fix them before retrying');
}
{
    const { ctx, rec } = build(
        {
            toolName: 'publish_to_store',
            args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
            answers: ['Publish to Store'],
        },
        {
            storePublish: {
                decision: 'rejected',
                verdict: 'It is a game, and games are not allowed.',
                notes: ['Remove the game mechanics'],
            },
        },
    );
    await handlePublishToStore(ctx);
    includes(rec.acc, 'rejected by the store review', 'annotated as rejected');
    includes(rec.results[0]?.content ?? '', 'Do not resubmit unless the user asks', 'told not to loop');
}
{
    const { ctx, rec } = build(
        {
            toolName: 'publish_to_store',
            args: { name: 'Timer', description: 'd', category: 'Productivity', repoUrl: 'https://github.com/u/timer' },
            answers: ['Publish to Store'],
        },
        { storePublishError: 'GitHub could not be reached.' },
    );
    eq(await handlePublishToStore(ctx), 'next', 'a failed submission is recoverable, not fatal');
    includes(rec.acc, 'failed: GitHub could not be reached', 'the failure is visible');
    includes(rec.results[0]?.content ?? '', 'call publish_to_store again', 'and the model is told it may retry');
    // 🔴 The spinner must clear even though the pipeline threw.
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the running-tool spinner is cleared on the throw path',
    );
}

console.log('search_docs — a pure read, no approval, every mode');
{
    const { ctx, rec, spies } = build(
        { toolName: 'search_docs', args: { query: 'chatApi' }, mode: 'plan', readOnly: true },
        { docs: [{ title: 'chatApi', excerpt: 'window.chatoss.chat(…)' }] },
    );
    eq(await handleSearchDocs(ctx), 'next', 'works in read-only mode');
    eq(rec.asks.length, 0, 'never pauses');
    eq(rec.readOnlyBlocks.length, 0, 'never blocked as read-only');
    eq(spies.queries[0]?.limit, 3, 'asks for three results');
    includes(rec.results[0]?.content ?? '', '## chatApi', 'results are formatted as sections');
    includes(rec.acc, 'searched docs: `chatApi`', 'annotated with the query');
}
{
    const { ctx, rec } = build({ toolName: 'search_docs', args: { query: 'nonsense' } }, { docs: [] });
    await handleSearchDocs(ctx);
    // A miss must list what the corpus DOES cover, or the model keeps guessing.
    includes(rec.results[0]?.content ?? '', 'the docs cover:', 'a miss lists the real topics');
    includes(rec.results[0]?.content ?? '', 'scopedData', 'including the less obvious ones');
}
{
    const { ctx, rec, spies } = build({ toolName: 'search_docs', args: {} });
    eq(await handleSearchDocs(ctx), 'next', 'an empty query is recoverable');
    eq(spies.queries.length, 0, 'nothing searched');
    includes(rec.results[0]?.content ?? '', 'provide a search query', 'says what is missing');
}

console.log('preview_check — the Create agent’s eyes on the real runtime');
{
    const { ctx, rec, spies } = build(
        { toolName: 'preview_check', args: { folder: 'app' } },
        { preview: { report: 'Console errors:\n- TypeError', summary: '1 issue' } },
    );
    eq(await handlePreviewCheck(ctx), 'next', 'continues');
    eq(rec.asks.length, 0, 'a read-only probe never asks');
    eq(spies.previews[0], 'app', 'probes the requested folder');
    eq(rec.runningTools[0], 'preview_check', 'runs behind the spinner');
    includes(rec.acc, '1 issue', 'the annotation carries the summary');
    includes(rec.results[0]?.content ?? '', 'TypeError', 'the full report reaches the model');
}
{
    const { ctx, spies } = build({ toolName: 'preview_check', args: {} });
    await handlePreviewCheck(ctx);
    eq(spies.previews[0], '.', 'defaults to the project root');
}
{
    const { ctx, rec, spies } = build({ toolName: 'preview_check', args: {}, projectRoot: null });
    eq(await handlePreviewCheck(ctx), 'next', 'recoverable with no project');
    eq(spies.previews.length, 0, 'nothing probed');
    includes(rec.results[0]?.content ?? '', 'no app to preview-check', 'says why');
}

done('createHandlers');
