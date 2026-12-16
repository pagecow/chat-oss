// Regression test: every Tauri command the frontend invokes MUST be registered
// in generate_handler! in src-tauri/src/main.rs. This catches the exact bug where
// download_url was defined in Rust but never registered, so the frontend got
// "Command download_url not found" at runtime.
//
// This test scans EVERY *.ts file under src/lib (not just desktop.ts) and matches
// BOTH forms of invoke():
//   invoke<Type>('command_name', …)   — typed
//   invoke('command_name', …)         — typeless (pty_write, terminal_write, …)
// so a future "defined but never registered" command in ANY module is caught,
// not just the ones that happened to live in desktop.ts with a type argument.
//
// Run: npx tsx src/lib/registeredCommands.test.ts

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(new URL('.', import.meta.url).pathname, '..', '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

// 1. Extract the generate_handler! command list from main.rs.
const mainRs = read('src-tauri/src/main.rs');
const handlerMatch = mainRs.match(/generate_handler!\[([\s\S]*?)\]/);
assert.ok(handlerMatch, 'found generate_handler! block in main.rs');
const handlerBlock = handlerMatch![1];

// Each registered command is a bare identifier or a path (e.g. `db::db_list`).
// Strip comments and whitespace, then collect identifiers.
const registered = new Set(
    handlerBlock
        .replace(/\/\/.*$/gm, '')     // strip line comments
        .split(/[\s,]+/)               // split on whitespace/commas
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('//') && !s.startsWith('#'))
        .map((s) => s.split('::').pop()!), // take the last segment of paths
);

// 2. Collect every *.ts file under src/lib (recursive) — this is the full set of
//    frontend modules that may call invoke(). The Code section's per-turn modules
//    live under src/code/ and do not call Tauri commands directly (they route
//    through src/lib), so src/lib is the complete boundary.
const collectTs = (dir: string): string[] => {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
            out.push(...collectTs(full));
        } else if (name.endsWith('.ts')) {
            out.push(full);
        }
    }
    return out;
};

const libFiles = collectTs(join(root, 'src', 'lib')).sort();
// The test file itself contains the regex pattern strings ('command_name', etc.)
// as documentation — exclude it so those literal strings are not mistaken for
// real invoke() calls.
const testFile = relative(join(root), join(root, 'src', 'lib', 'registeredCommands.test.ts'));

// 3. Extract every invoke() command call across the whole frontend.
//    Two regexes cover both forms:
//      invoke<Type>('cmd', …)   — the typed form
//      invoke('cmd', …)         — the typeless form (no angle-bracket type arg)
//    A single alternation captures the command name from either. We require the
//    command name to be a lowercase snake_case string literal (matching every
//    real Rust command) so that generic invoke-shaped code (e.g. a variable
//    passed as the command) is skipped.
const invokeRe = /invoke(?:<[^>]*>)?\(\s*['"]([a-z][a-z0-9_]*)['"]/g;

const invokedByFile = new Map<string, Set<string>>();
const invokedCommands = new Set<string>();
for (const file of libFiles) {
    if (relative(root, file) === testFile) continue;
    const src = read(relative(root, file));
    for (const m of src.matchAll(invokeRe)) {
        const cmd = m[1];
        invokedCommands.add(cmd);
        const set = invokedByFile.get(file) ?? new Set<string>();
        set.add(cmd);
        invokedByFile.set(file, set);
    }
}

assert.ok(invokedCommands.size > 0, 'found invoke calls across src/lib');

// 4. Assert every frontend-invoked command is registered.
const missing: string[] = [];
for (const cmd of invokedCommands) {
    if (!registered.has(cmd)) {
        missing.push(cmd);
    }
}

assert.deepEqual(
    missing,
    [],
    `every frontend invoke() command must be registered in generate_handler! — missing: ${missing.join(', ')}. ` +
    `This is the "Command X not found" bug: the Rust command was defined but never registered, ` +
    `so the frontend gets a runtime error. Add it to the generate_handler! list in main.rs.`,
);

// 5. Cross-check: report any REGISTERED command that is NEVER invoked. These are
//    not failures (some commands are invoked only from Rust or are reserved), but
//    a surprise here can reveal a frontend call site that was accidentally deleted.
const unused = [...registered].filter((c) => !invokedCommands.has(c)).sort();

console.log(`registeredCommands — ${invokedCommands.size} frontend commands across ${invokedByFile.size} files, all registered in generate_handler!`);
console.log('  ' + [...invokedCommands].sort().join(', '));
if (unused.length > 0) {
    console.log(`  (registered but never invoked from src/lib: ${unused.join(', ')})`);
}
console.log('registeredCommands.test.ts: all assertions passed');