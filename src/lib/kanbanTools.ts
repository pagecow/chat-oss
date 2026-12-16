// Tool-calling support for the Kanban chat: the function schemas we advertise to
// a tool-capable model, plus an executor that turns each call into a KanbanStore
// mutation. The tools work at two levels: project (board) management — create,
// open, rename, delete, list — and, once a project is open, its columns and cards.
//
// The model only ever sees boards as Markdown — project, column, and card names,
// never ids (see serializeBoard). So every tool takes human-readable names and we
// resolve them to ids here, case-insensitively, with helpful errors when a name
// is missing or ambiguous so the model can correct itself.
//
// The executor is store-level, not bound to one board: it tracks a "current board"
// that starts at whatever was active when the turn began and follows
// create_project/open_project as they run. Column/card calls act on that current
// board, so "create a project, add a Done column, then add a card" all land on the
// project made earlier in the same turn — and when nothing is open they return a
// helpful error telling the model to create or open a project first.
//
// Resolution runs against a working snapshot of every board, seeded at turn start
// and updated as each call lands. That way a sequence of calls sees its own earlier
// edits even though the React store hasn't re-rendered mid-loop. The mutations
// themselves go through the real store, whose functional setState always applies to
// the latest state regardless of when the snapshot was taken.

import type {
    KanbanBoard,
    KanbanCard,
    KanbanColumn,
    KanbanComment,
    KanbanLabel,
    KanbanLabelOption,
    KanbanSubtask,
} from '../kanban/types';
import type { Attachment } from './images';
import { serializeBoard, serializeBoardCompact, serializeColumnDetail, type KanbanStore } from '../kanban/useKanbanStore';
import { defaultOptionColor, resolveColorInput } from './kanbanColors';
import { GET_BOARD_RESULT_CAP } from './context';
import type { ToolCall, ToolDefinition } from './ollama';

// Shared message listing the colors the agent may name, reused in tool errors and
// descriptions so the vocabulary stays in one place.
const COLOR_NAMES = 'red, orange, amber, yellow, green, teal, blue, indigo, purple, pink, brown, gray';

// ── Shared agent prompt + self-verification helpers ──────────────────────────
// These describe HOW to drive the tools above and how to keep the model honest
// about what it did. They live here (next to the tools) so every engine that
// offers the Kanban tools uses ONE copy and they never drift: the Kanban agent
// (useKanbanChat), the Chat section (App.tsx, when a board is "@"-attached), and
// — with its own coding-framed variant — the Code section.

// Nudge for tool-capable models when a board is open: it may change the board
// (addressing columns and cards by the names in the snapshot) and manage projects.
export const BOARD_TOOLS_HINT =
    'A Kanban board is @-attached to this conversation. You may edit ONLY this board with the provided tools — add/rename/delete/move columns and add/update/delete/move cards, check cards off, and read the board back. Do NOT call create_project, open_project, rename_project, or delete_project; project-level changes are out of scope here. When the user asks for a change, call the matching tool and refer to columns and cards by the names shown above. For any multi-step build — "create a plan", "set up the board", "build out X" — call plan_board ONCE with the full list of columns and their cards (it applies them to this project in order, and also fills in descriptions on cards that already exist); do not add columns and cards one at a time, and never add a card before its column exists. Pick the tool that matches the action: move_card to move or reorder a card, move_column to reorder a whole column (position "end" sends it to the far right), set_card_status to check a card off or reopen it, update_card to change one existing card. Cards also carry LABELS and SUBTASKS. A label is a board-level dropdown field (e.g. "Urgency") with colored options (e.g. High/Medium/Low): create it with create_label, give it options with add_label_option (you may name a color like red/orange/green), then set a card\'s value with set_card_label and remove it with clear_card_label — to label a card you must create the label and its option first. A card\'s checklist is managed with add_subtask, rename_subtask, set_subtask_status (check off/uncheck), and delete_subtask. A card can also hold COMMENTS (notes): add_comment to record one, edit_comment and delete_comment to change or remove one (identify a comment by its number in the snapshot). A card can also hold ATTACHMENTS (images and files the user attached): you can remove one with remove_attachment (identify it by its number or filename in the snapshot\'s "Attachments (n)" line), but you CANNOT add attachments — only the user can attach files. The board snapshot lists each label\'s options under "Label definitions", shows each card\'s chosen labels in [Label: Option] brackets, and lists its subtasks, numbered comments, and numbered attachments on indented lines — address all of them by name (or, for a comment or attachment, by its number). After a multi-step change you may call get_board once to confirm the result before your final summary. If no tool matches what the user asked, tell them it is not supported instead of claiming you did it.';

// Introduces a board snapshot so the model treats it as the user's live board
// rather than an example. Used by every engine that shows a board in context.
export const BOARD_PREAMBLE =
    "The user is working on the Kanban board below. Treat it as the current state of their board and use it to answer questions about their tasks. Each \"## Column (n)\" lists that column's cards, numbered by their position in the column — you can refer to a card by its title or, if titles repeat, its number.";

// Tool hint when NO project is open/in focus: column/card tools need an active
// project, so steer the model to create or open one first. The model can act from a
// blank state — e.g. "make a project called Launch" → create_project, then add columns.
export const NO_BOARD_TOOLS_HINT =
    "No Kanban board is @-attached to this conversation. You can browse with list_projects and read any board with get_board, but you cannot create or edit columns/cards until the user attaches a board with @ in the composer. Tell them to @-attach the board they want edited if they ask for board changes.";

// Keeps tool-capable models honest: report only what a tool result confirms, and
// decline rather than pretend when no tool fits. Added whenever the board tools are on.
export const TRUTHFUL_REPORTING_HINT =
    'Only report actions you actually performed with a tool. After each tool call you receive a result — base your reply solely on those results. Never claim you did something the tools do not support, or that no tool result confirms; if you cannot do something with the available tools, say so plainly. Describe what the tool result reported, not what you intended to do.';

// Detects when the model's prose CLAIMS a board change — a past-tense action verb.
// Used to decide whether a turn that made no real mutation should still be
// self-verified (the model may have "narrated" a change it never performed).
const BOARD_CLAIM_RE =
    /\b(added|created|made|set up|set-up|moved|renamed|deleted|removed|cleared|updated|checked off|reopened|marked|labell?ed|organized|organised|built|filled)\b/i;
export const makesBoardClaims = (text: string): boolean => BOARD_CLAIM_RE.test(text);

// The self-check injected when confabulation is suspected: hand the model the
// board's REAL post-change state and have it reconcile its own claims against it,
// calling tools to actually do anything it reported but didn't. `claims` is the
// model's just-written prose (de-annotated); `board` is the live serialized board.
export const buildBoardVerifyPrompt = (claims: string, board: string): string =>
    [
        'Self-check before you finish. This is the board\'s ACTUAL current state after your tool calls this turn:',
        board,
        `You just told the user:\n"""\n${claims}\n"""`,
        'Compare your message to the board above. For anything you claimed that is NOT shown there, call the matching tool NOW to actually do it — but do NOT re-create or duplicate anything already present. If everything you reported is already on the board, give the user the same summary of what you did, reworded — never end your response with just a bare confirmation word like "Verified".',
    ].join('\n\n');

