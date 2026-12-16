// check-unraced-invokes.mjs — fail the build on an unbounded await of a
// Tauri IPC call in a terminal/PTY/session path.
//
// 🔴 THE BUG CLASS THIS PREVENTS (the v1.14.3 hang, reproduced live
// 2026-09-01 — see docs/opencode-terminal-freeze-postmortem.md and the
// raceTimeout doc comment in src/lib/launchSubmit.ts): `await
// session.paste(task)` never resolved in the packaged app. The SYNC
// terminal_write answer path kept working, but the ASYNC command's promise
// never delivered, the turn sat on "starting opencode" for 20 minutes, the
// card froze, and Stop was inert — because NOTHING raced the await. "An
// await with neither an abort race NOR a deadline is an unbounded await,
// and every unbounded await in a turn is a hang the user can only fix by
// quitting the app."
//
// The hunt fixed the known sites by hand (`raceTimeout` everywhere in
// useLaunchTerminals). This guard makes the rule survive: any NEW await of
// a terminal/PTY/session IPC call that is not raced (raceTimeout / raceAbort
// / Promise.race-with-a-deadline) fails `npm run build`.
//
// What counts as an IPC await here (the codebase never calls invoke()
// directly in feature code — lib/pty.ts wraps every command — so the guard
// matches the wrappers too):
//   1. a direct `await invoke(...)` in a terminal-path file, or with a
//      terminal-family command name (pty_* / terminal_* / agent_*) anywhere;
//   2. `await <bridge fn>(...)` — the bridge set is DERIVED at scan time from
//      lib/pty.ts's value exports (ptySpawn, terminalWrite, agentExec,
//      terminalSessionStats, agentExecBackground, …) unioned with a hardcoded
//      fallback (for when the file is missing, e.g. a fixture tree) and with
//      lib/terminalApi.ts's IPC-facing exports (spawn*/kill*/list*/attach*/
//      reattach*). An import alias (`listTerminalSessions as
//      listTerminalSessionsBridge`) is resolved per file, so renaming the
//      import does not hide the await;
//   3. `await <session>.<method>(...)` where the receiver is named
//      `session` / `runtime.session` / `driver` and the method is one of the
//      IPC-backed handle methods (paste, key, write, getScreen, answerPrompt…);
//   4. any of the above INSIDE `await Promise.all([...])` /
//      `Promise.allSettled` / `Promise.any` — the gatherer awaits every
//      element, so one unraced bridge call hangs the whole await. Elements
//      wrapped in raceTimeout/raceAbort/Promise.race are compliant.
//
// Every `await` on a line is inspected (not just the first), and an `await`
// whose operand starts on the next line is followed there.
//
// A site is COMPLIANT when the awaited expression is itself the racer —
// raceTimeout / raceAbort / Promise.race (the repo's bounding conventions) —
// or when it carries an inline exemption WITH A REASON:
//   `// unraced-invoke: exempt — <reason>`
// on the same line or up to 3 lines above (a bare marker without a reason is
// rejected). Exemptions are for invokes that are genuinely bounded ELSEWHERE
// — e.g. agentExec, whose Rust side kills the child at timeoutMs and whose JS
// side cancels via agentKill(execId) on the turn's AbortSignal. Never exempt
// a fire-loop PTY write: race it.
//
// Fire-and-forget calls (`void ptyKill(id)`) are not awaits — never flagged.
// Returning a promise (`return invoke(...)`, `write: (d) => terminalWrite(id, d)`)
// is not an await — never flagged; bounding happens at the awaiting caller.
//
// Plain Node, no dependencies, no shell — runs the same on macOS/Windows/Linux.
// Usage: node scripts/check-unraced-invokes.mjs [srcRoot]   (default: src)

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const srcRoot = process.argv[2] ?? 'src';

