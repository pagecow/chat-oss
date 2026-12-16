// Unit tests for the new boards capability methods: createBoardCard and
// createBoardColumn (src/lib/boardsApi.ts). These are the lib half of
// window.chatoss.boards.createCard / createColumn — the .aip app bridge
// (appBridge.ts) calls them, and they read/write the SAME Kanban store the
// Kanban section uses (via the module-level registry in
// kanbanStoreRegistry.ts).
//
// Run: npx tsx src/lib/boardsApi.test.ts
//
// Why this exists: the boards capability used to be read/move/update only — an
// app's orchestrator could not create new cards. createCard/createColumn were
// added so an app can add cards/columns to a board the user already has (still
// no board create/delete). These tests lock the contract: the new functions
// route through the store's own addCard/addColumn (so persistence + live UI
// sync fire), append to the end of the target column, return the new id, and
// throw precise errors on a missing board / column / title / name.

import assert from 'node:assert/strict';
import type { KanbanBoard, KanbanCard, KanbanColumn } from '../kanban/types';
import type { KanbanStore } from '../kanban/useKanbanStore';
import { registerKanbanStore, unregisterKanbanStore } from './kanbanStoreRegistry';
import {
    createBoard,
    deleteBoard,
    createBoardCard,
    createBoardColumn,
    deleteBoardCard,
    renameBoardColumn,
    deleteBoardColumn,
    reorderBoardColumns,
    addBoardSubtask,
    updateBoardSubtask,
    deleteBoardSubtask,
    createBoardLabel,
    renameBoardLabel,
    deleteBoardLabel,
    addBoardLabelOption,
    updateBoardLabelOption,
    deleteBoardLabelOption,
    setBoardCardLabel,
    clearBoardCardLabel,
    addBoardComment,
    updateBoardComment,
    deleteBoardComment,
    addBoardAttachment,
    removeBoardAttachment,
    getBoard,
    listBoards,
    type Board,
} from './boardsApi';

// ── Helpers ──────────────────────────────────────────────────────────────────

const card = (id: string, title: string, extra: Partial<KanbanCard> = {}): KanbanCard => ({
    id,
    title,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
});

const column = (id: string, name: string, cards: KanbanCard[] = []): KanbanColumn => ({
    id,
    name,
    cards,
});

const makeBoard = (overrides: Partial<KanbanBoard> = {}): KanbanBoard => ({
    id: 'board-1',
    name: 'Sprint 4',
    columns: [column('col-todo', 'To Do'), column('col-done', 'Done')],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
});

