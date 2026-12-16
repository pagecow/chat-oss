// Unit tests for the code file tools and the within-turn machinery around them.
//
// Run: npx tsx src/code/turn/fileHandlers.test.ts
//
// This branch carries the most invisible state in the whole dispatch chain, and
// every piece of it has a real bug behind its current shape: the read cache must be
// scoped to ONE tool-call batch (a cache that answered across rounds made read_file
// useless), a successful edit must invalidate it (or a later read returns stale
// content), the fold anchor must be the index the result actually lands at, and an
// edit-retry directive must be QUEUED rather than pushed (a system turn between tool
// results breaks OpenRouter's tool-call pairing). None of that is visible to tsc.

import {
    fileToolNote,
    handleFileTool,
    type EditRetries,
    type FileToolContext,
    type ReadCache,
} from './fileHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { FoldableRead } from '../../lib/toolFold';
import type { CodeAutonomy } from '../codeEngineTypes';

const { assert, eq, includes, done } = createAsserts();

interface Spies {
    executed: number;
    cacheRecorded: { path: string; startLine?: number; endLine?: number }[];
    cacheInvalidated: string[];
    editFailures: { path: string; failLine: number | null }[];
    editSuccesses: string[];
    notices: string[];
    folded: FoldableRead[][];
    reflected: number;
    notified: string[][];
}

interface Wiring {
    autonomy?: CodeAutonomy;
    result?: string;
    throws?: string;
    duplicate?: string | null;
    hash?: string;
    breaks?: boolean;
    changes?: { path: string }[];
    unfolded?: FoldableRead[];
    nextIndex?: number;
    mutating?: string[];
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const spies: Spies = {
        executed: 0,
        cacheRecorded: [],
        cacheInvalidated: [],
        editFailures: [],
        editSuccesses: [],
        notices: [],
        folded: [],
        reflected: 0,
        notified: [],
    };
    const readCache: ReadCache = {
        checkDuplicate: () => wiring.duplicate ?? null,
        record: (path, _result, startLine, endLine) => spies.cacheRecorded.push({ path, startLine, endLine }),
        invalidate: (path) => spies.cacheInvalidated.push(path),
        get: () => (wiring.hash ? { hash: wiring.hash } : undefined),
    };
    const editRetries: EditRetries = {
        recordFailure: (path, failLine) => {
            spies.editFailures.push({ path, failLine });
            return wiring.breaks ?? false;
        },
        recordSuccess: (path) => spies.editSuccesses.push(path),
        breakMessage: (path) => `Stop guessing at ${path}; read it first.`,
    };
    const full: FileToolContext = {
        ...ctx,
        isMutatingFileTool: (name) => (wiring.mutating ?? ['write_file', 'edit_file']).includes(name),
        autonomy: () => wiring.autonomy ?? 'auto-edit-ask-commands',
        executeFileTool: async () => {
            spies.executed += 1;
            if (wiring.throws) throw new Error(wiring.throws);
            return wiring.result ?? 'file contents';
        },
        recordedChanges: () => wiring.changes ?? [],
        readCache,
        editRetries,
        unfoldedReads: wiring.unfolded ?? [],
        foldReads: (folds) => spies.folded.push(folds),
        nextToolMessageIndex: () => wiring.nextIndex ?? 7,
        queueSystemNotice: (notice) => spies.notices.push(notice),
        reflectEdits: () => {
            spies.reflected += 1;
        },
        notifyFilesChanged: (paths) => spies.notified.push(paths),
    };
    return { ctx: full, rec, spies };
};

