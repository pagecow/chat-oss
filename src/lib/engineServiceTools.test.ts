// Behavior test for the Agent Engine service's DEFAULT tool executor
// (src/lib/engineService/serviceTools.js).
//
// 🔴 This test loads the SHIPPED artifact — serviceTools.js is read off disk and
// evaluated in a vm with a mock window.chatoss bridge, and every assertion goes
// through ServiceTools.createExecutor's real dispatch chain. Nothing here
// re-implements the logic it checks: that exact anti-pattern (a test asserting a
// copy of the behaviour, or asserting the BUILT-IN app's tool list instead of the
// service's) is why worktree_status shipped unable to run a single command.
//
// Covered:
//   1. Every name in HANDLED_TOOL_NAMES really dispatches — no silent
//      'Error: unknown tool <name>' for a tool the registry claims to handle.
//   2. worktree_status makes the right bridge calls: terminal.exec(command,
//      { cwd }) — command FIRST, cwd in opts — once per git command, per
//      worktree, with the worktree folder as cwd.
//   3. spawn_subagents runs the batch CONCURRENTLY with a bounded pool (a slow
//      task must not block later tasks) and reports results in task order.
//   4. Path resolution + git command building are cross-platform (AGENTS.md
//      rule #9): a `C:\proj\src\a.ts` argument resolves to `C:/proj/src/a.ts`
//      (never `C:/C:/proj/...`), and Windows git steps are double-quoted.
//
// Run: npx tsx src/lib/engineServiceTools.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = join(new URL('.', import.meta.url).pathname, '..', '..');
const SERVICE_TOOLS_JS = readFileSync(join(root, 'src/lib/engineService/serviceTools.js'), 'utf8');

let passed = 0;
const eq = (actual: unknown, expected: unknown, label: string): void => {
    assert.deepStrictEqual(actual, expected, label);
    passed++;
};
const ok = (cond: unknown, label: string): void => {
    assert.ok(cond, label);
    passed++;
};

// ── The mock bridge + the loaded module ──────────────────────────────────────

interface ExecCall {
    command: unknown;
    opts: unknown;
}

interface MockBridge {
    files: Record<string, (...args: never[]) => unknown>;
    terminal: { exec: (command: unknown, opts?: unknown) => unknown };
    web: Record<string, (...args: never[]) => unknown>;
    http: { request: (opts: unknown) => unknown };
    boards: Record<string, (...args: never[]) => unknown>;
    proposeTask: { propose: (opts: unknown) => unknown };
    notifications: { send: (opts: unknown) => unknown };
    scopedData: { get: (k: string) => unknown; set: (k: string, v: unknown) => unknown };
    headless: boolean;
    declaredPrefixes: string[];
    hostOs?: string;
}

type Dispatch = (name: string, args: Record<string, unknown>, turnCtx: Record<string, unknown>) => Promise<string>;

interface ServiceToolsModule {
    createExecutor: (bridge: unknown, opts?: unknown) => Dispatch;
    handledToolNames: () => Set<string>;
    safeRelPath: (raw: string) => { rel?: string; error?: string };
    resolveTarget: (turnCtx: unknown, raw: string) => { abs?: string; rel?: string; error?: string };
    normRoot: (root: string) => string;
    worktreePath: (root: string, branch: string) => string;
    buildCreateWorktreeSteps: (root: string, branch: string, os?: string) => Array<{ cwd: string; command: string }>;
    buildMergeWorktreeSteps: (root: string, branch: string, os?: string) => Array<{ cwd: string; command: string }>;
    detectHostOs: (nav?: { userAgent?: string; platform?: string }) => string;
}

