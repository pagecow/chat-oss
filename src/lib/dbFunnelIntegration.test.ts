// dbFunnelIntegration.test.ts — pins the integration contract between the
// blocking-work db funnel (db.rs `with_db`, db.rs:342) and every caller of
// it, plus the agent_exec_background spawn shape, after the six parallel
// branches landed on main together.
//
// WHY THIS EXISTS. The funnel branch changed `with_db` from a SYNC
// 1-arg-closure fn taking (&AppHandle, &State<DbState>) to the load-bearing
// ASYNC 2-arg-closure funnel taking (AppHandle, DbHandle) — every async
// command must run its SQLite work through it on the blocking pool. Three
// parallel branches had meanwhile written six callers against the OLD
// signature (debug.rs ×3, pty.rs ×3), so the combined tree failed
// `cargo check` with 12 E0593/E0308 errors, and `agent_exec_background`
// (also new) spawned its blocking worker via a bare std::thread, which
// scripts/check-async-blocking.mjs correctly flagged. The repair:
//   • sync commands / sync helpers use `with_db_sync` — the funnel's sync
//     core (db.rs:322), exactly what its doc comment sanctions for "sync
//     commands, PTY reader threads, spawn_blocking closures";
//   • async callers keep the 2-arg funnel (owned app + state.0.clone());
//   • agent_exec_background runs its worker on tauri::async_runtime::
//     spawn_blocking, deliberately NOT awaited, so the command still returns
//     the task id immediately.
//
// Each assertion here fails the moment one of those shapes regresses:
//   - the funnel signature itself is pinned (a revert breaks every caller);
//   - no `with_db(&…` borrowed-shape call exists anywhere in src-tauri/src
//     (the E0308 class that broke the build);
//   - no 1-arg `|conn|` closure is passed to the async funnel (the E0593
//     class);
//   - the six repaired call sites are present with their exact sync-core
//     shape;
//   - agent_exec_background's body has no `.await` and no std::thread::spawn
//     (returns the id immediately, work detached on the blocking pool);
//   - the REAL guard scanner passes a faithful replica of the fixed spawn
//     shape AND fails a faithful replica of the broken one (both
//     directions — a guard that cannot fail is a guard that is not
//     running), and the with_db_sync-in-async-command doctrine pair: sync
//     command → compliant, async command calling it directly → flagged.
//
// Plain node:assert + node:fs, no framework — same idiom as the rest of the
// suite (run one per child process via npx tsx; discovered by
// scripts/run-tests.mjs).

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAsyncBlocking } from '../../scripts/check-async-blocking.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUST_SRC = join(REPO_ROOT, 'src-tauri', 'src');
const read = (rel: string): string => readFileSync(join(RUST_SRC, rel), 'utf8');

let checked = 0;
const ok = (condition: unknown, message: string): void => {
    checked += 1;
    assert.ok(condition, message);
};

/** Every .rs file under src-tauri/src, as repo-relative paths. */
const rustFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...rustFiles(full));
        else if (entry.endsWith('.rs')) out.push(full);
    }
    return out;
};

/** The full `{…}` body of the fn whose declaration starts at `decl`
 *  (declaration must be unique; body extracted by brace matching). */
const fnBody = (source: string, decl: string): string => {
    const at = source.indexOf(decl);
    ok(at !== -1, `declaration not found in source: ${decl}`);
    const braceStart = source.indexOf('{', at);
    let depth = 0;
    for (let i = braceStart; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(braceStart, i + 1);
        }
    }
    throw new Error(`unbalanced braces extracting body of: ${decl}`);
};

/** Strip line comments so a `// std::thread::spawn(` mention in prose never
 *  matches a shape assertion — same tradeoff the guards themselves make
 *  (they scan comment-stripped source; exemptions against the raw text). */
const stripLineComments = (source: string): string =>
    source
        .split(/\r?\n/)
        .map((line) => {
            const idx = line.indexOf('//');
            return idx === -1 ? line : line.slice(0, idx);
        })
        .join('\n');

/** A fresh temp dir with the given files written into it. */
const fixtureTree = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'chatoss-dbfunnel-test-'));
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, content);
    }
    return root;
};

