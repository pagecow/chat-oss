// Unit tests for get_board's large-board handling: the compact fallback
// (serializeBoardCompact), the per-column drill-in (serializeColumnDetail), and
// the executor's choice between them (createKanbanToolExecutor's get_board case).
//
// Run: npx tsx src/lib/kanbanTools.test.ts
//
// Why this exists: get_board returns the whole serialized board, and every engine
// runs tool results through capToolResult (lib/context.ts, GET_BOARD_RESULT_CAP
// = 200_000). A board over that was raw-cut mid-column with a marker that
// says "use a narrower range or query to see more" — but get_board has no narrower
// range, so the model never learned the rest of the board existed. The fix: a
// board that fits 200k is returned in full (the orchestrator's primary planning
// input must never be head-trimmed); a larger one comes back compact (every
// column and card title survives, per-card detail elided to counts) with a
// drill-in hint pointing at get_board's "column" argument.

import assert from 'node:assert/strict';
import type { KanbanBoard, KanbanCard, KanbanColumn } from '../kanban/types';
import { serializeBoard, serializeBoardCompact, serializeColumnDetail } from '../kanban/useKanbanStore';
import { createKanbanToolExecutor, kanbanToolDefinitions } from './kanbanTools';
import { GET_BOARD_RESULT_CAP } from './context';
import type { ToolCall } from './ollama';

const card = (id: string, title: string, extra: Partial<KanbanCard> = {}): KanbanCard => ({
    id,
    title,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
});

const column = (id: string, name: string, cards: KanbanCard[]): KanbanColumn => ({ id, name, cards });

const board = (overrides: Partial<KanbanBoard> = {}): KanbanBoard => ({
    id: 'board-1',
    name: 'Sprint 4',
    columns: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
});

const call = (name: string, args: Record<string, unknown>): ToolCall => ({
    function: { name, arguments: args },
});

// A minimal KanbanStore fake: get_board only ever reads `boards` (deep-cloned at
// executor construction), so nothing else needs to exist.
const fakeStore = (boards: KanbanBoard[]) => ({ boards }) as never;

console.log('serializeBoard — full format unchanged');
{
    const b = board({
        columns: [
            column('c1', 'To Do', [
                card('card-1', 'Fix login', {
                    description: 'The login flow 500s on Safari.',
                    labels: [{ labelId: 'l1', optionId: 'o1' }],
                    subtasks: [
                        { id: 's1', title: 'Reproduce', completed: true },
                        { id: 's2', title: 'Patch', completed: false },
                    ],
                    comments: [{ id: 'm1', text: 'Seen on 14.5', author: 'user', createdAt: 0, updatedAt: 0 }],
                    attachments: [{ id: 'a1', name: 'trace.png', dataUrl: 'data:image/png;base64,xxx' }],
                }),
            ]),
        ],
        labels: [{ id: 'l1', name: 'Urgency', options: [{ id: 'o1', name: 'High', color: '#ff0000' }] }],
    });
    const out = serializeBoard(b);
    assert.ok(out.startsWith('# Kanban board: Sprint 4'), 'header');
    assert.ok(out.includes('## Label definitions'), 'label legend');
    assert.ok(out.includes('- Urgency: High'), 'label options by name');
    assert.ok(out.includes('## To Do (1)'), 'column with count');
    assert.ok(out.includes('[card-1] 1. [ ] **Fix login** [Urgency: High]: The login flow 500s on Safari.'), 'card line with label + description');
    assert.ok(out.includes('   - Subtasks (1/2): [x] Reproduce; [ ] Patch'), 'subtask line');
    // Comments and attachments are NUMBERED: edit_comment / delete_comment /
    // remove_attachment identify their target by that 1-based number, so the
    // "n. " prefix is part of the agent-facing contract, not cosmetic.
    assert.ok(out.includes('   - Comments (1): 1. (user) Seen on 14.5'), 'numbered comment line');
    assert.ok(out.includes('   - Attachments (1): 1. (image) trace.png'), 'numbered attachment line');
}