console.log('fileToolNote — a hint for reads, the error verbatim for failures');
{
    eq(fileToolNote('read_file', { path: 'src/a.ts' }, 'L1: x'), 'read `src/a.ts`', 'read');
    eq(fileToolNote('file_info', { path: 'src/a.ts' }, '40 lines'), 'info `src/a.ts`', 'file_info');
    eq(fileToolNote('list_dir', {}, 'a\nb'), 'listed `.`', 'list_dir defaults to the root');
    eq(fileToolNote('search', { query: 'TODO' }, 'hits'), 'searched `TODO`', 'search names the query');
    eq(fileToolNote('write_file', { path: 'a.ts' }, 'Wrote a.ts (40 lines).'), 'Wrote a.ts (40 lines).', 'a write reports itself');
    // The regression: annotating a failed search as "searched ``" hid what actually
    // went wrong, exactly when the user needed to see it.
    eq(
        fileToolNote('search', { query: '' }, 'Error: provide a query.\ndetails'),
        'Error: provide a query.',
        'an error surfaces verbatim, first line only',
    );
    eq(
        fileToolNote('read_file', { path: 'gone.ts' }, 'Error: no such file'),
        'Error: no such file',
        'an error wins over the read label',
    );
}

console.log('the read-only backstop');
{
    const { ctx, rec, spies } = build({ toolName: 'write_file', args: { path: 'a.ts' }, mode: 'plan', readOnly: true });
    eq(await handleFileTool(ctx), 'endTurn', 'a read-only write ends the turn');
    eq(spies.executed, 0, 'nothing executed');
    eq(rec.readOnlyBlocks.length, 1, 'the switch-to-Agent banner is shown');
    expectOneResult(rec, 'write_file', eq, 'read-only write');
    includes(rec.results[0]?.content ?? '', 'was not run', 'the model is told');
}
{
    const { ctx, spies } = build({ toolName: 'read_file', args: { path: 'a.ts' }, mode: 'plan', readOnly: true });
    eq(await handleFileTool(ctx), 'next', 'a read is fine in read-only');
    eq(spies.executed, 1, 'and actually runs');
}

console.log("'ask-everything' gates writes behind a card");
{
    const { ctx, rec, spies } = build(
        { toolName: 'edit_file', args: { path: 'src/a.ts' }, answers: ['Approve'] },
        { autonomy: 'ask-everything' },
    );
    eq(await handleFileTool(ctx), 'next', 'an approved write proceeds');
    eq(rec.asks.length, 1, 'the card was shown');
    includes(rec.asks[0]?.question ?? '', 'src/a.ts', 'naming the file');
    // 🔴 Every pause site must restore 'running' or the chat sticks at 'awaiting'.
    eq(rec.setRunningCalls, 1, "'running' is restored");
    assert(
        rec.patches.some((p) => 'pendingQuestion' in p && p.pendingQuestion === undefined),
        'the amber card is cleared',
    );
    eq(spies.executed, 1, 'the edit ran');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'write_file', args: { path: 'src/a.ts' }, answers: ['Deny'] },
        { autonomy: 'ask-everything' },
    );
    eq(await handleFileTool(ctx), 'next', 'a denial is recoverable');
    eq(spies.executed, 0, 'nothing written');
    includes(rec.acc, 'declined by user', 'annotated');
    includes(rec.results[0]?.content ?? '', 'Do not retry it', 'the model is told not to retry');
    eq(rec.setRunningCalls, 1, "'running' is restored on a denial too");
}
{
    const { ctx, spies } = build(
        { toolName: 'write_file', args: { path: 'a.ts' }, answers: [null] },
        { autonomy: 'ask-everything' },
    );
    // A Stop here declines the write but does NOT end the turn: the outer loop's
    // between-rounds abort check is what stops it.
    eq(await handleFileTool(ctx), 'next', 'a Stop declines the write');
    eq(spies.executed, 0, 'nothing written');
}
{
    const { ctx, rec, spies } = build({ toolName: 'write_file', args: { path: 'a.ts' } });
    eq(await handleFileTool(ctx), 'next', 'the default autonomy auto-applies edits');
    eq(rec.asks.length, 0, 'no card');
    eq(spies.executed, 1, 'the write ran');
}
{
    const { ctx, rec } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { autonomy: 'ask-everything' });
    await handleFileTool(ctx);
    eq(rec.asks.length, 0, 'a READ is never gated, even in ask-everything');
}

