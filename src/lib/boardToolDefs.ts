// boardToolDefs — the canonical, ID-BASED Kanban tool schemas that any app or
// agent can advertise to a model, exposed on the bridge as
// `window.chatoss.boards.toolDefs()`.
//
// 🔴 WHY THIS EXISTS. `window.chatoss.boards` has had full CRUD for a while and
// the Agent Engine service dispatches all of it — but nothing told a model those
// tools existed. Every app had to hand-write its own schemas, so an app that
// wrote nine of them simply could not delete a column: the capability was in the
// platform and invisible to the agent. Term Coder hit exactly that ("no way to
// delete Kanban columns or tasks"). One canonical list, served by the platform,
// is the fix — and `boardToolDefs.test.ts` asserts every name here is actually
// dispatchable by the engine service, so this can never advertise a ghost tool
// (AGENTS.md's no-ghost-tools rule).
//
// 🔴 NOT the same shapes as `kanbanTools.ts`. Those are the BUILT-IN Kanban
// agent's tools and address things by NAME against one "active board"
// (`{ column: 'Doing' }`). These are ID-BASED (`board_id` + `column_id`) because
// an app on the bridge works across many boards and holds real ids from
// `boards.list()` / `boards.get()`. Do not merge the two lists.

/** A model-facing tool definition, in the OpenAI/OpenRouter function shape. */
export interface BoardToolDef {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, { type: string; description: string; items?: { type: string } }>;
            required: string[];
        };
    };
}

const def = (
    name: string,
    description: string,
    properties: Record<string, { type: string; description: string; items?: { type: string } }>,
    required: string[],
): BoardToolDef => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required } },
});

const boardId = { type: 'string', description: 'Board id, from list_boards.' };
const cardId = { type: 'string', description: 'Card id, from get_board.' };
const columnId = { type: 'string', description: 'Column id, from get_board.' };
const labelId = { type: 'string', description: 'Label id, from get_board.' };

/** The canonical board tool set. Ordered read → create → update → delete so a
 *  model reading the list sees the safe operations first. */
