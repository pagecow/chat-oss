// check-async-blocking.mjs — fail the build when an async #[tauri::command]
// does blocking work on the tokio worker instead of the blocking pool.
//
// 🔴 THE BUG CLASS THIS PREVENTS (the v1.9.14 launch freeze, hit AGAIN by
// app_search in 2026 — see docs/opencode-terminal-freeze-postmortem.md and
// the git_blocking comment in src-tauri/src/main.rs): Tauri runs async
// commands on the tokio async runtime, whose worker pool is only
// #cores-threads deep. Blocking work there (filesystem walks, git child
// processes, VACUUM, DNS) starves EVERY other async command — 11–14
// simultaneous git calls froze the UI, and a slow app_search walk starved
// terminal_paste, which is the exact shape of the 2026-09-01 Launch hang:
// sync commands answered, the async paste never landed. The fix, twice, was
// tauri::async_runtime::spawn_blocking (git_blocking, app_search, exec_command,
// pty.rs terminal_key/paste, agent_exec). This guard makes that rule survive
// new code: an `async fn` command that touches the filesystem/process table/
// sleeper/SQLite directly — instead of through a spawn_blocking wrapper —
// fails `npm run build`.
//
// What it scans for, inside each `async fn` marked #[tauri::command]:
//   - direct blocking calls: fs::* / std::fs::* (read_dir, read_to_string,
//     write, canonicalize, remove_*, create_dir*, copy, rename, metadata…;
//     tokio::fs::* is async and deliberately NOT matched), File::open /
//     File::create, read_to_string/read_to_end/write_all, Command::new,
//     std::process::Command (process SPAWNING only — std::process::exit and
//     std::process::id are NOT blocking and must not match), thread::sleep,
//     to_socket_addrs, TcpStream::connect / TcpListener::bind /
//     UdpSocket::bind, io::copy, and the rusqlite shapes Connection::open* /
//     .execute_batch / .busy_timeout / VACUUM;
//   - calls to a helper fn that itself contains blocking work — directly or
//     transitively, across files (the app_search shape: the async command is
//     clean, but it calls `search_roots(...)` — the walk; the with_db shape:
//     the command is clean, the funnel opens/queries SQLite). Classification
//     iterates to a fixed point, so the result never depends on the order the
//     files or fns happen to be read in.
//
// A hit is COMPLIANT when the call sits inside a spawn_blocking(...) region
// of that command, or carries an inline exemption WITH A REASON:
//   `// async-blocking: exempt — <reason>`
// on the same line or up to 3 lines above (a bare marker is rejected). Brief
// std Mutex .lock()s on local state are the codebase's standard pattern and
// are deliberately NOT in the blocking set.
//
// Out of scope BY DESIGN: SYNC commands (no `async`). Tauri runs them off the
// tokio workers, so they cannot starve the async runtime — the defect class
// here is specifically blocking work on the async worker pool. Also out of
// scope: `#[cfg(test)]` modules and fns — test helpers named key/paste/connect
// would otherwise pollute the blocking-helper set by name.
//
// Plain Node, no dependencies, no shell. Same scan on macOS/Windows/Linux.
// Usage: node scripts/check-async-blocking.mjs [rustSrcRoot]  (default: src-tauri/src)

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2] ?? 'src-tauri/src';