console.log('read_file — the duplicate cache');
{
    const { ctx, rec, spies } = build(
        { toolName: 'read_file', args: { path: 'src/a.ts', start_line: '10', end_line: 40 } },
        { result: 'L10: x', hash: 'abc' },
    );
    await handleFileTool(ctx);
    eq(spies.cacheRecorded[0]?.path, 'src/a.ts', 'a fresh read is cached');
    // optInt normalises a model's stringified numbers.
    eq(spies.cacheRecorded[0]?.startLine, 10, 'a numeric-string start_line is parsed');
    eq(spies.cacheRecorded[0]?.endLine, 40, 'and end_line');
    includes(rec.results[0]?.content ?? '', 'L10: x', 'the content reaches the model');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'read_file', args: { path: 'src/a.ts' } },
        { duplicate: '[already read src/a.ts in this batch]', result: 'full contents' },
    );
    await handleFileTool(ctx);
    // A duplicate WITHIN one batch is replaced; it is not re-cached, and it must not
    // be tracked for folding either — there is no full copy in the request to fold.
    includes(rec.results[0]?.content ?? '', 'already read', 'the placeholder replaces the content');
    eq(spies.cacheRecorded.length, 0, 'a duplicate is not re-recorded');
    eq(ctx.unfoldedReads.length, 0, 'and is not tracked for folding');
}

console.log('read_file — fold bookkeeping');
{
    const big = 'x'.repeat(2001);
    const { ctx } = build(
        { toolName: 'read_file', args: { path: 'src/a.ts' } },
        { result: big, hash: 'h1', nextIndex: 12 },
    );
    await handleFileTool(ctx);
    eq(ctx.unfoldedReads.length, 1, 'a bulky read is tracked');
    // 🔴 The anchor must be where the result actually landed, or foldReadResults
    // rewrites the wrong message.
    eq(ctx.unfoldedReads[0]?.toolMessageIndex, 12, 'anchored at the result index');
    eq(ctx.unfoldedReads[0]?.hash, 'h1', 'with the cache hash');
}
{
    const { ctx } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { result: 'tiny', hash: 'h' });
    await handleFileTool(ctx);
    eq(ctx.unfoldedReads.length, 0, 'a small read is not worth folding');
}
{
    const { ctx } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { result: 'x'.repeat(2001) });
    await handleFileTool(ctx);
    eq(ctx.unfoldedReads[0]?.hash, 'unknown', 'a missing cache entry falls back rather than crashing');
}
{
    // A full re-read supersedes an earlier partial one; an unrelated file does not.
    const prior: FoldableRead[] = [
        { toolMessageIndex: 2, path: 'src/a.ts', startLine: 1, endLine: 50, hash: 'old' },
        { toolMessageIndex: 3, path: 'src/b.ts', hash: 'other' },
    ];
    const { ctx, spies } = build(
        { toolName: 'read_file', args: { path: 'src/a.ts' } },
        { result: 'x'.repeat(2001), hash: 'new', unfolded: prior },
    );
    await handleFileTool(ctx);
    eq(spies.folded.length, 1, 'a fold pass ran');
    eq(spies.folded[0]?.length, 1, 'exactly one stale copy folded');
    eq(spies.folded[0]?.[0]?.path, 'src/a.ts', 'the superseded copy of the SAME file');
}
{
    // 🔴 A read is NOT folded merely because the model saw it: folding a narrower
    // read that the new one does not cover destroys its working set (the re-read
    // ping-pong bug).
    const prior: FoldableRead[] = [
        { toolMessageIndex: 2, path: 'src/a.ts', startLine: 1, endLine: 50, hash: 'old' },
    ];
    const { ctx, spies } = build(
        { toolName: 'read_file', args: { path: 'src/a.ts', start_line: 200, end_line: 250 } },
        { result: 'x'.repeat(2001), hash: 'new', unfolded: prior },
    );
    await handleFileTool(ctx);
    eq(spies.folded[0]?.length, 0, 'a non-overlapping range folds nothing');
}