console.log('serializeBoardCompact — every column and card title survives, detail elided');
{
    const b = board({
        columns: [
            column('c1', 'To Do', [
                card('card-1', 'Fix login', {
                    description: 'A very long description that would normally be shown in full but is elided here.',
                    subtasks: [
                        { id: 's1', title: 'Reproduce', completed: true },
                        { id: 's2', title: 'Patch', completed: false },
                    ],
                    comments: [{ id: 'm1', text: 'Seen on 14.5', author: 'user', createdAt: 0, updatedAt: 0 }],
                    attachments: [{ id: 'a1', name: 'trace.png', dataUrl: 'data:image/png;base64,xxx' }],
                }),
                card('card-2', 'Ship it', { completed: true }),
            ]),
            column('c2', 'Done', []),
        ],
    });
    const out = serializeBoardCompact(b);
    assert.ok(out.startsWith('# Kanban board: Sprint 4'), 'header');
    assert.ok(
        out.includes('_This board is too large for one result — call get_board with "column": "<name>" to read a column with full detail._'),
        'drill-in hint sits right under the header',
    );
    assert.ok(out.includes('## To Do (2)'), 'column header with count');
    assert.ok(out.includes('## Done (0)'), 'empty column still listed');
    assert.ok(out.includes('**Fix login**'), 'card title survives');
    assert.ok(out.includes('**Ship it**'), 'second card title survives');
    assert.ok(out.includes('[x] **Ship it**'), 'completion box survives');
    assert.ok(out.includes('Subtasks 1/2'), 'subtask count survives');
    assert.ok(out.includes('Comments 1'), 'comment count survives');
    assert.ok(out.includes('Attachments 1'), 'attachment count survives');
    assert.ok(!out.includes('Reproduce'), 'subtask titles are elided');
    assert.ok(!out.includes('Seen on 14.5'), 'comment text is elided');
    assert.ok(!out.includes('trace.png'), 'attachment names are elided');
}

console.log('serializeColumnDetail — full detail for one column');
{
    const b = board({
        columns: [
            column('c1', 'To Do', [
                card('card-1', 'Fix login', {
                    description: 'The login flow 500s on Safari.',
                    subtasks: [{ id: 's1', title: 'Reproduce', completed: true }],
                    comments: [{ id: 'm1', text: 'Seen on 14.5', author: 'user', createdAt: 0, updatedAt: 0 }],
                }),
            ]),
            column('c2', 'Done', [card('card-2', 'Ship it')]),
        ],
    });
    const out = serializeColumnDetail(b, b.columns[0]!);
    assert.ok(out.startsWith('# Kanban board: Sprint 4'), 'header');
    assert.ok(out.includes('## To Do (1)'), 'column header');
    assert.ok(out.includes('**Fix login**'), 'card title');
    assert.ok(out.includes(': The login flow 500s on Safari.'), 'description in full');
    assert.ok(out.includes('   - Subtasks (1/1): [x] Reproduce'), 'subtask detail in full');
    assert.ok(out.includes('   - Comments (1): 1. (user) Seen on 14.5'), 'numbered comment detail in full');
    assert.ok(!out.includes('Ship it'), 'other columns are not included');
}

console.log('get_board executor — small board returns the full serialization');
{
    const b = board({ columns: [column('c1', 'To Do', [card('card-1', 'Fix login')])] });
    const executor = createKanbanToolExecutor(fakeStore([b]), 'board-1');
    const out = executor.execute(call('get_board', {}));
    assert.equal(out, serializeBoard(b), 'full board when it fits the cap');
    assert.ok(!out.includes('too large for one result'), 'no compact hint');
}