// A fake KanbanStore backed by an in-memory board list. Mutations record their
// args so the tests can assert the new functions route through the store's own
// addCard/addColumn (the seam that fires persistence + cross-window sync), and
// the live board reflects the edit (so getBoard() sees the new card/column —
// exactly what the Kanban UI would render).
const makeFakeStore = (boards: KanbanBoard[]): KanbanStore & {
    addCardCalls: { boardId: string; columnId: string; card: { title: string; description?: string } }[];
    addColumnCalls: { boardId: string; name: string }[];
    createBoardCalls: { name: string | undefined; folderId: string | null }[];
    deleteBoardCalls: { boardId: string }[];
} => {
    let live = boards.map((b) => structuredClone(b));
    const addCardCalls: { boardId: string; columnId: string; card: { title: string; description?: string } }[] = [];
    const addColumnCalls: { boardId: string; name: string }[] = [];
    const createBoardCalls: { name: string | undefined; folderId: string | null }[] = [];
    const deleteBoardCalls: { boardId: string }[] = [];

    const find = (boardId: string) => live.find((b) => b.id === boardId);

    return {
        // Expose the call logs so tests can assert the new functions route
        // through the store's own addCard/addColumn/createBoard/deleteBoard (the
        // persistence + sync seam), and the live board list reflects the edit.
        addCardCalls,
        addColumnCalls,
        createBoardCalls,
        deleteBoardCalls,
        boards: live,
        folders: [],
        activeBoardId: null,
        activeBoard: null,
        setActiveBoardId: () => {},
        createBoard: (name?: string, folderId?: string | null) => {
            createBoardCalls.push({ name, folderId: typeof folderId === 'string' ? folderId : null });
            const id = `board-${live.length + createBoardCalls.length}`;
            const newBoard: KanbanBoard = {
                id,
                name: name && name.trim() ? name : 'Untitled project',
                columns: [
                    column('col-todo', 'To Do'),
                    column('col-prog', 'In Progress'),
                    column('col-rev', 'In Review'),
                    column('col-done', 'Done'),
                ],
                folderId: typeof folderId === 'string' ? folderId : null,
                createdAt: 0,
                updatedAt: 0,
            };
            // The store prepends the new board and makes it active — mirror that.
            // Mutate `live` IN PLACE so the exposed `boards` reference (which is
            // the same array) reflects the new board (listBoards() reads
            // store.boards).
            live.unshift(newBoard);
            return newBoard;
        },
        renameBoard: () => {},
        deleteBoard: (boardId: string) => {
            deleteBoardCalls.push({ boardId });
            // Mutate in place (same reason as createBoard) so store.boards
            // reflects the removal.
            for (let i = live.length - 1; i >= 0; i -= 1) {
                if (live[i].id === boardId) live.splice(i, 1);
            }
        },
        moveBoardToFolder: () => {},
        toggleBoardPinned: () => {},
        createFolder: () => 'folder-1',
        renameFolder: () => {},
        deleteFolder: () => {},
        addColumn: (boardId: string, name: string) => {
            addColumnCalls.push({ boardId, name });
            const id = `col-${boards.length + addColumnCalls.length}`;
            const b = find(boardId);
            if (b) b.columns.push(column(id, name));
            return id;
        },
        renameColumn: () => {},
        deleteColumn: () => {},
        reorderColumns: () => {},
        addCard: (boardId: string, columnId: string, cardArg: { title: string; description?: string }) => {
            addCardCalls.push({ boardId, columnId, card: { title: cardArg.title, ...(cardArg.description ? { description: cardArg.description } : {}) } });
            const id = `card-${addCardCalls.length}`;
            const b = find(boardId);
            const col = b?.columns.find((c) => c.id === columnId);
            if (col) col.cards.push(card(id, cardArg.title, cardArg.description ? { description: cardArg.description } : {}));
            return id;
        },
        updateCard: () => {},
        deleteCard: () => {},
        moveCard: () => {},
        setCardComplete: () => {},
        addSubtask: () => 'sub-1',
        updateSubtask: () => {},
        deleteSubtask: () => {},
        addLabel: () => 'label-1',
        renameLabel: () => {},
        deleteLabel: () => {},
        addLabelOption: () => 'opt-1',
        updateLabelOption: () => {},
        deleteLabelOption: () => {},
        setCardLabel: () => {},
        clearCardLabel: () => {},
        addComment: () => 'comment-1',
        updateComment: () => {},
        deleteComment: () => {},
        addAttachment: () => 'att-1',
        removeAttachment: () => {},
        getBoard: (boardId: string) => find(boardId),
        serializeBoardForContext: () => '',
    } as never;
};

// register + assert a helper that the store isn't registered (clears between cases)
const withStore = (boards: KanbanBoard[], fn: (store: ReturnType<typeof makeFakeStore>) => void): void => {
    const store = makeFakeStore(boards);
    registerKanbanStore(store as never);
    try {
        fn(store);
    } finally {
        unregisterKanbanStore();
    }
};

// ── Tests ─────────────────────────────────────────────────────────────────────

console.log('createBoardCard — appends a card to the end of the target column, returns its id');
{
    const b = makeBoard();
    withStore([b], (store) => {
        const id = createBoardCard('board-1', { title: 'Fix login', columnId: 'col-todo' });
        assert.equal(typeof id, 'string', 'returns a string id');
        assert.ok(id.length > 0, 'id is non-empty');

        // Routed through the store's own addCard (the persistence + sync seam).
        assert.equal(store.addCardCalls.length, 1, 'called store.addCard once');
        assert.equal(store.addCardCalls[0].boardId, 'board-1', 'passed the board id');
        assert.equal(store.addCardCalls[0].columnId, 'col-todo', 'passed the target column id');
        assert.equal(store.addCardCalls[0].card.title, 'Fix login', 'passed the title');

        // The live board reflects the new card, appended to the END of the column
        // (matching the UI's "+" placement when no index is given). The public
        // Board shape carries cards as a FLAT array (each with its columnId), so
        // filter by column to confirm placement.
        const after = getBoard('board-1') as Board;
        const todoCards = after.cards.filter((c) => c.columnId === 'col-todo');
        assert.equal(todoCards.length, 1, 'one card in the target column');
        assert.equal(todoCards[0].id, id, 'the returned id matches the live card');
        assert.equal(todoCards[0].title, 'Fix login', 'title carried through');
        assert.equal(todoCards[0].columnId, 'col-todo', 'public card carries its columnId');
    });
}