/** Load the SHIPPED serviceTools.js in a vm and hand back the module + spies. */
const loadServiceTools = (
    overrides: Partial<MockBridge> = {},
): {
    tools: ServiceToolsModule;
    execCalls: ExecCall[];
    worktrees: Array<{ branch: string; wtPath: string }>;
    bridge: MockBridge;
} => {
    const execCalls: ExecCall[] = [];
    const worktrees: Array<{ branch: string; wtPath: string }> = [];
    const bridge: MockBridge = {
        files: {
            readFile: (async () => 'line one\nline two\n') as never,
            readFileBinary: (async () => 'aGk=') as never,
            writeFile: (async () => undefined) as never,
            listDir: (async () => [{ name: 'src', isDir: true, size: 0 }]) as never,
            search: (async () => ({ matches: [{ path: 'src/a.ts', lineNumber: 1, line: 'hit' }], truncated: false })) as never,
        },
        terminal: {
            exec: (command: unknown, opts?: unknown) => {
                execCalls.push({ command, opts });
                return Promise.resolve({ output: 'out', exitCode: 0, timedOut: false, cancelled: false });
            },
        },
        web: {
            search: (async () => [{ title: 't', url: 'https://x', content: 'c' }]) as never,
            fetch: (async () => ({ title: 't', content: 'c' })) as never,
        },
        http: { request: async () => ({ status: 200, headers: {}, body: 'ok' }) },
        boards: {
            list: (async () => [{ id: 'b1', name: 'B' }]) as never,
            get: (async () => ({ id: 'b1', name: 'B', columns: [] })) as never,
            createCard: (async () => 'card-1') as never,
            moveCard: (async () => undefined) as never,
            updateCard: (async () => undefined) as never,
            deleteCard: (async () => undefined) as never,
            createColumn: (async () => 'col-1') as never,
            addSubtask: (async () => 'sub-1') as never,
            updateSubtask: (async () => undefined) as never,
            deleteSubtask: (async () => undefined) as never,
            createLabel: (async () => 'lab-1') as never,
            addLabelOption: (async () => 'opt-1') as never,
        },
        proposeTask: { propose: async () => ({ id: 'chip-1' }) },
        notifications: { send: async () => true },
        scopedData: {
            // A COPY, like a real store: the executor mutates what it reads back.
            get: async () => worktrees.slice(),
            set: async (_k: string, v: unknown) => {
                const next = ((v as Array<{ branch: string; wtPath: string }>) ?? []).slice();
                worktrees.length = 0;
                for (const entry of next) worktrees.push(entry);
                return undefined;
            },
        },
        headless: false,
        declaredPrefixes: ['git', 'npx'],
        ...overrides,
    };

    const sandbox: Record<string, unknown> = {
        module: { exports: {} },
        console,
        setTimeout,
        clearTimeout,
        Date,
        Math,
        JSON,
        Promise,
        Map,
        Set,
        Error,
        String,
        Number,
        Array,
        Object,
        RegExp,
        parseInt,
        Boolean,
        Symbol,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SERVICE_TOOLS_JS, sandbox, { filename: 'serviceTools.js' });
    const tools = sandbox.ServiceTools as ServiceToolsModule;
    ok(tools && typeof tools.createExecutor === 'function', 'serviceTools.js exposed ServiceTools.createExecutor');
    return { tools, execCalls, worktrees, bridge };
};

const makeCtx = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    mode: 'agent',
    readOnly: false,
    projectRoot: '/proj',
    projectRoots: ['/proj'],
    changedFiles: new Set<string>(),
    askUser: async () => 'yes',
    updatePlan: async () => undefined,
    requestAgentMode: async () => 'The mode switch was offered to the user.',
    endTurn: () => {},
    spawnSubAgent: async () => 'sub done',
    ...over,
});

