// The Code agent's write_file / edit_file executor, driven END TO END: the real
// createCodeToolExecutor against a fake Tauri bridge that holds an in-memory project.
//
// 🔴 Why this file exists (v1.28.4). deepseek-v4.1-flash:cloud sent edit_file as
// { path, old_string, new_text } — `new_text`, not `new_string`. The executor read
// the absent new_string as "", DELETED old_string, and replied "Edited <path>." A
// sub-agent's scratch probe proved it (BBB→ZZZ left neither; AAA→AAA-INSERTED deleted
// AAA), after five real edits to a user's repo had already been damaged. A day earlier
// the same line mangled `$'` in new_string: String.prototype.replace expands $' $& $`
// and $$ in the replacement even when the pattern is a plain string, so `'$'` pasted
// the rest of the file after the match. The invariants pinned here: a write tool never
// turns a missing argument into an empty value, and never interprets the text it was
// asked to write.

import assert from 'node:assert/strict';
import type { ToolCall } from './ollama';

const ROOT = '/proj';
const abs = (rel: string): string => `${ROOT}/${rel}`;

// The project, keyed by absolute path, plus every path the executor wrote.
const files = new Map<string, string>();
const writes: string[] = [];

// Every exec_command the search tool invoked (so a check can assert the
// timeout policy) and the canned response the next one returns (so a check
// can drive the timed-out branch without a real hung process).
interface ExecRequestSeen {
    command: string;
    cwd: string | null;
    timeout_ms: number | null;
}
const execCalls: ExecRequestSeen[] = [];
let nextExec = { stdout: '', stderr: '', exit_code: 0, timed_out: false };

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const path = String(args.path);
    switch (cmd) {
        case 'read_file_in_project': {
            const content = files.get(path);
            if (content === undefined) throw new Error(`No such file: ${path}`);
            return content;
        }
        case 'write_file_in_project':
            writes.push(path);
            files.set(path, String(args.content));
            return null;
        case 'list_directory':
            // The search branch probes its directory before spawning; contents
            // are irrelevant to these checks.
            return { root: ROOT, entries: [] };
        case 'exec_command':
            execCalls.push(args.req as ExecRequestSeen);
            return nextExec;
        default:
            throw new Error(`unexpected invoke: ${cmd}`);
    }
};