console.log('createBoardCard — carries an optional description');
{
    const b = makeBoard();
    withStore([b], (store) => {
        const id = createBoardCard('board-1', {
            title: 'Fix login',
            description: '500s on Safari 14.5',
            columnId: 'col-todo',
        });
        assert.equal(store.addCardCalls[0].card.description, '500s on Safari 14.5', 'description forwarded');
        const after = getBoard('board-1') as Board;
        const found = after.cards.find((c) => c.id === id);
        assert.ok(found, 'the new card is on the live board');
        assert.equal(found.description, '500s on Safari 14.5', 'description on the public card');
    });
}

console.log('createBoardCard — trims a whitespace-only title and rejects it');
{
    const b = makeBoard();
    withStore([b], () => {
        assert.throws(
            () => createBoardCard('board-1', { title: '   ', columnId: 'col-todo' }),
            /non-empty title/i,
            'a blank title throws',
        );
    });
}

console.log('createBoardCard — throws on a missing board');
{
    const b = makeBoard();
    withStore([b], () => {
        assert.throws(
            () => createBoardCard('no-such-board', { title: 'X', columnId: 'col-todo' }),
            /No board with id "no-such-board"/,
            'missing board throws a precise error',
        );
    });
}

console.log('createBoardCard — throws on a missing column (columnId must come from get())');
{
    const b = makeBoard();
    withStore([b], () => {
        assert.throws(
            () => createBoardCard('board-1', { title: 'X', columnId: 'col-missing' }),
            /No column with id "col-missing" on board "board-1"/,
            'missing column throws a precise error',
        );
    });
}

console.log('createBoardColumn — appends a column to the end, returns its id');
{
    const b = makeBoard();
    withStore([b], (store) => {
        const id = createBoardColumn('board-1', { name: 'In Review' });
        assert.equal(typeof id, 'string', 'returns a string id');
        assert.ok(id.length > 0, 'id is non-empty');

        assert.equal(store.addColumnCalls.length, 1, 'called store.addColumn once');
        assert.equal(store.addColumnCalls[0].boardId, 'board-1', 'passed the board id');
        assert.equal(store.addColumnCalls[0].name, 'In Review', 'passed the name');

        // The live board reflects the new column at the END.
        const after = getBoard('board-1') as Board;
        assert.equal(after.columns.length, 3, 'one more column');
        assert.equal(after.columns[2].id, id, 'appended at the end');
        assert.equal(after.columns[2].name, 'In Review', 'name carried through');
    });
}

console.log('createBoardColumn — trims a whitespace-only name and rejects it');
{
    const b = makeBoard();
    withStore([b], () => {
        assert.throws(
            () => createBoardColumn('board-1', { name: '  ' }),
            /non-empty name/i,
            'a blank name throws',
        );
    });
}

console.log('createBoardColumn — throws on a missing board');
{
    const b = makeBoard();
    withStore([b], () => {
        assert.throws(
            () => createBoardColumn('no-such-board', { name: 'X' }),
            /No board with id "no-such-board"/,
            'missing board throws a precise error',
        );
    });
}

console.log('createBoard — routes through the store, seeds columns, returns the id');
{
    const b = makeBoard();
    withStore([b], (store) => {
        const id = createBoard('Sprint 5');
        assert.equal(typeof id, 'string', 'returns a string id');
        assert.ok(id.length > 0, 'id is non-empty');

        // Routed through the store's own createBoard (the persistence + sync seam).
        assert.equal(store.createBoardCalls.length, 1, 'called store.createBoard once');
        assert.equal(store.createBoardCalls[0].name, 'Sprint 5', 'passed the name');
        assert.equal(store.createBoardCalls[0].folderId, null, 'folderId defaults to null');

        // The live board list reflects the new board, seeded with four columns
        // (To Do / In Progress / In Review / Done) — exactly what the Kanban
        // section's "New project" action does.
        const boards = listBoards();
        assert.equal(boards.length, 2, 'one more board in the list');
        assert.equal(boards[0].id, id, 'the returned id matches the new board');
        assert.equal(boards[0].name, 'Sprint 5', 'name carried through');

        const full = getBoard(id) as Board;
        assert.equal(full.columns.length, 4, 'seeded with four columns');
        assert.equal(full.columns[0].name, 'To Do', 'first column is To Do');
        assert.equal(full.columns[3].name, 'Done', 'last column is Done');
    });
}