// ── The lib/pty.ts bridge surface ───────────────────────────────────────────
// FALLBACK only: the authoritative set is derived from lib/pty.ts's exports at
// scan time (deriveBridgeFns), so a new bridge fn is covered the moment it is
// exported. This list is unioned in so a fixture tree with a stub pty.ts — or
// a checkout missing the file — still knows the well-known names.
export const FALLBACK_BRIDGE_FNS = [
    'ptySpawn', 'ptyWrite', 'ptyResize', 'ptyKill',
    'agentExec', 'agentKill', 'agentExecBackground', 'agentExecBackgroundStatus',
    'terminalSpawn', 'terminalSpawnCodingAgent',
    'terminalWrite', 'terminalKey', 'terminalPaste', 'terminalModes',
    'terminalResize', 'terminalKill', 'terminalState',
    'terminalSessionStats', 'terminalReportStats',
    'listTerminalSessions', 'attachTerminalSession', 'reattachTerminalSession',
    'killTerminalSession',
];

/** `export const x` / `export function x` / `export async function x` — VALUE
 *  exports only (`export type` / `export interface` never match). */
const VALUE_EXPORT = /^export\s+(?:const|let|var|function|async\s+function)\s+([A-Za-z_$][\w$]*)/gm;

/** lib/terminalApi.ts exports that are IPC-backed handles over the bridge
 *  (spawnTerminalSession, listTerminalSessions, attachTerminalSession,
 *  killTerminalSession, reattachTerminalSession, …). Selected by name prefix:
 *  the body-analysis alternative would sweep in execCommand and
 *  requestTerminalSession, whose bridge calls are bounded internally. */
const TERMINAL_API_IPC_EXPORT = /^(?:spawn|kill|list|attach|reattach)/;

/**
 * The bridge-fn set for a src root: FALLBACK ∪ lib/pty.ts value exports ∪
 * lib/terminalApi.ts IPC-facing exports. Missing files simply contribute
 * nothing (the fallback keeps the guard useful on a partial tree).
 * @returns {Set<string>}
 */
export function deriveBridgeFns(srcRoot) {
    const fns = new Set(FALLBACK_BRIDGE_FNS);
    const valueExports = (file) => {
        try {
            return [...readFileSync(file, 'utf8').matchAll(VALUE_EXPORT)].map((m) => m[1]);
        } catch {
            return [];
        }
    };
    for (const name of valueExports(join(srcRoot, 'lib', 'pty.ts'))) fns.add(name);
    for (const name of valueExports(join(srcRoot, 'lib', 'terminalApi.ts'))) {
        if (TERMINAL_API_IPC_EXPORT.test(name)) fns.add(name);
    }
    return fns;
}

// Session-handle methods that go over the Tauri IPC (AppTerminalSession).
// getOutput/getCursor stay sync/local (not IPC) — deliberately absent.
const SESSION_METHODS = new Set([
    'write', 'key', 'paste', 'modes', 'resize', 'kill',
    'getScreen', 'answerPrompt', 'isWaitingForInput',
]);

// Receivers whose <method>() calls are IPC handle calls: `session.paste(`,
// `runtime.session.key(`, `driver.key(` (terminalPromptDetect's
// PromptAnswerDriver). Anything else (term.write, screen.write, fetch…) is
// not an IPC await.
const SESSION_RECEIVER = /(?:^|\.)(?:[A-Za-z0-9_$]*[Ss]ession|driver)\.[A-Za-z0-9_$]+$/;