// ── 1. Every HANDLED_TOOL_NAMES entry really dispatches ──────────────────────
{
    console.log('dispatch — every name in HANDLED_TOOL_NAMES has a live branch');
    const { tools, bridge } = loadServiceTools();
    const dispatch = tools.createExecutor(bridge, {});
    const handled = Array.from(tools.handledToolNames());
    ok(handled.length > 30, `HANDLED_TOOL_NAMES lists ${handled.length} tools`);

    // Minimal VALID arguments per tool — a validation error ("needs a …") is a
    // live branch; 'unknown tool' means the name fell through the whole chain.
    const argsFor: Record<string, Record<string, unknown>> = {
        read_file: { path: 'src/a.ts' },
        file_info: { path: 'src/a.ts' },
        list_dir: { path: '.' },
        search: { query: 'hit' },
        write_file: { path: 'src/a.ts', content: 'x' },
        edit_file: { path: 'src/a.ts', old_string: 'line one', new_string: 'line 1' },
        agents_index: {},
        read_agents_section: { name: 'Golden' },
        run_command: { command: 'git status' },
        web_search: { query: 'q' },
        web_fetch: { url: 'https://example.com' },
        agent_http_request: { url: 'https://example.com' },
        ask_question: { question: 'q?' },
        update_plan: { steps: [{ title: 's', status: 'pending' }] },
        request_agent_mode: { requested: 'edit a file' },
        end_conversation: {},
        propose_task: { title: 't', description: 'd' },
        queue_agent_task: { title: 't', description: 'd' },
        create_worktree: { branch: 'wip' },
        merge_worktree: { branch: 'wip' },
        leave_worktree: { branch: 'wip' },
        list_worktrees: {},
        worktree_status: {},
        spawn_subagent: { title: 't', description: 'd' },
        spawn_subagents: { tasks: [{ title: 't', description: 'd' }] },
        list_boards: {},
        get_board: { board_id: 'b1' },
        create_card: { board_id: 'b1', title: 't' },
        add_card: { board_id: 'b1', title: 't' },
        move_card: { board_id: 'b1', card_id: 'c1', to_column_id: 'col-1' },
        update_card: { board_id: 'b1', card_id: 'c1', title: 't' },
        delete_card: { board_id: 'b1', card_id: 'c1' },
        create_column: { board_id: 'b1', name: 'n' },
        add_column: { board_id: 'b1', name: 'n' },
        add_subtask: { board_id: 'b1', card_id: 'c1', title: 't' },
        update_subtask: { board_id: 'b1', card_id: 'c1', subtask_id: 's1', title: 't' },
        delete_subtask: { board_id: 'b1', card_id: 'c1', subtask_id: 's1' },
        create_label: { board_id: 'b1', name: 'n' },
        add_label_option: { board_id: 'b1', label_id: 'l1', name: 'n' },
        // Full board parity with the bridge (2026-08-22): every one of these
        // was dispatchable by window.chatoss.boards and NOT by the engine, so an
        // app running on the engine could not delete a column at all.
        create_board: { name: 'b' },
        delete_board: { board_id: 'b1' },
        rename_column: { board_id: 'b1', column_id: 'col-1', name: 'n' },
        delete_column: { board_id: 'b1', column_id: 'col-1' },
        reorder_columns: { board_id: 'b1', ordered_column_ids: ['col-1', 'col-2'] },
        rename_label: { board_id: 'b1', label_id: 'l1', name: 'n' },
        delete_label: { board_id: 'b1', label_id: 'l1' },
        update_label_option: { board_id: 'b1', label_id: 'l1', option_id: 'o1', name: 'n' },
        delete_label_option: { board_id: 'b1', label_id: 'l1', option_id: 'o1' },
        set_card_label: { board_id: 'b1', card_id: 'c1', label_id: 'l1', option_id: 'o1' },
        clear_card_label: { board_id: 'b1', card_id: 'c1', label_id: 'l1' },
        add_comment: { board_id: 'b1', card_id: 'c1', text: 'hi' },
        update_comment: { board_id: 'b1', card_id: 'c1', comment_id: 'm1', text: 'hi' },
        edit_comment: { board_id: 'b1', card_id: 'c1', comment_id: 'm1', text: 'hi' },
        delete_comment: { board_id: 'b1', card_id: 'c1', comment_id: 'm1' },
        remove_attachment: { board_id: 'b1', card_id: 'c1', attachment_id: 'a1' },
        term_status: {},
        term_paste: { text: 'x' },
        term_key: { key: 'Enter' },
        term_kill: {},
    };

    const undeclared = handled.filter((name) => !(name in argsFor));
    eq(undeclared, [], 'the test covers every handled tool name (add args when a tool is added)');

    for (const name of handled) {
        const result = await dispatch(name, argsFor[name] ?? {}, makeCtx());
        ok(typeof result === 'string', `${name} returned a string result`);
        ok(
            !/unknown tool/i.test(result),
            `${name} dispatches to a real branch (got: ${String(result).slice(0, 120)})`,
        );
    }

    // And the fallthrough still reports honestly for a genuinely unknown tool.
    const bogus = await dispatch('not_a_tool', {}, makeCtx());
    eq(bogus, 'Error: unknown tool not_a_tool.', 'an unhandled name still returns the honest fallthrough');
}