console.log('createBoard — trims a whitespace-only name and lets the store default it');
{
    const b = makeBoard();
    withStore([b], (store) => {
        // A blank name is passed through as undefined so the store applies its
        // own 'Untitled project' default (matching the UI's New project flow).
        const id = createBoard('   ');
        assert.equal(store.createBoardCalls.length, 1, 'called store.createBoard once');
        assert.equal(store.createBoardCalls[0].name, undefined, 'blank name forwarded as undefined');
        const full = getBoard(id) as Board;
        assert.equal(full.name, 'Untitled project', 'store default applied');
    });
}

console.log('createBoard — accepts an optional folderId to file under a project folder');
{
    const b = makeBoard();
    withStore([b], (store) => {
        const id = createBoard('Sprint 6', 'folder-1');
        assert.ok(typeof id === 'string' && id.length > 0, 'returns a string id');
        assert.equal(store.createBoardCalls[0].folderId, 'folder-1', 'folderId forwarded');
    });
}

console.log('deleteBoard — routes through the store and removes the board');
{
    const b = makeBoard();
    withStore([b], (store) => {
        deleteBoard('board-1');
        // Routed through the store's own deleteBoard (the persistence + sync seam).
        assert.equal(store.deleteBoardCalls.length, 1, 'called store.deleteBoard once');
        assert.equal(store.deleteBoardCalls[0].boardId, 'board-1', 'passed the board id');

        // The live board list no longer contains the board.
        const boards = listBoards();
        assert.equal(boards.length, 0, 'the board is gone from the list');
        assert.throws(() => getBoard('board-1'), /No board with id "board-1"/, 'getBoard on the deleted board throws');
    });
}

console.log('deleteBoard — throws on a missing board');
{
    const b = makeBoard();
    withStore([b], (store) => {
        assert.throws(
            () => deleteBoard('no-such-board'),
            /No board with id "no-such-board"/,
            'missing board throws a precise error',
        );
        assert.equal(store.deleteBoardCalls.length, 0, 'store.deleteBoard was not called');
    });
}

console.log('requireStore — surfaces a clear error when the store is not registered');
{
    unregisterKanbanStore();
    assert.throws(() => listBoards(), /Kanban board store is not available/i, 'listBoards surfaces the race');
    assert.throws(
        () => createBoardCard('board-1', { title: 'X', columnId: 'col-todo' }),
        /Kanban board store is not available/i,
        'createBoardCard surfaces the race',
    );
    assert.throws(
        () => createBoardColumn('board-1', { name: 'X' }),
        /Kanban board store is not available/i,
        'createBoardColumn surfaces the race',
    );
    assert.throws(
        () => createBoard('X'),
        /Kanban board store is not available/i,
        'createBoard surfaces the race',
    );
    assert.throws(
        () => deleteBoard('board-1'),
        /Kanban board store is not available/i,
        'deleteBoard surfaces the race',
    );
}

// ── Full-parity operations (delete, reorder, subtasks, labels, comments, ─────
// ── attachments) — route through the store's own methods + precise errors. ───

console.log('full parity — delete/rename/reorder route through the store');
{
    const b = makeBoard({
        columns: [column('col-a', 'A', [card('card-1', 'One')]), column('col-b', 'B')],
    });
    withStore([b], () => {
        deleteBoardCard('board-1', 'card-1');
        renameBoardColumn('board-1', 'col-a', 'Renamed');
        deleteBoardColumn('board-1', 'col-b');
        reorderBoardColumns('board-1', ['col-b', 'col-a']);
        // The fake store's methods are no-op stubs — the assertions here are
        // that the functions RESOLVE the card/column and don't throw.
        assert.throws(() => deleteBoardCard('board-1', 'no-card'), /No card with id "no-card"/, 'deleteCard names the missing card');
        assert.throws(() => renameBoardColumn('board-1', 'no-col', 'X'), /No column with id "no-col"/, 'renameColumn names the missing column');
        assert.throws(() => deleteBoardColumn('board-1', 'no-col'), /No column with id "no-col"/, 'deleteColumn names the missing column');
        assert.throws(
            () => reorderBoardColumns('board-1', ['col-a']),
            /every column id/,
            'reorderColumns rejects a partial list',
        );
    });
}

console.log('full parity — subtasks route through the store');
{
    const b = makeBoard({ columns: [column('col-a', 'A', [card('card-1', 'One')])] });
    withStore([b], () => {
        const id = addBoardSubtask('board-1', 'card-1', 'Write tests');
        assert.equal(id, 'sub-1', 'returns the store-minted id');
        updateBoardSubtask('board-1', 'card-1', 'sub-1', { completed: true });
        deleteBoardSubtask('board-1', 'card-1', 'sub-1');
        assert.throws(() => addBoardSubtask('board-1', 'card-1', '  '), /non-empty title/, 'blank subtask title throws');
        assert.throws(() => addBoardSubtask('board-1', 'no-card', 'X'), /No card with id "no-card"/, 'missing card throws');
    });
}