// ── Blocking-shape tokens ────────────────────────────────────────────────────
// Matched against the code view with string contents blanked (a `"fs::write("`
// in an error message is prose, not a call) — except `inStrings` tokens, which
// look INSIDE string literals: `conn.execute("VACUUM INTO ?1", …)` is SQL text.
const BLOCKING_TOKENS = [
    // fs::read_dir(, fs::write(, fs::canonicalize(, … — but never tokio::fs::*
    // (async). The word lookbehind keeps `myfs::x(` honest too.
    /(?<!\w)(?<!tokio::)(?:std::)?fs::[A-Za-z_]\w*\s*\(/,
    /File::(?:open|create)\s*\(/,
    /(?:std::)?process::Command::new\s*\(/,
    /Command::new\s*\(/,
    /(?:std::)?thread::sleep\s*\(/,
    /(?:std::io::)?copy\s*\(/,
    /\.read_to_string\s*\(/,                      // also catches fs::read_to_string via fs:: rule
    /\.read_to_end\s*\(/,
    /\.write_all\s*\(/,
    /canonicalize\s*\(/,
    /to_socket_addrs\s*\(/,
    /TcpStream::connect\s*\(/,
    /TcpListener::bind\s*\(/,
    /UdpSocket::bind\s*\(/,
    // Process SPAWNING only — narrow on purpose. `Command::new(` (with or
    // without the `std::process::` prefix) is already matched above; this
    // token only adds the fully-qualified `std::process::Command` spelling
    // used WITHOUT an immediate `::new(` (e.g. split across a `use` alias).
    // A bare `\bstd::process::\b` used to match `std::process::exit(` and
    // `std::process::id()` too — neither touches disk/network/a child
    // process, so that was a false positive (self_test.rs's exit-after-
    // spawn_blocking shutdown path).
    /std::process::Command\b/,
    // rusqlite: opening a connection, running DDL, and the busy-timeout handshake
    // are disk I/O + an exclusive lock wait — SQLite work is blocking work.
    /Connection::open(?:_in_memory|_with_flags)?\s*\(/,
    /\.execute_batch\s*\(/,
    /\.busy_timeout\s*\(/,
    { re: /\bVACUUM\b/, inStrings: true },
].map((t) => (t instanceof RegExp ? { re: t, inStrings: false } : t));

// The marker MUST carry a reason: `exempt — <why>` (em dash, en dash or
// hyphen, then non-space). A bare `// async-blocking: exempt` is rejected.
const EXEMPT = /async-blocking:\s*exempt\s*[—–-]+\s*\S/i;
const SPAWN_BLOCKING = /spawn_blocking\s*\(/;

/** Find the index of the char closing the opener at `start` (brace-matcher).
 *  Run it on the SHADOW view, where string/char-literal contents are blank, so
 *  a `{` in a JSON fixture or a `')'` char literal can never unbalance it. */
function matchDelim(text, start) {
    const open = text[start];
    const close = { '{': '}', '(': ')' }[open];
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === open) depth += 1;
        else if (ch === close) {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return text.length - 1;
}

function lineOf(text, index) {
    let line = 1;
    for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
    return line;
}

// A char literal: 'a', '"', '\'', '\n', '\x7f', '\u{1F600}'. Lifetimes ('a,
// 'static) fail the shape and fall through as ordinary code.
const CHAR_LITERAL = /^'(?:\\(?:u\{[0-9A-Fa-f]{1,6}\}|x[0-9A-Fa-f]{2}|.)|[^'\\\n])'/;

/**
 * Tokenize Rust source into two views of EXACTLY the source's length (so any
 * index or line number is interchangeable with the raw source):
 *   - text:   `//` and `/* … *\/` comments blanked, string literals KEPT — the
 *             VACUUM token has to see SQL text;
 *   - shadow: comments AND string/char-literal contents blanked — brace/paren
 *             matching, fn extraction and helper-call detection run here.
 * String-aware, so `let url = "https://x"; std::fs::write(…)` is never cut at
 * the `//` inside the literal (the old per-line cut hid the write). Handles
 * ordinary strings with backslash escapes across lines, raw strings
 * (r"…", r#"…"#, br"…"), byte strings and char literals.
 */
export function tokenizeRust(source) {
    const n = source.length;
    const text = new Array(n);
    const shadow = new Array(n);
    const keep = (i) => {
        text[i] = source[i];
        shadow[i] = source[i];
    };
    const blankBoth = (i) => {
        const c = source[i] === '\n' ? '\n' : ' ';
        text[i] = c;
        shadow[i] = c;
    };
    const stringChar = (i) => {
        text[i] = source[i];
        shadow[i] = source[i] === '\n' ? '\n' : ' ';
    };
    const isWord = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);

    let i = 0;
    while (i < n) {
        const ch = source[i];
        const next = source[i + 1];
        if (ch === '/' && next === '/') {
            while (i < n && source[i] !== '\n') {
                blankBoth(i);
                i += 1;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            let depth = 0; // Rust block comments nest
            while (i < n) {
                if (source[i] === '/' && source[i + 1] === '*') {
                    depth += 1;
                    blankBoth(i);
                    blankBoth(i + 1);
                    i += 2;
                    continue;
                }
                if (source[i] === '*' && source[i + 1] === '/') {
                    depth -= 1;
                    blankBoth(i);
                    blankBoth(i + 1);
                    i += 2;
                    if (depth === 0) break;
                    continue;
                }
                blankBoth(i);
                i += 1;
            }
            continue;
        }
        if (ch === '"') {
            // Raw string? r"…" / r#"…"# / br"…" — look back over the #s to an `r`
            // that is not the tail of an identifier.
            let hashes = 0;
            let j = i - 1;
            while (j >= 0 && source[j] === '#') {
                hashes += 1;
                j -= 1;
            }
            const isRaw =
                j >= 0 &&
                source[j] === 'r' &&
                (!isWord(source[j - 1]) || (source[j - 1] === 'b' && !isWord(source[j - 2])));
            keep(i);
            i += 1;
            if (isRaw) {
                const term = `"${'#'.repeat(hashes)}`;
                const end = source.indexOf(term, i);
                const stop = end === -1 ? n : end;
                while (i < stop) {
                    stringChar(i);
                    i += 1;
                }
                for (let k = 0; k < term.length && i < n; k += 1) {
                    keep(i);
                    i += 1;
                }
                continue;
            }
            while (i < n && source[i] !== '"') {
                if (source[i] === '\\' && i + 1 < n) {
                    stringChar(i);
                    stringChar(i + 1);
                    i += 2;
                    continue;
                }
                stringChar(i);
                i += 1;
            }
            if (i < n) {
                keep(i);
                i += 1;
            }
            continue;
        }
        if (ch === "'") {
            const m = CHAR_LITERAL.exec(source.slice(i, i + 12)); // '\u{10FFFF}' is 11 chars
            if (m) {
                keep(i);
                for (let k = 1; k < m[0].length - 1; k += 1) stringChar(i + k);
                keep(i + m[0].length - 1);
                i += m[0].length;
                continue;
            }
        }
        keep(i);
        i += 1;
    }
    return { text: text.join(''), shadow: shadow.join('') };
}

// `#[cfg(test)]` (plus any further attributes) followed by `mod name {` or a
// `fn name(…) … {` — the brace-matched body is blanked out of both views.
const CFG_TEST_ITEM =
    /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:mod\s+[A-Za-z_]\w*\s*\{|(?:async\s+)?fn\s+[A-Za-z_]\w*[^{;]*\{)/g;

/** Blank every #[cfg(test)] module/fn body (newlines kept) so test helpers
 *  never enter the blocking-helper set. Returns new { text, shadow }. */
export function blankCfgTestItems(text, shadow) {
    let t = text;
    let s = shadow;
    const re = new RegExp(CFG_TEST_ITEM.source, 'g');
    let m;
    while ((m = re.exec(shadow)) !== null) {
        const open = m.index + m[0].length - 1;
        const close = matchDelim(shadow, open);
        const blank = (str) =>
            str.slice(0, m.index) + str.slice(m.index, close + 1).replace(/[^\n]/g, ' ') + str.slice(close + 1);
        t = blank(t);
        s = blank(s);
        re.lastIndex = close + 1;
    }
    return { text: t, shadow: s };
}

/**
 * Extract EVERY fn declaration: [{ name, isAsync, isCommand, bodyStart, bodyEnd }]
 * (bodyStart/End are indexes into the views, braces included). Runs on the
 * shadow view so a `fn` inside a string never counts. Non-command fns matter
 * as much as commands: the blocking work usually lives in a helper
 * (search_roots, open_db, write_bundle) that a clean-looking async command
 * calls — helpers make the helper-call rule work.
 */
function extractFns(shadow) {
    const fns = [];
    const bodyStartFor = (from) => {
        let depth = 0;
        for (let i = from; i < shadow.length; i += 1) {
            const ch = shadow[i];
            if (ch === '(' || ch === '[') depth += 1;
            else if (ch === ')' || ch === ']') depth -= 1;
            else if (ch === '{' && depth === 0) return i;
            else if (ch === ';' && depth === 0) return -1; // trait method / extern decl without a body
        }
        return -1;
    };

    const fnRe = /((?:pub(?:\([^)]*\))?\s+)?)(async\s+)?fn\s+([A-Za-z_][\w]*)/g;
    let m;
    while ((m = fnRe.exec(shadow)) !== null) {
        const bodyStart = bodyStartFor(m.index + m[0].length);
        if (bodyStart === -1) continue;
        const bodyEnd = matchDelim(shadow, bodyStart);
        // Is a #[tauri::command] attribute directly above (only attributes,
        // whitespace, and at most short other attributes like pub between)?
        const before = shadow.slice(Math.max(0, m.index - 200), m.index);
        const lastAttr = before.lastIndexOf('#[tauri::command');
        let isCommand = false;
        if (lastAttr !== -1) {
            const closeBracket = before.indexOf(']', lastAttr);
            isCommand =
                closeBracket !== -1 &&
                // nothing but attributes/whitespace between the attribute and the fn.
                /^\s*(?:#\[[^\]]*\]\s*)*$/.test(before.slice(closeBracket + 1));
        }
        fns.push({ name: m[3], isAsync: Boolean(m[2]), isCommand, bodyStart, bodyEnd });
    }
    return fns;
}

/** Blocking-token hits in a fn body: [{ index, token }]. `body` keeps string
 *  contents (for inStrings tokens); `shadowBody` has them blanked. */
function blockingHits(body, shadowBody, offset) {
    const hits = [];
    for (const { re: base, inStrings } of BLOCKING_TOKENS) {
        const re = new RegExp(base.source, 'g'); // global: exec() advances lastIndex
        const haystack = inStrings ? body : shadowBody;
        let m;
        while ((m = re.exec(haystack)) !== null) {
            hits.push({ index: offset + m.index, token: m[0].trim() });
        }
    }
    return hits.sort((a, b) => a.index - b.index);
}

/** spawn_blocking regions in a (shadow) slice: [{ start, end }] — braced
 *  closure bodies, or for braceless closures (`spawn_blocking(move || f(x))`)
 *  the whole call's paren extent. */
function spawnBlockingRegions(shadowBody, offset) {
    const regions = [];
    let m;
    const re = new RegExp(SPAWN_BLOCKING.source, 'g');
    while ((m = re.exec(shadowBody)) !== null) {
        const openParen = m.index + m[0].length - 1;
        const closeParen = matchDelim(shadowBody, openParen);
        const braceIdx = shadowBody.indexOf('{', openParen);
        if (braceIdx !== -1 && braceIdx < closeParen) {
            // Braced closure body.
            const braceEnd = matchDelim(shadowBody, braceIdx);
            regions.push({ start: offset + braceIdx, end: offset + braceEnd });
        } else {
            // Braceless closure (or a bare fn arg): the call extent itself.
            regions.push({ start: offset + openParen, end: offset + closeParen });
        }
    }
    return regions;
}

const inRegions = (index, regions) => regions.some((r) => index >= r.start && index <= r.end);

/** Is there an exemption marker (with a reason) on this line or up to 3 lines
 *  above? The rawLines are the ORIGINAL source (the scanned text is
 *  comment-stripped, and the marker itself lives inside a comment). */
function exemptAtLine(rawLines, line /* 1-based */) {
    const from = Math.max(0, line - 4); // this line + up to 3 above
    return EXEMPT.test(rawLines.slice(from, line).join('\n'));
}

const callRe = (name) => new RegExp(`(?:^|[^\\w.])${name}\\s*\\(`, 'g');

/** Scan one Rust source file.
 *  @param knownBlockingHelpers non-async blocking helpers discovered so far
 *  (cross-file: with_db lives in db.rs, its callers in drive.rs/pty.rs).
 *  @param knownCleanAsyncFns async fns already proven clean (their own blocking
 *  work is inside spawn_blocking) — calls to them are compliant regions.
 *  @param knownBlockingAsyncFns async fns with unresolved blocking work of their
 *  own (upload_all reading files mid-await) — calling one from a command is a
 *  violation.
 *  @returns { violations, blockingHelpers, cleanAsyncFns, blockingAsyncFns } */
export function scanRustFile(
    relPath,
    rawSource,
    knownBlockingHelpers = new Set(),
    knownCleanAsyncFns = new Set(),
    knownBlockingAsyncFns = new Set(),
) {
    const tokens = tokenizeRust(rawSource);
    const { text, shadow } = blankCfgTestItems(tokens.text, tokens.shadow);
    const rawLines = rawSource.split(/\r?\n/);
    const fns = extractFns(shadow);
    const violations = [];

    // ── Classification pass ────────────────────────────────────────────────
    // Blocking helpers: non-async fns whose bodies contain blocking work —
    // directly, or by calling an already-known blocking helper. Async commands
    // that CALL one inherit the violation (the app_search shape: the command
    // is clean, the helper does the walking; the with_db shape: the command is
    // clean, the helper opens/queries SQLite). "Blocking" is sticky and "clean"
    // is not: a fn proven clean in an earlier round is demoted the moment one
    // of its callees turns out to block (the caller iterates to a fixed point).
    const blockingHelpers = new Set(knownBlockingHelpers);
    const cleanAsyncFns = new Set(knownCleanAsyncFns);
    const blockingAsyncFns = new Set(knownBlockingAsyncFns);
    for (const fn of fns) {
        const body = text.slice(fn.bodyStart, fn.bodyEnd);
        const shadowBody = shadow.slice(fn.bodyStart, fn.bodyEnd);
        const regions = spawnBlockingRegions(shadowBody, fn.bodyStart);
        const unresolved = blockingHits(body, shadowBody, fn.bodyStart).filter(
            (hit) => !inRegions(hit.index, regions) && !exemptAtLine(rawLines, lineOf(text, hit.index)),
        );
        if (!fn.isAsync) {
            if (unresolved.length > 0) {
                blockingHelpers.add(fn.name);
                continue;
            }
            for (const helper of blockingHelpers) {
                if (callRe(helper).test(shadowBody)) {
                    blockingHelpers.add(fn.name);
                    break;
                }
            }
        } else {
            // An async fn with unresolved blocking of its own (outside any
            // spawn_blocking) is a blocking async helper — commands awaiting it
            // inherit the violation. Clean async fns (git_blocking, the with_db
            // funnel) become "funnels": the whole extent of a call to one is
            // compliant, because everything they run goes through their own
            // spawn_blocking.
            const callsBlocking =
                unresolved.length > 0 ||
                [...blockingHelpers, ...blockingAsyncFns].some((helper) => {
                    // calls outside this fn's own spawn_blocking regions
                    const re = callRe(helper);
                    let m;
                    while ((m = re.exec(shadowBody)) !== null) {
                        const at = fn.bodyStart + m.index;
                        if (!inRegions(at, regions) && !exemptAtLine(rawLines, lineOf(text, at))) return true;
                    }
                    return false;
                });
            if (callsBlocking) {
                blockingAsyncFns.add(fn.name);
                cleanAsyncFns.delete(fn.name);
            } else if (!blockingAsyncFns.has(fn.name)) {
                cleanAsyncFns.add(fn.name);
            }
        }
    }

    // ── Violation pass: async COMMANDS only (the card's defect class; axum
    // handlers and other async entry points are classified above so commands
    // calling them stay honest, but are not themselves linted here). ────────
    for (const fn of fns) {
        if (!fn.isAsync || !fn.isCommand) continue;
        const body = text.slice(fn.bodyStart, fn.bodyEnd);
        const shadowBody = shadow.slice(fn.bodyStart, fn.bodyEnd);
        // Compliant regions: this command's spawn_blocking closures, plus the
        // full extent of calls to clean async fns (a closure handed to with_db /
        // git_blocking runs inside THEIR spawn_blocking — lexically it lives in
        // the command body, so the call extent has to count as compliant).
        const regions = spawnBlockingRegions(shadowBody, fn.bodyStart);
        for (const clean of cleanAsyncFns) {
            const re = callRe(clean);
            let m;
            while ((m = re.exec(shadowBody)) !== null) {
                const openParen = m.index + m[0].length - 1;
                const closeParen = matchDelim(shadowBody, openParen);
                regions.push({ start: fn.bodyStart + openParen, end: fn.bodyStart + closeParen });
            }
        }
        for (const hit of blockingHits(body, shadowBody, fn.bodyStart)) {
            if (inRegions(hit.index, regions)) continue;
            if (exemptAtLine(rawLines, lineOf(text, hit.index))) continue;
            violations.push(
                `${relPath}:${lineOf(text, hit.index)}: async command ${fn.name} does blocking work on the tokio worker: ${hit.token}`,
            );
        }
        // Calls to blocking helpers (sync or async), outside compliant regions.
        for (const helper of [...blockingHelpers, ...blockingAsyncFns]) {
            const re = callRe(helper);
            let m;
            while ((m = re.exec(shadowBody)) !== null) {
                const at = fn.bodyStart + m.index;
                if (inRegions(at, regions)) continue;
                if (exemptAtLine(rawLines, lineOf(text, at))) continue;
                violations.push(
                    `${relPath}:${lineOf(text, at)}: async command ${fn.name} calls blocking helper ${helper}() on the tokio worker`,
                );
            }
        }
    }
    return { violations, blockingHelpers, cleanAsyncFns, blockingAsyncFns };
}

/** Scan a Rust src root. Returns { failures } (deduped). Blocking helpers and
 *  clean/blocking async fns accumulate across files (with_db lives in db.rs;
 *  its callers are spread over drive.rs / pty.rs / drive_backup.rs), so the
 *  scan classifies in sorted file order and REPEATS until the three sets stop
 *  changing (a 3-hop chain a→b→c needs a round per hop, whichever file order
 *  the OS returns), then reports with the full cross-file knowledge. */
export function checkAsyncBlocking(root) {
    let stat;
    try {
        stat = statSync(root);
    } catch (error) {
        throw new Error(`check-async-blocking: cannot read ${root} (${error.code ?? error.message})`);
    }
    if (!stat.isDirectory()) throw new Error(`check-async-blocking: ${root} is not a directory`);

    const files = [];
    const discover = (dir) => {
        for (const entry of readdirSync(dir)) {
            const full = join(dir, entry);
            if (statSync(full).isDirectory()) discover(full);
            else if (entry.endsWith('.rs')) files.push(full);
        }
    };
    discover(root);
    files.sort();
    const sources = files.map((file) => ({
        relPath: relative(root, file).split(sep).join('/'),
        source: readFileSync(file, 'utf8'),
    }));

    // Classification rounds, to a fixed point (cap 8 — each round resolves at
    // least one more hop of a helper chain, and no real chain is that deep).
    let helpers = new Set();
    let clean = new Set();
    let blockingAsync = new Set();
    const snapshot = () =>
        [helpers, clean, blockingAsync].map((s) => [...s].sort().join(',')).join('|');
    let previous = snapshot();
    for (let round = 0; round < 8; round += 1) {
        for (const { relPath, source } of sources) {
            const r = scanRustFile(relPath, source, helpers, clean, blockingAsync);
            helpers = r.blockingHelpers;
            clean = r.cleanAsyncFns;
            blockingAsync = r.blockingAsyncFns;
        }
        const now = snapshot();
        if (now === previous) break;
        previous = now;
    }
    // Reporting pass: with the full, stable classification.
    const failures = [];
    for (const { relPath, source } of sources) {
        failures.push(...scanRustFile(relPath, source, helpers, clean, blockingAsync).violations);
    }
    return { failures: [...new Set(failures)] };
}

// Am I the entry point? Compare file URLs built by node:url, not by string
// concatenation: a checkout path containing `#`, `%` or `?` used to make the
// hand-built `file://${argv[1]}` URL differ, so the guard silently exited 0.
// argv[1] is also compared via its realpath (import.meta.url is realpath'd).
const isMain = (() => {
    const entry = process.argv[1];
    if (!entry) return false;
    const candidates = [entry];
    try {
        candidates.push(realpathSync(entry));
    } catch {
        /* unreadable entry: compare as given */
    }
    return candidates.some((p) => pathToFileURL(p).href === import.meta.url);
})();

if (isMain) {
    let result;
    try {
        result = checkAsyncBlocking(root);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
    if (result.failures.length > 0) {
        console.error(
            'check-async-blocking: async commands doing blocking work on the tokio worker — each one can starve every other async command, terminal_paste included (the v1.9.14 launch-freeze class):',
        );
        for (const f of result.failures) console.error(`  ${f}`);
        console.error(
            'check-async-blocking: move the work onto the blocking pool — tauri::async_runtime::spawn_blocking (see git_blocking / app_search in src-tauri/src) — or add `// async-blocking: exempt — <reason>` for a call that is provably non-blocking. See docs/lint-guards.md.',
        );
        process.exit(1);
    }
    console.log('check-async-blocking: every async command keeps blocking work off the tokio workers.');
}
