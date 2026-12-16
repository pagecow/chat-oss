// serviceTools.js — the Agent Engine service's DEFAULT tool executor. It turns
// the caller's tool definitions into real operations on the service's own
// window.chatoss bridge (files, terminal, web, http, boards, proposeTask,
// notifications). The service is a BUILT-IN (builtIn: true), so it carries the
// built-in trust level: terminal commands run without per-command prompts
// (headless runs are still confined to the manifest's declared prefixes), and
// file access is confined to the picked roots the host seeded from the calling
// app's own picked folders.
//
// The executor is BRIDGE-INJECTED (createExecutor(bridge, opts)) so tests can
// drive it from a plain mock bridge object in a vm. Apps that want their OWN
// tool executor (e.g. the Code app's tools.js, which knows its live terminal
// pane and its worktree store) use the caller-executor mode instead: runTurn
// with executor: 'caller' publishes each tool call to the progress channel and
// the calling app answers via the answer API.

(function () {
    'use strict';

    const MAX_READ_CHARS = 60000;
    const MAX_RANGE_READ_CHARS = 8000;
    const MAX_SEARCH_LINES = 30;
    const MAX_SEARCH_CAP = 80;
    const MAX_LIST_ENTRIES = 500;
    const MAX_BINARY_CHARS = 20000;
    // How many sub-agents spawn_subagents runs at once (the host may override
    // via opts.subagentConcurrency; the model via the tool's `concurrency`).
    const DEFAULT_SUBAGENT_CONCURRENCY = 3;

    function clamp(n, lo, hi, dflt) {
        n = typeof n === 'number' && Number.isFinite(n) ? n : dflt;
        return Math.min(hi, Math.max(lo, Math.round(n)));
    }

    function isHiddenDirSegment(name) {
        return name.length > 1 && name.charAt(0) === '.';
    }

    function looksBinary(text) {
        return text.indexOf('\u0000') !== -1;
    }

    function errOf(e) {
        return e && e.message ? e.message : String(e);
    }

    function prefixLines(content, startLine) {
        const lines = String(content).replace(/\n$/, '').split('\n');
        return lines
            .map(function (l, i) { return 'L' + (startLine + i) + ': ' + l; })
            .join('\n');
    }

    function findLineOf(content, needle) {
        if (!needle) return null;
        let idx = content.indexOf(needle);
        if (idx === -1) {
            idx = content.toLowerCase().indexOf(needle.toLowerCase());
        }
        if (idx === -1) return null;
        return content.slice(0, idx).split('\n').length;
    }

    // ── Cross-platform path handling (AGENTS.md rule #9) ─────────────────────
    //
    // 🔴 The SAME location arrives spelled `C:\proj\…` (Rust PathBuf, folder
    // dialog, drag-drop) and `C:/proj/…` (git porcelain), so nothing here may
    // split, join, or compare OS paths POSIX-only. The previous version did
    // exactly that (`root.endsWith('/') ? root : root + '/'`, `p.charAt(0) ===
    // '/'`, `p.split('/')`) and regressed the documented `/C:/proj` → `C:/C:/proj`
    // bug that src/lib/codeTools.ts resolveWithin already fixed: on Windows a
    // `C:\proj\src\a.ts` argument looked RELATIVE (no leading '/'), got joined
    // under the root, and its backslashes were treated as ordinary filename
    // characters. These are hand-inlined mirrors of src/lib/paths.ts +
    // codeTools.ts — serviceTools.js is a plain sandboxed script and cannot
    // import from the app.

    function toPosixPath(p) {
        return String(p || '').replace(/\\/g, '/');
    }

    /** `C:` from `C:\proj` / `C:/proj`, else ''. */
    function driveOf(p) {
        const m = /^[a-zA-Z]:/.exec(p);
        return m ? m[0] : '';
    }

    /** True for `/unix`, `C:\win`, `C:/win`, and `\\server\share` (UNC). */
    function isAbsolutePath(p) {
        return /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(p);
    }

    /** Absolute, forward-slashed, no trailing slash, drive prefix PRESERVED
     *  (prepending '/' unconditionally is what minted "/C:/proj"). */
    function normRoot(root) {
        const posix = toPosixPath(String(root || '').trim());
        const drive = driveOf(posix);
        const parts = posix
            .slice(drive.length)
            .split('/')
            .filter(function (seg) { return seg && seg !== '.'; });
        return drive ? drive + '/' + parts.join('/') : '/' + parts.join('/');
    }

    /** Compare/Map key for an OS path: drive-lettered paths fold case (Windows
     *  is case-insensitive and the drive letter's case varies by source). */
    function pathKeyOf(p) {
        const norm = toPosixPath(p).replace(/\/+$/, '');
        return driveOf(norm) ? norm.toLowerCase() : norm;
    }

    /** Resolve a model-supplied path (relative OR absolute in either spelling)
     *  to an absolute path CONTAINED in root. Mirrors codeTools.resolveWithin. */
    function resolveWithin(root, input) {
        const rootAbs = normRoot(root);
        const rawPosix = toPosixPath(String(input || '').trim());
        if (!rawPosix) return { error: 'No path was given.' };
        const joined = isAbsolutePath(rawPosix) ? rawPosix : rootAbs + '/' + rawPosix;
        const drive = driveOf(joined);
        const parts = [];
        for (const seg of joined.slice(drive.length).split('/')) {
            if (seg === '' || seg === '.') continue;
            if (seg === '..') {
                if (!parts.length) return { error: 'The path escapes the project root (".." is not allowed).' };
                parts.pop();
                continue;
            }
            parts.push(seg);
        }
        const abs = drive + '/' + parts.join('/');
        const cmpAbs = pathKeyOf(abs);
        const cmpRoot = pathKeyOf(rootAbs);
        if (cmpAbs !== cmpRoot && cmpAbs.indexOf(cmpRoot + '/') !== 0) {
            return { error: 'The path is outside the open project folders.' };
        }
        return { abs: abs, rel: cmpAbs === cmpRoot ? '.' : abs.slice(rootAbs.length + 1) };
    }

    /** Normalize a tool path argument to a relative path inside a project root.
     *  Mirrors the Code app's safeRelPath: no ".." escapes, no absolute paths
     *  (in EITHER platform's spelling — `C:\x` is absolute too). */
    function safeRelPath(raw) {
        const p = toPosixPath(String(raw || '').trim());
        if (!p || p === '.') return { rel: '.' };
        if (isAbsolutePath(p)) {
            return { error: 'Absolute paths are not allowed here — pass a path relative to the project root.' };
        }
        const parts = [];
        for (const seg of p.split('/')) {
            if (seg === '' || seg === '.') continue;
            if (seg === '..') {
                if (!parts.length) {
                    return { error: 'The path escapes the project root (".." is not allowed).' };
                }
                parts.pop();
                continue;
            }
            parts.push(seg);
        }
        if (!parts.length) {
            return { error: 'The path is empty after normalization.' };
        }
        return { rel: parts.join('/') };
    }

    function resolveInRoot(root, rel) {
        return normRoot(root) + '/' + toPosixPath(rel);
    }

    /** Resolve a tool path argument against the turn's project roots. Absolute
     *  paths are allowed when they sit inside ANY picked root (multi-root). */
    function resolveTarget(turnCtx, raw) {
        const roots = rootsOf(turnCtx);
        if (!roots.length) {
            return { error: 'No project folder is open in this conversation — pick one first.' };
        }
        const p = String(raw || '').trim();
        if (!p || p === '.') return { abs: normRoot(roots[0]), rel: '.' };
        if (isAbsolutePath(toPosixPath(p))) {
            for (const root of roots) {
                const hit = resolveWithin(root, p);
                if (!hit.error) return hit;
            }
            return { error: 'The absolute path is outside the open project folders.' };
        }
        const norm = safeRelPath(p);
        if (norm.error) return norm;
        return resolveWithin(roots[0], norm.rel);
    }

    function rootsOf(turnCtx) {
        const t = turnCtx || {};
        let list = Array.isArray(t.projectRoots) && t.projectRoots.length
            ? t.projectRoots.slice()
            : (t.projectRoot ? [t.projectRoot] : []);
        return list.filter(Boolean);
    }

    function rootOf(turnCtx) {
        const roots = rootsOf(turnCtx);
        return roots.length ? roots[0] : null;
    }

    function requireRoot(turnCtx) {
        const root = rootOf(turnCtx);
        if (!root) return { error: 'No project folder is open in this conversation — pick one first.' };
        return { root: root };
    }

    /** The host OS, sniffed from the app frame's user agent (macOS first — a
     *  bare /win/i also matches "Darwin"). Mirrors desktop.ts detectPlatform;
     *  the bridge has no platform accessor yet, so callers may also inject
     *  `bridge.hostOs` (tests do, to exercise the cmd.exe quoting). */
    function detectHostOs(nav) {
        const source = nav || (typeof navigator !== 'undefined' ? navigator : null);
        const ua = source ? String(source.userAgent || '') + ' ' + String(source.platform || '') : '';
        if (/mac os|macintosh|darwin/i.test(ua)) return 'macos';
        if (/windows|win32|win64/i.test(ua)) return 'windows';
        if (/linux|x11|cros|android/i.test(ua)) return 'linux';
        return 'macos';
    }

    function firstToken(cmd) {
        const m = /^\s*(\S+)/.exec(String(cmd || ''));
        return m ? m[1].replace(/^['"]+|['"]+$/g, '') : '';
    }

    /** Run a list of { cwd, command, purpose } steps through terminal.exec,
     *  stopping at the first failure (unless keepGoing — a reporting command
     *  like `git log` in a fresh repo fails without invalidating the others).
     *
     *  🔴 The bridge signature is `exec(command: string, opts?: { cwd, timeoutMs,
     *  signal })` — the command is the FIRST ARGUMENT and cwd lives in opts.
     *  Passing one object stringifies to "[object Object]" and silently drops
     *  the cwd, which is exactly how worktree_status shipped broken. */
    async function runSteps(bridge, steps, timeoutMs, keepGoing) {
        const log = [];
        let ok = true;
        for (const step of steps) {
            let r;
            try {
                r = await bridge.terminal.exec(step.command, {
                    cwd: step.cwd || null,
                    timeoutMs: timeoutMs || 120000,
                });
            } catch (e) {
                log.push('$ ' + step.command + '\nError: ' + errOf(e));
                if (!keepGoing) return { ok: false, log: log };
                ok = false;
                continue;
            }
            if (r === null) {
                log.push('$ ' + step.command + '\n(denied by the user)');
                if (!keepGoing) return { ok: false, log: log };
                ok = false;
                continue;
            }
            log.push('$ ' + step.command + '\n' + (r.output || '(no output)') + '\n(exit code ' + (r.exitCode === undefined ? '?' : r.exitCode) + ')');
            if (r.exitCode !== 0) {
                if (!keepGoing) return { ok: false, log: log };
                ok = false;
            }
        }
        return { ok: ok, log: log };
    }

    /** Read the project's AGENTS.md section index (agents_index tool). */
    async function readAgentsIndex(bridge, turnCtx) {
        const root = rootOf(turnCtx);
        if (!root) return 'No project folder is open in this conversation.';
        const path = resolveInRoot(root, 'AGENTS.md');
        let content;
        try {
            content = await bridge.files.readFile(path);
        } catch (e) {
            return 'No AGENTS.md found in the project root.';
        }
        const lines = content.split('\n');
        const out = [];
        for (let i = 0; i < lines.length; i += 1) {
            const m = /^(#{1,4})\s+(.+)$/.exec(lines[i]);
            if (m) out.push('- ' + m[2] + ' (lines ' + (i + 1) + '–…)');
        }
        return out.length ? out.join('\n') : 'AGENTS.md has no headings.';
    }

    /** Read one AGENTS.md section by name (read_agents_section tool). */
    async function readAgentsSection(bridge, turnCtx, name) {
        const root = rootOf(turnCtx);
        if (!root) return 'No project folder is open in this conversation.';
        const path = resolveInRoot(root, 'AGENTS.md');
        let content;
        try {
            content = await bridge.files.readFile(path);
        } catch (e) {
            return 'No AGENTS.md found in the project root.';
        }
        const lines = content.split('\n');
        const headings = [];
        for (let i = 0; i < lines.length; i += 1) {
            const m = /^(#{1,4})\s+(.+)$/.exec(lines[i]);
            if (m) headings.push({ line: i, level: m[1].length, text: m[2] });
        }
        const q = String(name || '').toLowerCase();
        const hit = headings.find(function (h) { return h.text.toLowerCase().indexOf(q) !== -1; });
        if (!hit) return 'No AGENTS.md section matches "' + name + '".';
        const end = headings.find(function (h) { return h.line > hit.line && h.level <= hit.level; });
        const slice = lines.slice(hit.line, end ? end.line : Math.min(hit.line + 200, lines.length));
        const text = slice.join('\n');
        return text.length > 8000 ? text.slice(0, 8000) + '\n…(truncated)' : text;
    }

    /**
     * Build the service's default tool executor.
     *
     * bridge shape (all provided by the service; mocked in tests):
     *   files:  { readFile(p), readFileBinary(p), writeFile(p, data), listDir(p),
     *             search(q, {path, contextLines, caseSensitive, maxResults}) }
     *   terminal: { exec(cmd, {cwd, timeoutMs}) }  → {output,exitCode,timedOut,cancelled} | null
     *   web:    { search(q, n), fetch(url) }
     *   http:   { request({url, method, headers, body}) }  → {status, headers, body}
     *   boards: { list(), get(id), createCard(...), moveCard(...), updateCard(...),
     *             deleteCard(...), createColumn(...), addSubtask(...),
     *             updateSubtask(...), deleteSubtask(...), createLabel(...),
     *             addLabelOption(...) }
     *   proposeTask: { propose({title, description, projectRoot, worktree}) }
     *   notifications: { send({title, body}) }
     *   scopedData: { get(k), set(k, v) }
     *   headless: boolean
     *   declaredPrefixes: string[]
     *   hostOs?: 'macos' | 'windows' | 'linux' — overrides the UA sniff (tests)
     *
     * opts:
     *   publish(ev) — publish a progress event (queue_agent_task, spawn_subagent
     *                delegation in caller mode, …)
     *   spawnSubAgent(task) — the service's own sub-agent spawner (orchestrate)
     *   subagentConcurrency — how many sub-agents spawn_subagents runs at once
     */
    function createExecutor(bridge, opts) {
        opts = opts || {};
        const DECLARED_PREFIXES = (bridge.declaredPrefixes || []).slice();
        const HOST_OS = bridge.hostOs || detectHostOs();
        // NOTE: unlike the Code app's executor, the service does NOT refuse file
        // tools when the bridge is headless — the service is ALWAYS booted
        // headless by the app-to-app runtime, and its file access works whenever
        // the host seeded the calling app's picked roots (the bridge itself
        // refuses with a clear error when there are no roots).

        async function runGitSteps(steps) {
            return runSteps(bridge, steps);
        }

        return async function dispatch(name, args, turnCtx) {
            args = args || {};
            turnCtx = turnCtx || {};

            // ── files ──
            if (name === 'read_file') {
                const tgt = resolveTarget(turnCtx, args.path);
                if (tgt.error) return tgt.error;
                if (args.binary) {
                    let b64;
                    try {
                        b64 = await bridge.files.readFileBinary(tgt.abs);
                    } catch (e) {
                        return 'Error reading ' + tgt.rel + ': ' + errOf(e);
                    }
                    return b64.length > MAX_BINARY_CHARS
                        ? b64.slice(0, MAX_BINARY_CHARS) + '\n…(base64 truncated at ' + MAX_BINARY_CHARS + ' chars)'
                        : b64;
                }
                let content;
                try {
                    content = await bridge.files.readFile(tgt.abs);
                } catch (e) {
                    return 'Error reading ' + tgt.rel + ': ' + errOf(e);
                }
                if (looksBinary(content)) {
                    return 'Error: ' + tgt.rel + ' looks binary (NUL bytes). Use read_file with binary: true to read raw bytes as base64.';
                }
                if (turnCtx.readCache) {
                    const dup = turnCtx.readCache.checkDuplicate(tgt.abs, content);
                    if (dup) return dup;
                }
                const lines = content.split('\n');
                let start = args.start_line !== undefined ? clamp(args.start_line, 1, lines.length, 1) : 1;
                let end = args.end_line !== undefined ? clamp(args.end_line, 1, lines.length, lines.length) : lines.length;
                if (start > end) {
                    const t = start;
                    start = end;
                    end = t;
                }
                let out;
                if (args.start_line !== undefined || args.end_line !== undefined) {
                    const slice = lines.slice(start - 1, end).join('\n');
                    if (slice.length > MAX_RANGE_READ_CHARS) {
                        return 'Error: that line range is too large (' + slice.length + ' chars; cap ' + MAX_RANGE_READ_CHARS + '). Narrow the range or read the whole file.';
                    }
                    out = prefixLines(slice, start);
                    if (start > 1) out = '…(lines before ' + start + ' omitted; ' + (lines.length - 1) + ' lines total)\n' + out;
                    if (end < lines.length - 1) out += '\n…(lines after ' + end + ' omitted)';
                } else {
                    if (content.length > MAX_READ_CHARS) {
                        out = content.slice(0, MAX_READ_CHARS);
                        out += '\n…(truncated: file is ' + content.length + ' chars, cap ' + MAX_READ_CHARS + ' — use start_line/end_line to read the rest)';
                        out = prefixLines(out, 1);
                    } else {
                        out = prefixLines(content, 1);
                    }
                }
                if (turnCtx.readCache) turnCtx.readCache.record(tgt.abs, content, start, end);
                return out;
            }

            if (name === 'file_info') {
                const tgt = resolveTarget(turnCtx, args.path);
                if (tgt.error) return tgt.error;
                try {
                    const content = await bridge.files.readFile(tgt.abs);
                    const lines = content.split('\n');
                    return (
                        tgt.rel +
                        ': ' +
                        lines.length +
                        ' lines, ' +
                        content.length +
                        ' chars' +
                        (looksBinary(content) ? ', binary (NUL bytes)' : '') +
                        '.'
                    );
                } catch (e) {
                    return 'Error reading ' + tgt.rel + ': ' + errOf(e);
                }
            }

            if (name === 'list_dir') {
                const noPath = !args.path || String(args.path).trim() === '' || String(args.path).trim() === '.';
                const tgt = resolveTarget(turnCtx, noPath ? '.' : args.path);
                if (tgt.error) return tgt.error;
                const abs = tgt.abs;
                let entries;
                try {
                    entries = await bridge.files.listDir(abs);
                } catch (e) {
                    return 'Error listing ' + (tgt.rel === '.' ? '.' : tgt.rel) + ': ' + errOf(e);
                }
                entries = (entries || []).filter(function (e) {
                    return !(e.isDir && isHiddenDirSegment(e.name));
                });
                const dirs = entries.filter(function (e) { return e.isDir; }).sort(function (a, b) { return a.name.localeCompare(b.name); });
                const files = entries.filter(function (e) { return !e.isDir; }).sort(function (a, b) { return a.name.localeCompare(b.name); });
                const shown = dirs.concat(files).slice(0, MAX_LIST_ENTRIES);
                let out = shown
                    .map(function (e) {
                        return e.isDir ? e.name + '/' : e.name + (e.size !== undefined ? ' (' + e.size + ' bytes)' : '');
                    })
                    .join('\n');
                if (!out) out = '(empty)';
                if (entries.length > MAX_LIST_ENTRIES) out += '\n…(' + (entries.length - MAX_LIST_ENTRIES) + ' more entries hidden)';
                out += '\n(Dot-directories are hidden by design — read them by explicit path if instructed.)';
                return out;
            }

            if (name === 'search') {
                if (typeof args.query !== 'string' || !args.query) return 'Error: search needs a "query".';
                const noPath = !args.path || String(args.path).trim() === '' || String(args.path).trim() === '.';
                const tgt = resolveTarget(turnCtx, noPath ? '.' : args.path);
                if (tgt.error) return tgt.error;
                const searchPath = tgt.abs;
                let res;
                try {
                    res = await bridge.files.search(args.query, {
                        path: searchPath,
                        contextLines: clamp(args.context_lines, 0, 5, 0),
                        caseSensitive: !!args.case_sensitive,
                        maxResults: 100,
                    });
                } catch (e) {
                    return 'Error searching for "' + args.query + '": ' + errOf(e);
                }
                const matches = (res && res.matches) || [];
                if (!matches.length) return 'No matches for "' + args.query + '" in ' + (tgt.rel === '.' ? 'the project' : tgt.rel) + '.';
                const shown = matches.slice(0, MAX_SEARCH_LINES);
                let out = shown
                    .map(function (m) {
                        let line = m.path + ':' + m.lineNumber + ': ' + m.line;
                        if (m.contextBefore) line = m.contextBefore + '\n' + line;
                        if (m.contextAfter) line = line + '\n' + m.contextAfter;
                        return line;
                    })
                    .join('\n');
                if (matches.length > MAX_SEARCH_LINES) {
                    out += '\n…(' + (matches.length - MAX_SEARCH_LINES) + ' more matches hidden — narrow the query or path)';
                }
                if (res && res.truncated) out += '\n(search truncated by the OS)';
                return out;
            }

            if (name === 'write_file') {
                if (typeof args.path !== 'string' || !args.path.trim()) return 'Error: write_file needs a "path".';
                if (typeof args.content !== 'string') return 'Error: write_file needs a "content" string.';
                const tgt = resolveTarget(turnCtx, args.path);
                if (tgt.error) return tgt.error;
                try {
                    await bridge.files.writeFile(tgt.abs, args.content);
                } catch (e) {
                    return 'Error writing ' + tgt.rel + ': ' + errOf(e);
                }
                if (turnCtx.changedFiles) turnCtx.changedFiles.add(tgt.rel);
                return 'Wrote ' + tgt.rel + ' (' + args.content.length + ' chars).';
            }

            if (name === 'edit_file') {
                if (typeof args.path !== 'string' || !args.path.trim()) return 'Error: edit_file needs a "path".';
                if (typeof args.old_string !== 'string') return 'Error: edit_file needs an "old_string".';
                if (typeof args.new_string !== 'string') return 'Error: edit_file needs a "new_string".';
                const tgt = resolveTarget(turnCtx, args.path);
                if (tgt.error) return tgt.error;
                let content;
                try {
                    content = await bridge.files.readFile(tgt.abs);
                } catch (e) {
                    return 'Error reading ' + tgt.rel + ': ' + errOf(e);
                }
                const idx = content.indexOf(args.old_string);
                if (idx === -1) {
                    const line = findLineOf(content, args.old_string);
                    const hint = line !== null ? ' (closest match near line ' + line + ')' : '';
                    if (turnCtx.editRetries) turnCtx.editRetries.recordFailure(tgt.abs, line);
                    return 'Error: old_string not found in ' + tgt.rel + '.' + hint;
                }
                if (content.indexOf(args.old_string, idx + args.old_string.length) !== -1) {
                    return 'Error: old_string appears more than once in ' + tgt.rel + ' — include more surrounding context so it is unique.';
                }
                const next = content.slice(0, idx) + args.new_string + content.slice(idx + args.old_string.length);
                try {
                    await bridge.files.writeFile(tgt.abs, next);
                } catch (e) {
                    return 'Error writing ' + tgt.rel + ': ' + errOf(e);
                }
                if (turnCtx.changedFiles) turnCtx.changedFiles.add(tgt.rel);
                if (turnCtx.editRetries) turnCtx.editRetries.recordSuccess(tgt.abs);
                return 'Edited ' + tgt.rel + ' (replaced 1 occurrence).';
            }

            if (name === 'agents_index') {
                return readAgentsIndex(bridge, turnCtx);
            }

            if (name === 'read_agents_section') {
                if (typeof args.name !== 'string' || !args.name.trim()) return 'Error: read_agents_section needs a "name".';
                return readAgentsSection(bridge, turnCtx, args.name);
            }

            // ── terminal ──
            if (name === 'run_command') {
                if (typeof args.command !== 'string' || !args.command.trim()) return 'Error: run_command needs a "command".';
                const cmd = args.command.trim();
                const prefix = firstToken(cmd);
                if (bridge.headless && DECLARED_PREFIXES.indexOf(prefix) === -1) {
                    return (
                        'Blocked: "' +
                        prefix +
                        '" is not in the declared terminal command prefixes, and a headless run cannot ask for approval.'
                    );
                }
                const timeoutMs = clamp(args.timeout_ms, 1000, 600000, 120000);
                const cwd = args.cwd || rootOf(turnCtx) || null;
                let r;
                try {
                    r = await bridge.terminal.exec(cmd, { cwd: cwd, timeoutMs: timeoutMs });
                } catch (e) {
                    return 'Error running "' + cmd + '": ' + errOf(e);
                }
                if (r === null) {
                    return '$ ' + cmd + '\n(denied by the user — do not retry the same command; explain and ask the user to approve it)';
                }
                let out = '$ ' + cmd + '\n' + (r.output || '(no output)');
                if (r.timedOut) out += '\n(timed out after ' + timeoutMs + 'ms)';
                if (r.cancelled) out += '\n(cancelled by the user)';
                if (!r.timedOut && !r.cancelled) out += '\n(exit code ' + (r.exitCode === undefined ? '?' : r.exitCode) + ')';
                return out;
            }

            // ── web ──
            if (name === 'web_search') {
                if (typeof args.query !== 'string' || !args.query.trim()) return 'Error: web_search needs a "query".';
                try {
                    const results = await bridge.web.search(args.query, 5);
                    const list = (results || []).slice(0, 5);
                    if (!list.length) return 'No results for "' + args.query + '".';
                    return list
                        .map(function (r, i) { return (i + 1) + '. ' + r.title + '\n   ' + r.url + '\n   ' + truncate(r.content || '', 600); })
                        .join('\n\n');
                } catch (e) {
                    return 'Error searching the web: ' + errOf(e);
                }
            }
            if (name === 'web_fetch') {
                if (typeof args.url !== 'string' || !/^https?:\/\//.test(args.url)) {
                    return 'Error: web_fetch needs an https:// URL.';
                }
                try {
                    const page = await bridge.web.fetch(args.url);
                    return (page.title ? page.title + '\n\n' : '') + truncate(page.content || '', 10000);
                } catch (e) {
                    return 'Error fetching ' + args.url + ': ' + errOf(e);
                }
            }
            if (name === 'agent_http_request') {
                if (typeof args.url !== 'string' || !/^https?:\/\//.test(args.url)) {
                    return 'Error: agent_http_request needs an https:// URL.';
                }
                const method = (args.method || 'GET').toUpperCase();
                if (turnCtx.readOnly && method !== 'GET') {
                    return 'Blocked: ' + method + ' is a mutating request and this conversation is read-only (Plan/Ask). Only plain GET is allowed.';
                }
                try {
                    const res = await bridge.http.request({
                        url: args.url,
                        method: method,
                        headers: args.headers || undefined,
                        body: args.body !== undefined ? args.body : undefined,
                    });
                    const headerText = Object.keys(res.headers || {})
                        .slice(0, 20)
                        .map(function (k) { return k + ': ' + res.headers[k]; })
                        .join('\n');
                    return 'HTTP ' + res.status + '\n' + (headerText ? headerText + '\n\n' : '') + truncate(String(res.body || ''), 12000);
                } catch (e) {
                    return 'Error requesting ' + args.url + ': ' + errOf(e);
                }
            }

            // ── engine-level hooks ──
            if (name === 'ask_question') {
                if (typeof args.question !== 'string' || !args.question.trim()) {
                    return 'Error: ask_question needs a "question".';
                }
                const answer = await turnCtx.askUser(args.question, Array.isArray(args.options) ? args.options : undefined);
                return answer === null || answer === undefined
                    ? 'No answer (autonomous run or the user dismissed the question). Proceed with your best judgment.'
                    : 'User answered: ' + answer;
            }
            if (name === 'update_plan') {
                if (!Array.isArray(args.steps) || args.steps.length === 0) {
                    return 'Error: update_plan needs a "steps" array.';
                }
                await turnCtx.updatePlan(args.steps, args.explanation);
                return (
                    'Plan recorded (' +
                    args.steps.length +
                    ' steps: ' +
                    args.steps.filter(function (s) { return s.status === 'completed'; }).length +
                    ' completed, ' +
                    args.steps.filter(function (s) { return s.status === 'in_progress'; }).length +
                    ' in progress).'
                );
            }
            if (name === 'request_agent_mode') {
                return await turnCtx.requestAgentMode(args.requested);
            }
            if (name === 'end_conversation') {
                if (turnCtx.endTurn) turnCtx.endTurn();
                return 'Ending the conversation now.';
            }
            if (name === 'propose_task') {
                if (typeof args.title !== 'string' || !args.title.trim()) return 'Error: propose_task needs a "title".';
                if (typeof args.description !== 'string' || !args.description.trim()) return 'Error: propose_task needs a "description".';
                try {
                    const r = await bridge.proposeTask.propose({
                        title: args.title,
                        description: args.description,
                        projectRoot: args.project_root || rootOf(turnCtx) || undefined,
                        worktree: args.worktree !== false,
                    });
                    return 'Task proposed (chip id: ' + (r && r.id ? r.id : 'n/a') + '). The user can Start it from the top-right chip.';
                } catch (e) {
                    return 'Error proposing the task: ' + errOf(e);
                }
            }
            if (name === 'queue_agent_task') {
                if (typeof args.title !== 'string' || !args.title.trim()) return 'Error: queue_agent_task needs a "title".';
                if (typeof args.description !== 'string' || !args.description.trim()) return 'Error: queue_agent_task needs a "description".';
                const item = {
                    kind: 'agent-task',
                    payload: { title: args.title, description: args.description },
                    createdAt: Date.now(),
                };
                if (opts.publish) opts.publish({ kind: 'queueTask', item: item });
                return 'Task queued for the next background tick.';
            }

            // ── git worktrees ──
            if (name === 'create_worktree') {
                const root = requireRoot(turnCtx);
                if (root.error) return root.error;
                const branch = sanitizeBranch(args.branch);
                const steps = buildCreateWorktreeSteps(root.root, branch, HOST_OS);
                const r = await runGitSteps(steps);
                if (!r.ok) return r.log.join('\n');
                if (bridge.scopedData && bridge.scopedData.set) {
                    try {
                        const list = (await bridge.scopedData.get('engine.worktrees')) || [];
                        list.push({
                            branch: branch,
                            wtPath: worktreePath(root.root, branch),
                            projectRoot: root.root,
                            status: 'active',
                            createdAt: Date.now(),
                        });
                        await bridge.scopedData.set('engine.worktrees', list);
                    } catch (e) {
                        // best-effort bookkeeping
                    }
                }
                return 'Worktree created: ' + worktreePath(root.root, branch);
            }
            if (name === 'merge_worktree') {
                const root = requireRoot(turnCtx);
                if (root.error) return root.error;
                const branch = sanitizeBranch(args.branch);
                const steps = buildMergeWorktreeSteps(root.root, branch, HOST_OS);
                const r = await runGitSteps(steps);
                if (!r.ok) return r.log.join('\n');
                return 'Worktree ' + branch + ' merged into the parent checkout and removed.';
            }
            if (name === 'leave_worktree') {
                const root = requireRoot(turnCtx);
                if (root.error) return root.error;
                const branch = sanitizeBranch(args.branch);
                const steps = buildLeaveWorktreeSteps(root.root, branch, HOST_OS);
                const r = await runGitSteps(steps);
                if (!r.ok) return r.log.join('\n');
                return 'Worktree ' + branch + ' removed (branch kept).';
            }
            if (name === 'list_worktrees') {
                let stored = [];
                if (bridge.scopedData && bridge.scopedData.get) {
                    try {
                        stored = (await bridge.scopedData.get('engine.worktrees')) || [];
                    } catch (e) {
                        stored = [];
                    }
                }
                if (!stored.length) return 'No worktrees created by this engine.';
                return stored
                    .map(function (w) { return '- ' + w.branch + ' (' + w.status + '): ' + w.wtPath; })
                    .join('\n');
            }

            // ── worktree_status: git status/diff/log of a worktree ──
            // Shows the git state of a worktree (uncommitted changes, diff stat,
            // recent commits) so a killed agent's uncommitted work is visible.
            //
            // 🔴 This shipped unable to work at all. Two defects:
            //   1. it called terminal.exec with an OBJECT
            //      (`exec({ cwd, command, timeoutMs })`) where the bridge's
            //      signature is `exec(command: string, opts?: {cwd,timeoutMs,signal})`
            //      — so the command was `[object Object]` and `cwd` was dropped
            //      entirely, i.e. every command ran in the wrong directory (if at
            //      all) and reported another worktree's state.
            //   2. it declared `var sanitizeBranch = …` INSIDE dispatch, and
            //      `var` hoists to the whole function — so the module-level
            //      sanitizeBranch was shadowed by `undefined` for EVERY branch of
            //      the dispatch chain, and create_worktree / merge_worktree /
            //      leave_worktree threw "sanitizeBranch is not a function".
            // Both are why nothing worktree-related worked. Never re-declare a
            // module helper's name with `var` inside dispatch.
            if (name === 'worktree_status') {
                const statusSteps = function (cwd, label) {
                    return [
                        { cwd: cwd, command: 'git status --short', purpose: 'uncommitted changes in ' + label },
                        { cwd: cwd, command: 'git diff --stat', purpose: 'diff stat in ' + label },
                        { cwd: cwd, command: 'git log --oneline -3', purpose: 'recent commits in ' + label },
                    ];
                };
                // An explicit folder (a worktree this engine did not create — the
                // caller-executor apps make their own). Confined to a picked root.
                if (typeof args.path === 'string' && args.path.trim()) {
                    const tgt = resolveTarget(turnCtx, args.path);
                    if (tgt.error) return tgt.error;
                    const r = await runSteps(bridge, statusSteps(tgt.abs, tgt.abs), 30000, true);
                    return 'Worktree folder ' + tgt.abs + '\n' + r.log.join('\n');
                }
                let allRecords = [];
                if (bridge.scopedData && bridge.scopedData.get) {
                    try { allRecords = (await bridge.scopedData.get('engine.worktrees')) || []; } catch (e) { allRecords = []; }
                }
                if (!allRecords.length) {
                    return 'No worktrees created by this engine. Pass "path" to inspect a worktree folder created elsewhere.';
                }
                // If a branch is given, report just that one. Otherwise report all.
                const branchArg = args.branch ? sanitizeBranch(args.branch) : null;
                const targets = branchArg
                    ? allRecords.filter(function (w) { return w.branch === branchArg; })
                    : allRecords;
                if (!targets.length) {
                    return (
                        'Error: no worktree record for branch "' + branchArg + '". Known branches: ' +
                        allRecords.map(function (w) { return w.branch; }).join(', ') + '.'
                    );
                }
                const reports = [];
                for (const wt of targets) {
                    // 🔴 cwd is the WORKTREE folder — without it every command
                    // reports the main checkout's state instead.
                    const r = await runSteps(bridge, statusSteps(wt.wtPath, wt.branch), 30000, true);
                    reports.push('Worktree ' + wt.branch + ' at ' + wt.wtPath + '\n' + r.log.join('\n'));
                }
                return reports.join('\n────\n');
            }

            // ── sub-agents (Orchestrate) ──
            if (name === 'spawn_subagent') {
                if (typeof args.title !== 'string' || !args.title.trim()) return 'Error: spawn_subagent needs a "title".';
                if (typeof args.description !== 'string' || !args.description.trim()) return 'Error: spawn_subagent needs a "description".';
                if (turnCtx.spawnSubAgent) {
                    try {
                        const summary = await turnCtx.spawnSubAgent({
                            title: args.title,
                            description: args.description,
                            worktree: args.worktree !== false,
                        });
                        return 'Sub-agent finished: ' + summary;
                    } catch (e) {
                        return 'Error running the sub-agent: ' + errOf(e);
                    }
                }
                return 'Error: sub-agents are not available in this run.';
            }

            // ── batch sub-agent spawn (spawn_subagents) ──
            // ONE call spawns ALL tasks with bounded concurrency, so the orchestrator
            // can never "stop after spawning 1 of N" — it makes a single call and every
            // task is launched. Mirrors the Code app's orchestrationHandlers.ts batch tool.
            if (name === 'spawn_subagents') {
                const tasks = args.tasks;
                if (!Array.isArray(tasks) || tasks.length === 0) return 'Error: spawn_subagents needs a non-empty "tasks" array.';
                for (let i = 0; i < tasks.length; i += 1) {
                    const t = tasks[i];
                    if (!t || typeof t.title !== 'string' || !t.title.trim()) return 'Error: spawn_subagents task at index ' + i + ' is missing a non-empty "title".';
                    if (typeof t.description !== 'string' || !t.description.trim()) return 'Error: spawn_subagents task at index ' + i + ' is missing a non-empty "description".';
                }
                if (!turnCtx.spawnSubAgent) return 'Error: sub-agents are not available in this run.';
                const concurrency = Math.max(
                    1,
                    Math.min(6, Number(args.concurrency) || Number(opts.subagentConcurrency) || DEFAULT_SUBAGENT_CONCURRENCY),
                );
                // 🔴 A bounded WORKER POOL, not waves. The shipped version sliced
                // the tasks into chunks of `concurrency` and awaited
                // Promise.all(wave) before starting the next chunk — so ONE slow
                // sub-agent blocked every later task, which is the exact
                // serialization the batch tool exists to remove (with 4 tasks at
                // concurrency 2, task 3 could not start until BOTH of tasks 1–2
                // had finished). Here each worker takes the next index the moment
                // it frees up, so `concurrency` sub-agents are in flight until the
                // queue drains. Results stay in TASK order (indexed writes), so
                // the combined report always matches the tasks array.
                const results = new Array(tasks.length);
                let nextIndex = 0;
                const worker = async function () {
                    for (;;) {
                        const idx = nextIndex;
                        nextIndex += 1;
                        if (idx >= tasks.length) return;
                        const task = tasks[idx];
                        try {
                            results[idx] = await turnCtx.spawnSubAgent({
                                title: task.title,
                                description: task.description,
                                worktree: task.worktree !== false,
                            });
                        } catch (e) {
                            results[idx] = 'Error: ' + errOf(e);
                        }
                    }
                };
                const workers = [];
                for (let w = 0; w < Math.min(concurrency, tasks.length); w += 1) workers.push(worker());
                await Promise.all(workers);
                return results.map(function (r, idx) {
                    const summary = (typeof r === 'string') ? r.slice(0, 200) : (r && r.summary ? String(r.summary).slice(0, 200) : (r && r.error ? 'Error: ' + r.error : 'spawned'));
                    return (idx + 1) + '. ' + tasks[idx].title + ' — ' + summary;
                }).join('\n');
            }

            // ── Kanban boards ──
            const needBoards = function () {
                if (!bridge.boards) return 'Error: board tools are unavailable in this run.';
                return null;
            };

            // Compact one-line-per-card form for a get_board result that would
            // serialize over 200k chars: every column and card title survives with
            // count summaries (subtasks x/y, comments n, attachments n), per-card
            // JSON detail is elided. The header tells the model to read a single
            // column in full via get_board's column_id argument. Inline serializer
            // (serviceTools.js is a plain sandboxed file — it must not import from
            // the app's useKanbanStore).
            const compactBoard = function (board) {
                const lines = [
                    '# Board: ' + board.name,
                    '',
                    'Board is large — call get_board with column_id to read a single column in full detail.',
                ];
                const columns = Array.isArray(board.columns) ? board.columns : [];
                if (!columns.length) {
                    lines.push('', '_(no columns yet)_');
                    return lines.join('\n');
                }
                for (const col of columns) {
                    const cards = Array.isArray(col.cards) ? col.cards : [];
                    lines.push('', '## ' + col.name + ' (' + cards.length + ')');
                    if (!cards.length) {
                        lines.push('- (empty)');
                        continue;
                    }
                    for (const card of cards) {
                        const counts = [];
                        const subs = Array.isArray(card.subtasks) ? card.subtasks : [];
                        if (subs.length) {
                            let done = 0;
                            for (const s of subs) if (s && s.completed) done += 1;
                            counts.push('subtasks ' + done + '/' + subs.length);
                        }
                        const comments = Array.isArray(card.comments) ? card.comments : [];
                        if (comments.length) counts.push('comments ' + comments.length);
                        const atts = Array.isArray(card.attachments) ? card.attachments : [];
                        if (atts.length) counts.push('attachments ' + atts.length);
                        lines.push('- ' + card.title + (counts.length ? ' (' + counts.join(', ') + ')' : ''));
                    }
                }
                return lines.join('\n');
            };
            if (name === 'list_boards') {
                const e = needBoards();
                if (e) return e;
                try {
                    const boards = await bridge.boards.list();
                    if (!boards.length) return 'No boards.';
                    return boards.map(function (b) { return '- ' + b.name + ' (id: ' + b.id + ')'; }).join('\n');
                } catch (err) {
                    return 'Error listing boards: ' + errOf(err);
                }
            }
            if (name === 'get_board') {
                const e = needBoards();
                if (e) return e;
                try {
                    const board = await bridge.boards.get(args.board_id);
                    const columns = Array.isArray(board && board.columns) ? board.columns : [];

                    // card_id drill-in: ONE card's JSON (plus its column id/name) —
                    // the smallest useful slice once the model knows the board.
                    if (args.card_id !== undefined) {
                        const cardId = String(args.card_id);
                        for (const col of columns) {
                            const cards = Array.isArray(col.cards) ? col.cards : [];
                            const card = cards.find(function (c) { return c && String(c.id) === cardId; });
                            if (card) {
                                return JSON.stringify({
                                    id: card.id,
                                    title: card.title,
                                    description: card.description,
                                    columnId: col.id,
                                    columnName: col.name,
                                    done: !!card.completed,
                                    subtasks: card.subtasks || [],
                                    comments: card.comments || [],
                                    attachments: card.attachments || [],
                                }, null, 2);
                            }
                        }
                        return 'Error: no card with id "' + cardId + '" on this board.';
                    }

                    // column_id / column-name drill-in: the board's FULL column list
                    // stays intact (the model still sees the board structure) but only
                    // the target column's cards are populated, with full per-card JSON
                    // detail.
                    const columnRef =
                        args.column_id !== undefined
                            ? String(args.column_id)
                            : args.column !== undefined
                              ? String(args.column)
                              : null;
                    if (columnRef !== null) {
                        const col = columns.find(function (c) {
                            return (
                                c.id === columnRef ||
                                (c.name !== undefined && String(c.name).toLowerCase() === columnRef.toLowerCase())
                            );
                        });
                        if (!col) return 'Error: no column with id/name "' + columnRef + '" on this board.';
                        const sliced = {
                            id: board.id,
                            name: board.name,
                            labels: board.labels || [],
                            columns: columns.map(function (c) {
                                if (c.id === col.id) return c; // the target column in full detail
                                return { id: c.id, name: c.name, cards: [] }; // structure intact, cards elided
                            }),
                        };
                        return JSON.stringify(sliced, null, 2);
                    }

                    // No slice args: the full board JSON, but a board that would
                    // serialize over 200k chars comes back compact instead — every
                    // column and card title survives, so the model can still plan and
                    // drill in with column_id. (The engine also runs results through
                    // capToolResult's 200k get_board cap.)
                    const full = JSON.stringify(board, null, 2);
                    if (full.length <= 200000) return full;
                    return compactBoard(board);
                } catch (err) {
                    return 'Error reading the board: ' + errOf(err);
                }
            }
            if (name === 'create_card' || name === 'add_card') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.createCard(args.board_id, {
                        title: args.title,
                        description: args.description,
                        columnId: args.column_id,
                    });
                    return 'Card created (id: ' + id + ').';
                } catch (err) {
                    return 'Error creating the card: ' + errOf(err);
                }
            }
            if (name === 'move_card') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.moveCard(args.board_id, args.card_id, args.to_column_id, args.to_index);
                    return 'Card moved.';
                } catch (err) {
                    return 'Error moving card: ' + errOf(err);
                }
            }
            if (name === 'update_card') {
                const e = needBoards();
                if (e) return e;
                try {
                    const fields = {};
                    if (args.title !== undefined) fields.title = args.title;
                    if (args.description !== undefined) fields.description = args.description;
                    if (args.done !== undefined) fields.done = args.done;
                    await bridge.boards.updateCard(args.board_id, args.card_id, fields);
                    return 'Card updated.';
                } catch (err) {
                    return 'Error updating card: ' + errOf(err);
                }
            }
            if (name === 'delete_card') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteCard(args.board_id, args.card_id);
                    return 'Card deleted.';
                } catch (err) {
                    return 'Error deleting card: ' + errOf(err);
                }
            }
            if (name === 'create_column' || name === 'add_column') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.createColumn(args.board_id, { name: args.name });
                    return 'Column created (id: ' + id + ').';
                } catch (err) {
                    return 'Error creating column: ' + errOf(err);
                }
            }
            if (name === 'add_subtask') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.addSubtask(args.board_id, args.card_id, args.title);
                    return 'Subtask added (id: ' + id + ').';
                } catch (err) {
                    return 'Error adding subtask: ' + errOf(err);
                }
            }
            if (name === 'update_subtask') {
                const e = needBoards();
                if (e) return e;
                try {
                    const fields = {};
                    if (args.title !== undefined) fields.title = args.title;
                    if (args.completed !== undefined) fields.completed = args.completed;
                    await bridge.boards.updateSubtask(args.board_id, args.card_id, args.subtask_id, fields);
                    return 'Subtask updated.';
                } catch (err) {
                    return 'Error updating subtask: ' + errOf(err);
                }
            }
            if (name === 'delete_subtask') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteSubtask(args.board_id, args.card_id, args.subtask_id);
                    return 'Subtask deleted.';
                } catch (err) {
                    return 'Error deleting subtask: ' + errOf(err);
                }
            }
            if (name === 'create_label') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.createLabel(args.board_id, args.name);
                    return 'Label created (id: ' + id + ').';
                } catch (err) {
                    return 'Error creating label: ' + errOf(err);
                }
            }
            if (name === 'add_label_option') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.addLabelOption(args.board_id, args.label_id, args.name);
                    return 'Label option added (id: ' + id + ').';
                } catch (err) {
                    return 'Error adding label option: ' + errOf(err);
                }
            }

            // ── 🔴 FULL BOARD PARITY WITH THE BRIDGE ─────────────────────────
            // Everything below was MISSING while window.chatoss.boards had it
            // all along, so every app running on this engine (Term Coder
            // included) was told "there is no way to delete a Kanban column".
            // The engine's board dispatch must mirror the bridge's boards API
            // one-for-one; a tool the bridge can do but the engine cannot
            // dispatch is a capability the platform silently withholds.
            if (name === 'delete_column') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteColumn(args.board_id, args.column_id);
                    return 'Column deleted (its cards went with it).';
                } catch (err) {
                    return 'Error deleting column: ' + errOf(err);
                }
            }
            if (name === 'rename_column') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.renameColumn(args.board_id, args.column_id, args.name);
                    return 'Column renamed.';
                } catch (err) {
                    return 'Error renaming column: ' + errOf(err);
                }
            }
            if (name === 'reorder_columns') {
                const e = needBoards();
                if (e) return e;
                try {
                    const order = Array.isArray(args.ordered_column_ids) ? args.ordered_column_ids : [];
                    await bridge.boards.reorderColumns(args.board_id, order);
                    return 'Columns reordered.';
                } catch (err) {
                    return 'Error reordering columns: ' + errOf(err);
                }
            }
            if (name === 'create_board') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.createBoard(args.name || undefined, args.folder_id || null);
                    return 'Board created (id: ' + id + ').';
                } catch (err) {
                    return 'Error creating board: ' + errOf(err);
                }
            }
            if (name === 'delete_board') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteBoard(args.board_id);
                    return 'Board deleted.';
                } catch (err) {
                    return 'Error deleting board: ' + errOf(err);
                }
            }
            if (name === 'rename_label') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.renameLabel(args.board_id, args.label_id, args.name);
                    return 'Label renamed.';
                } catch (err) {
                    return 'Error renaming label: ' + errOf(err);
                }
            }
            if (name === 'delete_label') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteLabel(args.board_id, args.label_id);
                    return 'Label deleted.';
                } catch (err) {
                    return 'Error deleting label: ' + errOf(err);
                }
            }
            if (name === 'update_label_option') {
                const e = needBoards();
                if (e) return e;
                try {
                    const fields = {};
                    if (typeof args.name === 'string') fields.name = args.name;
                    if (typeof args.color === 'string') fields.color = args.color;
                    await bridge.boards.updateLabelOption(args.board_id, args.label_id, args.option_id, fields);
                    return 'Label option updated.';
                } catch (err) {
                    return 'Error updating label option: ' + errOf(err);
                }
            }
            if (name === 'delete_label_option') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteLabelOption(args.board_id, args.label_id, args.option_id);
                    return 'Label option deleted.';
                } catch (err) {
                    return 'Error deleting label option: ' + errOf(err);
                }
            }
            if (name === 'set_card_label') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.setCardLabel(args.board_id, args.card_id, args.label_id, args.option_id);
                    return 'Label set on the card.';
                } catch (err) {
                    return 'Error setting the card label: ' + errOf(err);
                }
            }
            if (name === 'clear_card_label') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.clearCardLabel(args.board_id, args.card_id, args.label_id);
                    return 'Label cleared from the card.';
                } catch (err) {
                    return 'Error clearing the card label: ' + errOf(err);
                }
            }
            if (name === 'add_comment') {
                const e = needBoards();
                if (e) return e;
                try {
                    const id = await bridge.boards.addComment(args.board_id, args.card_id, args.text);
                    return 'Comment added (id: ' + id + ').';
                } catch (err) {
                    return 'Error adding comment: ' + errOf(err);
                }
            }
            if (name === 'update_comment' || name === 'edit_comment') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.updateComment(args.board_id, args.card_id, args.comment_id, args.text);
                    return 'Comment updated.';
                } catch (err) {
                    return 'Error updating comment: ' + errOf(err);
                }
            }
            if (name === 'delete_comment') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.deleteComment(args.board_id, args.card_id, args.comment_id);
                    return 'Comment deleted.';
                } catch (err) {
                    return 'Error deleting comment: ' + errOf(err);
                }
            }
            if (name === 'remove_attachment') {
                const e = needBoards();
                if (e) return e;
                try {
                    await bridge.boards.removeAttachment(args.board_id, args.card_id, args.attachment_id);
                    return 'Attachment removed.';
                } catch (err) {
                    return 'Error removing attachment: ' + errOf(err);
                }
            }

            // ── live terminal supervision ──
            // The service has no terminal PANE of its own (the calling app's
            // Terminal pane lives in the calling app's frame) — be honest.
            if (name === 'term_status' || name === 'term_paste' || name === 'term_key' || name === 'term_kill') {
                return 'No live terminal session in the engine service — the calling app\'s Terminal pane is not reachable from here. Use run_command for one-shot commands, or use the caller-executor mode so the calling app supervises its own terminal.';
            }

            return 'Error: unknown tool ' + name + '.';
        };
    }

    // Local pure helpers (mirror the engine's — kept here so the executor
    // works standalone in tests without window.CodeEngine).
    function truncate(s, n) {
        s = String(s || '');
        return s.length > n ? s.slice(0, n) + '…' : s;
    }

    function sanitizeBranch(name) {
        let s = String(name || 'task')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^[.-]+/, '')
            .replace(/[.-]+$/, '');
        if (!s) s = 'task';
        if (s.startsWith('chatoss/')) s = s.slice('chatoss/'.length);
        return s.slice(0, 80);
    }

    /** Forward-slashed, no trailing separator, drive prefix preserved — git
     *  accepts forward slashes on Windows, mixed separators it mangles. */
    function worktreePath(projectRoot, branch) {
        return normRoot(projectRoot) + '/.chatoss/worktrees/' + branch;
    }

    /** 🔴 Shell-quote for the HOST's shell: terminal.exec runs `sh -c` on
     *  macOS/Linux and `cmd /C` on Windows, and cmd passes single quotes through
     *  LITERALLY (so git received a folder name starting with `'`). cmd wants
     *  double quotes with `"` doubled. Mirrors shellQuoteForPlatform
     *  (src/code/WorktreesPage.tsx). */
    function quoteArg(s, os) {
        const raw = String(s);
        if ((os || detectHostOs()) === 'windows') return '"' + raw.replace(/"/g, '""') + '"';
        return "'" + raw.replace(/'/g, "'\\''") + "'";
    }

    function buildCreateWorktreeSteps(projectRoot, branch, os) {
        os = os || detectHostOs();
        return [
            {
                cwd: normRoot(projectRoot),
                command:
                    'git worktree add ' + quoteArg(worktreePath(projectRoot, branch), os) + ' -b ' + quoteArg(branch, os),
                purpose: 'create worktree ' + branch,
            },
        ];
    }

    function buildMergeWorktreeSteps(projectRoot, branch, os) {
        os = os || detectHostOs();
        const root = normRoot(projectRoot);
        const wt = worktreePath(projectRoot, branch);
        return [
            { cwd: root, command: 'git merge ' + quoteArg(branch, os) + ' --no-edit', purpose: 'merge branch into parent' },
            { cwd: root, command: 'git worktree remove ' + quoteArg(wt, os), purpose: 'remove worktree folder' },
            { cwd: root, command: 'git branch -d ' + quoteArg(branch, os), purpose: 'delete merged branch' },
        ];
    }

    function buildLeaveWorktreeSteps(projectRoot, branch, os) {
        os = os || detectHostOs();
        return [
            {
                cwd: normRoot(projectRoot),
                command: 'git worktree remove ' + quoteArg(worktreePath(projectRoot, branch), os),
                purpose: 'remove worktree folder (branch kept)',
            },
        ];
    }

    // Every tool name the dispatch chain above handles. This is the registry the
    // service validates advertised tool definitions against (see validateToolRegistry
    // in app.js): a tool DECLARED to the model but missing from this set falls
    // through the chain and returns 'Error: unknown tool <name>' with no hint.
    // Keep this list an exact mirror of the dispatch branches above — including
    // aliases (create_card/add_card, create_column/add_column) — so a branch added
    // or removed here is immediately visible to the validation.
    const HANDLED_TOOL_NAMES = new Set([
        'read_file', 'file_info', 'list_dir', 'search', 'write_file', 'edit_file',
        'agents_index', 'read_agents_section', 'run_command',
        'web_search', 'web_fetch', 'agent_http_request',
        'ask_question', 'update_plan', 'request_agent_mode', 'end_conversation',
        'propose_task', 'queue_agent_task',
        'create_worktree', 'merge_worktree', 'leave_worktree', 'list_worktrees', 'worktree_status',
        'spawn_subagent', 'spawn_subagents',
        'list_boards', 'get_board',
        'create_board', 'delete_board',
        'create_card', 'add_card', 'move_card', 'update_card', 'delete_card',
        'create_column', 'add_column', 'rename_column', 'delete_column', 'reorder_columns',
        'add_subtask', 'update_subtask', 'delete_subtask',
        'create_label', 'rename_label', 'delete_label',
        'add_label_option', 'update_label_option', 'delete_label_option',
        'set_card_label', 'clear_card_label',
        'add_comment', 'update_comment', 'edit_comment', 'delete_comment',
        'remove_attachment',
        'term_status', 'term_paste', 'term_key', 'term_kill',
    ]);

    const ServiceTools = {
        createExecutor: createExecutor,
        handledToolNames: function () { return HANDLED_TOOL_NAMES; },
        safeRelPath: safeRelPath,
        resolveInRoot: resolveInRoot,
        // 🔴 Exported so the HOST can key the engine's read cache / edit-retry
        // tracker on the SAME resolved path the default executor uses, even in
        // caller-executor mode (see app.js). Without one shared resolver those
        // two reliability mechanisms silently stop matching.
        resolveTarget: resolveTarget,
        resolveWithin: resolveWithin,
        normRoot: normRoot,
        pathKeyOf: pathKeyOf,
        detectHostOs: detectHostOs,
        truncate: truncate,
        sanitizeBranch: sanitizeBranch,
        worktreePath: worktreePath,
        buildCreateWorktreeSteps: buildCreateWorktreeSteps,
        buildMergeWorktreeSteps: buildMergeWorktreeSteps,
        buildLeaveWorktreeSteps: buildLeaveWorktreeSteps,
    };

    if (typeof window !== 'undefined') window.ServiceTools = ServiceTools;
    if (typeof globalThis !== 'undefined') globalThis.ServiceTools = ServiceTools;
    if (typeof module !== 'undefined' && module.exports) module.exports = ServiceTools;
})();