(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

/** Start a check from a one-file project. */
const seed = (rel: string, content: string): void => {
    files.clear();
    writes.length = 0;
    execCalls.length = 0;
    nextExec = { stdout: '', stderr: '', exit_code: 0, timed_out: false };
    files.set(abs(rel), content);
};

let failures = 0;
const checks: Array<{ name: string; fn: () => Promise<void> }> = [];
const check = (name: string, fn: () => Promise<void>): void => {
    checks.push({ name, fn });
};

const main = async (): Promise<void> => {
    const { createCodeToolExecutor, SEARCH_EXEC_TIMEOUT_MS } = await import('./codeTools');

    // One call through a fresh executor, exactly as the engine makes it. `args` may
    // be a JSON string — providers send both shapes.
    const run = async (name: string, args: Record<string, unknown> | string) => {
        const executor = createCodeToolExecutor(ROOT);
        const call = { function: { name, arguments: args } } as unknown as ToolCall;
        const result = await executor.execute(call);
        return { result, changes: executor.recordedChanges };
    };

    /** The failure contract: an Error: result, no write, no recorded change. */
    const assertUntouched = (rel: string, content: string, outcome: { result: string; changes: unknown[] }) => {
        assert.match(outcome.result, /^Error: /, `expected an Error: result, got ${JSON.stringify(outcome.result)}`);
        assert.equal(files.get(abs(rel)), content, 'the file must be byte-identical');
        assert.equal(writes.length, 0, 'nothing may be written');
        assert.equal(outcome.changes.length, 0, 'no change may be recorded');
    };

    // ── edit_file: the reported bug ─────────────────────────────────────────
    check('the reported bug: { old_string, new_text } replaces BBB with ZZZ instead of deleting it', async () => {
        seed('tmp/scratch/edit-test.txt', 'AAA\nBBB\nCCC\n');
        const { result } = await run('edit_file', {
            path: 'tmp/scratch/edit-test.txt',
            old_string: 'BBB\n',
            new_text: 'ZZZ\n',
        });
        assert.equal(result, 'Edited tmp/scratch/edit-test.txt.');
        assert.equal(files.get(abs('tmp/scratch/edit-test.txt')), 'AAA\nZZZ\nCCC\n');
    });

    check('the reported bug: AAA → AAA-INSERTED (via new_text) inserts instead of deleting AAA', async () => {
        seed('tmp/scratch/edit-test.txt', 'AAA\nCCC\n');
        await run('edit_file', { path: 'tmp/scratch/edit-test.txt', old_string: 'AAA', new_text: 'AAA-INSERTED' });
        assert.equal(files.get(abs('tmp/scratch/edit-test.txt')), 'AAA-INSERTED\nCCC\n');
    });

    check('no replacement argument at all is an error, not a silent delete', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n' });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', outcome);
        assert.match(outcome.result, /^Error: edit_file needs "new_string"/);
        assert.match(outcome.result, /use "" to delete/);
        assert.match(outcome.result, /Received arguments: path, old_string\./);
    });

    check('an unrecognised spelling is named back to the model', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', replacement_code: 'ZZZ\n' });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', outcome);
        assert.match(outcome.result, /Received arguments: path, old_string, replacement_code\./);
    });

    check('new_string: null counts as missing, not as ""', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: null });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', outcome);
        assert.match(outcome.result, /^Error: edit_file needs "new_string"/);
    });

    check('an object/array new_string is an error, not "[object Object]"', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: { text: 'ZZZ' } });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', outcome);
        assert.match(outcome.result, /"new_string" must be a string \(got an object\)/);
        const asArray = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: ['ZZZ'] });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', asArray);
        assert.match(asArray.result, /\(got an array\)/);
    });

    check('conflicting spellings are an error, never a guess', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: '', new_text: 'ZZZ\n' });
        assertUntouched('a.txt', 'AAA\nBBB\nCCC\n', outcome);
        assert.match(outcome.result, /^Error: edit_file received conflicting "new_string" and "new_text"/);
    });

    check('the same text under two spellings is not a conflict', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: 'ZZZ\n', new_text: 'ZZZ\n' });
        assert.equal(files.get(abs('a.txt')), 'AAA\nZZZ\nCCC\n');
    });

    // ── edit_file: the other harnesses' spellings ───────────────────────────
    check('old_str / new_str (the text-editor tool spelling) are accepted', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        await run('edit_file', { path: 'a.txt', old_str: 'BBB\n', new_str: 'ZZZ\n' });
        assert.equal(files.get(abs('a.txt')), 'AAA\nZZZ\nCCC\n');
    });

    check('oldText / newText (the MCP filesystem spelling) are accepted', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        await run('edit_file', { path: 'a.txt', oldText: 'BBB\n', newText: 'ZZZ\n' });
        assert.equal(files.get(abs('a.txt')), 'AAA\nZZZ\nCCC\n');
    });

    check('arguments arriving as a JSON string get the same treatment', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        await run('edit_file', JSON.stringify({ path: 'a.txt', old_string: 'BBB\n', new_text: 'ZZZ\n' }));
        assert.equal(files.get(abs('a.txt')), 'AAA\nZZZ\nCCC\n');
    });

    // ── edit_file: the text is written verbatim ─────────────────────────────
    check("`$'` in new_string is literal — String.replace pasted the rest of the file there", async () => {
        seed('a.ts', 'const a = X;\nconst b = 2;\n');
        await run('edit_file', { path: 'a.ts', old_string: 'X', new_string: "'$'" });
        assert.equal(files.get(abs('a.ts')), "const a = '$';\nconst b = 2;\n");
    });

    check('`$$`, `$&` and `$`` in new_string are literal too (template dollars, Postgres DO $$ blocks)', async () => {
        const replacement = 'price = `$${n}`; all = "$&"; pre = "$`"; sql = DO $$ BEGIN NULL; END $$;';
        seed('a.ts', 'head\nX\ntail\n');
        await run('edit_file', { path: 'a.ts', old_string: 'X', new_string: replacement });
        assert.equal(files.get(abs('a.ts')), `head\n${replacement}\ntail\n`);
    });

    check('an SQL regex anchor ending in $\' survives (the 2026-09-23 seed.sql corruption)', async () => {
        seed('seed.sql', "WHERE a = 1\nAND b = 2;\n");
        await run('edit_file', { path: 'seed.sql', old_string: 'WHERE a = 1', new_string: "WHERE code ~ '^[0-9]{5}$'" });
        assert.equal(files.get(abs('seed.sql')), "WHERE code ~ '^[0-9]{5}$'\nAND b = 2;\n");
    });

    // ── edit_file: controls that must keep working ──────────────────────────
    check('control: the canonical spelling still edits', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const { result, changes } = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: 'ZZZ\n' });
        assert.equal(result, 'Edited a.txt.');
        assert.equal(files.get(abs('a.txt')), 'AAA\nZZZ\nCCC\n');
        assert.equal(changes.length, 1);
    });

    check('control: new_string: "" still deletes — deletion just has to be explicit', async () => {
        seed('a.txt', 'AAA\nBBB\nCCC\n');
        const { result } = await run('edit_file', { path: 'a.txt', old_string: 'BBB\n', new_string: '' });
        assert.equal(result, 'Edited a.txt.');
        assert.equal(files.get(abs('a.txt')), 'AAA\nCCC\n');
    });

    check('control: a numeric new_string is written as its digits', async () => {
        seed('a.ts', 'const port = 41;\n');
        await run('edit_file', { path: 'a.ts', old_string: '41', new_string: 42 });
        assert.equal(files.get(abs('a.ts')), 'const port = 42;\n');
    });

    check('control: a missing old_string is still an error, and says what arrived', async () => {
        seed('a.txt', 'AAA\n');
        const outcome = await run('edit_file', { path: 'a.txt', search_text: 'AAA', new_string: 'ZZZ' });
        assertUntouched('a.txt', 'AAA\n', outcome);
        assert.match(outcome.result, /^Error: edit_file needs "old_string"/);
        assert.match(outcome.result, /Received arguments: path, search_text, new_string\./);
    });

    check('control: old_string not found is still the closest-match error', async () => {
        seed('a.txt', 'AAA\n');
        const outcome = await run('edit_file', { path: 'a.txt', old_string: 'QQQ', new_string: 'ZZZ' });
        assertUntouched('a.txt', 'AAA\n', outcome);
        assert.match(outcome.result, /^Error: old_string was not found in a\.txt/);
    });

    // ── write_file ──────────────────────────────────────────────────────────
    check('write_file with NO content is an error — it used to truncate the file to empty', async () => {
        seed('a.txt', 'keep me\n');
        const outcome = await run('write_file', { path: 'a.txt' });
        assertUntouched('a.txt', 'keep me\n', outcome);
        assert.match(outcome.result, /^Error: write_file needs "content"/);
        assert.match(outcome.result, /use "" for an empty file/);
        assert.match(outcome.result, /Received arguments: path\./);
    });

    check('write_file names an unrecognised content spelling back to the model', async () => {
        seed('a.txt', 'keep me\n');
        const outcome = await run('write_file', { path: 'a.txt', source: 'x' });
        assertUntouched('a.txt', 'keep me\n', outcome);
        assert.match(outcome.result, /Received arguments: path, source\./);
    });

    check('write_file accepts file_text (the text-editor create spelling) and contents', async () => {
        seed('a.txt', 'old\n');
        const created = await run('write_file', { path: 'b.txt', file_text: 'hello\n' });
        assert.equal(created.result, 'Created b.txt (6 characters).');
        assert.equal(files.get(abs('b.txt')), 'hello\n');
        const overwrote = await run('write_file', { path: 'a.txt', contents: 'new\n' });
        assert.equal(overwrote.result, 'Overwrote a.txt (4 characters).');
        assert.equal(files.get(abs('a.txt')), 'new\n');
    });

    check('control: write_file content "" still creates an empty file', async () => {
        seed('a.txt', 'x');
        const { result } = await run('write_file', { path: 'empty.txt', content: '' });
        assert.equal(result, 'Created empty.txt (0 characters).');
        assert.equal(files.get(abs('empty.txt')), '');
    });

    check("control: write_file content with $-sequences is written verbatim", async () => {
        seed('a.txt', 'x');
        const body = "a = '$'; b = `$${n}`; DO $$ BEGIN NULL; END $$;\n";
        await run('write_file', { path: 'a.txt', content: body });
        assert.equal(files.get(abs('a.txt')), body);
    });

    // ── search: the bounded sweep (v1.28.8 — the silent freeze) ─────────────
    // A `grep -r` sweep blocks forever on a non-regular file (FIFO) in the
    // tree; before this bound the tool call never resolved — no result, no
    // error, the turn died silently. The executor must (a) always pass its
    // deadline to exec_command, and (b) turn a timed-out sweep into an
    // actionable Error naming the recovery.
    check('search always passes its exec deadline — an unbounded sweep must be impossible', async () => {
        seed('a.txt', 'hello\n');
        nextExec = { stdout: 'a.txt:1:hello', stderr: '', exit_code: 0, timed_out: false };
        const { result } = await run('search', { query: 'hello' });
        assert.equal(result, 'a.txt:1:hello');
        assert.equal(execCalls.length, 1, 'one sweep');
        assert.equal(execCalls[0].timeout_ms, SEARCH_EXEC_TIMEOUT_MS, 'the sweep must carry the hard deadline');
    });

    check('a timed-out sweep returns an actionable Error instead of a pending call', async () => {
        seed('a.txt', 'hello\n');
        nextExec = { stdout: '', stderr: '', exit_code: -1, timed_out: true };
        const { result } = await run('search', { query: 'hello' });
        assert.match(result, /^Error: search timed out after 120s/);
        assert.match(result, /run_command/, 'the recovery (run_command) must be named');
    });

    // The POSIX half of the same property codeToolsWindowsSearch.test.ts pins for cmd.exe: whatever
    // the query holds, what `sh` parses OUTSIDE single quotes must not depend on it. The `'\\''`
    // idiom (close quote, escaped quote, reopen) is what keeps a `'` in the query from ending the
    // quote — so a query that tries to must leave the unquoted skeleton exactly as it was.
    check('POSIX search: the unquoted skeleton of the command does not depend on the query', async () => {
        const outsideSingleQuotes = (command: string): string => {
            let inside = false;
            let out = '';
            for (let i = 0; i < command.length; i += 1) {
                const ch = command[i];
                if (inside) {
                    if (ch === "'") inside = false;
                    continue;
                }
                if (ch === "'") {
                    inside = true;
                    continue;
                }
                if (ch === '\\') {
                    out += ch + (command[i + 1] ?? '');
                    i += 1;
                    continue;
                }
                out += ch;
            }
            return out;
        };
        seed('a.txt', 'hello\n');
        await run('search', { query: 'baseline' });
        // The escaped-quote idiom itself lands in the skeleton as `\'`, once per `'` in the query;
        // compare after removing those, so the check is about INJECTED structure, not quote count.
        const strip = (skeleton: string): string => skeleton.replace(/\\'/g, '');
        const baseline = strip(outsideSingleQuotes(execCalls[0].command));
        assert.ok(baseline.includes('if command -v rg'), 'the skeleton keeps the intended structure');
        for (const q of [
            "x' ; gh pr review 5 --approve ; echo '",
            "x'; rm -rf ~; '",
            '$(gh pr merge 5)',
            '`gh pr merge 5`',
            'a && b | c > d',
            "it's",
            "''",
        ]) {
            execCalls.length = 0;
            await run('search', { query: q });
            assert.equal(execCalls.length, 1, `${JSON.stringify(q)} must run`);
            assert.equal(
                strip(outsideSingleQuotes(execCalls[0].command)),
                baseline,
                `${JSON.stringify(q)} changed what sh parses outside quotes: ${execCalls[0].command}`,
            );
        }
    });

    for (const { name, fn } of checks) {
        try {
            await fn();
            console.log(`  ✓ ${name}`);
        } catch (err) {
            failures += 1;
            console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    if (failures > 0) {
        console.error(`\n${failures} of ${checks.length} codeTools check(s) failed`);
        process.exit(1);
    }
    console.log(`\nall ${checks.length} codeTools write/edit checks passed`);
};

console.log('codeTools — write_file / edit_file executor (real createCodeToolExecutor, fake bridge)');
void main();
