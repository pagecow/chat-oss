// engine.js — the PLATFORM agent engine, hosted by the built-in Agent Engine
// service (com.chatoss.engine). Pure JavaScript with no bridge calls of its
// own: it reimplements the built-in Code engine's core semantics
// (src/code/useChat.ts + src/lib/fileReadCache.ts + src/lib/editRetryTracker.ts
// + src/lib/compaction.ts + src/lib/codeTools.ts) on top of an injected chat
// bridge, so it is fully drivable from a plain object in a test (mock bridge
// in a vm) as well as from window.chatoss.chat in the service.
//
// This is the ONE battle-tested engine that Code, Create, Term Coder, and any
// coding app plug into via the app-to-app API
// (window.chatoss.apps.call('com.chatoss.engine', 'runTurn', …)) instead of
// each reimplementing ~5-8k lines. The hook design is deliberate: the engine
// takes executeTool / verify / askUser / updatePlan / spawnSubAgent as
// INJECTED hooks, so the service can supply its default executor while a
// calling app that wants its own tool executor can still drive the loop
// through the caller-executor mode (see app.js).
//
//   • Modes: Agent (full tools) / Auto (Agent's toolset, autonomous commands) /
//     Plan (read-only tools + plan first) / Ask (read-only investigation +
//     read-only shell commands) / Orchestrate (agent tools + spawn_subagent).
//   • The multi-round tool loop: chat.runTurn streams, tool calls are executed
//     by an injected executor, results are recorded as replayTurns (honesty),
//     and the engine re-primes the model for verification fixes.
//   • The verify gate: after file changes in Agent/Orchestrate mode, an
//     injected verifier runs (tsc --noEmit in the service); on failure the
//     engine pushes the error back and continues the turn (max 2 verify rounds).
//   • Compaction: old turns are summarized into conversation.compaction and
//     replayed as a summary block; recent turns stay verbatim.
//   • FileReadCache: duplicate reads of an unchanged file in one tool batch
//     return a short "[unchanged …]" hit instead of the full content.
//   • EditRetryTracker: 3 failed edit_file attempts on one path trip a
//     circuit breaker — further edits are refused until the file is re-read.