// ── 2. worktree_status makes the RIGHT bridge calls ──────────────────────────
{
    console.log('worktree_status — exec(command, { cwd }) per git command, per worktree');
    const { tools, bridge, execCalls, worktrees } = loadServiceTools();
    worktrees.push(
        { branch: 'wip-a', wtPath: '/proj/.chatoss/worktrees/wip-a' },
        { branch: 'wip-b', wtPath: '/proj/.chatoss/worktrees/wip-b' },
    );
    const dispatch = tools.createExecutor(bridge, {});

    const all = await dispatch('worktree_status', {}, makeCtx());
    eq(execCalls.length, 6, 'three git commands ran for each of the two worktrees');
    // 🔴 The shipped bug: exec was called with ONE object, so `command` was an
    // object (stringifying to "[object Object]") and cwd was dropped entirely.
    for (const call of execCalls) {
        eq(typeof call.command, 'string', 'the command is passed as a STRING first argument');
        ok(call.opts && typeof call.opts === 'object', 'the options object carries cwd/timeoutMs');
    }
    eq(
        execCalls.map((c) => c.command),
        [
            'git status --short',
            'git diff --stat',
            'git log --oneline -3',
            'git status --short',
            'git diff --stat',
            'git log --oneline -3',
        ],
        'the three status commands run in order for each worktree',
    );
    eq(
        execCalls.slice(0, 3).map((c) => (c.opts as { cwd?: string }).cwd),
        ['/proj/.chatoss/worktrees/wip-a', '/proj/.chatoss/worktrees/wip-a', '/proj/.chatoss/worktrees/wip-a'],
        'the first worktree\'s commands run IN that worktree folder',
    );
    eq(
        (execCalls[3].opts as { cwd?: string }).cwd,
        '/proj/.chatoss/worktrees/wip-b',
        'the second worktree\'s commands run in its own folder',
    );
    ok(all.includes('Worktree wip-a at /proj/.chatoss/worktrees/wip-a'), 'the report names the first worktree');
    ok(all.includes('Worktree wip-b at /proj/.chatoss/worktrees/wip-b'), 'the report names the second worktree');
    ok(all.includes('$ git status --short'), 'the report echoes the command that produced each block');
    ok(!all.includes('[object Object]'), 'no stringified-object command leaks into the report');

    console.log('worktree_status — a branch argument narrows to that worktree');
    execCalls.length = 0;
    const one = await dispatch('worktree_status', { branch: 'wip-b' }, makeCtx());
    eq(execCalls.length, 3, 'only the named worktree is inspected');
    eq((execCalls[0].opts as { cwd?: string }).cwd, '/proj/.chatoss/worktrees/wip-b', 'cwd is the named worktree');
    ok(one.includes('wip-b') && !one.includes('wip-a'), 'the report covers only the named worktree');

    console.log('worktree_status — an unknown branch lists the branches it does know');
    const missing = await dispatch('worktree_status', { branch: 'nope' }, makeCtx());
    ok(missing.startsWith('Error: no worktree record for branch "nope"'), 'unknown branch is an actionable error');
    ok(missing.includes('wip-a') && missing.includes('wip-b'), 'the error lists the known branches');

    console.log('worktree_status — an explicit path inspects a worktree this engine did not create');
    execCalls.length = 0;
    const byPath = await dispatch('worktree_status', { path: '.chatoss/worktrees/other' }, makeCtx());
    eq(execCalls.length, 3, 'the three commands ran for the explicit folder');
    eq(
        (execCalls[0].opts as { cwd?: string }).cwd,
        '/proj/.chatoss/worktrees/other',
        'the explicit path is resolved inside the project root and used as cwd',
    );
    ok(byPath.includes('/proj/.chatoss/worktrees/other'), 'the report names the folder');

    console.log('worktree_status — a path outside the project roots is refused');
    execCalls.length = 0;
    const outside = await dispatch('worktree_status', { path: '/etc' }, makeCtx());
    eq(execCalls.length, 0, 'nothing ran for a path outside the roots');
    ok(/outside/i.test(outside), 'the refusal explains the containment rule');
}