// The tools the model may call. Project tools manage boards; column/card tools act
// on whichever project is currently open. Everything is addressed by the names
// shown in context — never ids.
export const kanbanToolDefinitions: ToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'create_project',
            description:
                'Create a new Kanban project (board) and open it as the active board. Use this when the user asks to make or start a new project or board.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name for the new project, e.g. "Marketing".' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'open_project',
            description: 'Open an existing Kanban project by name and make it the active board.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name of the project to open.' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_projects',
            description: 'List all Kanban projects by name, and which one (if any) is currently open.',
            parameters: {
                type: 'object',
                properties: {},
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'rename_project',
            description: 'Rename a Kanban project. Defaults to the currently open project when "project" is omitted.',
            parameters: {
                type: 'object',
                properties: {
                    new_name: { type: 'string', description: 'New name for the project.' },
                    project: {
                        type: 'string',
                        description: 'Optional current name of the project to rename; defaults to the open project.',
                    },
                },
                required: ['new_name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_project',
            description:
                'Delete a Kanban project and everything in it. Defaults to the currently open project when "project" is omitted.',
            parameters: {
                type: 'object',
                properties: {
                    project: {
                        type: 'string',
                        description: 'Optional name of the project to delete; defaults to the open project.',
                    },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'plan_board',
            description:
                'Lay out a whole board in one step: a list of columns, each with the cards to put in it. Use this for ANY multi-step build — "create a plan", "set up the board", "build out X" — instead of many separate add_column/add_card calls. It applies to the CURRENTLY OPEN project (it never creates a new project), in order, and skips columns/cards that already exist. Requires a project to be open — if none is, call create_project first.',
            parameters: {
                type: 'object',
                properties: {
                    title: {
                        type: 'string',
                        description: 'Optional short title for the plan, e.g. "Set up Slack Clone".',
                    },
                    columns: {
                        type: 'array',
                        description: 'Ordered columns to ensure on the board, each with the cards to add to it.',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Column name, e.g. "To Do".' },
                                cards: {
                                    type: 'array',
                                    description: 'Cards to add to this column, in order.',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            title: { type: 'string', description: 'Card title.' },
                                            description: {
                                                type: 'string',
                                                description: 'Optional longer description for the card.',
                                            },
                                        },
                                        required: ['title'],
                                    },
                                },
                            },
                            required: ['name'],
                        },
                    },
                },
                required: ['columns'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_column',
            description: 'Add a new (empty) column to the board.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name for the new column, e.g. "Done".' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_column',
            description: 'Add a new (empty) column to the board. (Alias of add_column.)',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name for the new column, e.g. "Done".' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'rename_column',
            description: 'Rename an existing column.',
            parameters: {
                type: 'object',
                properties: {
                    column: { type: 'string', description: 'Current name of the column to rename.' },
                    new_name: { type: 'string', description: 'New name for the column.' },
                },
                required: ['column', 'new_name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_column',
            description: 'Delete a column and every card in it.',
            parameters: {
                type: 'object',
                properties: {
                    column: { type: 'string', description: 'Name of the column to delete.' },
                },
                required: ['column'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_card',
            description:
                'Add a card to a column. By default the card is appended to the end (bottom) of the column; set "position" to "top" to insert it at the top instead.',
            parameters: {
                type: 'object',
                properties: {
                    column: { type: 'string', description: 'Name of the column to add the card to.' },
                    title: { type: 'string', description: 'Card title.' },
                    description: { type: 'string', description: 'Optional longer description for the card.' },
                    position: {
                        type: 'string',
                        enum: ['top', 'bottom'],
                        description: 'Where to place the new card in the column. "bottom" (default) appends to the end; "top" inserts at index 0.',
                    },
                },
                required: ['column', 'title'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_card',
            description:
                'Add a card to a column. (Alias of add_card.) By default the card is appended to the end (bottom) of the column; set "position" to "top" to insert it at the top instead.',
            parameters: {
                type: 'object',
                properties: {
                    column: { type: 'string', description: 'Name of the column to add the card to.' },
                    title: { type: 'string', description: 'Card title.' },
                    description: { type: 'string', description: 'Optional longer description for the card.' },
                    position: {
                        type: 'string',
                        enum: ['top', 'bottom'],
                        description: 'Where to place the new card in the column. "bottom" (default) appends to the end; "top" inserts at index 0.',
                    },
                },
                required: ['column', 'title'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_card',
            description: "Change a card's title and/or description.",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Current title of the card to update.' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate when the same title exists in several columns.',
                    },
                    title: { type: 'string', description: 'New title (omit to leave unchanged).' },
                    description: { type: 'string', description: 'New description (omit to leave unchanged).' },
                },
                required: ['card'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_card',
            description: 'Delete a card.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card to delete.' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate a card title shared across columns.',
                    },
                },
                required: ['card'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'move_card',
            description: 'Move a card to another column, or reorder it within its column.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card to move.' },
                    to_column: { type: 'string', description: 'Name of the destination column.' },
                    from_column: {
                        type: 'string',
                        description: 'Optional source column name, to disambiguate a card title shared across columns.',
                    },
                    to_index: {
                        type: 'number',
                        description: '0-based position in the destination column. Omit to append to the end.',
                    },
                },
                required: ['card', 'to_column'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'move_column',
            description:
                'Reorder a column on the board. Use position "end" to move it to the far right, "start" for the far left, or "before"/"after" with relative_to to place it next to another column. Example: move "Done" to the far right → { column: "Done", position: "end" }.',
            parameters: {
                type: 'object',
                properties: {
                    column: { type: 'string', description: 'Name of the column to move.' },
                    position: {
                        type: 'string',
                        enum: ['start', 'end', 'before', 'after'],
                        description: 'Where to move it: far left (start), far right (end), or before/after another column.',
                    },
                    relative_to: {
                        type: 'string',
                        description: 'Name of the anchor column; required only when position is "before" or "after".',
                    },
                },
                required: ['column', 'position'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_card_status',
            description:
                'Check a card off as done, or reopen it. Marking done also moves the card into the board\'s "Done" column automatically (created if there isn\'t one) — do not also call move_card. Set done to false to reopen a card and clear its checkmark (it stays where it is).',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    done: { type: 'boolean', description: 'true to check it off (and move to Done); false to reopen it.' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate a card title shared across columns.',
                    },
                },
                required: ['card', 'done'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_label',
            description:
                'Create a board label — a dropdown custom field like "Urgency" or "Priority". A label holds a set of colored options; after creating it, add options with add_label_option, then attach it to a card with set_card_label.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name for the label, e.g. "Urgency".' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'rename_label',
            description: 'Rename an existing board label.',
            parameters: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Current name of the label.' },
                    new_name: { type: 'string', description: 'New name for the label.' },
                },
                required: ['label', 'new_name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_label',
            description: 'Delete a board label and remove it from every card that had used it.',
            parameters: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Name of the label to delete.' },
                },
                required: ['label'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_label_option',
            description:
                'Add a selectable option to a label, with an optional color. Example: add "High" to "Urgency" colored red.',
            parameters: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Name of the label to add the option to.' },
                    option: { type: 'string', description: 'Name of the new option, e.g. "High".' },
                    color: {
                        type: 'string',
                        description: `Optional color: a name (${COLOR_NAMES}) or a #rrggbb hex. Omit for an auto-assigned palette color.`,
                    },
                },
                required: ['label', 'option'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'edit_label_option',
            description: 'Rename a label option and/or recolor it.',
            parameters: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Name of the label.' },
                    option: { type: 'string', description: 'Current name of the option to edit.' },
                    new_name: { type: 'string', description: 'New name for the option (omit to leave unchanged).' },
                    color: {
                        type: 'string',
                        description: `New color — a name (${COLOR_NAMES}) or #rrggbb hex (omit to leave unchanged).`,
                    },
                },
                required: ['label', 'option'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_label_option',
            description: 'Delete one option from a label and clear it from any card that had chosen it.',
            parameters: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Name of the label.' },
                    option: { type: 'string', description: 'Name of the option to delete.' },
                },
                required: ['label', 'option'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_card_label',
            description:
                "Set a card's value for a label by choosing one of the label's options (e.g. mark a card's Urgency as High). Replaces any previous choice for that label. The label and option must already exist — create them first with create_label / add_label_option.",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    label: { type: 'string', description: 'Name of the label, e.g. "Urgency".' },
                    option: { type: 'string', description: 'Name of the option to select, e.g. "High".' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate a card title shared across columns.',
                    },
                },
                required: ['card', 'label', 'option'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'clear_card_label',
            description: "Remove a label from a card (clear the card's chosen option for that label).",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    label: { type: 'string', description: 'Name of the label to clear.' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate a card title shared across columns.',
                    },
                },
                required: ['card', 'label'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_subtask',
            description: 'Add a checklist subtask to a card.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card to add the subtask to.' },
                    title: { type: 'string', description: 'Subtask text, e.g. "Draft spec".' },
                    column: {
                        type: 'string',
                        description: 'Optional column name, to disambiguate a card title shared across columns.',
                    },
                },
                required: ['card', 'title'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'rename_subtask',
            description: 'Change the text of a subtask on a card.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    subtask: { type: 'string', description: 'Current text of the subtask (or its 1-based number).' },
                    new_title: { type: 'string', description: 'New text for the subtask.' },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'subtask', 'new_title'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_subtask_status',
            description: 'Check a subtask off as done, or uncheck it.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    subtask: { type: 'string', description: 'Text of the subtask (or its 1-based number).' },
                    done: { type: 'boolean', description: 'true to check it off; false to uncheck it.' },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'subtask', 'done'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_subtask',
            description: 'Remove a subtask from a card.',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    subtask: { type: 'string', description: 'Text of the subtask (or its 1-based number).' },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'subtask'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_comment',
            description:
                "Add a comment (a note) to a card — use this to record a thought, status update, or question on a task.",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card to comment on.' },
                    text: { type: 'string', description: 'The comment text.' },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'text'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'edit_comment',
            description:
                'Edit one of a card\'s comments. Identify the comment by its number (as shown in the board snapshot\'s "Comments (n)" line).',
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    comment: { type: 'string', description: "The comment's number (1-based), or a snippet of its text." },
                    new_text: { type: 'string', description: 'The replacement text for the comment.' },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'comment', 'new_text'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_comment',
            description: "Delete one of a card's comments, identified by its number.",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    comment: { type: 'string', description: "The comment's number (1-based), or a snippet of its text." },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'comment'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remove_attachment',
            description:
                "Remove an image or file attachment from a card. Identify it by its number (as shown in the board snapshot's \"Attachments (n)\" line) or by its filename. (You cannot add attachments — only the user can attach files. This removes one the user already attached.)",
            parameters: {
                type: 'object',
                properties: {
                    card: { type: 'string', description: 'Title of the card.' },
                    attachment: { type: 'string', description: "The attachment's number (1-based) or its filename." },
                    column: { type: 'string', description: 'Optional column name to disambiguate the card.' },
                },
                required: ['card', 'attachment'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_board',
            description:
                'Read the current board back as text to check its columns and cards — useful after making changes to confirm them. Defaults to the open project; pass "project" to read a different one. A board up to 200k chars is returned in full; a larger one comes back compact (every column and card title, per-card detail elided to counts) with a header pointing at the slice arguments — pass "column" (column name) to read ONE column with full detail (descriptions, subtasks, comments, attachments), or "column_id" / "card_id" (from the bracketed ids in the snapshot) to read one column or one card as JSON.',
            parameters: {
                type: 'object',
                properties: {
                    project: { type: 'string', description: 'Optional project name; defaults to the open project.' },
                    column: {
                        type: 'string',
                        description: 'Optional column name to read with full detail (descriptions, subtasks, comments, attachments).',
                    },
                    column_id: {
                        type: 'string',
                        description: 'Optional column id to read as JSON — the board structure with only that column\'s cards in full detail.',
                    },
                    card_id: {
                        type: 'string',
                        description: 'Optional card id to read as JSON — that card only (title, description, column, done, subtasks, comments, attachments).',
                    },
                },
            },
        },
    },
];

// A resolved entity, or a message explaining why a name couldn't be matched. The
// message is fed straight back to the model as the tool result so it can retry.
type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

const norm = (value: string): string => value.trim().toLowerCase();

const boardList = (boards: KanbanBoard[]): string =>
    boards.length ? boards.map((board) => `"${board.name}"`).join(', ') : '(no projects yet)';

// Match a project by name across all boards: exact (case-insensitive) first, then
// substring, with the same ambiguity handling as columns/cards.
function resolveBoard(boards: KanbanBoard[], name: string): Resolved<KanbanBoard> {
    const wanted = norm(name);
    if (!wanted) return { ok: false, error: 'Error: no project name was given.' };

    const exact = boards.filter((board) => norm(board.name) === wanted);
    const matches = exact.length ? exact : boards.filter((board) => norm(board.name).includes(wanted));

    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        return { ok: false, error: `Error: no project named "${name}". Projects: ${boardList(boards)}.` };
    }
    const names = matches.map((board) => `"${board.name}"`).join(', ');
    return { ok: false, error: `Error: "${name}" matches several projects (${names}); be more specific.` };
}

const columnList = (board: KanbanBoard): string =>
    board.columns.length ? board.columns.map((column) => `"${column.name}"`).join(', ') : '(no columns yet)';

// Match a column by name: prefer an exact (case-insensitive) hit, then fall back
// to a substring match so "progress" finds "In Progress".
function resolveColumn(board: KanbanBoard, name: string): Resolved<KanbanColumn> {
    const wanted = norm(name);
    if (!wanted) return { ok: false, error: 'Error: no column name was given.' };

    const exact = board.columns.filter((column) => norm(column.name) === wanted);
    const matches = exact.length ? exact : board.columns.filter((column) => norm(column.name).includes(wanted));

    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        return { ok: false, error: `Error: no column named "${name}". Columns: ${columnList(board)}.` };
    }
    const names = matches.map((column) => `"${column.name}"`).join(', ');
    return { ok: false, error: `Error: "${name}" matches several columns (${names}); be more specific.` };
}

// Match a card by title, optionally scoped to one column. Same exact-then-
// substring strategy as columns.
function resolveCard(
    board: KanbanBoard,
    title: string,
    columnName?: string,
): Resolved<{ column: KanbanColumn; card: KanbanCard }> {
    const wanted = norm(title);
    if (!wanted) return { ok: false, error: 'Error: no card title was given.' };

    let columns = board.columns;
    if (columnName) {
        const scoped = resolveColumn(board, columnName);
        if (!scoped.ok) return scoped;
        columns = [scoped.value];
    }

    const collect = (predicate: (card: KanbanCard) => boolean) => {
        const hits: Array<{ column: KanbanColumn; card: KanbanCard }> = [];
        for (const column of columns) {
            for (const card of column.cards) {
                if (predicate(card)) hits.push({ column, card });
            }
        }
        return hits;
    };

    const exact = collect((card) => norm(card.title) === wanted);
    const matches = exact.length ? exact : collect((card) => norm(card.title).includes(wanted));

    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        // Fallback: a bare number targets a card by its 1-based position (the number
        // shown in the board snapshot) within the scoped column(s). Only used when no
        // title matches, so a card literally titled "2" still wins by name.
        if (/^\d+$/.test(wanted)) {
            const ordered = columns.flatMap((column) => column.cards.map((card) => ({ column, card })));
            const at = Number(wanted) - 1;
            if (at >= 0 && at < ordered.length) return { ok: true, value: ordered[at] };
        }
        const where = columnName ? ` in "${columnName}"` : '';
        return { ok: false, error: `Error: no card matching "${title}"${where}.` };
    }
    const where = matches.map((hit) => `"${hit.card.title}" in "${hit.column.name}"`).join(', ');
    return { ok: false, error: `Error: "${title}" matches several cards (${where}); pass "column" to disambiguate.` };
}

const labelList = (board: KanbanBoard): string => {
    const labels = board.labels ?? [];
    return labels.length ? labels.map((label) => `"${label.name}"`).join(', ') : '(no labels yet)';
};

// Match a board label by name: exact (case-insensitive) first, then substring,
// with the same ambiguity handling as columns/cards.
function resolveLabel(board: KanbanBoard, name: string): Resolved<KanbanLabel> {
    const wanted = norm(name);
    if (!wanted) return { ok: false, error: 'Error: no label name was given.' };

    const labels = board.labels ?? [];
    const exact = labels.filter((label) => norm(label.name) === wanted);
    const matches = exact.length ? exact : labels.filter((label) => norm(label.name).includes(wanted));

    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        return { ok: false, error: `Error: no label named "${name}". Labels: ${labelList(board)}.` };
    }
    const names = matches.map((label) => `"${label.name}"`).join(', ');
    return { ok: false, error: `Error: "${name}" matches several labels (${names}); be more specific.` };
}

// Match one option within a label by name (exact then substring).
function resolveLabelOption(label: KanbanLabel, name: string): Resolved<KanbanLabelOption> {
    const wanted = norm(name);
    if (!wanted) return { ok: false, error: 'Error: no option name was given.' };

    const exact = label.options.filter((option) => norm(option.name) === wanted);
    const matches = exact.length ? exact : label.options.filter((option) => norm(option.name).includes(wanted));

    const optionList = label.options.length ? label.options.map((option) => `"${option.name}"`).join(', ') : '(no options yet)';
    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        return { ok: false, error: `Error: label "${label.name}" has no option "${name}". Options: ${optionList}.` };
    }
    const names = matches.map((option) => `"${option.name}"`).join(', ');
    return { ok: false, error: `Error: "${name}" matches several options of "${label.name}" (${names}); be more specific.` };
}

// Match a subtask on a card by its text (exact then substring), with a numeric
// fallback to a 1-based position — mirroring how resolveCard handles cards.
function resolveSubtask(card: KanbanCard, name: string): Resolved<KanbanSubtask> {
    const wanted = norm(name);
    if (!wanted) return { ok: false, error: 'Error: no subtask was given.' };

    const subtasks = card.subtasks ?? [];
    const exact = subtasks.filter((subtask) => norm(subtask.title) === wanted);
    const matches = exact.length ? exact : subtasks.filter((subtask) => norm(subtask.title).includes(wanted));

    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        if (/^\d+$/.test(wanted)) {
            const at = Number(wanted) - 1;
            if (at >= 0 && at < subtasks.length) return { ok: true, value: subtasks[at] };
        }
        const list = subtasks.length ? subtasks.map((subtask) => `"${subtask.title}"`).join(', ') : '(no subtasks yet)';
        return { ok: false, error: `Error: no subtask matching "${name}" on "${card.title}". Subtasks: ${list}.` };
    }
    const names = matches.map((subtask) => `"${subtask.title}"`).join(', ');
    return { ok: false, error: `Error: "${name}" matches several subtasks (${names}); be more specific.` };
}

// Match a comment on a card. Comments have no short title, so the primary handle
// is the 1-based number shown in the board snapshot; a text substring is a fallback.
function resolveComment(card: KanbanCard, ref: string): Resolved<KanbanComment> {
    const wanted = norm(ref);
    if (!wanted) return { ok: false, error: 'Error: no comment was given (refer to it by its number).' };

    const comments = card.comments ?? [];
    if (comments.length === 0) return { ok: false, error: `Error: "${card.title}" has no comments.` };

    if (/^\d+$/.test(wanted)) {
        const at = Number(wanted) - 1;
        if (at >= 0 && at < comments.length) return { ok: true, value: comments[at] };
        return { ok: false, error: `Error: "${card.title}" has ${comments.length} comment(s); ${ref} is out of range.` };
    }

    const matches = comments.filter((comment) => norm(comment.text).includes(wanted));
    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        return { ok: false, error: `Error: no comment matching "${ref}" on "${card.title}". Refer to a comment by its number.` };
    }
    return { ok: false, error: `Error: "${ref}" matches several comments on "${card.title}"; refer to one by its number.` };
}

// Match an attachment on a card. The primary handle is the 1-based number shown in
// the board snapshot's "Attachments (n)" line; a filename substring is a fallback.
// Attachments are user-attached images/files — the agent can remove them but not
// create them (it has no file access).
function resolveAttachment(card: KanbanCard, ref: string): Resolved<Attachment> {
    const wanted = norm(ref);
    if (!wanted) return { ok: false, error: 'Error: no attachment was given (refer to it by its number or filename).' };

    const attachments = card.attachments ?? [];
    if (attachments.length === 0) return { ok: false, error: `Error: "${card.title}" has no attachments.` };

    if (/^\d+$/.test(wanted)) {
        const at = Number(wanted) - 1;
        if (at >= 0 && at < attachments.length) return { ok: true, value: attachments[at] };
        return { ok: false, error: `Error: "${card.title}" has ${attachments.length} attachment(s); ${ref} is out of range.` };
    }

    const exact = attachments.filter((att) => norm(att.name) === wanted);
    const matches = exact.length ? exact : attachments.filter((att) => norm(att.name).includes(wanted));
    if (matches.length === 1) return { ok: true, value: matches[0] };
    if (matches.length === 0) {
        const list = attachments.map((att, i) => `${i + 1}. ${att.name}`).join(', ');
        return { ok: false, error: `Error: no attachment matching "${ref}" on "${card.title}". Attachments: ${list}.` };
    }
    const names = matches.map((att) => `"${att.name}"`).join(', ');
    return { ok: false, error: `Error: "${ref}" matches several attachments on "${card.title}" (${names}); refer to one by its number.` };
}

// Ollama hands us arguments already parsed into an object, but be defensive about
// a JSON string (older builds / other backends) too.
function readArgs(call: ToolCall): Record<string, unknown> {
    const raw: unknown = call.function?.arguments;
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return {};
        }
    }
    return {};
}