console.log('edit_file — the 3-strikes retry guard');
{
    const { ctx, rec, spies } = build(
        { toolName: 'edit_file', args: { path: 'src/a.ts' } },
        { result: 'Error: old_string not found near line 42' },
    );
    eq(await handleFileTool(ctx), 'next', 'a failed edit is recoverable');
    eq(spies.editFailures[0]?.path, 'src/a.ts', 'the failure is recorded against the path');
    eq(spies.editFailures[0]?.failLine, 42, 'with the line parsed out of the error');
    eq(spies.notices.length, 0, 'no directive below the threshold');
    includes(rec.acc, 'Error: old_string not found', 'and the error is visible verbatim');
}
{
    const { ctx, spies } = build(
        { toolName: 'edit_file', args: { path: 'src/a.ts' } },
        { result: 'Error: old_string not unique', breaks: true },
    );
    await handleFileTool(ctx);
    // 🔴 QUEUED, not pushed: a system turn between tool results breaks OpenRouter's
    // tool-call pairing for the rest of the conversation.
    eq(spies.notices.length, 1, 'crossing the threshold queues a directive');
    includes(spies.notices[0] ?? '', 'read it first', 'telling the model to stop guessing');
}
{
    const { ctx, spies } = build(
        { toolName: 'edit_file', args: { path: 'src/a.ts' } },
        { result: 'Replaced 1 occurrence in src/a.ts.' },
    );
    await handleFileTool(ctx);
    eq(spies.editSuccesses[0], 'src/a.ts', 'a success clears the strike count');
    // The file changed under the cached read, so a later read must see the new text.
    eq(spies.cacheInvalidated[0], 'src/a.ts', 'and invalidates the cached read');
    eq(spies.editFailures.length, 0, 'no failure recorded');
}
{
    const { ctx, spies } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { result: 'Error: nope' });
    await handleFileTool(ctx);
    eq(spies.editFailures.length, 0, 'a failing READ never touches the edit tracker');
}

console.log('editor + file-tree side effects');
{
    const { ctx, spies } = build(
        { toolName: 'write_file', args: { path: 'src/a.ts' } },
        { result: 'Wrote src/a.ts.', changes: [{ path: '/repo/src/a.ts' }, { path: '/repo/src/b.ts' }] },
    );
    await handleFileTool(ctx);
    eq(spies.reflected, 1, 'the open editor buffer is reloaded if it was the changed file');
    eq(spies.notified.length, 1, 'the file tree is told');
    eq(JSON.stringify(spies.notified[0]), '["/repo/src/a.ts","/repo/src/b.ts"]', 'with every changed path');
}
{
    const { ctx, spies } = build({ toolName: 'list_dir', args: {} }, { changes: [] });
    await handleFileTool(ctx);
    eq(spies.notified.length, 0, 'a tool that changed nothing does not nudge the tree');
    eq(spies.reflected, 1, 'reflectEdits is still safe to call — it checks for itself');
}

console.log('a throwing executor still clears the spinner');
{
    const { ctx, rec } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { throws: 'bridge unavailable' });
    let threw = false;
    try {
        await handleFileTool(ctx);
    } catch {
        threw = true;
    }
    assert(threw, 'the throw reaches the turn’s outer catch');
    // 🔴 This branch was one of the four in the 0.9.6 stuck-spinner bug.
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the spinner is cleared',
    );
}

console.log('the result is capped before it enters history');
{
    const { ctx, rec } = build({ toolName: 'read_file', args: { path: 'a.ts' } }, { result: 'y'.repeat(200_000) });
    await handleFileTool(ctx);
    // 🔴 Aging bounds the TOTAL; this bounds each individual result, so no single
    // dump can dominate the window (the 2.6M-token bug).
    assert((rec.results[0]?.content.length ?? 0) < 200_000, 'a huge read is capped');
    expectOneResult(rec, 'read_file', eq, 'huge read');
}

done('fileHandlers');
