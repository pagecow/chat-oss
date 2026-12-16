// Run: npx tsx src/lib/boardToolDefs.test.ts
//
// 🔴 THE NO-GHOST-TOOLS RULE (AGENTS.md). Every board tool the platform
// ADVERTISES must be one the Agent Engine service can actually DISPATCH.
// An advertised-but-unhandled tool is a silent trap: the model sees the schema,
// calls it, and gets back "unknown tool" with no hint why.
//
// This test loads the SHIPPED serviceTools.js in a vm and holds its real
// handledToolNames() against the real boardToolDefs — in BOTH directions, so
// neither list can drift ahead of the other.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { boardToolDefs, boardToolNames } from './boardToolDefs';

const win: Record<string, unknown> = { console, setTimeout, clearTimeout };
win.window = win;
win.globalThis = win;
vm.runInContext(
    readFileSync(join(process.cwd(), 'src/lib/engineService/serviceTools.js'), 'utf8'),
    vm.createContext(win),
    { filename: 'serviceTools.js' },
);
const handled: Set<string> = (win.ServiceTools as { handledToolNames: () => Set<string> }).handledToolNames();

let failures = 0;
const check = (name: string, fn: () => void): void => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
};

console.log('boardToolDefs — advertised vs dispatchable');

check('every advertised board tool is dispatchable by the engine service', () => {
    const ghosts = boardToolNames().filter((n) => !handled.has(n));
    assert.deepEqual(ghosts, [], `advertised but NOT handled: ${ghosts.join(', ')}`);
});

check('the deletes the owner asked for are all present', () => {
    for (const n of ['delete_column', 'delete_card', 'delete_board', 'delete_subtask', 'delete_comment', 'delete_label', 'delete_label_option']) {
        assert.ok(boardToolNames().includes(n), `${n} must be advertised`);
        assert.ok(handled.has(n), `${n} must be dispatchable`);
    }
});

check('schemas are well formed and id-based', () => {
    for (const d of boardToolDefs) {
        assert.equal(d.type, 'function', `${d.function?.name}: type`);
        assert.ok(d.function.description.length > 10, `${d.function.name}: needs a real description`);
        for (const req of d.function.parameters.required) {
            assert.ok(
                Object.prototype.hasOwnProperty.call(d.function.parameters.properties, req),
                `${d.function.name}: required "${req}" is not in properties`,
            );
        }
        // Every tool except the board-level ones addresses a board by ID.
        if (!['list_boards', 'create_board'].includes(d.function.name)) {
            assert.ok(
                Object.prototype.hasOwnProperty.call(d.function.parameters.properties, 'board_id'),
                `${d.function.name}: must take board_id (these schemas are id-based, unlike kanbanTools.ts)`,
            );
        }
    }
});

check('names are unique', () => {
    const names = boardToolNames();
    assert.equal(new Set(names).size, names.length, 'duplicate tool name');
});

check('destructive tools say so in their description', () => {
    for (const d of boardToolDefs) {
        if (/^delete_(board|column|card)$/.test(d.function.name)) {
            assert.match(d.function.description, /Destructive/i, `${d.function.name}: must warn it is destructive`);
        }
    }
});

if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
}
console.log(`\nall boardToolDefs checks passed (${boardToolDefs.length} tools advertised, ${handled.size} dispatchable)`);