console.log('get_board executor — a board between 12k and 200k chars is returned in FULL (not compact)');
{
    // ~40 cards with long descriptions: well past the old 12k cap, well under the
    // new 200k get_board cap — the orchestrator must see the WHOLE board, since a
    // head-trimmed board is a misleading planning input.
    const cards = Array.from({ length: 40 }, (_, i) =>
        card(`card-${i}`, `Task number ${i}`, {
            description: 'A deliberately long description '.repeat(20),
            subtasks: [{ id: `s${i}`, title: 'A long subtask title '.repeat(10), completed: i % 2 === 0 }],
        }),
    );
    const b = board({ columns: [column('c1', 'To Do', cards)] });
    const full = serializeBoard(b);
    assert.ok(full.length > 12_000, 'test board is genuinely past the old 12k cap');
    assert.ok(full.length <= GET_BOARD_RESULT_CAP, 'test board is under the 200k get_board cap');
    const executor = createKanbanToolExecutor(fakeStore([b]), 'board-1');
    const out = executor.execute(call('get_board', {}));
    assert.equal(out, full, 'board between 12k and 200k comes back in FULL — nothing elided, nothing compact');
    assert.ok(!out.includes('too large for one result'), 'no compact hint');
    assert.ok(out.includes('A deliberately long description A deliberately long description A deliberately long description A deliberately long description'), 'long descriptions intact in full form');
    assert.ok(out.includes(`Task number 39`), 'LAST card survives in full form');
}

console.log('get_board executor — a board over the 200k get_board cap returns the compact form');
{
    // ~220 cards with long descriptions push a board past GET_BOARD_RESULT_CAP.
    const cards = Array.from({ length: 220 }, (_, i) =>
        card(`card-${i}`, `Task number ${i}`, {
            description: 'A deliberately long description '.repeat(20),
            subtasks: [{ id: `s${i}`, title: 'A long subtask title '.repeat(10), completed: i % 2 === 0 }],
        }),
    );
    const b = board({ columns: [column('c1', 'To Do', cards)] });
    const full = serializeBoard(b);
    assert.ok(full.length > GET_BOARD_RESULT_CAP, 'test board is genuinely oversized');
    const executor = createKanbanToolExecutor(fakeStore([b]), 'board-1');
    const out = executor.execute(call('get_board', {}));
    assert.ok(out.length < full.length, 'compact form is smaller than the full form');
    assert.ok(out.includes('too large for one result'), 'drill-in hint present');
    assert.ok(out.includes('## To Do (220)'), 'column header with count');
    assert.ok(out.includes('**Task number 219**'), 'LAST card title survives — nothing is raw-cut');
    assert.ok(out.includes('Subtasks 1/1'), 'counts survive');
    // The full 800-char description cannot fit in the 80-char snippet — assert on
    // a substring longer than the snippet so the elision is actually proven.
    assert.ok(
        !out.includes('A deliberately long description A deliberately long description A deliberately long description A deliberately long description'),
        'descriptions elided',
    );
}

console.log('get_board executor — "column" drill-in returns full detail for one column');
{
    const b = board({
        columns: [
            column('c1', 'To Do', [
                card('card-1', 'Fix login', {
                    description: 'The login flow 500s on Safari.',
                    subtasks: [{ id: 's1', title: 'Reproduce', completed: true }],
                }),
            ]),
            column('c2', 'Done', [card('card-2', 'Ship it')]),
        ],
    });
    const executor = createKanbanToolExecutor(fakeStore([b]), 'board-1');
    const out = executor.execute(call('get_board', { column: 'To Do' }));
    assert.ok(out.includes('## To Do (1)'), 'drilled column header');
    assert.ok(out.includes(': The login flow 500s on Safari.'), 'description in full');
    assert.ok(out.includes('   - Subtasks (1/1): [x] Reproduce'), 'subtask detail in full');
    assert.ok(!out.includes('Ship it'), 'other columns excluded');
}

console.log('get_board executor — unknown column returns a helpful error');
{
    const b = board({ columns: [column('c1', 'To Do', [])] });
    const executor = createKanbanToolExecutor(fakeStore([b]), 'board-1');
    const out = executor.execute(call('get_board', { column: 'Nope' }));
    assert.ok(out.startsWith('Error: no column named "Nope"'), 'helpful error for the model to retry against');
}