// ── 3. create/merge/leave_worktree still work (the `var` shadowing regression) ─
{
    console.log('worktree tools — sanitizeBranch is not shadowed by worktree_status\'s local var');
    const { tools, bridge, execCalls, worktrees } = loadServiceTools();
    const dispatch = tools.createExecutor(bridge, {});
    // 🔴 worktree_status used to declare `var sanitizeBranch` inside dispatch;
    // `var` hoists to the whole function, so this call threw
    // "sanitizeBranch is not a function" — for EVERY dispatch, not just its own
    // branch. The engine returns errors as strings, so it looked like a tool
    // failure rather than a crash.
    const created = await dispatch('create_worktree', { branch: 'Feature Work' }, makeCtx());
    ok(created.startsWith('Worktree created:'), `create_worktree succeeded (got: ${created.slice(0, 120)})`);
    ok(!/is not a function/.test(created), 'no TypeError leaked into the tool result');
    eq(worktrees.length, 1, 'the worktree record was stored');
    eq(worktrees[0].branch, 'feature-work', 'the branch name was sanitized by the module-level helper');
    ok(execCalls.some((c) => String(c.command).indexOf('git worktree add') === 0), 'git worktree add ran');

    const merged = await dispatch('merge_worktree', { branch: 'feature-work' }, makeCtx());
    ok(merged.indexOf('merged into the parent checkout') !== -1, 'merge_worktree succeeded');
    const left = await dispatch('leave_worktree', { branch: 'feature-work' }, makeCtx());
    ok(left.indexOf('removed (branch kept)') !== -1, 'leave_worktree succeeded');
}

// ── 4. spawn_subagents runs the batch CONCURRENTLY (bounded pool) ────────────
{
    console.log('spawn_subagents — a bounded pool keeps `concurrency` tasks in flight');
    const { tools, bridge } = loadServiceTools();
    const dispatch = tools.createExecutor(bridge, {});

    const started: string[] = [];
    const finished: string[] = [];
    const resolvers: Record<string, () => void> = {};
    const ctx = makeCtx({
        spawnSubAgent: (task: { title: string }) =>
            new Promise<string>((resolve) => {
                started.push(task.title);
                resolvers[task.title] = () => {
                    finished.push(task.title);
                    resolve('done ' + task.title);
                };
            }),
    });

    const tasks = ['t1', 't2', 't3', 't4'].map((title) => ({ title, description: 'do ' + title }));
    const runPromise = dispatch('spawn_subagents', { tasks, concurrency: 2 }, ctx);

    // Let the pool fill.
    await new Promise((r) => setTimeout(r, 5));
    eq(started.slice(), ['t1', 't2'], 'exactly `concurrency` sub-agents start at once');

    // 🔴 The load-bearing assertion. The shipped version processed WAVES —
    // Promise.all(wave) before the next slice — so t3 could not start until
    // BOTH t1 and t2 had finished. Finish only the SECOND task and t3 must
    // start immediately, while t1 is still running.
    resolvers.t2();
    await new Promise((r) => setTimeout(r, 5));
    eq(started.slice(), ['t1', 't2', 't3'], 't3 starts as soon as ONE slot frees up (not after the whole wave)');
    eq(finished.slice(), ['t2'], 't1 is still running while t3 runs');

    resolvers.t3();
    await new Promise((r) => setTimeout(r, 5));
    eq(started.slice(), ['t1', 't2', 't3', 't4'], 't4 starts on the next free slot');
    resolvers.t1();
    resolvers.t4();
    const out = await runPromise;

    eq(
        out.split('\n'),
        ['1. t1 — done t1', '2. t2 — done t2', '3. t3 — done t3', '4. t4 — done t4'],
        'results are reported in TASK order regardless of completion order',
    );

    console.log('spawn_subagents — concurrency is bounded and validation is per task');
    const { tools: t2m, bridge: b2 } = loadServiceTools();
    const dispatch2 = t2m.createExecutor(b2, {});
    let inFlight = 0;
    let peak = 0;
    const ctx2 = makeCtx({
        spawnSubAgent: async (task: { title: string }) => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 2));
            inFlight -= 1;
            return 'ok ' + task.title;
        },
    });
    const many = Array.from({ length: 9 }, (_, i) => ({ title: 'task' + i, description: 'd' }));
    const report = await dispatch2('spawn_subagents', { tasks: many }, ctx2);
    eq(peak, 3, 'the default pool size is 3');
    eq(report.split('\n').length, 9, 'every task is reported');

    peak = 0;
    await dispatch2('spawn_subagents', { tasks: many, concurrency: 99 }, ctx2);
    eq(peak, 6, 'the model cannot exceed the hard cap of 6');

    eq(
        await dispatch2('spawn_subagents', { tasks: [] }, ctx2),
        'Error: spawn_subagents needs a non-empty "tasks" array.',
        'an empty batch is refused',
    );
    eq(
        await dispatch2('spawn_subagents', { tasks: [{ title: 'a', description: 'd' }, { title: '' }] }, ctx2),
        'Error: spawn_subagents task at index 1 is missing a non-empty "title".',
        'a bad spec names its index',
    );
    eq(
        await dispatch2('spawn_subagents', { tasks: [{ title: 'a', description: 'd' }] }, makeCtx({ spawnSubAgent: null })),
        'Error: sub-agents are not available in this run.',
        'no spawner is reported honestly',
    );

    console.log('spawn_subagents — one failing task never sinks the batch');
    const ctx3 = makeCtx({
        spawnSubAgent: async (task: { title: string }) => {
            if (task.title === 'b') throw new Error('boom');
            return 'ok ' + task.title;
        },
    });
    const mixed = await dispatch2(
        'spawn_subagents',
        { tasks: [{ title: 'a', description: 'd' }, { title: 'b', description: 'd' }, { title: 'c', description: 'd' }] },
        ctx3,
    );
    eq(
        mixed.split('\n'),
        ['1. a — ok a', '2. b — Error: boom', '3. c — ok c'],
        'the failure is reported in place and the other tasks still ran',
    );
}