// ── 1. The funnel itself is pinned: async 2-arg closure + sync 1-arg core ────
{
    console.log('db.rs: the funnel signature and its sync core are pinned');
    const db = read('db.rs');
    // db.rs:342-346 — the load-bearing async funnel. A revert to the old
    // 1-arg shape re-breaks every caller this repair migrated.
    ok(
        db.includes('f: impl FnOnce(&mut Connection, &tauri::AppHandle) -> Result<T, String> + Send + \'static,'),
        'with_db must take the 2-arg closure (&mut Connection, &AppHandle) — the blocking-pool funnel shape',
    );
    ok(db.includes('tauri::async_runtime::spawn_blocking'), 'with_db must run its closure via spawn_blocking');
    // db.rs:322-326 — the sync core the six repaired callers use.
    ok(
        db.includes('pub(crate) fn with_db_sync<T>(') &&
            db.includes('f: impl FnOnce(&mut Connection) -> Result<T, String>'),
        'with_db_sync must exist with the 1-arg closure for sync callers',
    );
}

// ── 2. No old-shape with_db call remains anywhere (the compile break) ────────
{
    console.log('real tree: no borrowed-state with_db call, no 1-arg funnel closure');
    for (const file of rustFiles(RUST_SRC)) {
        const src = stripLineComments(readFileSync(file, 'utf8'));
        const rel = file.slice(RUST_SRC.length + 1);
        // E0308 class: `with_db(&app, &state, …)` — the new funnel takes
        // OWNED AppHandle + DbHandle; a `&` first arg is the broken shape.
        ok(!/with_db\(\s*&/.test(src), `${rel}: with_db must be called with owned args, not with_db(&…)`);
        // E0593 class: a 1-arg `|conn|` closure passed to the ASYNC funnel
        // (with_db_sync's own 1-arg closures are fine — different fn).
        const oneArg = /with_db\([\s\S]{0,300}?\|conn\|/;
        ok(
            !oneArg.test(src),
            `${rel}: the async with_db funnel takes a 2-arg closure (|conn, app|), never |conn|`,
        );
    }
}

// ── 3. The six repaired call sites, in their exact sanctioned shapes ─────────
{
    console.log('real tree: debug.rs commands are async through with_db; pty.rs sync callers use with_db_sync');
    // 2026-09-02 review: the three debug commands were SYNC and ran their
    // SQLite work on the main thread (a sync Tauri command runs inline in the
    // IPC handler on macOS), so a busy content db froze the UI — and
    // record_debug_error fires from the error path, exactly when the app is
    // already struggling. They are now async and go through the with_db funnel
    // (spawn_blocking). Pin that, and pin that no with_db_sync remains there.
    const debug = stripLineComments(read('debug.rs'));
    ok(!/with_db_sync\(/.test(debug), 'debug.rs: no sync-core call — a sync command would run SQLite on the main thread');
    ok(
        (debug.match(/pub async fn (record_debug_error|list_debug_errors|clear_debug_errors)\(/g) ?? []).length === 3,
        'debug.rs: all three debug commands are async',
    );
    ok((debug.match(/db::with_db\(app, state\.0\.clone\(\), /g) ?? []).length === 3, 'debug.rs: all three go through the async with_db funnel with owned args');

    const pty = read('pty.rs');
    ok(
        pty.includes('db::with_db_sync(&db_state.0, app, |conn| {') &&
            pty.includes('db::terminal_kill_record(conn, id, reason, Some(caller), wall_clock_ms())'),
        'record_kill persists attribution via with_db_sync (best-effort helper)',
    );
    ok(
        pty.includes('db::with_db_sync(&state.0, &app, |conn| db::terminal_session_get(conn, &id))?'),
        'terminal_session_stats reads the session row via with_db_sync',
    );
    ok(
        pty.includes('db::with_db_sync(&state.0, &app, |conn| db::terminal_kill_get(conn, &id))?'),
        'terminal_session_stats reads kill attribution via with_db_sync',
    );
}

// ── 4. agent_exec_background: detached spawn_blocking, immediate return ──────
{
    console.log('real tree: agent_exec_background spawns on the blocking pool and returns the id immediately');
    const pty = stripLineComments(read('pty.rs'));
    const body = fnBody(pty, 'pub async fn agent_exec_background');
    const spawnAt = body.indexOf('tauri::async_runtime::spawn_blocking');
    const workAt = body.indexOf('run_agent_exec_background(');
    const returnAt = body.indexOf('Ok(task_id)');
    ok(spawnAt !== -1, 'agent_exec_background must spawn its worker via tauri::async_runtime::spawn_blocking');
    ok(workAt !== -1 && spawnAt < workAt, 'run_agent_exec_background is called inside the spawn_blocking closure');
    ok(!body.includes('std::thread::spawn'), 'a bare std::thread::spawn hides the blocking call from the guard — the exact flagged shape');
    ok(!body.includes('.await'), 'the command must not await the spawned work — it returns the task id immediately (detached handle)');
    ok(returnAt !== -1 && spawnAt < returnAt, 'agent_exec_background returns the task id after spawning');
}

// ── 5. The real guard: both directions on the exact spawn shapes ─────────────
{
    console.log('check-async-blocking: the fixed background-spawn shape passes, the std::thread shape fails');
    // Faithful replica of run_agent_exec_background (a blocking helper: it
    // spawns a child process and waits on it) plus the FIXED command shape.
    const compliant = fixtureTree({
        'pty.rs': `
use std::process::Command;

fn run_agent_exec_background(command: String) -> std::io::Result<()> {
    let mut child = Command::new(command).spawn()?;
    child.wait()?;
    Ok(())
}

#[tauri::command]
pub async fn agent_exec_background(command: String) -> Result<String, String> {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        run_agent_exec_background(command);
    });
    Ok("task-id".to_string())
}
`,
    });
    const pass = checkAsyncBlocking(compliant);
    ok(pass.failures.length === 0, `the detached spawn_blocking shape must be guard-clean, got: ${pass.failures.join(' | ')}`);
    rmSync(compliant, { recursive: true, force: true });

    // The shape that actually shipped on main and was flagged: identical
    // helper, but the worker spawned via a bare std::thread.
    const noncompliant = fixtureTree({
        'pty.rs': `
use std::process::Command;

fn run_agent_exec_background(command: String) -> std::io::Result<()> {
    let mut child = Command::new(command).spawn()?;
    child.wait()?;
    Ok(())
}

#[tauri::command]
pub async fn agent_exec_background(command: String) -> Result<String, String> {
    std::thread::spawn(move || {
        run_agent_exec_background(command);
    });
    Ok("task-id".to_string())
}
`,
    });
    const fail = checkAsyncBlocking(noncompliant);
    const text = fail.failures.join('\n');
    ok(fail.failures.length >= 1, 'the std::thread::spawn shape must be flagged');
    ok(
        text.includes('agent_exec_background') && text.includes('run_agent_exec_background'),
        `the flag must name the command and the blocking helper, got: ${text}`,
    );
    rmSync(noncompliant, { recursive: true, force: true });
}

// ── 6. The with_db_sync doctrine: sync command ok, async command flagged ────
{
    console.log('check-async-blocking: with_db_sync is sanctioned for sync commands only');
    // A blocking SQLite-shaped helper, called from a SYNC command (the
    // record_debug_error repair shape) and from an ASYNC command (the shape
    // that would starve the tokio workers — must be flagged so nobody
    // "migrates" an async caller onto the sync core).
    const tree = fixtureTree({
        'debug.rs': `
use std::fs;

fn with_db_sync(path: &str) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn record_debug_error_sync(path: String) -> Result<String, String> {
    with_db_sync(&path)
}

#[tauri::command]
pub async fn record_debug_error_async(path: String) -> Result<String, String> {
    with_db_sync(&path)
}
`,
    });
    const r = checkAsyncBlocking(tree);
    const text = r.failures.join('\n');
    ok(r.failures.length === 1, `exactly the async caller must be flagged, got: ${text}`);
    ok(
        text.includes('record_debug_error_async') && text.includes('with_db_sync'),
        'the flag must name the async command and the sync-core helper',
    );
    ok(!text.includes('record_debug_error_sync'), 'sync commands are out of scope by design');
    rmSync(tree, { recursive: true, force: true });
}

console.log(`All dbFunnelIntegration tests passed (${checked} assertions).`);