export const boardToolDefs: BoardToolDef[] = [
    // ── read ──
    def('list_boards', 'List every board with its id and name.', {}, []),
    def(
        'get_board',
        'Read a board: its columns, cards, subtasks, labels and comments. Pass column_id or card_id to read just that slice of a large board.',
        {
            board_id: boardId,
            column_id: { type: 'string', description: 'Optional — return only this column.' },
            card_id: { type: 'string', description: 'Optional — return only this card.' },
        },
        ['board_id'],
    ),

    // ── boards ──
    def('create_board', 'Create a new board.', {
        name: { type: 'string', description: 'Board name.' },
        folder_id: { type: 'string', description: 'Optional folder to file it under.' },
    }, []),
    def('delete_board', 'Delete a board and everything on it. Destructive — confirm with the user first.', { board_id: boardId }, ['board_id']),

    // ── columns ──
    def('create_column', 'Add a column to a board.', { board_id: boardId, name: { type: 'string', description: 'Column name.' } }, ['board_id', 'name']),
    def('rename_column', 'Rename a column.', { board_id: boardId, column_id: columnId, name: { type: 'string', description: 'New name.' } }, ['board_id', 'column_id', 'name']),
    def('delete_column', 'Delete a column AND every card in it. Destructive — confirm with the user first.', { board_id: boardId, column_id: columnId }, ['board_id', 'column_id']),
    def('reorder_columns', 'Set the left-to-right order of a board’s columns.', {
        board_id: boardId,
        ordered_column_ids: { type: 'array', description: 'Every column id, in the order you want.', items: { type: 'string' } },
    }, ['board_id', 'ordered_column_ids']),

    // ── cards ──
    def('create_card', 'Create a card in a column.', {
        board_id: boardId,
        column_id: columnId,
        title: { type: 'string', description: 'Card title.' },
        description: { type: 'string', description: 'Optional card body.' },
    }, ['board_id', 'column_id', 'title']),
    def('update_card', 'Change a card’s title, description, or done state.', {
        board_id: boardId,
        card_id: cardId,
        title: { type: 'string', description: 'New title.' },
        description: { type: 'string', description: 'New description.' },
        done: { type: 'boolean', description: 'Mark done or not done.' },
    }, ['board_id', 'card_id']),
    def('move_card', 'Move a card to a column, optionally at a specific position.', {
        board_id: boardId,
        card_id: cardId,
        to_column_id: { type: 'string', description: 'Destination column id.' },
        to_index: { type: 'number', description: 'Optional 0-based position in the destination.' },
    }, ['board_id', 'card_id', 'to_column_id']),
    def('delete_card', 'Delete a card. Destructive — confirm with the user first.', { board_id: boardId, card_id: cardId }, ['board_id', 'card_id']),

    // ── subtasks ──
    def('add_subtask', 'Add a subtask to a card.', { board_id: boardId, card_id: cardId, title: { type: 'string', description: 'Subtask title.' } }, ['board_id', 'card_id', 'title']),
    def('update_subtask', 'Rename a subtask or tick it off.', {
        board_id: boardId,
        card_id: cardId,
        subtask_id: { type: 'string', description: 'Subtask id, from get_board.' },
        title: { type: 'string', description: 'New title.' },
        completed: { type: 'boolean', description: 'Completed or not.' },
    }, ['board_id', 'card_id', 'subtask_id']),
    def('delete_subtask', 'Delete a subtask.', { board_id: boardId, card_id: cardId, subtask_id: { type: 'string', description: 'Subtask id.' } }, ['board_id', 'card_id', 'subtask_id']),

    // ── labels ──
    def('create_label', 'Create a label (a named group of options, e.g. "Priority").', { board_id: boardId, name: { type: 'string', description: 'Label name.' } }, ['board_id', 'name']),
    def('rename_label', 'Rename a label.', { board_id: boardId, label_id: labelId, name: { type: 'string', description: 'New name.' } }, ['board_id', 'label_id', 'name']),
    def('delete_label', 'Delete a label and all of its options.', { board_id: boardId, label_id: labelId }, ['board_id', 'label_id']),
    def('add_label_option', 'Add a selectable option to a label (e.g. "High" under "Priority").', {
        board_id: boardId,
        label_id: labelId,
        name: { type: 'string', description: 'Option name.' },
    }, ['board_id', 'label_id', 'name']),
    def('update_label_option', 'Rename or recolour a label option.', {
        board_id: boardId,
        label_id: labelId,
        option_id: { type: 'string', description: 'Option id, from get_board.' },
        name: { type: 'string', description: 'New name.' },
        color: { type: 'string', description: 'New colour.' },
    }, ['board_id', 'label_id', 'option_id']),
    def('delete_label_option', 'Delete a label option.', {
        board_id: boardId,
        label_id: labelId,
        option_id: { type: 'string', description: 'Option id.' },
    }, ['board_id', 'label_id', 'option_id']),
    def('set_card_label', 'Set a card’s value for a label.', {
        board_id: boardId,
        card_id: cardId,
        label_id: labelId,
        option_id: { type: 'string', description: 'The option to apply.' },
    }, ['board_id', 'card_id', 'label_id', 'option_id']),
    def('clear_card_label', 'Remove a label from a card.', { board_id: boardId, card_id: cardId, label_id: labelId }, ['board_id', 'card_id', 'label_id']),

    // ── comments + attachments ──
    def('add_comment', 'Add a comment to a card.', { board_id: boardId, card_id: cardId, text: { type: 'string', description: 'Comment text.' } }, ['board_id', 'card_id', 'text']),
    def('update_comment', 'Edit a comment.', {
        board_id: boardId,
        card_id: cardId,
        comment_id: { type: 'string', description: 'Comment id, from get_board.' },
        text: { type: 'string', description: 'New text.' },
    }, ['board_id', 'card_id', 'comment_id', 'text']),
    def('delete_comment', 'Delete a comment.', { board_id: boardId, card_id: cardId, comment_id: { type: 'string', description: 'Comment id.' } }, ['board_id', 'card_id', 'comment_id']),
    def('remove_attachment', 'Remove an attachment from a card.', {
        board_id: boardId,
        card_id: cardId,
        attachment_id: { type: 'string', description: 'Attachment id, from get_board.' },
    }, ['board_id', 'card_id', 'attachment_id']),
];

/** Just the names — handy for a dispatch-coverage assertion. */
export const boardToolNames = (): string[] => boardToolDefs.map((d) => d.function.name);