// Tested against the RAW source right after `invoke(` — the scanned code view
// has every string literal blanked, so the command name only exists here.
const TERMINAL_CMD = /^\s*['"`](?:pty|terminal|agent)_/;

/** A file is a terminal/PTY/session path if its name says so or it imports the bridge. */
const fileIsTerminalPath = (relPath, source) =>
    /terminal|pty|launch|session/i.test(relPath) ||
    /from ['"][^'"]*(?:\/|\.)pty['"]|from ['"][^'"]*terminalApi['"]/.test(source);

/** Module specifiers that ARE the bridge: './pty', '../lib/pty', './terminalApi'. */
const BRIDGE_MODULE = /(?:^|\/)pty$|terminalApi$/;
const NAMED_IMPORT = /import\s*(type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;

/**
 * Local names under which this file imports bridge fns from a bridge module —
 * the plain names AND the aliases (`listTerminalSessions as
 * listTerminalSessionsBridge` → `listTerminalSessionsBridge`). Parsed from the
 * RAW source: module specifiers are strings, blanked in the code view.
 * @returns {Set<string>}
 */
export function bridgeImportNames(source, bridgeFns) {
    const names = new Set();
    for (const m of source.matchAll(NAMED_IMPORT)) {
        if (m[1] || !BRIDGE_MODULE.test(m[3])) continue; // `import type {…}` / not a bridge module
        for (const spec of m[2].split(',')) {
            const s = spec.trim();
            if (!s || /^type\s/.test(s)) continue;
            const [orig, alias] = s.split(/\s+as\s+/).map((p) => p.trim());
            if (bridgeFns.has(orig)) names.add(alias ?? orig);
        }
    }
    return names;
}

// The marker MUST carry a reason: `exempt — <why>` (em dash, en dash or
// hyphen, then non-space). A bare `// unraced-invoke: exempt` is rejected.
const EXEMPT = /unraced-invoke:\s*exempt\s*[—–-]+\s*\S/i;
const RACERS = new Set(['raceTimeout', 'raceAbort', 'Promise.race']);
// Awaiting one of these awaits EVERY element: an unraced bridge call inside
// the argument list is an unraced await of that call.
const GATHERERS = new Set(['Promise.all', 'Promise.allSettled', 'Promise.any']);

/** Discover every .ts/.tsx under root (skip tests, d.ts, node_modules, dist),
 *  sorted so the report order is the same on every OS. */
function discover(dir, out = []) {
    for (const entry of readdirSync(dir).sort()) {
        if (['node_modules', 'dist', 'target', '.git'].includes(entry)) continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) discover(full, out);
        else if (/\.(ts|tsx)$/.test(entry) && !/\.d\.ts$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry))
            out.push(full);
    }
    return out;
}

/** Strip string literals and block comments from source so documentation
 *  examples (docs/DocsSection.tsx's JSX samples, prompt templates in
 *  projectContext.ts, launchSubmit's JSDoc war story) never match as code.
 *  Blank out every '…' / "…" / `…` body (escape-aware) and block-comment
 *  spans, keeping newlines so line numbers stay honest. Template-literal ${…}
 *  interpolation is blanked with the rest of the template: no real IPC await
 *  in this codebase lives inside an interpolation, and docs templates are the
 *  false-positive source this exists to kill.
 *
 *  The result has EXACTLY the source's length (every consumed char is
 *  replaced 1:1), so an index into the code view is an index into the raw
 *  source — the invoke command-name check relies on that. */
export function stripStringsAndComments(source) {
    const out = [];
    let i = 0;
    let mode = null; // null | "'" | '"' | '`' | '/*' | '//'
    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1];
        if (mode === null) {
            if (ch === "'" || ch === '"' || ch === '`') {
                mode = ch;
                out.push(ch);
            } else if (ch === '/' && next === '/') {
                mode = '//';
                out.push(ch);
            } else if (ch === '/' && next === '*') {
                mode = '/*';
                out.push('  '); // two chars consumed, two emitted — keeps positions aligned
                i += 1;
            } else out.push(ch);
        } else if (mode === '//' || mode === '/*') {
            if (mode === '//' && ch === '\n') {
                mode = null;
                out.push(ch);
            } else if (mode === '/*' && ch === '*' && next === '/') {
                mode = null;
                out.push('  ');
                i += 1;
            } else out.push(ch === '\n' ? '\n' : ' ');
        } else {
            // Inside a string literal: honor \ escapes, keep newlines.
            if (ch === '\\') {
                out.push(' ');
                if (i + 1 < source.length) out.push(source[i + 1] === '\n' ? '\n' : ' ');
                i += 1;
            } else if (ch === mode) {
                mode = null;
                out.push(ch);
            } else out.push(ch === '\n' ? '\n' : ' ');
        }
        i += 1;
    }
    return out.join('');
}

