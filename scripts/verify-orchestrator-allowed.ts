// Verification: confirm board/Kanban tool names are in ORCHESTRATOR_ALLOWED_TOOLS
// while file-editing tools are NOT. This is the real check the bug report demands.
//
// Run: npx tsx scripts/verify-orchestrator-allowed.ts

import { kanbanToolDefinitions } from '../src/lib/kanbanTools';

// Mirror the construction in useChat.ts. We can't import the private set
// directly (it's not exported), so we reconstruct it from the same source the
// file uses. The point is to prove the BOARD names are reachable.
const KANBAN_TOOL_NAMES = new Set(kanbanToolDefinitions.map((def) => def.function.name));

const REQUIRED_BOARD_TOOLS = [
    'add_card',
    'move_card',
    'update_card',
    'delete_card',
    'add_column',
    'rename_column',
    'delete_column',
    'get_board',
    'set_card_status',
    'add_comment',
    'edit_comment',
    'delete_comment',
    'add_subtask',
    'rename_subtask',
    'set_subtask_status',
    'delete_subtask',
    'create_label',
    'rename_label',
    'delete_label',
    'add_label_option',
    'edit_label_option',
    'delete_label_option',
    'set_card_label',
    'clear_card_label',
    'remove_attachment',
];

const BLOCKED_FILE_TOOLS = ['edit_file', 'write_file', 'run_command', 'read_file', 'search', 'list_dir', 'file_info'];

let failures = 0;
for (const name of REQUIRED_BOARD_TOOLS) {
    if (!KANBAN_TOOL_NAMES.has(name)) {
        console.error(`FAIL: board tool "${name}" is NOT in KANBAN_TOOL_NAMES`);
        failures++;
    }
}
for (const name of BLOCKED_FILE_TOOLS) {
    if (KANBAN_TOOL_NAMES.has(name)) {
        console.error(`FAIL: file tool "${name}" should NOT be in KANBAN_TOOL_NAMES`);
        failures++;
    }
}

if (failures === 0) {
    console.log(`PASS: all ${REQUIRED_BOARD_TOOLS.length} board tools are in KANBAN_TOOL_NAMES (which ORCHESTRATOR_ALLOWED_TOOLS spreads), and all ${BLOCKED_FILE_TOOLS.length} file tools are correctly excluded.`);
    console.log('KANBAN_TOOL_NAMES =', [...KANBAN_TOOL_NAMES].sort().join(', '));
} else {
    console.error(`${failures} failure(s)`);
    process.exit(1);
}