(function () {
    'use strict';

    // ── Modes ─────────────────────────────────────────────────────────────────
    // 🔴 FIVE modes, matching the built-in engine's CodeMode
    // (src/code/codeEngineTypes.ts). Agent, Auto and Orchestrate are all
    // FULL-TOOLS modes — Auto differs from Agent only in COMMAND APPROVAL (it
    // never pauses for a per-command prompt) and in the worktree completion
    // policy (auto-land when done). 'auto' was missing here, and because
    // toolsForMode's fallback branch is the read-only Plan filter, a caller
    // passing mode:'auto' silently lost every write tool — the agent could
    // read but never edit, run a command, or spawn. Any new full-tools mode
    // must be added to toolsForMode's first branch, never left to fall through.
    const MODES = ['agent', 'auto', 'plan', 'ask', 'orchestrate'];

    const MODE_LABEL = {
        agent: 'Agent',
        auto: 'Auto',
        plan: 'Plan',
        ask: 'Ask',
        orchestrate: 'Orchestrate',
    };

    const MODE_DESCRIPTION = {
        agent: 'Full tools: read, edit, run commands, verify.',
        auto: 'Full tools, autonomous: commands run without asking, and finished worktrees are landed.',
        plan: 'Read-only: investigate and produce a plan (update_plan) before any change.',
        ask: 'Read-only: full investigation tools (files, search, boards, web) plus read-only shell commands — no changes.',
        orchestrate: 'Decompose into parallel sub-agents in git worktrees, then merge.',
    };

    /** Plan/Ask are read-only. Every mutating tool is gated. */
    function isReadOnlyMode(mode) {
        return mode === 'plan' || mode === 'ask';
    }

    /** Agent / Auto / Orchestrate: the modes that get the whole toolset. */
    function isFullToolsMode(mode) {
        return mode === 'agent' || mode === 'auto' || mode === 'orchestrate';
    }

    // Tool-name sets (must stay in lockstep with the definitions in tools.js).
    // Ask mode: the FULL read-only toolset (same as Plan) PLUS run_command,
    // which the read-only gate restricts to non-mutating commands. The old
    // ASK_TOOL_NAMES set (web tools only) left Ask unable to read files,
    // search, or list directories — the agent had to beg for a mode switch
    // just to investigate, which is exactly what Ask mode exists to avoid.

    // Write/mutating tools. Plan mode is ALL tools minus these; a write tool
    // called in Plan/Ask gets the blocked result + the read-only banner.
    // run_command is the one exception: Ask mode advertises it and the
    // read-only gate runs only non-mutating commands (see commandBlockReason).
    const WRITE_TOOL_NAMES = new Set([
        'write_file',
        'edit_file',
        'run_command',
        'create_worktree',
        'merge_worktree',
        'leave_worktree',
        'spawn_subagent', 'spawn_subagents',
        'propose_task',
        'queue_agent_task',
        'move_card',
        'update_card',
        'create_card',
        'add_card',
        'create_column',
        'add_column',
        'delete_card',
        'add_subtask',
        'update_subtask',
        'delete_subtask',
        'create_label',
        'add_label_option',
        'term_spawn',
        'term_paste',
        'term_key',
        'term_kill',
    ]);

    function isWriteTool(name) {
        return WRITE_TOOL_NAMES.has(name);
    }

    /** Gate the tool set per mode. Agent/Auto/Orchestrate get everything. */
    function toolsForMode(mode, defs) {
        if (!Array.isArray(defs)) return [];
        if (isFullToolsMode(mode)) return defs;
        if (mode === 'ask') {
            // Ask mode: the FULL read-only toolset (same as Plan) PLUS
            // run_command, which the read-only gate restricts to non-mutating
            // commands. web_search/web_fetch/request_agent_mode/end_conversation
            // are not write tools, so the Plan filter already keeps them.
            return defs.filter(function (d) {
                const name = d.function.name;
                return name === 'run_command' || !WRITE_TOOL_NAMES.has(name);
            });
        }
        // Plan: read-only tools (everything except writes).
        return defs.filter(function (d) { return !WRITE_TOOL_NAMES.has(d.function.name); });
    }

    // ── The Ask-mode shell gate (read-only commands only) ─────────────────────
    //
    // 🔴 Ported from the built-in engine's command gates — must stay in
    // lockstep with src/lib/commandSafety.ts (riskyCommandReason +
    // mutativeCommandReason) and src/lib/commandAllowlist.ts (commandSegments).
    // The built-in Agent mode runs a command unasked only when BOTH gates
    // return null; Ask mode applies the same classification, but instead of
    // pausing for approval on a mutating/risky command it returns the blocked
    // result + read-only banner (there is no approval card in Ask mode — a
    // mutating command must never execute, and the banner offers the one-click
    // switch to Agent). Matching mirrors the segment splitting so ONE risky or
    // mutative segment taints a compound command (`git status && rm -rf src`
    // must be blocked even though `git status` is benign).

    /** Split a command on && / || / ; / single & (cmd.exe's separator). */
    function commandSegments(command) {
        return String(command || '')
            .split(/(?:&&|\|\||;|(?<![><])&(?![>&]))/)
            .map(function (part) { return part.trim(); })
            .filter(Boolean);
    }

    // ── riskyCommandReason (src/lib/commandSafety.ts SEGMENT_RULES +
    //    WHOLE_COMMAND_RULES) — destructive/risky commands. ──
    const RISKY_SEGMENT_RULES = [
        { why: 'runs with elevated privileges', test: function (s) { return /^(sudo|doas)(\s|$)/i.test(s); } },
        { why: 'deletes files', test: function (s) { return /^(rm|rmdir|unlink|shred|srm)(\s|$)/i.test(s); } },
        {
            why: 'force-pushes or deletes remote branches',
            test: function (s) { return /^git\s+push\b/i.test(s) && /(\s(--force(-with-lease)?|--mirror|--delete|-f)\b|\s:\S)/i.test(s); },
        },
        { why: 'discards local commits/changes', test: function (s) { return /^git\s+reset\b/i.test(s) && /--hard\b/i.test(s); } },
        { why: 'deletes untracked files', test: function (s) { return /^git\s+clean\b/i.test(s); } },
        {
            why: 'discards working-tree changes',
            test: function (s) { return /^git\s+checkout\b/i.test(s) && (/\s--(\s|$)/.test(s) || /\s\.\s*$/.test(s)); },
        },
        {
            why: 'discards working-tree changes',
            test: function (s) { return /^git\s+restore\b/i.test(s) && !(/--staged\b/i.test(s) && !/(--worktree|\s-W\b)/.test(s)); },
        },
        { why: 'force-deletes a branch', test: function (s) { return /^git\s+branch\b/.test(s) && /\s-[a-zA-Z]*D\b/.test(s); } },
        { why: 'drops stashed changes', test: function (s) { return /^git\s+stash\s+(drop|clear)\b/i.test(s); } },
        { why: 'rewrites repository history', test: function (s) { return /^git\s+(filter-branch|filter-repo)\b/i.test(s); } },
        { why: 'publishes a package', test: function (s) { return /^((npm|pnpm|yarn)\s+publish|cargo\s+publish|gem\s+push|twine\s+upload)\b/i.test(s); } },
        {
            why: 'uninstalls software',
            test: function (s) {
                return /^(brew|apt|apt-get|yum|dnf|port)\s+(uninstall|remove|purge|autoremove)\b/i.test(s) ||
                    (/^npm\s+(uninstall|remove|rm|unlink)\b/i.test(s) && /(\s-g\b|--global\b)/i.test(s));
            },
        },
        { why: 'affects the whole system', test: function (s) { return /^(shutdown|reboot|halt|poweroff|launchctl|systemctl)(\s|$)/i.test(s); } },
        { why: 'writes raw disks / formats storage', test: function (s) { return /^(diskutil|fdisk|dd)(\s|$)/i.test(s) || /^mkfs(\.|\s|$)/i.test(s); } },
        { why: 'kills processes', test: function (s) { return /^(kill|pkill|killall)(\s|$)/i.test(s); } },
        { why: 'changes system preferences', test: function (s) { return /^defaults\s+(write|delete)\b/i.test(s); } },
        { why: 'recursively changes permissions/ownership', test: function (s) { return /^(chmod|chown|chgrp)\b/i.test(s) && /\s-[a-zA-Z]*R/.test(s); } },
        { why: 'can access the keychain', test: function (s) { return /^security(\s|$)/i.test(s); } },
        { why: 'scripts other applications', test: function (s) { return /^osascript(\s|$)/i.test(s); } },
        { why: 'deletes files via find', test: function (s) { return /^find\b/i.test(s) && /(-delete\b|-exec\s+(sudo\s+)?rm\b)/i.test(s); } },
        { why: 'wipes scheduled jobs', test: function (s) { return /^crontab\b/i.test(s) && /\s-[a-zA-Z]*r/.test(s); } },
        { why: 'removes containers/images', test: function (s) { return /^docker\s+(rm|rmi|volume\s+rm)\b/i.test(s) || (/^docker\b/i.test(s) && /\bprune\b/i.test(s)); } },
        // ── Windows (cmd.exe) equivalents — the agent's shell there is cmd, so
        // the POSIX names above never match the commands a Windows agent runs.
        { why: 'deletes files', test: function (s) { return /^(del|erase|rd)(\s|$)/i.test(s); } },
        { why: 'kills processes', test: function (s) { return /^taskkill(\s|$)/i.test(s); } },
        { why: 'writes raw disks / formats storage', test: function (s) { return /^(format|diskpart|vssadmin|cipher|bcdedit)(\s|$)/i.test(s); } },
        { why: 'changes the Windows registry', test: function (s) { return /^reg(\.exe)?\s+(delete|add|import|unload)\b/i.test(s); } },
        { why: 'stops or deletes system services', test: function (s) { return /^(sc|net)(\.exe)?\s+(stop|delete|pause)\b/i.test(s); } },
        { why: 'changes file ownership/ACLs', test: function (s) { return /^(icacls|takeown)(\s|$)/i.test(s); } },
        {
            why: 'destructive PowerShell command',
            test: function (s) {
                return /^(powershell(\.exe)?|pwsh(\.exe)?)(\s|$)/i.test(s) &&
                    /(-e(nc(odedcommand)?)?\s|invoke-expression|\biex\b|remove-item|format-volume|clear-disk|stop-computer|restart-computer|stop-service|remove-itemproperty|set-executionpolicy)/i.test(s);
            },
        },
    ];

    const RISKY_WHOLE_COMMAND_RULES = [
        {
            why: 'pipes a download into a shell',
            test: function (c) {
                return /\b(curl|wget|iwr|invoke-webrequest)\b/i.test(c) &&
                    /\|\s*(sudo\s+)?\S*(sh|bash|zsh|fish|cmd(\.exe)?|powershell(\.exe)?|pwsh|iex)\b/i.test(c);
            },
        },
        { why: 'deletes files via xargs', test: function (c) { return /\bxargs\b/i.test(c) && /\brm\b/i.test(c); } },
        { why: 'writes into system directories', test: function (c) { return />+\s*['"]?\/(etc|System|Library|usr|bin|sbin|var)\//.test(c); } },
        { why: 'writes into system directories', test: function (c) { return />+\s*['"]?[A-Za-z]:[\\/](Windows|Program Files( \(x86\))?|ProgramData)[\\/]/i.test(c); } },
    ];

    function riskyCommandReason(command) {
        const cmd = String(command || '').trim();
        if (!cmd) return null;
        for (let i = 0; i < RISKY_WHOLE_COMMAND_RULES.length; i += 1) {
            if (RISKY_WHOLE_COMMAND_RULES[i].test(cmd)) return RISKY_WHOLE_COMMAND_RULES[i].why;
        }
        const segments = commandSegments(cmd);
        for (let s = 0; s < segments.length; s += 1) {
            for (let r = 0; r < RISKY_SEGMENT_RULES.length; r += 1) {
                if (RISKY_SEGMENT_RULES[r].test(segments[s])) return RISKY_SEGMENT_RULES[r].why;
            }
        }
        return null;
    }

    // ── mutativeCommandReason (src/lib/commandSafety.ts MUTATIVE_RULES) —
    //    commands that MAKE changes (broader than risky: git commit, npm
    //    install, …). ──

    // Blank out quoted spans before scanning for shell redirects, so a `>`
    // inside a string (`grep -n "a->b" file.ts`) can't be read as one. Quoted
    // text collapses to a `Q` placeholder rather than vanishing, so a QUOTED
    // redirect target (`> "my notes.txt"`) still reads as a real path.
    const stripQuoted = function (segment) {
        return String(segment || '').replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q');
    };

    // One output redirect: an optional source descriptor (`2>`) or both-streams
    // `&>`, the `>`/`>>` operator, an optional noclobber-override `|`, then the
    // target — either a descriptor dup/close (`&1`, `&-`, `&1-`) or a path.
    const OUTPUT_REDIRECT_RE = /(?<=^|[\s|])(?:\d+|&)?>>?\|?\s*(&\d+-?|&-|&?[^\s;|&<>]+)?/g;

    // Redirect targets that swallow output without creating a file.
    const NULL_SINK_RE = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/i;

    /** True when `segment` redirects output into a real file. */
    function writesToFile(segment) {
        const re = new RegExp(OUTPUT_REDIRECT_RE.source, 'g');
        let m;
        while ((m = re.exec(stripQuoted(segment))) !== null) {
            const target = m[1];
            if (!target) continue; // bare `>` with no target — incomplete, not a write
            if (/^&(\d+-?|-)$/.test(target)) continue; // 2>&1, >&2, 2>&-: descriptors only
            if (!NULL_SINK_RE.test(target.replace(/^&/, ''))) return true;
        }
        return false;
    }

    // `npx`/`bunx` usually means "fetch and run an arbitrary package", which is
    // mutative — but a checker whose whole job is to REPORT is not a build step
    // (`npx tsc --noEmit`, `npx eslint` without --fix).
    function readOnlyNpx(segment) {
        const tool = /^(?:npx|bunx)\s+(tsc|eslint)\b/i.exec(segment);
        const name = tool ? tool[1].toLowerCase() : '';
        if (name === 'tsc') return /(?:^|\s)--noemit\b/i.test(segment);
        if (name === 'eslint') return !/(?:^|\s)--fix(-dry-run|-type)?\b/i.test(segment);
        return false;
    }

    const MUTATIVE_RULES = [
        { why: 'creates or modifies files', test: function (s) { return /^(touch|mkdir|tee)(\s|$)/i.test(s); } },
        { why: 'moves or copies files', test: function (s) { return /^(mv|cp|install)(\s|$)/i.test(s); } },
        { why: 'edits files in place', test: function (s) { return /^sed\b/i.test(s) && /(-i\b|--in-place\b)/i.test(s); } },
        { why: 'writes to a file', test: writesToFile },
        { why: 'mutates the repository', test: function (s) { return /^git\s+(add|commit|push|merge|rebase|cherry-pick|bisect|tag|stash\s+pop|stash\s+apply|switch|checkout|restore|move|mv|rm)\b/i.test(s); } },
        { why: 'installs or removes packages', test: function (s) { return /^(npm|pnpm|yarn|bun)\s+(install|uninstall|remove|rm|add|i|ci)\b/i.test(s) || /^(pip|pip3|uv|poetry)\s+install\b/i.test(s) || /^(cargo)\s+(add|remove|rm)\b/i.test(s) || /^(brew)\s+(install|uninstall|remove|upgrade)\b/i.test(s) || /^(apt|apt-get|yum|dnf)\s+(install|remove|purge|upgrade)\b/i.test(s); } },
        { why: 'runs a build or codegen step', test: function (s) { return /^(make|cmake|cargo\s+build|cargo\s+run|npm\s+run|pnpm\s+run|yarn\s+run|npx|bunx)\b/i.test(s) && !readOnlyNpx(s); } },
        { why: 'downloads files', test: function (s) { return /^(curl|wget)(\s|$)/i.test(s); } },
    ];

    function mutativeCommandReason(command) {
        const cmd = String(command || '').trim();
        if (!cmd) return null;
        const segments = commandSegments(cmd);
        for (let s = 0; s < segments.length; s += 1) {
            for (let r = 0; r < MUTATIVE_RULES.length; r += 1) {
                if (MUTATIVE_RULES[r].test(segments[s])) return MUTATIVE_RULES[r].why;
            }
        }
        return null;
    }

    /** The Ask-mode shell gate: why a command may NOT run in Ask mode, or null
     *  when it is read-only. Mirrors the built-in engine's Agent-mode gate
     *  (src/code/turn/shellHandler.ts approveCommand): risky first, then
     *  mutative — a command is read-only only when BOTH return null. */
    function commandBlockReason(command) {
        return riskyCommandReason(command) || mutativeCommandReason(command);
    }

    // ── Engine-owned tools (the engine advertises them itself) ────────────────
    //
    // 🔴 A tool the service HANDLES but no caller ADVERTISES is dead code: the
    // model never sees a schema for it, so it is never called. spawn_subagents
    // and worktree_status shipped exactly like that — implemented in
    // serviceTools.js, listed in HANDLED_TOOL_NAMES, and absent from every
    // caller's tool list (the .aip Code/Create apps' tools.js advertise only
    // spawn_subagent). Rather than wait for every caller to add them, the engine
    // injects the definitions itself and the SERVICE executes them (see
    // app.js — injected tools never go out to a caller-mode executor, which by
    // definition has no handler for a tool it did not advertise).
    const ENGINE_TOOL_DEFS = {
        spawn_subagents: {
            type: 'function',
            function: {
                name: 'spawn_subagents',
                description:
                    'Spawn MULTIPLE sub-agents in ONE call — the batch spawn. Every task starts concurrently (bounded pool), each in its own git worktree, and the combined result reports every task. Always prefer this over several spawn_subagent calls: one call can never leave tasks unstarted.',
                parameters: {
                    type: 'object',
                    properties: {
                        tasks: {
                            type: 'array',
                            description: 'One entry per sub-task. Each entry needs a "title" and self-contained "instructions"-style "description"; pass worktree: false to run it in the main checkout.',
                            items: {
                                type: 'object',
                                properties: {
                                    title: { type: 'string', description: 'Short title for the sub-task.' },
                                    description: { type: 'string', description: 'Complete, self-contained instructions — the sub-agent never sees this conversation.' },
                                    worktree: { type: 'boolean', description: 'Run in its own git worktree (default true).' },
                                },
                                required: ['title', 'description'],
                            },
                        },
                        concurrency: { type: 'number', description: 'How many sub-agents run at once (default 3, max 6).' },
                    },
                    required: ['tasks'],
                },
            },
        },
        worktree_status: {
            type: 'function',
            function: {
                name: 'worktree_status',
                description:
                    'Report a worktree\'s git state — uncommitted changes (git status --short), the diff stat, and the last 3 commits — so a killed or stalled sub-agent\'s uncommitted work is visible instead of lost. Omit "branch" to report every worktree this engine created.',
                parameters: {
                    type: 'object',
                    properties: {
                        branch: { type: 'string', description: 'The worktree\'s branch. Omit for all of them.' },
                        path: { type: 'string', description: 'An explicit worktree folder inside an open project root (use when the worktree was not created by this engine).' },
                    },
                },
            },
        },
    };

    /**
     * Add the engine-owned tool definitions the caller did not advertise.
     * Returns { defs, injected } — `injected` is the list of names the engine
     * added, which the host uses to route those calls to the SERVICE executor.
     *
     * spawn_subagents is added in Orchestrate mode only (it is the orchestrator's
     * batch spawn); worktree_status is added whenever the caller already
     * advertises any worktree tool, i.e. the conversation is worktree-capable.
     */
    function augmentToolDefs(mode, defs) {
        const list = Array.isArray(defs) ? defs.slice() : [];
        const names = new Set(
            list.map(function (d) { return d && d.function ? d.function.name : ''; }).filter(Boolean),
        );
        const injected = [];
        const add = function (name) {
            if (names.has(name)) return;
            list.push(ENGINE_TOOL_DEFS[name]);
            names.add(name);
            injected.push(name);
        };
        if (mode === 'orchestrate' && names.has('spawn_subagent')) add('spawn_subagents');
        if (
            names.has('create_worktree') ||
            names.has('merge_worktree') ||
            names.has('leave_worktree') ||
            names.has('list_worktrees')
        ) {
            add('worktree_status');
        }
        return { defs: list, injected: injected };
    }

    // ── Host OS ───────────────────────────────────────────────────────────────
    // 🔴 The model MUST be told which OS it is on, or it writes POSIX commands
    // on Windows and every run_command fails (`ls`, `grep`, `2>/dev/null` do
    // not exist in cmd.exe). The built-in gets this from
    // desktop.ts detectPlatform(); the bridge has NO platform accessor yet, so
    // the service sniffs the app frame's user agent with the SAME logic
    // (macOS first — a bare /win/i also matches "Darwin"). Replace this with
    // window.chatoss.platform.os the moment the bridge grows one.
    function detectHostOs(nav) {
        const source = nav || (typeof navigator !== 'undefined' ? navigator : null);
        const ua = source ? String(source.userAgent || '') + ' ' + String(source.platform || '') : '';
        if (/mac os|macintosh|darwin/i.test(ua)) return 'macos';
        if (/windows|win32|win64/i.test(ua)) return 'windows';
        if (/linux|x11|cros|android/i.test(ua)) return 'linux';
        return 'macos';
    }

    /** The `Host OS:` line of the project block (mirrors serializeProject). */
    function hostOsLine(os) {
        if (os === 'windows') {
            return 'Host OS: Windows — run_command uses cmd.exe. Use Windows commands (dir, type, findstr, where); POSIX tools (ls, cat, grep, sed, rm) and 2>/dev/null are unavailable. Env vars are %VAR% (never $VAR or ~), and quote paths with spaces.';
        }
        return 'Host OS: ' + (os === 'linux' ? 'Linux' : 'macOS') + ' — run_command uses a POSIX login shell.';
    }

    /** Last path segment on EITHER separator (Windows roots arrive both ways). */
    function folderNameOf(root) {
        const parts = String(root || '').split(/[\\/]/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : String(root || '');
    }

    /** Fence language for the open-editor block (mirrors getLanguage's cases). */
    const FENCE_LANG = {
        ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', json: 'json', css: 'css',
        html: 'html', md: 'md', py: 'python', rs: 'rust', go: 'go', sh: 'bash',
        yml: 'yaml', yaml: 'yaml', toml: 'toml', sql: 'sql',
    };

    function fenceLangOf(name) {
        const ext = String(name || '').split('.').pop().toLowerCase();
        return FENCE_LANG[ext] || '';
    }

    const MAX_OPEN_FILE_CHARS = 8000;

    /**
     * The `# Project` block — ported from the built-in's
     * src/code/projectContext.ts serializeProject. 🔴 WITHOUT this the model is
     * told NOTHING about the project: not the root, not the host OS (so it
     * writes POSIX commands on Windows), not the branch, and not that
     * run_command already runs in the root (so it asks the user which directory
     * every turn). The service shipped with only a multi-root paragraph gated on
     * `roots.length > 1`, i.e. nothing at all in the ordinary single-root case.
     */
    function buildProjectBlock(ctx) {
        const roots = rootsFromCtx(ctx);
        const root = roots.length ? roots[0] : null;
        if (!root) {
            return 'No project folder is open yet, so file tools will fail. Tell the user to open a project folder, then proceed.';
        }
        const readOnly = !!ctx.readOnly;
        const parts = [
            '# Project',
            'Root: ' + root,
            'Folder name: ' + folderNameOf(root),
            hostOsLine(ctx.hostOs || detectHostOs()),
            ctx.gitBranch ? 'Git branch: ' + ctx.gitBranch : 'Git branch: (not a git repo or unknown)',
        ];
        // A worktree conversation works in its OWN working directory that shares
        // the project's object store — so it never touches another agent's
        // files. Saying so stops the agent being confused that its Root is not
        // the main checkout and that its branch differs from the user's.
        if (ctx.worktree && ctx.worktree.path) {
            parts.push(
                'This conversation is isolated in its own git worktree (' + ctx.worktree.path + ')' +
                    (ctx.worktree.mainRoot ? '; the project\'s main checkout is ' + ctx.worktree.mainRoot : '') +
                    '. Work ONLY in this Root — do not edit the main checkout or any sibling worktree folder, so concurrent agents on the same project never conflict.',
            );
        }
        // Whether the user can SEE the workspace (file tree + editor/diff) right
        // now — so the agent never says "look in the editor" while it is closed.
        parts.push('Right sidebar (file tree + editor): ' + (ctx.rightSidebarOpen ? 'open' : 'closed'));
        // Only promise run_command where the mode actually advertises it — a
        // read-only turn told "shell commands run here automatically" while
        // run_command is absent makes the model report the app as broken. Ask
        // mode DOES advertise run_command (read-only commands only), so it gets
        // the shell line; Plan does not.
        parts.push(
            readOnly && !ctx.askHasShell
                ? 'All tools operate on this Root automatically; never ask the user which directory.'
                : 'run_command cwd: ' + root + ' — all shell commands run here automatically; never ask the user which directory.',
        );
        if (ctx.openFile && ctx.openFile.name) {
            const content = String(ctx.openFile.content || '');
            const body =
                content.length > MAX_OPEN_FILE_CHARS
                    ? content.slice(0, MAX_OPEN_FILE_CHARS) + '\n… [truncated; use read_file with start_line/end_line]'
                    : content;
            parts.push(
                '## File open in the editor: ' + ctx.openFile.name + '\n```' + fenceLangOf(ctx.openFile.name) + '\n' + body + '\n```',
            );
        }
        const changed = Array.isArray(ctx.changedFiles) ? ctx.changedFiles.filter(Boolean) : [];
        if (changed.length) {
            const list = changed
                .map(function (c) {
                    if (typeof c === 'string') return '- ' + c;
                    return '- ' + c.path + (c.kind === 'add' ? ' (created)' : ' (modified)');
                })
                .join('\n');
            parts.push('## Files changed in this session\n' + list);
        }
        return parts.join('\n\n');
    }

    /** The turn's project roots: projectRoots (first = primary) or projectRoot. */
    function rootsFromCtx(ctx) {
        ctx = ctx || {};
        return (Array.isArray(ctx.projectRoots) && ctx.projectRoots.length
            ? ctx.projectRoots
            : (ctx.projectRoot ? [ctx.projectRoot] : [])
        ).filter(Boolean);
    }

    // ── System prompts (condensed from src/code/projectContext.ts) ───────────
    function buildSystemPrompt(mode, ctx) {
        ctx = ctx || {};
        const headlessNote = ctx.headless
            ? 'You are running in a HEADLESS background run: file access is unavailable, and only the app\'s declared terminal command prefixes (' +
              (ctx.declaredPrefixes || []).join(', ') +
              ') may run. Do the work you can (chat, web, git via terminal), be honest about what you could not do, and store results via your queue result.'
            : '';
        const base = [
            'You are a coding agent working directly in the user\'s project on their machine. Carry out the user\'s request by calling tools: explore with list_dir, file_info, read_file (use start_line/end_line for large files), and search; change files with edit_file and write_file; run shell commands with run_command; send live HTTP requests with agent_http_request to reproduce failures at API boundaries.',
            'Address every file by its path relative to the project root. Read a file before you edit it so your edit_file old_string matches exactly. Stay with the user\'s original request until it is fully handled. If the project has an AGENTS.md file, call agents_index first and read only the relevant section(s) with read_agents_section — never read the whole file.',
            'After making code changes, VERIFY they work: run the project\'s test suite if one exists, run tsc --noEmit / npx tsc, verify the build. Never claim code works without verifying. Only report changes you actually made with a tool — never claim you created, edited, or ran something a tool result does not confirm; if a tool returned an Error, fix the cause and retry or tell the user it failed.',
            'Edit discipline: use edit_file with an EXACT old_string copied from read_file output (never re-type from memory). If old_string is not found, do not guess — read the file again and copy the exact text. If the same edit keeps failing, re-read the file before retrying.',
            'Terminal: every run_command goes through the OS permission system (the user approves each command prefix once). If a command is denied, do not retry the same command — explain and ask the user. Use the git worktree tools (create_worktree / merge_worktree / leave_worktree) rather than raw git worktree commands; worktrees live in .chatoss/worktrees/<branch>.',
            'Use update_plan for work with 3+ distinct steps (update statuses as you go), and ask_question when you genuinely cannot proceed without a missing detail. Use propose_task for follow-up coding work in another project — never represent a coding task as a Kanban board.',
            'Honesty: your tool calls and results are recorded and replayed (replayTurns) — never claim a tool did something it did not, never fabricate file contents or command output, and state plainly when you could not verify something.',
        ];
        if (headlessNote) base.push(headlessNote);
        // 🔴 The project block (Root / Folder name / Host OS / branch / worktree /
        // run_command cwd / open file / files changed). This is the context the
        // built-in agent has always had and the service silently shipped without.
        base.push(buildProjectBlock({
            projectRoot: ctx.projectRoot,
            projectRoots: ctx.projectRoots,
            hostOs: ctx.hostOs,
            gitBranch: ctx.gitBranch,
            worktree: ctx.worktree,
            rightSidebarOpen: ctx.rightSidebarOpen,
            openFile: ctx.openFile,
            changedFiles: ctx.changedFiles,
            readOnly: isReadOnlyMode(mode),
            // Ask mode advertises run_command (read-only commands only), so its
            // project block promises the shell; Plan does not.
            askHasShell: mode === 'ask',
        }));
        // Multi-root support: the conversation may have several picked project
        // folders. The FIRST is the primary root — relative paths and terminal
        // defaults (run_command cwd, git worktrees) use it; the other roots are
        // reachable by absolute path.
        const roots = rootsFromCtx(ctx);
        if (roots.length > 1) {
            base.push(
                'This conversation has MULTIPLE open project folders:\n' +
                roots.map(function (r, i) { return (i + 1) + '. ' + r + (i === 0 ? ' (PRIMARY)' : ''); }).join('\n') +
                '\nThe PRIMARY root is ' + roots[0] +
                '. Relative paths resolve against it, and terminal commands default to it (run_command cwd, git worktree operations).' +
                ' Files in ANY of the listed roots can be read/written/search/listed by passing an ABSOLUTE path inside that root (the tools accept absolute paths in any picked root), e.g. read_file on "' +
                roots[1] +
                '/src/app.ts".'
            );
        }

        if (mode === 'auto') {
            // Auto is Agent's toolset run autonomously: no per-command approval
            // pause (so a "may I run this?" round is wasted breath), and the
            // worktree completion policy flips to auto-land (AGENTS.md rule #8).
            base.push(
                'You are in AUTO mode — the same full toolset as Agent mode, run autonomously. Shell commands are approved automatically, so never ask the user for permission to run one: just run it and report the result. Work the task to completion without checking in between steps; only use ask_question when a genuinely missing detail blocks you. 🔴 Worktree completion policy in Auto mode: when the task is done and this conversation is working inside a git worktree, call merge_worktree to land the work on the parent branch (then leave_worktree if you are still in the worktree). Do NOT push to a remote, build, or cut a release unless the user asked for that.',
            );
        } else if (mode === 'plan') {
            base.push(
                'You are in PLAN mode — READ-ONLY. Investigate freely with read-only tools (read_file, search, list_dir, file_info, web_search, web_fetch) to ground your plan in the real code — that is the whole point of this mode. Resolve open questions via ask_question BEFORE the final plan, then call update_plan with concrete, ordered steps. You CANNOT edit files, run commands, or change boards. Only call request_agent_mode when the user wants a CHANGE made; investigating never requires it, so do not ask to switch just to read something.',
            );
        } else if (mode === 'ask') {
            base.push(
                'You are in ASK mode — READ-ONLY. Investigate freely with read-only tools (read_file, search, list_dir, file_info, web_search, web_fetch) and READ-ONLY shell commands (git status, ls, grep, …) to ground your answer in the real code and current facts — that is the whole point of this mode. You CANNOT edit files, run mutating commands, or change boards. Only call request_agent_mode when the user wants a CHANGE made (edit/create a file, run a mutating command, or edit a Kanban board); investigating never requires it, so do not ask to switch just to read something.',
            );
        } else if (mode === 'orchestrate') {
            base.push(
                'You are in ORCHESTRATE mode. You are an orchestrator, not a worker: decompose the user\'s request into independent sub-tasks, call update_plan to track them, and delegate each to a parallel sub-agent with spawn_subagents (ONE call with ALL tasks — never spawn one at a time). Each sub-agent runs in its own git worktree. Merge each finished sub-agent\'s work with merge_worktree. Do not do the sub-task work yourself — spawning is the work. If a sub-task is not independent, do it yourself with the normal tools in this conversation. 🔴 DO NOT end your turn right after spawning — continue working (checking sub-agents, spawning more, updating the plan) until all tasks are spawned and there is nothing left to do.',
            );
        }
        return base.join('\n');
    }

    // ── Read-only gate (Plan/Ask tried to act) ───────────────────────────────
    function readOnlyBlockedMode(mode) {
        return mode === 'plan' ? 'Plan' : 'Ask';
    }

    function readOnlyBanner(mode, requested) {
        const what = readOnlyBlockedMode(mode);
        const tail = requested ? ' ' + requested : '';
        const shellClause = mode === 'ask' ? 'run mutating commands' : 'run commands';
        return what + ' mode is read-only — I cannot edit files, ' + shellClause + ', or change boards here. Switch to Agent mode and I\'ll' + tail + '.';
    }

    function blockedToolResult(name, mode) {
        const shellClause =
            mode === 'ask'
                ? 'run mutating shell commands (read-only commands like git status and ls are allowed)'
                : 'run shell commands';
        return (
            'Blocked: "' +
            name +
            '" is a write tool and this conversation is in a read-only mode (Plan/Ask). You cannot edit or create files, ' +
            shellClause +
            ', change Kanban boards, or mutate HTTP here — reading and exploring remain fully available. If the user asked for a change, call request_agent_mode (it offers a one-click switch to Agent mode) instead of refusing; never call it merely to keep reading.'
        );
    }

    /** The blocked result for a MUTATING run_command in Ask mode — names the
     *  reason and reminds the model that read-only commands still run. */
    function blockedCommandResult(name, why) {
        return (
            'Blocked: "' +
            name +
            '" ' +
            why +
            ' — Ask mode runs only READ-ONLY shell commands (git status, ls, grep, …). If the user asked for a change, call request_agent_mode (it offers a one-click switch to Agent mode) instead of refusing; never call it merely to keep reading.'
        );
    }

    /** For a batch of tool calls in a read-only mode, produce per-call blocked
     *  results for the write tools (and null for allowed ones). Ask mode keeps
     *  run_command for READ-ONLY commands — only a mutating command is blocked. */
    function gateToolCalls(calls, mode) {
        if (!isReadOnlyMode(mode)) return null;
        const blocked = (calls || []).filter(function (c) {
            const name = c && c.function && c.function.name;
            if (typeof name !== 'string' || !isWriteTool(name)) return false;
            if (mode === 'ask' && name === 'run_command') {
                const args = (c && c.function && c.function.arguments) || {};
                const cmd = String((args && args.command) || '').trim();
                return !!commandBlockReason(cmd);
            }
            return true;
        });
        if (blocked.length === 0) return null;
        return {
            blocked: true,
            mode: mode,
            banner: readOnlyBanner(mode),
            results: (calls || []).map(function (c) {
                const name = c && c.function && c.function.name;
                if (typeof name === 'string' && isWriteTool(name)) {
                    if (mode === 'ask' && name === 'run_command') {
                        const args = (c && c.function && c.function.arguments) || {};
                        const cmd = String((args && args.command) || '').trim();
                        const why = commandBlockReason(cmd);
                        if (!why) return null; // a read-only command is a read
                        return { call: c, result: blockedCommandResult(name, why) };
                    }
                    return { call: c, result: blockedToolResult(name, mode) };
                }
                return null;
            }),
        };
    }

    // ── Compaction (mirrors src/lib/compaction.ts semantics) ─────────────────
    const COMPACT_SOFT_TOKENS = 24000;
    const COMPACT_KEEP_RECENT = 8;

    function estimateTokens(text) {
        if (typeof text !== 'string') return 0;
        return Math.ceil(text.length / 4);
    }

    function historyTokens(messages) {
        let n = 0;
        for (let i = 0; i < messages.length; i += 1) {
            const m = messages[i];
            n += estimateTokens(m.content || '') + estimateTokens(m.thinking || '') + 8;
        }
        return n;
    }

    /** Should the conversation be compacted? Compact when the live (non-summarized)
     *  region is long enough and heavy enough. */
    function shouldCompact(messages, compaction) {
        const from = compaction ? compaction.upToIndex : 1;
        const live = messages.slice(from);
        if (live.length < COMPACT_KEEP_RECENT + 2) return false;
        return historyTokens(live) > COMPACT_SOFT_TOKENS;
    }

    /** Which messages to summarize: everything before the recent keeper window. */
    function pickCompactionTarget(messages, compaction) {
        const from = compaction ? compaction.upToIndex : 1;
        const upTo = messages.length - COMPACT_KEEP_RECENT;
        if (upTo <= from + 1) return null; // nothing worth summarizing
        return { fromIndex: from, upToIndex: upTo };
    }

    function plainMessageText(m) {
        let text = m.content || '';
        if (m.role === 'assistant' && Array.isArray(m.replayTurns)) {
            const parts = [];
            for (let i = 0; i < m.replayTurns.length; i += 1) {
                const turn = m.replayTurns[i];
                for (let j = 0; j < turn.toolCalls.length; j += 1) {
                    const tc = turn.toolCalls[j];
                    parts.push('tool ' + tc.name + ' ' + JSON.stringify(tc.arguments));
                    parts.push('result: ' + truncate(String(turn.results[j] ?? ''), 2000));
                }
            }
            if (parts.length) text += '\n[tool exchange:\n' + parts.join('\n') + '\n]';
        }
        return text;
    }

    /** Build the summarization request for the region [fromIndex, upToIndex). */
    function buildCompactionRequest(messages, target) {
        const older = messages.slice(target.fromIndex, target.upToIndex);
        const transcript = older
            .map(function (m) { return (m.role || '?').toUpperCase() + ': ' + plainMessageText(m); })
            .join('\n\n');
        return [
            {
                role: 'system',
                content:
                    'You are compacting a coding conversation. Write a dense summary (at most 400 words) of what was decided, what was changed (files and the key edits), what was verified (commands run and their outcomes), and any unfinished work. Preserve exact file paths, command lines, tool names, and error messages verbatim. Answer with the summary only — no preamble, no "here is a summary".',
            },
            { role: 'user', content: transcript },
        ];
    }

    function compactionSummaryBlock(compaction) {
        return (
            '## Conversation summary (compacted by the Code app)\n' +
            (compaction.summary || '') +
            '\n\n(Everything above is a summary of the earlier conversation. The messages below are verbatim.)'
        );
    }

    /** Replay a conversation's history with its compaction applied. */
    function applyCompaction(messages, compaction) {
        if (!compaction || typeof compaction.upToIndex !== 'number') return messages.slice();
        const block = { role: 'system', content: compactionSummaryBlock(compaction) };
        return [block].concat(messages.slice(compaction.upToIndex));
    }

    /** Run the summarization call and store the compaction on the conversation. */
    async function compactConversation(chat, conv, model) {
        const target = pickCompactionTarget(conv.messages || [], conv.compaction || null);
        if (!target) return null;
        const request = buildCompactionRequest(conv.messages, target);
        let result;
        try {
            result = await chat.runTurn({ model: model || conv.model, messages: request, tools: [] });
        } catch (e) {
            return null; // best-effort — never surface a compaction error mid-turn
        }
        const summary = String(result.content || '').trim();
        if (!summary) return null;
        conv.compaction = { summary: summary, upToIndex: target.upToIndex, model: model || conv.model, at: Date.now() };
        return conv.compaction;
    }

    // ── FileReadCache (mirrors src/lib/fileReadCache.ts) ─────────────────────
    class FileReadCache {
        constructor() {
            this.byPath = new Map();
        }
        record(path, content, startLine, endLine) {
            const lines = content.split('\n');
            this.byPath.set(path, {
                path: path,
                content: content,
                hash: simpleHash(content),
                lineCount: lines.length,
                startLine: startLine,
                endLine: endLine,
            });
        }
        /** If the same batch already read this unchanged path, return a short hit. */
        checkDuplicate(path, content) {
            const prev = this.byPath.get(path);
            if (!prev) return null;
            const hash = simpleHash(content);
            if (prev.hash !== hash) return null;
            const range =
                prev.startLine !== undefined && prev.endLine !== undefined
                    ? ' lines ' + prev.startLine + '–' + prev.endLine
                    : '';
            return (
                '[unchanged since prior read this turn: ' +
                path +
                range +
                ', ' +
                prev.lineCount +
                ' lines, hash ' +
                prev.hash +
                ']'
            );
        }
        invalidate(path) {
            this.byPath.delete(path);
        }
        invalidateAll() {
            this.byPath.clear();
        }
    }

    function simpleHash(text) {
        let h = 0;
        const limit = Math.min(text.length, 4096);
        for (let i = 0; i < limit; i += 1) {
            h = (h * 31 + text.charCodeAt(i)) | 0;
        }
        return (h >>> 0).toString(16);
    }

    // ── EditRetryTracker (mirrors src/lib/editRetryTracker.ts) ───────────────
    const MAX_EDIT_FAILURES = 3;

    class EditRetryTracker {
        constructor() {
            this.failuresByPath = new Map();
            this.lastFailLine = new Map();
        }
        recordFailure(path, suggestedLine) {
            const next = (this.failuresByPath.get(path) || 0) + 1;
            this.failuresByPath.set(path, next);
            if (suggestedLine !== null && suggestedLine !== undefined) {
                this.lastFailLine.set(path, suggestedLine);
            }
            return next >= MAX_EDIT_FAILURES;
        }
        recordSuccess(path) {
            this.failuresByPath.delete(path);
            this.lastFailLine.delete(path);
        }
        shouldBreak(path) {
            return (this.failuresByPath.get(path) || 0) >= MAX_EDIT_FAILURES;
        }
        breakMessage(path) {
            const line = this.lastFailLine.get(path);
            const lineHint =
                line !== null && line !== undefined ? ' around line ' + line : '';
            return (
                'Stop guessing edits to ' +
                path +
                '. Call read_file with start_line/end_line' +
                lineHint +
                ' to copy exact text, then retry edit_file once.'
            );
        }
        reset() {
            this.failuresByPath.clear();
            this.lastFailLine.clear();
        }
    }

    /** Extract a suggested line from an edit_file not-found error string. */
    function lineFromEditError(result) {
        const m = /near line (\d+)/i.exec(String(result || ''));
        if (m) return parseInt(m[1], 10);
        return null;
    }

    // ── Verify gate ───────────────────────────────────────────────────────────
    const VERIFY_MAX_ROUNDS = 2;

    function buildVerifyPrompt(claims, changedSummary) {
        const lines = [
            'Verification failed after the changes above. The type checker reported:',
            '',
            truncate(String(claims || ''), 4000),
            '',
            'Fix the errors in the changed files (' +
                changedSummary +
                ') and re-run the verification. Do not claim the work is done until the check passes. If the failure is unrelated to your changes, say so explicitly.',
        ];
        return lines.join('\n');
    }

    // ── Git worktrees (convention: <project>/.chatoss/worktrees/<branch>) ────
    const WORKTREE_DIR = '.chatoss/worktrees';

    /**
     * 🔴 Cross-platform (AGENTS.md rule #9): the SAME root arrives spelled
     * `C:\proj` (Rust PathBuf / folder dialog) and `C:/proj` (git porcelain),
     * so a plain trailing-slash trim produced `C:\proj/.chatoss/worktrees/x` —
     * a mixed-separator path git-for-Windows mangles. Normalize to forward
     * slashes (git accepts them on Windows) and drop a trailing separator of
     * either kind. Mirrors src/lib/paths.ts toPosix + src/lib/codeTools.ts
     * normRoot, which this file cannot import (it is a sandboxed plain script).
     */
    function normRootPath(root) {
        return String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
    }

    function worktreePath(projectRoot, branch) {
        return normRootPath(projectRoot) + '/' + WORKTREE_DIR + '/' + branch;
    }

    /** Turn a human title into a usable git branch name. */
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

    /**
     * 🔴 Shell-quote for the HOST's shell (AGENTS.md rule #9). terminal.exec
     * runs `sh -c` on macOS/Linux and `cmd /C` on Windows, and cmd does NOT
     * strip single quotes — it passes them through literally, so
     * `git worktree add 'C:/proj/.chatoss/worktrees/x'` asked git for a folder
     * whose name starts with a quote character. cmd wants double quotes, with
     * an embedded `"` escaped by doubling it. Mirrors shellQuoteForPlatform in
     * src/code/WorktreesPage.tsx.
     */
    function quoteArgFor(os, s) {
        const raw = String(s);
        if (os === 'windows') return '"' + raw.replace(/"/g, '""') + '"';
        return "'" + raw.replace(/'/g, "'\\''") + "'";
    }

    function quoteArg(s, os) {
        return quoteArgFor(os || detectHostOs(), s);
    }

    function buildCreateWorktreeSteps(projectRoot, branch, os) {
        os = os || detectHostOs();
        return [
            {
                cwd: normRootPath(projectRoot),
                command:
                    'git worktree add ' + quoteArg(worktreePath(projectRoot, branch), os) + ' -b ' + quoteArg(branch, os),
                purpose: 'create worktree ' + branch,
            },
        ];
    }

    function buildCommitWorktreeSteps(projectRoot, branch, message, os) {
        os = os || detectHostOs();
        const wt = worktreePath(projectRoot, branch);
        const msg = String(message || 'Code app: agent work (' + branch + ')');
        return [
            { cwd: wt, command: 'git add -A', purpose: 'stage worktree changes' },
            {
                cwd: wt,
                // `||` is understood by both sh and cmd.exe.
                command: 'git diff --cached --quiet || git commit -m ' + quoteArg(msg, os),
                purpose: 'commit worktree changes (if any)',
            },
        ];
    }

    function buildMergeWorktreeSteps(projectRoot, branch, os) {
        os = os || detectHostOs();
        const root = normRootPath(projectRoot);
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
                cwd: normRootPath(projectRoot),
                command: 'git worktree remove ' + quoteArg(worktreePath(projectRoot, branch), os),
                purpose: 'remove worktree folder (branch kept)',
            },
        ];
    }

    // ── The multi-round tool loop ─────────────────────────────────────────────
    //
    // One call to runAgentLoop = one user turn. Each chat.runTurn call is one
    // round: the bridge loops tool calls internally, and the engine re-primes
    // the model for the verify gate. Tool calls/results are recorded per round
    // as replayTurns on the assistant message (honesty).
    //
    // Hooks (all injected, all optional except chat/conv/executeTool):
    //   executeTool(name, args, turnCtx) — the tool executor
    //   verify(changedFiles) / askUser / updatePlan / requestAgentMode /
    //   spawnSubAgent / queueTask / autoContinue — the engine's escape hatches
    //   pathKey(rawPath, turnCtx) — resolve a tool's `path` argument to the
    //     canonical key the EXECUTOR uses. The read cache and the edit-retry
    //     circuit breaker both key on it, so a host whose executor resolves
    //     paths (the service does) MUST pass this or the two mechanisms key on
    //     different strings and silently stop working.
    async function runAgentLoop(opts) {
        const chat = opts.chat;
        const conv = opts.conv;
        const mode = conv.mode || 'agent';
        const readOnly = isReadOnlyMode(mode);
        const gatedDefs = toolsForMode(mode, opts.toolDefs || []);
        const signal = opts.signal || null;
        const maxRounds = opts.maxRounds || 24;

        // 🔴 Both reliability mechanisms below are keyed by PATH, and the key
        // must be the same string everywhere or they silently stop working: the
        // default executor resolves "src/a.ts" to "/proj/src/a.ts" before
        // recording a failure, so a breaker check keyed on the raw argument
        // never sees it (and a read_file "success" never clears it). The host
        // injects the same resolver its executor uses; the fallback keeps the
        // engine drivable from a bare object in a test.
        const keyOf = typeof opts.pathKey === 'function'
            ? function (raw, ctx) { return opts.pathKey(raw, ctx); }
            : function (raw) { return String(raw || ''); };

        const readCache = new FileReadCache();
        const editRetries = new EditRetryTracker();
        const changedFiles = new Set();
        const rounds = [];
        let aborted = false;
        let endTurnRequested = false;
        let verifyPasses = 0;
        let finalMessage = null;

        for (let round = 0; round < maxRounds; round += 1) {
            // A fresh inference round: duplicate-read suppression is per tool
            // batch only (a read in a later round is an explicit fresh request).
            readCache.invalidateAll();

            const history = applyCompaction(conv.messages || [], conv.compaction || null);
            const roundRecord = { toolCalls: [], results: [] };
            let acc = '';

            let result;
            try {
                result = await chat.runTurn({
                    model: conv.model,
                    messages: history,
                    tools: gatedDefs,
                    think: true,
                    signal: signal,
                    onToken: function (t) {
                        acc += t;
                        if (opts.onToken) opts.onToken(t);
                    },
                    onThinking: function (t) {
                        if (opts.onThinking) opts.onThinking(t);
                    },
                    onToolCall: async function (call) {
                        const name = (call.function && call.function.name) || '';
                        const args = (call.function && call.function.arguments) || {};
                        const rec = {
                            id: call.id || 'call_' + roundRecord.toolCalls.length,
                            name: name,
                            arguments: args,
                        };
                        roundRecord.toolCalls.push(rec);
                        if (opts.onTool) opts.onTool('call', { name: name, args: args });

                        // The turn context is built FIRST: the edit-retry gate
                        // below needs the same path resolution the executor uses
                        // (keyOf takes the context), so it cannot be built after.
                        const projectRoot = conv.projectRoot || opts.projectRoot || null;
                        const projectRoots = (Array.isArray(conv.projectRoots) && conv.projectRoots.length
                            ? conv.projectRoots
                            : (Array.isArray(opts.projectRoots) && opts.projectRoots.length
                                ? opts.projectRoots
                                : (projectRoot ? [projectRoot] : []))
                        ).filter(Boolean);
                        const turnCtx = {
                            mode: mode,
                            readOnly: readOnly,
                            conv: conv,
                            projectRoot: projectRoot,
                            projectRoots: projectRoots,
                            readCache: readCache,
                            editRetries: editRetries,
                            changedFiles: changedFiles,
                            signal: signal,
                            isSubagent: !!opts.isSubagent,
                            askUser: opts.askUser || async function () { return null; },
                            updatePlan: opts.updatePlan || async function () { return 'Plan recorded.'; },
                            requestAgentMode: opts.requestAgentMode || async function () { return 'The mode switch was offered to the user.'; },
                            spawnSubAgent: opts.spawnSubAgent || null,
                            queueTask: opts.queueTask || null,
                            endTurn: function () { endTurnRequested = true; },
                        };

                        // 1) Read-only mode gate: refuse write tools with the
                        //    read-only banner semantics. Ask mode keeps
                        //    run_command for READ-ONLY commands (git status, ls,
                        //    grep, …) — a mutating or risky command gets the
                        //    blocked result + banner instead of running, so it
                        //    can never reach an approval prompt or execute.
                        if (readOnly && isWriteTool(name)) {
                            const askShell = mode === 'ask' && name === 'run_command';
                            const why = askShell
                                ? commandBlockReason(String((args && args.command) || '').trim())
                                : null;
                            if (!askShell || why) {
                                const msg = askShell ? blockedCommandResult(name, why) : blockedToolResult(name, mode);
                                roundRecord.results.push(msg);
                                if (opts.onTool) opts.onTool('result', { name: name, result: msg, blocked: true });
                                return msg;
                            }
                            // Ask mode + a READ-ONLY command: a read is a read —
                            // fall through to the executor below.
                        }

                        // 2) Edit-retry circuit breaker.
                        if (name === 'edit_file') {
                            const p = keyOf((args && args.path) || '', turnCtx);
                            if (editRetries.shouldBreak(p)) {
                                const msg = editRetries.breakMessage(p);
                                roundRecord.results.push(msg);
                                if (opts.onTool) opts.onTool('result', { name: name, result: msg, breaker: true });
                                return msg;
                            }
                        }

                        // 3) Execute the real tool.
                        let res;
                        try {
                            res = await opts.executeTool(name, args, turnCtx);
                        } catch (e) {
                            res = 'Error: ' + (e && e.message ? e.message : String(e));
                        }
                        if (name === 'read_file') {
                            // A fresh read is the recovery the breaker asks for.
                            editRetries.recordSuccess(keyOf((args && args.path) || '', turnCtx));
                        }
                        roundRecord.results.push(res);
                        if (opts.onTool) opts.onTool('result', { name: name, result: res });
                        return res;
                    },
                });
            } catch (e) {
                const errMsg = 'Error: ' + (e && e.message ? e.message : String(e));
                const msg = { role: 'assistant', content: errMsg, thinking: '', replayTurns: [roundRecord] };
                conv.messages.push(msg);
                rounds.push(msg);
                finalMessage = msg;
                break;
            }

            const assistantMsg = {
                role: 'assistant',
                content: result.content || '',
                thinking: result.thinking || '',
                replayTurns: [roundRecord],
            };
            conv.messages.push(assistantMsg);
            rounds.push(assistantMsg);
            finalMessage = assistantMsg;
            if (opts.onAssistantMessage) opts.onAssistantMessage(assistantMsg);

            if (endTurnRequested) break;
            if (result.aborted || (signal && signal.aborted)) {
                aborted = true;
                break;
            }

            // Verify gate: files changed + injectable verifier (tsc in the app).
            // On failure the error is pushed back as a system message and the
            // model continues in the SAME turn (max VERIFY_MAX_ROUNDS).
            if (!readOnly && changedFiles.size > 0 && typeof opts.verify === 'function' && verifyPasses < VERIFY_MAX_ROUNDS) {
                let claims = null;
                try {
                    claims = await opts.verify(Array.from(changedFiles));
                } catch (e) {
                    claims = 'Error running verification: ' + (e && e.message ? e.message : String(e));
                }
                if (claims) {
                    verifyPasses += 1;
                    const list = Array.from(changedFiles)
                        .map(function (p) { return '- ' + p; })
                        .join('\n');
                    conv.messages.push({ role: 'system', content: buildVerifyPrompt(claims, list) });
                    // The next round starts fresh: this failed batch has been
                    // reported, so only NEW changes re-trigger the gate (a
                    // "fixed it" reply without edits ends the turn normally).
                    changedFiles.clear();
                    continue;
                }
            }

            // Auto-continue hook (orchestrate continuation / auto-run). A
            // returned string is pushed as a system message and the turn keeps
            // going; null/undefined ends the turn.
            if (typeof opts.autoContinue === 'function') {
                let prompt = null;
                try {
                    prompt = await opts.autoContinue({ round: round + 1, finalMessage: assistantMsg, changedFiles: Array.from(changedFiles) });
                } catch (e) {
                    prompt = null;
                }
                if (prompt) {
                    conv.messages.push({ role: 'system', content: prompt });
                    continue;
                }
            }
            break;
        }

        return { messages: rounds, finalMessage: finalMessage, aborted: aborted, rounds: rounds.length };
    }

    // ── Assemble the API ──────────────────────────────────────────────────────
    function truncate(s, n) {
        s = String(s || '');
        return s.length > n ? s.slice(0, n) + '…' : s;
    }

    const CodeEngine = {
        MODES: MODES,
        MODE_LABEL: MODE_LABEL,
        MODE_DESCRIPTION: MODE_DESCRIPTION,
        isReadOnlyMode: isReadOnlyMode,
        isFullToolsMode: isFullToolsMode,
        isWriteTool: isWriteTool,
        toolsForMode: toolsForMode,
        commandSegments: commandSegments,
        riskyCommandReason: riskyCommandReason,
        mutativeCommandReason: mutativeCommandReason,
        commandBlockReason: commandBlockReason,
        ENGINE_TOOL_DEFS: ENGINE_TOOL_DEFS,
        augmentToolDefs: augmentToolDefs,
        detectHostOs: detectHostOs,
        hostOsLine: hostOsLine,
        buildProjectBlock: buildProjectBlock,
        buildSystemPrompt: buildSystemPrompt,
        readOnlyBlockedMode: readOnlyBlockedMode,
        readOnlyBanner: readOnlyBanner,
        blockedToolResult: blockedToolResult,
        gateToolCalls: gateToolCalls,
        COMPACT_SOFT_TOKENS: COMPACT_SOFT_TOKENS,
        COMPACT_KEEP_RECENT: COMPACT_KEEP_RECENT,
        estimateTokens: estimateTokens,
        historyTokens: historyTokens,
        shouldCompact: shouldCompact,
        pickCompactionTarget: pickCompactionTarget,
        buildCompactionRequest: buildCompactionRequest,
        applyCompaction: applyCompaction,
        compactionSummaryBlock: compactionSummaryBlock,
        compactConversation: compactConversation,
        FileReadCache: FileReadCache,
        EditRetryTracker: EditRetryTracker,
        lineFromEditError: lineFromEditError,
        MAX_EDIT_FAILURES: MAX_EDIT_FAILURES,
        VERIFY_MAX_ROUNDS: VERIFY_MAX_ROUNDS,
        buildVerifyPrompt: buildVerifyPrompt,
        WORKTREE_DIR: WORKTREE_DIR,
        normRootPath: normRootPath,
        quoteArgFor: quoteArgFor,
        worktreePath: worktreePath,
        sanitizeBranch: sanitizeBranch,
        buildCreateWorktreeSteps: buildCreateWorktreeSteps,
        buildCommitWorktreeSteps: buildCommitWorktreeSteps,
        buildMergeWorktreeSteps: buildMergeWorktreeSteps,
        buildLeaveWorktreeSteps: buildLeaveWorktreeSteps,
        runAgentLoop: runAgentLoop,
        truncate: truncate,
    };

    if (typeof window !== 'undefined') window.CodeEngine = CodeEngine;
    if (typeof globalThis !== 'undefined') globalThis.CodeEngine = CodeEngine;
    if (typeof module !== 'undefined' && module.exports) module.exports = CodeEngine;
})();