/** Index of the delimiter closing the opener at `start` ((, [ or {), or the
 *  last index when unbalanced. Runs on the code view, where strings and
 *  comments are already blank. */
function matchDelim(text, start) {
    const open = text[start];
    const close = { '(': ')', '[': ']', '{': '}' }[open];
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
        if (text[i] === open) depth += 1;
        else if (text[i] === close) {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return text.length - 1;
}

// `await` as a keyword (not `.await`, not part of an identifier).
const AWAIT_RE = /(?<![\w$.])await(?![\w$])/g;
// `callee(` / `a.b.callee(` / `callee<T>(` — sticky: matched exactly at lastIndex.
const CALLEE_AT = /([A-Za-z_$][\w$.]*)\s*(?:<[^>(]*>)?\s*\(/y;
// Every call in a slice (used inside Promise.all argument lists).
const CALL_RE = /(?<![\w$.])([A-Za-z_$][\w$.]*)\s*(?:<[^>(]*>)?\s*\(/g;
const RACER_CALL_RE = /(?<![\w$.])(?:raceTimeout|raceAbort|Promise\.race)\s*(?:<[^>(]*>)?\s*\(/g;

/** Blank the full extent of every racer call in `text` (same length back), so
 *  `Promise.all([raceTimeout(ptySpawn(o), ms), …])` counts as raced. */
function maskRacerExtents(text) {
    let out = text;
    for (const m of text.matchAll(RACER_CALL_RE)) {
        const open = m.index + m[0].length - 1;
        const close = matchDelim(text, open);
        out = out.slice(0, m.index) + out.slice(m.index, close + 1).replace(/[^\n]/g, ' ') + out.slice(close + 1);
    }
    return out;
}

/**
 * Scan one file's source and return violation descriptors.
 * @param {Set<string>} [bridgeFns] the bridge set (deriveBridgeFns); defaults to the fallback list.
 * @returns {Array<{line: number, text: string, reason: string}>}
 */
export function scanSource(relPath, source, bridgeFns = new Set(FALLBACK_BRIDGE_FNS)) {
    const code = stripStringsAndComments(source); // same length as `source`
    const rawLines = source.split(/\r?\n/);
    const lineStarts = [0];
    for (let i = 0; i < code.length; i += 1) if (code[i] === '\n') lineStarts.push(i + 1);
    /** 0-based line of an index into code/source. */
    const lineOf = (index) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= index) lo = mid;
            else hi = mid - 1;
        }
        return lo;
    };

    const inTerminalFile = fileIsTerminalPath(relPath, source);
    const fileBridge = new Set([...bridgeFns, ...bridgeImportNames(source, bridgeFns)]);
    const violations = [];
    const reported = new Set();

    /** What kind of IPC call is `dotted(` with its first argument at `argIndex`? */
    const classify = (dotted, argIndex) => {
        const fn = dotted.split('.').pop() ?? dotted;
        if (dotted === 'invoke') {
            // Direct Tauri IPC. In terminal-path files ANY invoke counts; elsewhere
            // only terminal-family commands (the guard's defect class is the
            // terminal bridge, not the whole desktop API). The command name is a
            // string — blank in `code` — so read it from the raw source.
            if (inTerminalFile) return { kind: 'invoke', fn, what: 'direct invoke() in a terminal/PTY/session path' };
            if (TERMINAL_CMD.test(source.slice(argIndex, argIndex + 64)))
                return { kind: 'invoke', fn, what: 'direct invoke() of a terminal/PTY command' };
            return null;
        }
        if (fileBridge.has(fn)) return { kind: 'bridge', fn, what: `await of the PTY bridge ${fn}()` };
        if (inTerminalFile && SESSION_METHODS.has(fn) && SESSION_RECEIVER.test(dotted)) {
            // Only in files that own the bridge or are terminal/launch paths: a
            // session-handle await elsewhere is docs sample text (DocsSection's
            // JSX code samples are raw text, not strings — nothing imports the
            // bridge there, so the file gate is the honest discriminator).
            return { kind: 'session', fn, what: `await of the session handle ${fn}()` };
        }
        return null;
    };

    /** Record a violation at `index` unless an exemption (with a reason) sits
     *  on its line, on the await's line, or up to 3 lines above the await —
     *  checked against the RAW lines, since the marker lives in a comment. */
    const report = (index, awaitIndex, reason) => {
        const line = lineOf(index);
        const awaitLine = lineOf(awaitIndex);
        const window = rawLines.slice(Math.max(0, awaitLine - 3), line + 1).join('\n');
        if (EXEMPT.test(window)) return;
        const key = `${line}:${reason}`;
        if (reported.has(key)) return;
        reported.add(key);
        violations.push({ line: line + 1, text: rawLines[line].trim(), reason });
    };

    let m;
    while ((m = AWAIT_RE.exec(code)) !== null) {
        const awaitIndex = m.index;
        // The operand may start on a later line (`await\n    terminalWrite(`).
        let p = awaitIndex + 'await'.length;
        while (p < code.length && /\s/.test(code[p])) p += 1;
        CALLEE_AT.lastIndex = p;
        const callee = CALLEE_AT.exec(code);
        if (!callee) continue;
        const dotted = callee[1];
        const openParen = p + callee[0].length - 1;

        // Compliant: the awaited expression is itself the racer.
        if (RACERS.has(dotted)) continue;

        if (GATHERERS.has(dotted)) {
            // `await Promise.all([bridge(), …])`: every element is awaited, so any
            // unraced IPC call in the argument list is an unraced await. Elements
            // that are themselves raced are masked out first.
            const closeParen = matchDelim(code, openParen);
            const args = maskRacerExtents(code.slice(openParen + 1, closeParen));
            for (const call of args.matchAll(CALL_RE)) {
                const at = openParen + 1 + call.index;
                const hit = classify(call[1], at + call[0].length);
                if (!hit) continue;
                const subject =
                    hit.kind === 'bridge' ? `bridge call inside ${dotted} (${hit.fn}())`
                    : hit.kind === 'invoke' ? `direct invoke() inside ${dotted}`
                    : `session handle ${hit.fn}() inside ${dotted}`;
                report(at, awaitIndex, `${subject} — race each element or the whole call`);
            }
            continue;
        }

        const hit = classify(dotted, openParen + 1);
        if (hit) report(p, awaitIndex, hit.what);
    }
    return violations;
}

/** Scan a src root. Returns { failures } — failures are `relPath:line: text`. */
export function checkUnracedInvokes(srcRoot) {
    let stat;
    try {
        stat = statSync(srcRoot);
    } catch (error) {
        throw new Error(`check-unraced-invokes: cannot read ${srcRoot} (${error.code ?? error.message})`);
    }
    if (!stat.isDirectory()) throw new Error(`check-unraced-invokes: ${srcRoot} is not a directory`);
    const bridgeFns = deriveBridgeFns(srcRoot);
    const failures = [];
    for (const file of discover(srcRoot)) {
        const relPath = relative(srcRoot, file).split(sep).join('/');
        const source = readFileSync(file, 'utf8');
        for (const v of scanSource(relPath, source, bridgeFns)) {
            failures.push(`${relPath}:${v.line}: ${v.reason}\n    ${v.text}`);
        }
    }
    return { failures };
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
        result = checkUnracedInvokes(srcRoot);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
    if (result.failures.length > 0) {
        console.error(
            'check-unraced-invokes: unbounded awaits of terminal/PTY/session IPC — each one is a hang the user can only fix by quitting the app (the v1.14.3 class):',
        );
        for (const f of result.failures) console.error(`  ${f}`);
        console.error(
            'check-unraced-invokes: wrap the await in raceTimeout (lib/launchSubmit.ts), or add `// unraced-invoke: exempt — <reason>` when the call is genuinely bounded elsewhere. See docs/lint-guards.md.',
        );
        process.exit(1);
    }
    console.log('check-unraced-invokes: every terminal/PTY/session await is raced or exempt.');
}
