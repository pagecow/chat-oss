// pipelineGuards.test.ts — proves BOTH directions of the two build guards:
// scripts/check-unraced-invokes.mjs (TS: unbounded terminal/PTY IPC awaits)
// and scripts/check-async-blocking.mjs (Rust: blocking work in async
// commands). See docs/lint-guards.md for what each guard catches and why.
//
// A guard that cannot fail is a guard that is not running, so every check
// here builds a real fixture tree in a temp dir and asserts:
//   - the COMPLIANT fixture passes (0 failures), including the tricky
//     non-violations (fire-and-forget, promise returns, raceTimeout wraps,
//     spawn_blocking regions, exemption markers);
//   - the NONCOMPLIANT fixture fails, naming the exact violating site;
//   - the REAL tree passes both guards, so the suite fails the moment a
//     regression lands even without a build (run-tests.mjs discovers this
//     file like any other test).
//
// Plain node:assert + node:fs, no framework — same idiom as the rest of the
// suite (run one per child process via npx tsx).

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUnracedInvokes, deriveBridgeFns } from '../../scripts/check-unraced-invokes.mjs';
import { checkAsyncBlocking } from '../../scripts/check-async-blocking.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A fresh temp dir with the given files written into it. */
const fixtureTree = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'chatoss-guard-test-'));
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, content);
    }
    return root;
};

let checked = 0;
const ok = (condition: unknown, message: string): void => {
    checked += 1;
    assert.ok(condition, message);
};

