// A synthetic TurnToolContext for the handler tests.
//
// This file is the reason the extraction was worth doing. `streamAssistantReply`
// has no test harness — importing useChat.ts pulls in React, the Tauri bridge
// and the DB layer, so the dispatch chain could only ever be exercised by hand in
// the packaged app, and `tsc` was the whole safety net (AGENTS.md says as much).
// Once a handler takes an explicit context, a plain object is enough to drive it,
// and the two things tsc CANNOT catch become testable: a same-typed value wired
// to the wrong parameter, and a branch that forgets its tool result.
//
// It records everything a handler does — tool results, transcript blocks, message
// patches, pauses — so a test asserts on observable effects rather than on
// internals. Not a test file itself (no `.test.ts`), so the suite runner skips it.

import type { ChatMessage } from '../../components/ChatPanel';
import type { ToolCall } from '../../lib/ollama';
import type { CodeMode } from '../codeEngineTypes';
import type { CodeConversation } from '../types';
import { appendBlock, gearLine } from './accumulator';
import type { TurnToolContext } from './toolContext';

export interface RecordedToolResult {
    content: string;
    name: string;
}

export interface RecordedAsk {
    question: string;
    options?: string[];
}

/** Everything a handler did, in order, for assertions. */
export interface ContextRecorder {
    /** The tool results pushed — the model-facing half of the contract. */
    results: RecordedToolResult[];
    /** The visible transcript, assembled exactly as the real loop assembles it. */
    acc: string;
    /** Every `patch()` payload, newest last. */
    patches: Partial<ChatMessage>[];
    /** Each pause and what it offered. */
    asks: RecordedAsk[];
    /** Names passed to `withRunningTool` — the spinner labels. */
    runningTools: string[];
    /** How many times 'running' was restored after a pause. */
    setRunningCalls: number;
    /** `blockReadOnly` arguments (undefined = called with no "I'll …" clause). */
    readOnlyBlocks: (string | undefined)[];
    /** Number of `flush()` calls, for the paths that must paint before ending. */
    flushes: number;
}

export interface FakeContextOptions {
    toolName: string;
    args?: Record<string, unknown>;
    call?: ToolCall;
    conversationId?: string;
    mode?: CodeMode;
    readOnly?: boolean;
    projectRoot?: string | null;
    signal?: AbortSignal;
    /** Queued answers for successive `askUser` calls; `null` models a Stop. */
    answers?: (string | null)[];
    /** Runs while an `askUser` card is up, before it resolves — for tests of what can change
     *  under a pending card (a staged comment edited, the PR pushed to). */
    whileAsking?: (question: string, options: string[] | undefined) => void | Promise<void>;
    /** What `conversation()` returns — partial, filled out with sane defaults. */
    conversation?: Partial<CodeConversation> | null;
    /** Overrides `isSubagent()`; defaults to whether the conversation has an orchestratorId. */
    isSubagent?: boolean;
    /** What `currentAttachedContext()` resolves to. */
    attachedContext?: string;
}

export function makeConversation(fields: Partial<CodeConversation> = {}): CodeConversation {
    return {
        id: 'convo-1',
        title: 'Test chat',
        projectRoot: '/repo',
        messages: [],
        createdAt: 0,
        updatedAt: 0,
        ...fields,
    };
}

/**
 * Build a context plus the recorder watching it. Handler groups extend the base
 * context, so a test spreads extra members over the returned `ctx`:
 *
 *     const { ctx, rec } = makeContext({ toolName: 'propose_task' });
 *     const full = { ...ctx, proposeTask: spy, recentProjects: () => [] };
 */
export function makeContext(options: FakeContextOptions): {
    ctx: TurnToolContext;
    rec: ContextRecorder;
} {
    const rec: ContextRecorder = {
        results: [],
        acc: '',
        patches: [],
        asks: [],
        runningTools: [],
        setRunningCalls: 0,
        readOnlyBlocks: [],
        flushes: 0,
    };
    const answers = [...(options.answers ?? [])];
    const conversation =
        options.conversation === null ? undefined : makeConversation(options.conversation ?? {});
    const toolName = options.toolName;
    const ctx: TurnToolContext = {
        toolName,
        args: options.args ?? {},
        call: options.call ?? ({ function: { name: toolName, arguments: options.args ?? {} } } as ToolCall),
        conversationId: options.conversationId ?? conversation?.id ?? 'convo-1',
        mode: options.mode ?? 'agent',
        readOnly: options.readOnly ?? false,
        projectRoot: options.projectRoot === undefined ? '/repo' : options.projectRoot,
        signal: options.signal ?? new AbortController().signal,
        toolResult: (content, name) => {
            rec.results.push({ content, name: name ?? toolName });
        },
        note: (block) => {
            rec.acc = appendBlock(rec.acc, block);
            rec.flushes += 1;
        },
        gear: (tool, detail, subject) => {
            rec.acc = appendBlock(rec.acc, gearLine(tool, detail, subject));
            rec.flushes += 1;
        },
        flush: () => {
            rec.flushes += 1;
        },
        patch: (fields) => {
            rec.patches.push(fields);
        },
        progress: () => {},
        withRunningTool: async (name, _detail, fn) => {
            rec.runningTools.push(name);
            // Mirrors the real helper: the spinner clears even when fn throws.
            try {
                return await fn();
            } finally {
                rec.patches.push({ runningTool: undefined });
            }
        },
        askUser: async (question, opts) => {
            rec.asks.push({ question, options: opts });
            await options.whileAsking?.(question, opts);
            return answers.length > 0 ? (answers.shift() as string | null) : null;
        },
        setRunning: () => {
            rec.setRunningCalls += 1;
        },
        blockReadOnly: (requested) => {
            rec.readOnlyBlocks.push(requested);
        },
        conversation: () => conversation,
        isSubagent: () => options.isSubagent ?? Boolean(conversation?.orchestratorId),
        currentAttachedContext: async () => options.attachedContext ?? '',
    };
    return { ctx, rec };
}

/** Tiny assertion helpers, matching the house style in codeTurnHelpers.test.ts. */
export function createAsserts() {
    const state = { failures: 0 };
    const assert = (cond: boolean, label: string) => {
        if (cond) {
            console.log(`  ✓ ${label}`);
        } else {
            state.failures += 1;
            console.error(`  ✗ ${label}`);
        }
    };
    const eq = (actual: unknown, expected: unknown, label: string) =>
        assert(
            actual === expected,
            `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
        );
    const includes = (haystack: string, needle: string, label: string) =>
        assert(haystack.includes(needle), `${label} (in ${JSON.stringify(haystack.slice(0, 160))})`);
    const done = (suite: string) => {
        if (state.failures > 0) {
            console.error(`\n${state.failures} assertion(s) failed`);
            process.exit(1);
        }
        console.log(`\nAll ${suite} tests passed.`);
    };
    return { assert, eq, includes, done };
}

/**
 * Every branch owes the model EXACTLY ONE tool result per call. A dangling
 * tool_call is padded downstream by lib/cloudMessages, but that pads it with a
 * placeholder and loses the real result — so "did this branch answer?" is the
 * single most valuable thing these tests can check, and tsc cannot see it.
 */
export function expectOneResult(
    rec: ContextRecorder,
    toolName: string,
    eq: (actual: unknown, expected: unknown, label: string) => void,
    label: string,
) {
    eq(rec.results.length, 1, `${label}: exactly one tool result`);
    eq(rec.results[0]?.name, toolName, `${label}: result is paired with ${toolName}`);
}