const str = (args: Record<string, unknown>, key: string): string => {
    const value = args[key];
    if (typeof value === 'string') return value.trim();
    return value === undefined || value === null ? '' : String(value).trim();
};

// Like str(), but returns undefined for empty so callers can leave fields
// unchanged rather than blanking them.
const optStr = (args: Record<string, unknown>, key: string): string | undefined => {
    const value = str(args, key);
    return value ? value : undefined;
};

const num = (args: Record<string, unknown>, key: string): number | undefined => {
    const value = args[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return undefined;
};

// Like num()/str(), but for booleans — accepts a real boolean or the strings
// "true"/"false" (some backends stringify tool arguments).
const bool = (args: Record<string, unknown>, key: string): boolean | undefined => {
    const value = args[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lowered = value.trim().toLowerCase();
        if (lowered === 'true') return true;
        if (lowered === 'false') return false;
    }
    return undefined;
};

// One atomic operation in a plan: a human-readable label plus the synthesized
// tool call that carries it out (run through execute() like any other call).
export interface PlannedStep {
    label: string;
    call: ToolCall;
}

// The result of planning a board layout: either the ordered steps to apply, or an
// error to feed back to the model (e.g. no project open).
export type PlanResult =
    | { ok: true; boardName: string; title?: string; steps: PlannedStep[] }
    | { ok: false; error: string };

export interface KanbanToolExecutor {
    // Run one tool call; returns a short result string to feed back to the model.
    execute: (call: ToolCall) => string;
    // Resolve a plan_board call into an ordered, idempotent list of atomic steps
    // WITHOUT applying them — the engine applies them one at a time (so it can show
    // a live checklist). Reads the working snapshot, so it sees columns created
    // earlier this turn and skips duplicates. Never creates a project.
    planBoard: (call: ToolCall) => PlanResult;
    // Ids of any projects created by create_project this turn, in call order. The
    // chat engine reads this after the turn to decide where to place the chat.
    createdBoardIds: string[];
}

// Build an executor for one chat turn. It is store-level: it tracks a "current
// board" (starting at whatever was active when the turn began) that create_project
// and open_project move, and clones every board's data up front (boards are plain
// JSON) so it can mirror each edit locally for name resolution without touching
// React state. All writes go through the real store, whose functional setState
// always applies to the latest state.
export function createKanbanToolExecutor(kanban: KanbanStore, initialBoardId: string | null): KanbanToolExecutor {
    const boards: KanbanBoard[] = JSON.parse(JSON.stringify(kanban.boards)) as KanbanBoard[];
    let currentBoardId: string | null = initialBoardId;
    const createdBoardIds: string[] = [];

    const currentBoard = (): KanbanBoard | undefined =>
        currentBoardId ? boards.find((board) => board.id === currentBoardId) : undefined;

    // Column/card tools need a project open. Resolve the current board, or return an
    // error that tells the model how to get one.
    const requireBoard = (): Resolved<KanbanBoard> => {
        const board = currentBoard();
        if (!board) {
            return { ok: false, error: 'Error: no project is open. Call create_project or open_project first.' };
        }
        return { ok: true, value: board };
    };

    // Resolve an optional project-name argument, defaulting to the open project.
    const resolveBoardArg = (args: Record<string, unknown>, key: string): Resolved<KanbanBoard> => {
        const named = optStr(args, key);
        if (named) return resolveBoard(boards, named);
        const board = currentBoard();
        if (!board) return { ok: false, error: `Error: no project is open; pass "${key}" to name one.` };
        return { ok: true, value: board };
    };

    const execute = (call: ToolCall): string => {
        const name = call.function?.name ?? '';
        const args = readArgs(call);

        switch (name) {
            case 'create_project': {
                const projectName = str(args, 'name');
                if (!projectName) return 'Error: create_project needs a "name".';
                const created = kanban.createBoard(projectName);
                // createBoard prepends the board, makes it active, and seeds To Do +
                // Done. Mirror the real board (with its column ids) so same-turn
                // add_card/add_column calls resolve against the right ids.
                boards.unshift(JSON.parse(JSON.stringify(created)) as KanbanBoard);
                currentBoardId = created.id;
                createdBoardIds.push(created.id);
                const seeded = created.columns.map((column) => `"${column.name}"`).join(' and ');
                return `Created project "${projectName}"${seeded ? ` with ${seeded} columns` : ''} and opened it.`;
            }

            case 'open_project': {
                const found = resolveBoard(boards, str(args, 'name'));
                if (!found.ok) return found.error;
                kanban.setActiveBoardId(found.value.id);
                currentBoardId = found.value.id;
                return `Opened project "${found.value.name}".`;
            }

            case 'list_projects': {
                if (boards.length === 0) return 'There are no projects yet. Use create_project to make one.';
                const open = currentBoard();
                const where = open ? ` Currently open: "${open.name}".` : ' No project is open.';
                return `Projects: ${boardList(boards)}.${where}`;
            }

            case 'rename_project': {
                const newName = str(args, 'new_name');
                if (!newName) return 'Error: rename_project needs a "new_name".';
                const found = resolveBoardArg(args, 'project');
                if (!found.ok) return found.error;
                const previous = found.value.name;
                kanban.renameBoard(found.value.id, newName);
                found.value.name = newName;
                return `Renamed project "${previous}" to "${newName}".`;
            }

            case 'delete_project': {
                const found = resolveBoardArg(args, 'project');
                if (!found.ok) return found.error;
                const { id, name: deletedName } = found.value;
                kanban.deleteBoard(id);
                const index = boards.findIndex((board) => board.id === id);
                if (index >= 0) boards.splice(index, 1);
                // deleteBoard clears the active board when it was active; match that.
                if (currentBoardId === id) currentBoardId = null;
                return `Deleted project "${deletedName}".`;
            }

            case 'add_column':
            case 'create_column': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const columnName = str(args, 'name');
                if (!columnName) return 'Error: add_column needs a "name".';
                const id = kanban.addColumn(board.id, columnName);
                board.columns.push({ id, name: columnName, cards: [] });
                return `Added column "${columnName}".`;
            }

            case 'rename_column': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveColumn(board, str(args, 'column'));
                if (!found.ok) return found.error;
                const newName = str(args, 'new_name');
                if (!newName) return 'Error: rename_column needs a "new_name".';
                const previous = found.value.name;
                kanban.renameColumn(board.id, found.value.id, newName);
                found.value.name = newName;
                return `Renamed column "${previous}" to "${newName}".`;
            }

            case 'delete_column': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveColumn(board, str(args, 'column'));
                if (!found.ok) return found.error;
                kanban.deleteColumn(board.id, found.value.id);
                board.columns = board.columns.filter((column) => column.id !== found.value.id);
                return `Deleted column "${found.value.name}".`;
            }

            case 'add_card':
            case 'create_card': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveColumn(board, str(args, 'column'));
                if (!found.ok) return found.error;
                const title = str(args, 'title');
                if (!title) return 'Error: add_card needs a "title".';
                const description = optStr(args, 'description');
                const position = optStr(args, 'position');
                // "top" inserts at index 0; anything else (including omitted)
                // appends to the end, preserving the long-standing default.
                const atTop = position === 'top';
                const id = kanban.addCard(board.id, found.value.id, { title, description }, atTop ? 0 : undefined);
                if (atTop) {
                    found.value.cards.unshift({ id, title, description, createdAt: 0, updatedAt: 0 });
                } else {
                    found.value.cards.push({ id, title, description, createdAt: 0, updatedAt: 0 });
                }
                return `Added task "${title}" to "${found.value.name}"${atTop ? ' at the top' : ''}.`;
            }

            case 'update_card': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const title = optStr(args, 'title');
                const description = optStr(args, 'description');
                if (title === undefined && description === undefined) {
                    return 'Error: update_card needs a new "title" and/or "description".';
                }
                const patch = {
                    ...(title !== undefined ? { title } : {}),
                    ...(description !== undefined ? { description } : {}),
                };
                const previous = found.value.card.title;
                kanban.updateCard(board.id, found.value.column.id, found.value.card.id, patch);
                if (title !== undefined) found.value.card.title = title;
                if (description !== undefined) found.value.card.description = description;
                return `Updated task "${previous}".`;
            }

            case 'delete_card': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                kanban.deleteCard(board.id, found.value.column.id, found.value.card.id);
                found.value.column.cards = found.value.column.cards.filter(
                    (card) => card.id !== found.value.card.id,
                );
                return `Deleted task "${found.value.card.title}" from "${found.value.column.name}".`;
            }

            case 'move_card': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'from_column'));
                if (!found.ok) return found.error;
                const target = resolveColumn(board, str(args, 'to_column'));
                if (!target.ok) return target.error;

                const toIndex = num(args, 'to_index') ?? target.value.cards.length;
                kanban.moveCard(board.id, found.value.column.id, target.value.id, found.value.card.id, toIndex);

                // Mirror the move on the snapshot. Remove from the source first;
                // when the source and target are the same column object, this also
                // shrinks target.value.cards, so the clamp matches the store's
                // (filter-then-insert) reorder semantics.
                found.value.column.cards = found.value.column.cards.filter(
                    (card) => card.id !== found.value.card.id,
                );
                const clamped = Math.max(0, Math.min(toIndex, target.value.cards.length));
                target.value.cards.splice(clamped, 0, found.value.card);
                return `Moved task "${found.value.card.title}" to "${target.value.name}".`;
            }

            case 'move_column': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveColumn(board, str(args, 'column'));
                if (!found.ok) return found.error;
                const moving = found.value;
                const position = norm(str(args, 'position'));
                const ids = board.columns.filter((column) => column.id !== moving.id).map((column) => column.id);

                let orderedIds: string[];
                if (position === 'start') {
                    orderedIds = [moving.id, ...ids];
                } else if (position === 'end') {
                    orderedIds = [...ids, moving.id];
                } else if (position === 'before' || position === 'after') {
                    const anchorName = optStr(args, 'relative_to');
                    if (!anchorName) {
                        return `Error: move_column with position "${position}" needs "relative_to" (a column name).`;
                    }
                    const anchor = resolveColumn(board, anchorName);
                    if (!anchor.ok) return anchor.error;
                    if (anchor.value.id === moving.id) return `Column "${moving.name}" is already there.`;
                    const at = ids.indexOf(anchor.value.id);
                    ids.splice(position === 'before' ? at : at + 1, 0, moving.id);
                    orderedIds = ids;
                } else {
                    return 'Error: move_column needs "position" to be one of: start, end, before, after.';
                }

                kanban.reorderColumns(board.id, orderedIds);
                // Reorder the snapshot to match so later calls this turn resolve correctly.
                board.columns = orderedIds
                    .map((id) => board.columns.find((column) => column.id === id))
                    .filter((column): column is KanbanColumn => column !== undefined);
                const where =
                    position === 'start'
                        ? 'to the far left'
                        : position === 'end'
                          ? 'to the far right'
                          : `${position} "${optStr(args, 'relative_to')}"`;
                return `Moved column "${moving.name}" ${where}.`;
            }

            case 'set_card_status': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const done = bool(args, 'done');
                if (done === undefined) return 'Error: set_card_status needs "done" to be true or false.';
                kanban.setCardComplete(board.id, found.value.column.id, found.value.card.id, done);

                // Mirror the store on the snapshot. Completing also sweeps the card into
                // a "Done" column (created if absent), matching setCardComplete.
                found.value.card.completed = done;
                if (!done) return `Reopened "${found.value.card.title}".`;
                found.value.column.cards = found.value.column.cards.filter((card) => card.id !== found.value.card.id);
                let doneColumn = board.columns.find((column) => norm(column.name) === 'done');
                if (!doneColumn) {
                    doneColumn = { id: `snapshot-done-${found.value.card.id}`, name: 'Done', cards: [] };
                    board.columns.push(doneColumn);
                }
                doneColumn.cards.push(found.value.card);
                return `Marked "${found.value.card.title}" done and moved it to Done.`;
            }

            case 'create_label': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const labelName = str(args, 'name');
                if (!labelName) return 'Error: create_label needs a "name".';
                const id = kanban.addLabel(board.id, labelName);
                (board.labels ??= []).push({ id, name: labelName, options: [] });
                return `Created label "${labelName}". Add options to it with add_label_option.`;
            }

            case 'rename_label': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveLabel(board, str(args, 'label'));
                if (!found.ok) return found.error;
                const newName = str(args, 'new_name');
                if (!newName) return 'Error: rename_label needs a "new_name".';
                const previous = found.value.name;
                kanban.renameLabel(board.id, found.value.id, newName);
                found.value.name = newName;
                return `Renamed label "${previous}" to "${newName}".`;
            }

            case 'delete_label': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveLabel(board, str(args, 'label'));
                if (!found.ok) return found.error;
                kanban.deleteLabel(board.id, found.value.id);
                board.labels = (board.labels ?? []).filter((label) => label.id !== found.value.id);
                // Mirror the card-selection cleanup the store does.
                for (const column of board.columns) {
                    for (const card of column.cards) {
                        if (card.labels) card.labels = card.labels.filter((sel) => sel.labelId !== found.value.id);
                    }
                }
                return `Deleted label "${found.value.name}".`;
            }

            case 'add_label_option': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveLabel(board, str(args, 'label'));
                if (!found.ok) return found.error;
                const optionName = str(args, 'option');
                if (!optionName) return 'Error: add_label_option needs an "option".';
                const rawColor = optStr(args, 'color');
                let color: string;
                if (rawColor !== undefined) {
                    const resolved = resolveColorInput(rawColor);
                    if (!resolved) return `Error: unrecognized color "${rawColor}". Use a name (${COLOR_NAMES}) or a #rrggbb hex.`;
                    color = resolved;
                } else {
                    color = defaultOptionColor(found.value.options.length);
                }
                const id = kanban.addLabelOption(board.id, found.value.id, optionName, color);
                found.value.options.push({ id, name: optionName, color });
                return `Added option "${optionName}" to label "${found.value.name}".`;
            }

            case 'edit_label_option': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveLabel(board, str(args, 'label'));
                if (!found.ok) return found.error;
                const option = resolveLabelOption(found.value, str(args, 'option'));
                if (!option.ok) return option.error;
                const newName = optStr(args, 'new_name');
                const rawColor = optStr(args, 'color');
                let color: string | undefined;
                if (rawColor !== undefined) {
                    color = resolveColorInput(rawColor);
                    if (!color) return `Error: unrecognized color "${rawColor}". Use a name (${COLOR_NAMES}) or a #rrggbb hex.`;
                }
                if (newName === undefined && color === undefined) {
                    return 'Error: edit_label_option needs a "new_name" and/or "color".';
                }
                const patch = {
                    ...(newName !== undefined ? { name: newName } : {}),
                    ...(color !== undefined ? { color } : {}),
                };
                const previous = option.value.name;
                kanban.updateLabelOption(board.id, found.value.id, option.value.id, patch);
                if (newName !== undefined) option.value.name = newName;
                if (color !== undefined) option.value.color = color;
                return `Updated option "${previous}" on label "${found.value.name}".`;
            }

            case 'delete_label_option': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveLabel(board, str(args, 'label'));
                if (!found.ok) return found.error;
                const option = resolveLabelOption(found.value, str(args, 'option'));
                if (!option.ok) return option.error;
                kanban.deleteLabelOption(board.id, found.value.id, option.value.id);
                found.value.options = found.value.options.filter((entry) => entry.id !== option.value.id);
                for (const column of board.columns) {
                    for (const card of column.cards) {
                        if (card.labels) {
                            card.labels = card.labels.filter(
                                (sel) => !(sel.labelId === found.value.id && sel.optionId === option.value.id),
                            );
                        }
                    }
                }
                return `Deleted option "${option.value.name}" from label "${found.value.name}".`;
            }

            case 'set_card_label': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const card = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!card.ok) return card.error;
                const label = resolveLabel(board, str(args, 'label'));
                if (!label.ok) return label.error;
                const option = resolveLabelOption(label.value, str(args, 'option'));
                if (!option.ok) return option.error;
                kanban.setCardLabel(board.id, card.value.column.id, card.value.card.id, label.value.id, option.value.id);
                const target = card.value.card;
                target.labels = [
                    ...(target.labels ?? []).filter((sel) => sel.labelId !== label.value.id),
                    { labelId: label.value.id, optionId: option.value.id },
                ];
                return `Set ${label.value.name} = ${option.value.name} on "${target.title}".`;
            }

            case 'clear_card_label': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const card = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!card.ok) return card.error;
                const label = resolveLabel(board, str(args, 'label'));
                if (!label.ok) return label.error;
                const target = card.value.card;
                const had = (target.labels ?? []).some((sel) => sel.labelId === label.value.id);
                kanban.clearCardLabel(board.id, card.value.column.id, target.id, label.value.id);
                if (target.labels) target.labels = target.labels.filter((sel) => sel.labelId !== label.value.id);
                return had
                    ? `Cleared ${label.value.name} from "${target.title}".`
                    : `"${target.title}" had no ${label.value.name} set.`;
            }

            case 'add_subtask': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const title = str(args, 'title');
                if (!title) return 'Error: add_subtask needs a "title".';
                const id = kanban.addSubtask(board.id, found.value.column.id, found.value.card.id, title);
                (found.value.card.subtasks ??= []).push({ id, title, completed: false });
                return `Added subtask "${title}" to "${found.value.card.title}".`;
            }

            case 'rename_subtask': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const subtask = resolveSubtask(found.value.card, str(args, 'subtask'));
                if (!subtask.ok) return subtask.error;
                const newTitle = str(args, 'new_title');
                if (!newTitle) return 'Error: rename_subtask needs a "new_title".';
                const previous = subtask.value.title;
                kanban.updateSubtask(board.id, found.value.column.id, found.value.card.id, subtask.value.id, {
                    title: newTitle,
                });
                subtask.value.title = newTitle;
                return `Renamed subtask "${previous}" to "${newTitle}".`;
            }

            case 'set_subtask_status': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const subtask = resolveSubtask(found.value.card, str(args, 'subtask'));
                if (!subtask.ok) return subtask.error;
                const done = bool(args, 'done');
                if (done === undefined) return 'Error: set_subtask_status needs "done" to be true or false.';
                kanban.updateSubtask(board.id, found.value.column.id, found.value.card.id, subtask.value.id, {
                    completed: done,
                });
                subtask.value.completed = done;
                return `${done ? 'Checked off' : 'Unchecked'} subtask "${subtask.value.title}".`;
            }

            case 'delete_subtask': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const subtask = resolveSubtask(found.value.card, str(args, 'subtask'));
                if (!subtask.ok) return subtask.error;
                kanban.deleteSubtask(board.id, found.value.column.id, found.value.card.id, subtask.value.id);
                if (found.value.card.subtasks) {
                    found.value.card.subtasks = found.value.card.subtasks.filter((entry) => entry.id !== subtask.value.id);
                }
                return `Deleted subtask "${subtask.value.title}".`;
            }

            case 'add_comment': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const text = str(args, 'text');
                if (!text) return 'Error: add_comment needs "text".';
                const id = kanban.addComment(board.id, found.value.column.id, found.value.card.id, text, 'agent');
                (found.value.card.comments ??= []).push({ id, text, author: 'agent', createdAt: 0, updatedAt: 0 });
                return `Added a comment to "${found.value.card.title}".`;
            }

            case 'edit_comment': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const comment = resolveComment(found.value.card, str(args, 'comment'));
                if (!comment.ok) return comment.error;
                const newText = str(args, 'new_text');
                if (!newText) return 'Error: edit_comment needs "new_text".';
                kanban.updateComment(board.id, found.value.column.id, found.value.card.id, comment.value.id, newText);
                comment.value.text = newText;
                return `Edited a comment on "${found.value.card.title}".`;
            }

            case 'delete_comment': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const comment = resolveComment(found.value.card, str(args, 'comment'));
                if (!comment.ok) return comment.error;
                kanban.deleteComment(board.id, found.value.column.id, found.value.card.id, comment.value.id);
                if (found.value.card.comments) {
                    found.value.card.comments = found.value.card.comments.filter((entry) => entry.id !== comment.value.id);
                }
                return `Deleted a comment from "${found.value.card.title}".`;
            }

            case 'remove_attachment': {
                const active = requireBoard();
                if (!active.ok) return active.error;
                const board = active.value;
                const found = resolveCard(board, str(args, 'card'), optStr(args, 'column'));
                if (!found.ok) return found.error;
                const attachment = resolveAttachment(found.value.card, str(args, 'attachment'));
                if (!attachment.ok) return attachment.error;
                kanban.removeAttachment(board.id, found.value.column.id, found.value.card.id, attachment.value.id);
                if (found.value.card.attachments) {
                    found.value.card.attachments = found.value.card.attachments.filter(
                        (entry) => entry.id !== attachment.value.id,
                    );
                }
                return `Removed attachment "${attachment.value.name}" from "${found.value.card.title}".`;
            }

            case 'get_board': {
                const found = resolveBoardArg(args, 'project');
                if (!found.ok) return found.error;
                // "column" drill-in: read ONE column with full detail (descriptions,
                // subtasks, comments, attachments) — the escape hatch for a board too
                // large for the per-result cap, which the compact form points at.
                const columnName = optStr(args, 'column');
                if (columnName) {
                    const column = resolveColumn(found.value, columnName);
                    if (!column.ok) return column.error;
                    return serializeColumnDetail(found.value, column.value);
                }
                // A board that fits the per-result cap (lib/context.ts
                // GET_BOARD_RESULT_CAP, 200k) is returned in full — a board is the
                // orchestrator's primary planning input, so anything under 200k must
                // come back WHOLE rather than being raw-cut mid-column. A larger one
                // comes back compact — every column and card title survives, per-card
                // detail is elided to counts, and the header tells the model to drill
                // in with "column" — instead of being raw-cut mid-column by
                // capToolResult.
                const full = serializeBoard(found.value);
                return full.length <= GET_BOARD_RESULT_CAP ? full : serializeBoardCompact(found.value);
            }

            default:
                return `Error: unknown tool "${name}".`;
        }
    };

    // Turn a plan_board call into ordered atomic steps without applying them. Reads
    // the working snapshot for idempotency: a column already on the board (or earlier
    // in this plan) is reused rather than recreated, and a card whose title already
    // sits in its column is skipped. Cards are emitted after their column so the
    // engine, applying steps in order, never adds a card before its column exists.
    const planBoard = (call: ToolCall): PlanResult => {
        const board = currentBoard();
        if (!board) {
            return { ok: false, error: 'Error: no project is open. Call create_project or open_project first.' };
        }

        const args = readArgs(call);
        const columnsArg = args.columns;
        if (!Array.isArray(columnsArg) || columnsArg.length === 0) {
            return { ok: false, error: 'Error: plan_board needs a non-empty "columns" array.' };
        }

        // Columns and cards that exist (or will after this plan). Each card carries
        // its current description, so a plan that supplies a new or changed
        // description for an existing card upgrades it (an update_card step) instead
        // of being skipped — this is how "add descriptions to the existing cards" works.
        const haveColumn = new Set(board.columns.map((column) => norm(column.name)));
        const cardsByColumn = new Map<string, Map<string, { description?: string }>>(
            board.columns.map((column) => [
                norm(column.name),
                new Map(column.cards.map((card) => [norm(card.title), { description: card.description }])),
            ]),
        );

        const steps: PlannedStep[] = [];
        for (const rawColumn of columnsArg) {
            if (!rawColumn || typeof rawColumn !== 'object') continue;
            const columnObj = rawColumn as Record<string, unknown>;
            const columnName = str(columnObj, 'name');
            if (!columnName) continue;
            const columnKey = norm(columnName);

            if (!haveColumn.has(columnKey)) {
                haveColumn.add(columnKey);
                cardsByColumn.set(columnKey, new Map());
                steps.push({
                    label: `Add column “${columnName}”`,
                    call: { function: { name: 'add_column', arguments: { name: columnName } } },
                });
            }

            const cardsArg = columnObj.cards;
            if (!Array.isArray(cardsArg)) continue;
            const seen = cardsByColumn.get(columnKey) ?? new Map<string, { description?: string }>();
            for (const rawCard of cardsArg) {
                if (!rawCard || typeof rawCard !== 'object') continue;
                const cardObj = rawCard as Record<string, unknown>;
                const title = str(cardObj, 'title');
                if (!title) continue;
                const titleKey = norm(title);
                const description = optStr(cardObj, 'description');
                const existing = seen.get(titleKey);

                if (!existing) {
                    seen.set(titleKey, { description });
                    steps.push({
                        label: `Add card “${title}” → ${columnName}`,
                        call: {
                            function: {
                                name: 'add_card',
                                arguments: { column: columnName, title, ...(description ? { description } : {}) },
                            },
                        },
                    });
                } else if (description !== undefined && norm(description) !== norm(existing.description ?? '')) {
                    seen.set(titleKey, { description });
                    steps.push({
                        label: `Update card “${title}” → ${columnName}`,
                        call: {
                            function: {
                                name: 'update_card',
                                arguments: { card: title, column: columnName, description },
                            },
                        },
                    });
                }
                // Existing card with no new description → nothing to do.
            }
            cardsByColumn.set(columnKey, seen);
        }

        // An empty plan means the board already matches the request — that's success
        // (the engine shows "already up to date"), not an error.
        return { ok: true, boardName: board.name, title: optStr(args, 'title'), steps };
    };

    return { execute, planBoard, createdBoardIds };
}

/** Read-only Kanban tools always advertised in Code/Chat hybrid mode. */
export const HYBRID_READONLY_KANBAN_TOOLS = new Set(['list_projects', 'get_board', 'open_project']);

/** Project-level tools excluded from hybrid mode even when a board is @-attached. */
export const HYBRID_PROJECT_TOOLS = new Set(['create_project', 'open_project', 'rename_project', 'delete_project']);

/** Hybrid: full board CRUD only when a board is @-attached; else read-only trio. Kanban section uses fullBoardMode. */
export function filterKanbanTools(
    defs: ToolDefinition[],
    opts: { boardAttached: boolean; fullBoardMode?: boolean },
): ToolDefinition[] {
    if (opts.fullBoardMode) return defs;
    if (opts.boardAttached) {
        return defs.filter((def) => !HYBRID_PROJECT_TOOLS.has(def.function.name));
    }
    return defs.filter((def) => HYBRID_READONLY_KANBAN_TOOLS.has(def.function.name));
}