// ── check-unraced-invokes.mjs ────────────────────────────────────────────────
{
    console.log('check-unraced-invokes: compliant fixture passes');
    const compliant = fixtureTree({
        'lib/pty.ts': `export const ptySpawn = (o: unknown): Promise<string> => Promise.resolve('x');\n`,
        'code/Good.ts': `
import { ptySpawn, ptyKill, agentExec, terminalWrite } from '../lib/pty';
import { raceTimeout, raceAbort, TIMED_OUT } from '../lib/launchSubmit';
export async function ok1(): Promise<void> {
    // 1. The canonical shape: the spawn invoke raced against a deadline.
    const id = await raceTimeout(ptySpawn({ cwd: null, cols: 80, rows: 24 }), 30_000);
    if (id === TIMED_OUT) throw new Error('spawn timed out');
    // 2. Fire-and-forget is not an await — never a hang.
    void ptyKill(id);
    // 3. Returning the promise is bounding-at-the-caller, not an unraced await.
    const send = (data: string) => terminalWrite(id, data);
    send('hi');
    // 4. An exempt await is bounded elsewhere (Rust-side deadline + abort kill).
    // unraced-invoke: exempt — agentExec resolves via timeoutMs + agentKill(execId).
    await agentExec({ command: 'ls', timeoutMs: 1000 });
    // 5. A session-handle await behind raceTimeout.
    const session = { paste: async () => true } as { paste: () => Promise<boolean> };
    const screen = await raceTimeout(session.paste(), 5_000);
    assert(screen);
}
`,
    });
    const r = checkUnracedInvokes(compliant);
    ok(r.failures.length === 0, `compliant fixture must pass, got: ${r.failures.join(' | ')}`);
    rmSync(compliant, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: unraced invokes are flagged, each rule');
    const noncompliant = fixtureTree({
        'lib/pty.ts': `export const ptySpawn = (o: unknown): Promise<string> => Promise.resolve('x');\n`,
        'code/Bad.ts': `
import { invoke } from '@tauri-apps/api/core';
import { ptySpawn, agentExec } from '../lib/pty';
export async function bad(): Promise<void> {
    // (a) unraced bridge-fn await.
    const id = await ptySpawn({ cwd: null, cols: 80, rows: 24 });
    // (b) unraced direct invoke in a terminal file. (Registered command name:
    // src/lib/registeredCommands.test.ts greps all src files for invoke()
    // command names, so fixtures must use names that exist in main.rs.)
    const s = await invoke('pty_spawn');
    // (c) unraced session-handle await.
    const session = { paste: async () => true } as { paste: () => Promise<boolean> };
    await session.paste();
    // (d) unraced agentExec (bridge fn) — no exemption this time.
    await agentExec({ command: 'ls' });
    void id; void s;
}
`,
    });
    const r = checkUnracedInvokes(noncompliant);
    const text = r.failures.join('\n');
    ok(r.failures.length >= 4, `expected each unraced rule to fire, got ${r.failures.length}: ${text}`);
    ok(text.includes('Bad.ts') && text.includes('ptySpawn'), 'flags the bridge-fn await with file+fn');
    ok(text.includes("invoke('pty_spawn')") || text.includes('direct invoke()'), 'flags the direct invoke()');
    ok(text.includes('session handle paste'), 'flags the session-handle await');
    ok(text.includes('agentExec'), 'flags the unraced agentExec');
    rmSync(noncompliant, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: docs sample text never matches (string/comment stripping)');
    const docs = fixtureTree({
        'code/projectContext.ts': `
// Tell the app author: send text with \`await session.paste(text)\` and keys with \`await session.key('enter')\`.
export const prompt = 'send text with await session.paste(text)';
`,
    });
    const r = checkUnracedInvokes(docs);
    ok(r.failures.length === 0, `string/comment sample code must not match, got: ${r.failures.join(' | ')}`);
    rmSync(docs, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: an import alias still resolves to the underlying bridge fn');
    const aliased = fixtureTree({
        'lib/pty.ts': `export const listTerminalSessions = (): Promise<string[]> => Promise.resolve([]);\n`,
        'code/Alias.ts': `
import { listTerminalSessions as listSessionsAliased } from '../lib/pty';
export async function listAll(): Promise<string[]> {
    return await listSessionsAliased();
}
`,
    });
    const r = checkUnracedInvokes(aliased);
    const text = r.failures.join('\n');
    ok(r.failures.length === 1, `aliased bridge import must still be caught, got ${r.failures.length}: ${text}`);
    ok(text.includes('listSessionsAliased'), `violation must name the LOCAL alias, not the original export, got: ${text}`);
    rmSync(aliased, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: Promise.all gathers each element — only the unraced one is flagged');
    const gathered = fixtureTree({
        'lib/pty.ts': `
export const ptySpawn = (o: unknown): Promise<string> => Promise.resolve('x');
export const ptyWrite = (id: string, d: string): Promise<void> => Promise.resolve();
`,
        'code/Gather.ts': `
import { ptySpawn, ptyWrite } from '../lib/pty';
import { raceTimeout } from '../lib/launchSubmit';
export async function spawnBoth(): Promise<unknown> {
    // One element raced, one bare — only the bare one is a violation.
    return await Promise.all([
        raceTimeout(ptySpawn({ cwd: null, cols: 80, rows: 24 }), 30_000),
        ptyWrite('id', 'x'),
    ]);
}
`,
    });
    const r = checkUnracedInvokes(gathered);
    const text = r.failures.join('\n');
    ok(r.failures.length === 1, `only the unraced Promise.all element must be flagged, got ${r.failures.length}: ${text}`);
    ok(text.includes('ptyWrite') && text.includes('Promise.all'), `must name the element and the gatherer, got: ${text}`);
    ok(!text.includes('ptySpawn'), `the raceTimeout-wrapped element must stay compliant, got: ${text}`);
    rmSync(gathered, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: two different unraced awaits on one line are BOTH flagged');
    const sameLine = fixtureTree({
        'lib/pty.ts': `
export const ptySpawn = (o: unknown): Promise<string> => Promise.resolve('x');
export const ptyWrite = (id: string, d: string): Promise<void> => Promise.resolve();
`,
        'code/SameLine.ts': `
import { ptySpawn, ptyWrite } from '../lib/pty';
export async function both(id: string): Promise<boolean> {
    return Boolean(await ptySpawn({ cwd: null, cols: 80, rows: 24 })) && Boolean(await ptyWrite(id, 'x'));
}
`,
    });
    const r = checkUnracedInvokes(sameLine);
    const text = r.failures.join('\n');
    ok(
        r.failures.length === 2,
        `every await on a line must be inspected, not just the first, got ${r.failures.length}: ${text}`,
    );
    ok(text.includes('ptySpawn') && text.includes('ptyWrite'), `both awaited calls must be named, got: ${text}`);
    rmSync(sameLine, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: an await whose operand starts on the next line is still followed');
    const multiLine = fixtureTree({
        'lib/pty.ts': `export const terminalWrite = (id: string, d: string): Promise<void> => Promise.resolve();\n`,
        'code/MultiLine.ts': `
import { terminalWrite } from '../lib/pty';
export async function sendLater(id: string, data: string): Promise<void> {
    await
        terminalWrite(id, data);
}
`,
    });
    const r = checkUnracedInvokes(multiLine);
    const text = r.failures.join('\n');
    ok(r.failures.length === 1, `a multi-line await must still be caught, got ${r.failures.length}: ${text}`);
    ok(text.includes('terminalWrite'), `must name the bridge fn, got: ${text}`);
    rmSync(multiLine, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: a bare exemption with no reason is rejected');
    const bareExempt = fixtureTree({
        'lib/pty.ts': `export const ptySpawn = (o: unknown): Promise<string> => Promise.resolve('x');\n`,
        'code/BareExempt.ts': `
import { ptySpawn } from '../lib/pty';
export async function bad(): Promise<string> {
    // unraced-invoke: exempt
    return await ptySpawn({ cwd: null, cols: 80, rows: 24 });
}
`,
    });
    const r = checkUnracedInvokes(bareExempt);
    ok(
        r.failures.length === 1,
        `a bare "exempt" with no reason must NOT suppress the violation, got: ${r.failures.join(' | ')}`,
    );
    rmSync(bareExempt, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: deriveBridgeFns unions the fallback with a fixture\'s live lib/pty.ts exports');
    const fixture = fixtureTree({
        'lib/pty.ts': `
export const brandNewBridgeFn = (): Promise<void> => Promise.resolve();
export type NotABridgeFn = string;
`,
    });
    const bridge = deriveBridgeFns(fixture);
    ok(bridge.has('brandNewBridgeFn'), 'a fixture-only export not in the fallback list must still be derived');
    ok(bridge.has('ptySpawn'), 'the hardcoded fallback must still be present alongside the derived names');
    ok(!bridge.has('NotABridgeFn'), '`export type` must never count as a bridge fn');
    rmSync(fixture, { recursive: true, force: true });
}

{
    console.log('check-unraced-invokes: deriveBridgeFns(src) includes the real lib/pty.ts surface (terminalSessionStats)');
    const bridge = deriveBridgeFns(join(REPO_ROOT, 'src'));
    ok(
        bridge.has('terminalSessionStats'),
        `deriveBridgeFns(src) must include terminalSessionStats, got: ${[...bridge].join(', ')}`,
    );
}

// ── check-async-blocking.mjs ─────────────────────────────────────────────────
{
    console.log('check-async-blocking: compliant fixture passes');
    const compliant = fixtureTree({
        'clean.rs': `
use std::fs;
#[tauri::command]
async fn good_read(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs::read_to_string(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("task failed: {}", e))?
}

// A blocking helper, only ever called inside a spawn_blocking region.
fn walk(root: &str) -> Vec<String> {
    let mut out = Vec::new();
    for entry in fs::read_dir(root).unwrap() { out.push(entry.unwrap().path().display().to_string()); }
    out
}

#[tauri::command]
async fn good_walk(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(walk(&root)))
        .await
        .map_err(|e| format!("task failed: {}", e))?
}

// Sync commands run off the tokio workers — out of scope by design.
#[tauri::command]
fn sync_okay(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn exempted(path: String) -> Result<String, String> {
    // async-blocking: exempt — provably no disk access in this synthetic example.
    let _ = path;
    Ok(String::new())
}
`,
    });
    const r = checkAsyncBlocking(compliant);
    ok(r.failures.length === 0, `compliant Rust fixture must pass, got: ${r.failures.join(' | ')}`);
    rmSync(compliant, { recursive: true, force: true });
}

{
    console.log('check-async-blocking: direct blocking, helper call, and blocking async helper all flagged');
    const noncompliant = fixtureTree({
        'bad.rs': `
use std::fs;
#[tauri::command]
async fn direct_block(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

fn blocking_helper(root: &str) -> Vec<String> {
    let mut out = Vec::new();
    for entry in fs::read_dir(root).unwrap() { out.push(entry.unwrap().path().display().to_string()); }
    out
}

#[tauri::command]
async fn calls_helper(root: String) -> Result<Vec<String>, String> {
    Ok(blocking_helper(&root))
}
`,
        'other.rs': `
use std::fs;
// The with_db shape, across files: an async fn whose OWN body is clean but
// which calls a blocking helper — a command awaiting it inherits the wedge.
pub async fn blocking_async_fn(path: String) -> Result<String, String> {
    let mut out = String::new();
    for line in fs::read_to_string(&path).unwrap_or_default().lines() { out.push_str(line); }
    Ok(out)
}

#[tauri::command]
pub async fn command_awaits_blocking_async(path: String) -> Result<String, String> {
    blocking_async_fn(path).await
}
`,
    });
    const r = checkAsyncBlocking(noncompliant);
    const text = r.failures.join('\n');
    ok(r.failures.length >= 3, `expected all three rules to fire, got ${r.failures.length}: ${text}`);
    ok(text.includes('direct_block') && text.includes('fs::read_to_string'), 'flags direct blocking work');
    ok(text.includes('calls blocking helper blocking_helper'), 'flags the app_search shape (clean command, blocking helper)');
    ok(
        text.includes('command_awaits_blocking_async') && text.includes('blocking_async_fn'),
        'flags a command awaiting a blocking async helper',
    );
    rmSync(noncompliant, { recursive: true, force: true });
}

{
    console.log('check-async-blocking: a helper chain is flagged the same way regardless of naming/file order');
    const chains = fixtureTree({
        // a (command) -> b (helper) -> c (blocking): the "hard" order — the
        // blocking source sorts LAST, so classification needs several rounds
        // to propagate the violation back up to the command.
        'chain_a.rs': `
#[tauri::command]
pub async fn a_cmd(p: String) -> Result<String, String> {
    Ok(chain_b_helper(&p).await)
}
`,
        'chain_b.rs': `
pub async fn chain_b_helper(p: &str) -> String {
    chain_c_helper(p).await
}
`,
        'chain_c.rs': `
pub async fn chain_c_helper(p: &str) -> String {
    std::fs::read_to_string(p).unwrap_or_default()
}
`,
        // The identical shape, named (and file-sorted) the OTHER way around —
        // the blocking source sorts FIRST here. Same bug, opposite relationship
        // between file order and the dependency direction. Both must flag.
        'chain_x.rs': `
pub async fn chain_x_helper(p: &str) -> String {
    std::fs::read_to_string(p).unwrap_or_default()
}
`,
        'chain_y.rs': `
pub async fn chain_y_helper(p: &str) -> String {
    chain_x_helper(p).await
}
`,
        'chain_z.rs': `
#[tauri::command]
pub async fn z_cmd(p: String) -> Result<String, String> {
    Ok(chain_y_helper(&p).await)
}
`,
    });
    const r = checkAsyncBlocking(chains);
    const text = r.failures.join('\n');
    ok(
        text.includes('a_cmd') && text.includes('chain_b_helper'),
        `a->b->c chain (blocking source sorts last) must be flagged at the command, got: ${text}`,
    );
    ok(
        text.includes('z_cmd') && text.includes('chain_y_helper'),
        `z->y->x chain (blocking source sorts first) must ALSO be flagged, got: ${text}`,
    );
    rmSync(chains, { recursive: true, force: true });
}

{
    console.log(
        'check-async-blocking: rusqlite-only command flagged; tokio::fs is not; #[cfg(test)] helpers never pollute the blocking-helper set by name',
    );
    const rusqliteAndTokio = fixtureTree({
        'db_open.rs': `
#[tauri::command]
pub async fn open_db(path: String) -> Result<(), String> {
    let conn = rusqlite::Connection::open(&path).map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA journal_mode=WAL;").map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn read_async(path: String) -> Result<String, String> {
    let bytes = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

#[tauri::command]
pub async fn safe_command(path: String) -> Result<String, String> {
    Ok(name_collision_helper(&path))
}

// The PRODUCTION helper: clean, no I/O.
fn name_collision_helper(path: &str) -> String {
    path.to_string()
}

// A same-named TEST helper that DOES block. If #[cfg(test)] bodies weren't
// excluded from the scan, this would poison the blocking-helper set by name
// and turn safe_command above into a false positive.
#[cfg(test)]
mod tests {
    use super::*;

    fn name_collision_helper() -> String {
        std::fs::read_to_string("fixture.txt").unwrap()
    }

    #[test]
    fn it_reads() {
        assert_eq!(name_collision_helper(), "x".to_string());
    }
}
`,
    });
    const r = checkAsyncBlocking(rusqliteAndTokio);
    const text = r.failures.join('\n');
    ok(text.includes('open_db') && text.includes('Connection::open'), `rusqlite Connection::open must be flagged, got: ${text}`);
    ok(text.includes('.execute_batch'), `rusqlite .execute_batch must be flagged, got: ${text}`);
    ok(!text.includes('read_async'), `tokio::fs::read(...).await must NOT be flagged, got: ${text}`);
    ok(!text.includes('safe_command'), `#[cfg(test)] helpers must not pollute the blocking-helper set by name, got: ${text}`);
    rmSync(rusqliteAndTokio, { recursive: true, force: true });
}

{
    console.log(
        "check-async-blocking: a string literal's // never hides code after it; std::process::exit post-spawn_blocking is not flagged; a bare exemption is rejected",
    );
    const stringAware = fixtureTree({
        'url_and_exit.rs': `
#[tauri::command]
pub async fn writes_after_url(path: String) -> Result<(), String> {
    let u = "https://x"; std::fs::write(&path, b"data").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn finish(path: String) -> Result<(), String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&path, b"x")
    }).await;
    eprintln!("done {:?}", joined.err());
    std::process::exit(1)
}

#[tauri::command]
pub async fn bare_exempt(path: String) -> Result<(), String> {
    // async-blocking: exempt
    std::fs::write(&path, b"x").map_err(|e| e.to_string())
}
`,
    });
    const r = checkAsyncBlocking(stringAware);
    const text = r.failures.join('\n');
    ok(
        text.includes('writes_after_url') && text.includes('std::fs::write'),
        `a "//" inside a string literal must not hide the real statement after it on the same line, got: ${text}`,
    );
    ok(!text.includes('finish'), `std::process::exit after a spawn_blocking teardown must not be flagged, got: ${text}`);
    ok(
        text.includes('bare_exempt'),
        `a bare "exempt" with no reason must NOT suppress the violation, got: ${text}`,
    );
    rmSync(stringAware, { recursive: true, force: true });
}

// ── The real tree must pass both guards (regression net for the suite) ────────
{
    console.log('real tree: check-unraced-invokes passes');
    // A flat zero, on purpose. The 2026-09-05 hardening of this guard surfaced
    // 8 real unraced awaits that had shipped green under the hand-listed
    // bridge set (useChat's diagnose_terminal + run_in_background,
    // Settings → Diagnostics, the self-test bridge, terminalApi's attach
    // paths); every one is now raced or carries a reasoned exemption. Any new
    // hit here is a real hang the user can only fix by quitting the app.
    const ts = checkUnracedInvokes(join(REPO_ROOT, 'src'));
    ok(ts.failures.length === 0, `src/ must be guard-clean, got: ${ts.failures.join(' | ')}`);
}
{
    console.log('real tree: check-async-blocking passes');
    const rs = checkAsyncBlocking(join(REPO_ROOT, 'src-tauri', 'src'));
    ok(rs.failures.length === 0, `the current src-tauri/src must be guard-clean, got: ${rs.failures.join(' | ')}`);
}

console.log(`All pipelineGuards tests passed (${checked} assertions).`);