console.log('full parity — labels route through the store');
{
    const b = makeBoard({ columns: [column('col-a', 'A', [card('card-1', 'One')])] });
    withStore([b], () => {
        assert.equal(createBoardLabel('board-1', 'Urgency'), 'label-1', 'createLabel returns the id');
        renameBoardLabel('board-1', 'label-1', 'Priority');
        assert.equal(addBoardLabelOption('board-1', 'label-1', 'High', 'red'), 'opt-1', 'addLabelOption returns the id');
        updateBoardLabelOption('board-1', 'label-1', 'opt-1', { color: '#ff0000' });
        setBoardCardLabel('board-1', 'card-1', 'label-1', 'opt-1');
        clearBoardCardLabel('board-1', 'card-1', 'label-1');
        deleteBoardLabelOption('board-1', 'label-1', 'opt-1');
        deleteBoardLabel('board-1', 'label-1');
        assert.throws(() => createBoardLabel('board-1', '  '), /non-empty name/, 'blank label name throws');
        assert.throws(() => addBoardLabelOption('board-1', 'label-1', '  '), /non-empty name/, 'blank option name throws');
    });
}

console.log('full parity — comments route through the store');
{
    const b = makeBoard({ columns: [column('col-a', 'A', [card('card-1', 'One')])] });
    withStore([b], () => {
        assert.equal(addBoardComment('board-1', 'card-1', 'Looking good'), 'comment-1', 'addComment returns the id');
        assert.equal(addBoardComment('board-1', 'card-1', 'User note', 'user'), 'comment-1', 'author passes through');
        updateBoardComment('board-1', 'card-1', 'comment-1', 'Edited');
        deleteBoardComment('board-1', 'card-1', 'comment-1');
        assert.throws(() => addBoardComment('board-1', 'card-1', '  '), /non-empty text/, 'blank comment throws');
    });
}

console.log('full parity — attachments route through the store');
{
    const b = makeBoard({ columns: [column('col-a', 'A', [card('card-1', 'One')])] });
    withStore([b], () => {
        const id = addBoardAttachment('board-1', 'card-1', { name: 'shot.png', dataUrl: 'data:image/png;base64,AA' });
        assert.equal(id, 'att-1', 'returns the store-minted id');
        removeBoardAttachment('board-1', 'card-1', 'att-1');
        assert.throws(
            () => addBoardAttachment('board-1', 'card-1', { name: '', dataUrl: '' }),
            /requires a name/,
            'blank attachment name throws',
        );
    });
}

console.log('full parity — getBoard exposes subtasks, labels, comments, attachments');
{
    const b = makeBoard({
        labels: [
            {
                id: 'label-1',
                name: 'Urgency',
                options: [{ id: 'opt-1', name: 'High', color: '#ff0000' }],
            },
        ],
        columns: [
            column('col-a', 'A', [
                card('card-1', 'One', {
                    subtasks: [{ id: 'sub-1', title: 'Write tests', completed: true }],
                    labels: [{ labelId: 'label-1', optionId: 'opt-1' }],
                    comments: [
                        { id: 'comment-1', text: 'Note', author: 'agent', createdAt: 1, updatedAt: 1 },
                    ],
                    attachments: [{ id: 'att-1', name: 'shot.png', dataUrl: 'data:image/png;base64,AA' }],
                }),
            ]),
        ],
    });
    withStore([b], () => {
        const board = getBoard('board-1') as Board;
        assert.equal(board.labels?.length, 1, 'board labels exposed');
        assert.equal(board.labels?.[0].options[0].name, 'High', 'label options exposed');
        const publicCard = board.cards[0];
        assert.equal(publicCard.subtasks?.[0].title, 'Write tests', 'subtasks exposed');
        assert.equal(publicCard.subtasks?.[0].completed, true, 'subtask completion exposed');
        assert.equal(publicCard.labels?.[0].optionId, 'opt-1', 'card label choices exposed');
        assert.equal(publicCard.comments?.[0].text, 'Note', 'comments exposed');
        assert.equal(publicCard.attachments?.[0].name, 'shot.png', 'attachments exposed');
    });
}

console.log('boardsApi.test.ts — all passed');