console.log('get_board tool definition — advertises the "column" drill-in + slice args');
{
    const def = kanbanToolDefinitions.find((tool) => tool.function.name === 'get_board');
    assert.ok(def, 'get_board is advertised');
    const properties = def!.function.parameters.properties as Record<string, { type?: string; description?: string }>;
    assert.ok('column' in properties, 'column parameter exists');
    assert.equal(properties.column!.type, 'string', 'column is a string');
    assert.ok((properties.column!.description ?? '').includes('full detail'), 'description mentions the drill-in');
    assert.ok('column_id' in properties, 'column_id parameter exists');
    assert.ok((properties.column_id!.description ?? '').includes('JSON'), 'column_id documented as the JSON slice');
    assert.ok('card_id' in properties, 'card_id parameter exists');
    assert.ok((properties.card_id!.description ?? '').includes('card only'), 'card_id documented as the single-card slice');
    assert.ok(
        (def!.function.description ?? '').includes('200k'),
        'description documents the 200k full-vs-compact behavior',
    );
}

// ── Ghost-tool lock ──────────────────────────────────────────────────────────
// The "unknown tool create_card" bug: a tool name existed in one surface's
// schema (the engine service / .aip apps use create_card) but not in the
// executor that ran the call (the built-in surface only had add_card), so the
// model's call fell through to `Error: unknown tool "create_card".` This test
// locks the class: EVERY name in kanbanToolDefinitions must have a matching
// executor case — a schema name without one is a ghost tool. (plan_board is
// handled by the separate planBoard method, not execute.)
console.log('ghost-tool lock — every schema name has an executor case');
{
    // A complete no-op store: with empty args most cases return their arg
    // error before touching the store, but a few (delete_project, etc.) reach
    // store methods — every method the executor can call is stubbed.
    const ghostFake = (boards: KanbanBoard[]) =>
        ({
            boards,
            createBoard: () => board({ id: 'new-1', name: 'New', columns: [column('c1', 'To Do', []), column('c2', 'Done', [])] }),
            setActiveBoardId: () => {},
            renameBoard: () => {},
            deleteBoard: () => {},
            addColumn: () => 'c-new',
            renameColumn: () => {},
            deleteColumn: () => {},
            addCard: () => 'card-new',
            updateCard: () => {},
            deleteCard: () => {},
            moveCard: () => {},
            setCardStatus: () => {},
            createLabel: () => 'l-new',
            renameLabel: () => {},
            deleteLabel: () => {},
            addLabelOption: () => 'o-new',
            editLabelOption: () => {},
            deleteLabelOption: () => {},
            setCardLabel: () => {},
            clearCardLabel: () => {},
            addSubtask: () => 's-new',
            renameSubtask: () => {},
            setSubtaskStatus: () => {},
            deleteSubtask: () => {},
            addComment: () => 'm-new',
            editComment: () => {},
            deleteComment: () => {},
            removeAttachment: () => {},
        }) as never;

    const b = board({ columns: [column('c1', 'To Do', [])] });
    const executor = createKanbanToolExecutor(ghostFake([b]), 'board-1');
    for (const def of kanbanToolDefinitions) {
        const name = def.function.name;
        if (name === 'plan_board') {
            const planned = executor.planBoard(call(name, {}));
            assert.ok(
                !(planned.ok === false && planned.error.startsWith('Error: unknown tool')),
                `ghost tool: "${name}" is in kanbanToolDefinitions but has no planBoard handler`,
            );
            continue;
        }
        const result = executor.execute(call(name, {}));
        assert.ok(
            !result.startsWith('Error: unknown tool'),
            `ghost tool: "${name}" is in kanbanToolDefinitions but has no executor case (result: ${result})`,
        );
    }
}

console.log('kanbanTools get_board tests passed');