// ── 5. Cross-platform paths + shell quoting (AGENTS.md rule #9) ──────────────
{
    console.log('paths — Windows spellings resolve without minting C:/C:/proj');
    const { tools } = loadServiceTools();

    eq(tools.normRoot('C:\\proj\\'), 'C:/proj', 'a backslashed drive root normalizes with the drive intact');
    eq(tools.normRoot('/proj/'), '/proj', 'a POSIX root normalizes');

    const winCtx = { projectRoots: ['C:\\proj'] };
    // 🔴 Objects cross a vm boundary with a foreign prototype, so compare the
    // FIELDS, never the object (deepStrictEqual fails on the prototype alone).
    const winAbs = tools.resolveTarget(winCtx, 'C:\\proj\\src\\a.ts');
    eq(
        [winAbs.abs, winAbs.rel],
        ['C:/proj/src/a.ts', 'src/a.ts'],
        'an absolute Windows path inside the root resolves (it used to look RELATIVE and be joined under the root)',
    );
    const winRel = tools.resolveTarget(winCtx, 'src\\a.ts');
    eq([winRel.abs, winRel.rel], ['C:/proj/src/a.ts', 'src/a.ts'], 'a backslashed relative path resolves');
    eq(
        tools.resolveTarget({ projectRoots: ['C:/proj'] }, 'C:\\proj\\src\\a.ts').abs,
        'C:/proj/src/a.ts',
        'the two spellings of the SAME root match each other',
    );
    ok(
        String(tools.resolveTarget(winCtx, 'C:\\other\\x.ts').error || '').length > 0,
        'a path outside every root is refused',
    );
    ok(
        String(tools.resolveTarget({ projectRoots: ['/proj'] }, '../escape').error || '').includes('escapes'),
        '".." escapes are refused',
    );
    ok(
        String(tools.safeRelPath('C:\\proj\\a.ts').error || '').includes('Absolute paths'),
        'safeRelPath rejects a Windows absolute path (a leading-"/" check missed it)',
    );

    console.log('paths — multi-root resolution picks the containing root');
    const multi = tools.resolveTarget({ projectRoots: ['/a', '/b'] }, '/b/src/x.ts');
    eq(
        [multi.abs, multi.rel],
        ['/b/src/x.ts', 'src/x.ts'],
        'an absolute path in the SECOND root resolves against that root',
    );

    console.log('git steps — cmd.exe gets double quotes, sh gets single quotes');
    eq(
        tools.worktreePath('C:\\proj', 'wip'),
        'C:/proj/.chatoss/worktrees/wip',
        'the worktree path is forward-slashed with no mixed separators',
    );
    const winSteps = tools.buildCreateWorktreeSteps('C:\\proj', 'wip', 'windows');
    eq(winSteps[0].cwd, 'C:/proj', 'the step runs in the normalized root');
    eq(
        winSteps[0].command,
        'git worktree add "C:/proj/.chatoss/worktrees/wip" -b "wip"',
        'Windows steps are DOUBLE quoted (cmd passes single quotes through literally)',
    );
    const posixSteps = tools.buildCreateWorktreeSteps('/proj', 'wip', 'macos');
    eq(
        posixSteps[0].command,
        "git worktree add '/proj/.chatoss/worktrees/wip' -b 'wip'",
        'POSIX steps keep single quotes (no $VAR expansion)',
    );
    ok(
        tools.buildMergeWorktreeSteps('C:\\proj', 'wip', 'windows').every((s) => s.command.indexOf("'") === -1),
        'no single quotes survive into a Windows git command',
    );

    console.log('git steps — the executor uses the bridge\'s host OS');
    const { tools: winTools, bridge: winBridge, execCalls: winExec } = loadServiceTools({ hostOs: 'windows' });
    const winDispatch = winTools.createExecutor(winBridge, {});
    await winDispatch('create_worktree', { branch: 'wip' }, makeCtx({ projectRoot: 'C:\\proj', projectRoots: ['C:\\proj'] }));
    ok(
        winExec.some((c) => String(c.command) === 'git worktree add "C:/proj/.chatoss/worktrees/wip" -b "wip"'),
        'a Windows host runs the cmd-quoted command',
    );

    console.log('detectHostOs — macOS is tested before Windows (Darwin also matches /win/i)');
    eq(winTools.detectHostOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), 'macos', 'macOS UA');
    eq(winTools.detectHostOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'windows', 'Windows UA');
    eq(winTools.detectHostOs({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux', 'Linux UA');
    eq(winTools.detectHostOs({ userAgent: '', platform: 'Win32' }), 'windows', 'navigator.platform is consulted too');
}

// ── 6. The read cache / edit-retry bookkeeping the executor is responsible for ─
{
    console.log('read_file / edit_file — the executor keys the cache + retries on the RESOLVED path');
    const { tools, bridge } = loadServiceTools();
    const dispatch = tools.createExecutor(bridge, {});
    const recorded: Array<{ path: string }> = [];
    const failures: string[] = [];
    const ctx = makeCtx({
        readCache: {
            checkDuplicate: (path: string) => (recorded.some((r) => r.path === path) ? '[unchanged: ' + path + ']' : null),
            record: (path: string) => recorded.push({ path }),
            invalidate: () => {},
        },
        editRetries: {
            recordFailure: (path: string) => failures.push(path),
            recordSuccess: () => {},
        },
    });
    await dispatch('read_file', { path: 'src/a.ts' }, ctx);
    eq(recorded.map((r) => r.path), ['/proj/src/a.ts'], 'the read cache is keyed by the resolved absolute path');
    const second = await dispatch('read_file', { path: './src/a.ts' }, ctx);
    eq(second, '[unchanged: /proj/src/a.ts]', 'a duplicate read of the same file (spelled differently) is collapsed');

    await dispatch('edit_file', { path: 'src\\a.ts', old_string: 'nope', new_string: 'x' }, ctx);
    eq(failures, ['/proj/src/a.ts'], 'an edit failure is recorded under the same resolved key');
}

console.log(`engineServiceTools.test.ts: ${passed} assertions passed`);
