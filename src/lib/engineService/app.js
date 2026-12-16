// app.js — the Agent Engine service (com.chatoss.engine). The app-to-app
// runtime boots this app HEADLESS (offscreen sandboxed frame) whenever another
// app calls com.chatoss.engine.*, waits for the handlers below, dispatches the
// call, and returns the result. This file:
//
//   • loads the platform engine module (engine.js) and the default tool
//     executor (serviceTools.js),
//   • registers the exported APIs via window.chatoss.apps.registerApi:
//     runTurn / status / cancel / answer / buildSystemPrompt / shouldCompact /
//     compact,
//   • streams runTurn progress (tokens, thinking, tool calls, questions, plan
//     updates) to the shared data key 'engine.progress' so the calling app can
//     render the run live (the app-to-app API is data-in/data-out — the Global
//     Data Store is the push channel),
//   • provides the engine's hooks: a default tool executor on the service's
//     own bridge (built-in trust level), a tsc --noEmit verify gate, and
//     interactive ask/mode/spawn hooks that publish to the progress channel
//     and await the caller's answer API.
//
// The engine's hook design is preserved: runTurn accepts executor: 'caller',
// in which case the service publishes each tool call to the progress channel
// and the CALLING app executes it with its own executor and answers via the
// answer API — so an app that wants its own tool executor keeps it.

(function () {
    'use strict';

    var chatoss = typeof window !== 'undefined' ? window.chatoss : null;
    var Engine = window.CodeEngine;
    var ServiceTools = window.ServiceTools;

    if (!chatoss || !Engine || !ServiceTools) return; // tests load the libs directly

    var PROGRESS_KEY = 'engine.progress';
    var REQUEST_TIMEOUT_MS = 5 * 60_000; // interactive asks settle like approvals

    // ── run registry ──────────────────────────────────────────────────────────
    // conversationId → { callId, controller, startedAt, round, done }
    var runs = {};

    // Interactive requests awaiting the caller's answer API:
    // id → { callId, resolve, timer }
    var pendingRequests = {};

    // 🔴 callId → conversationId. EVERY event published on the progress channel
    // must carry `conversationId` — callers subscribe to one shared data key and
    // filter on it (see the .aip Code app's engine.js). The ordinary events get
    // it from publishRun's closure; the INTERACTIVE ones (toolRequest / ask /
    // modeRequest) come out of the module-level requestFromCaller, which has no
    // closure over the run, so it reads the id from here. Without this, every
    // tool request is silently dropped and the caller-executor loop can never
    // execute a single tool.
    var callConv = {};

    function uid(prefix) {
        return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    }

    // 🔴 Progress events split into EPHEMERAL and DURABLE.
    //
    // Token streaming published one data.set per token, and data.set PERSISTS —
    // one SQLite row written per token, thousands per turn, for values whose
    // only consumer is a live subscriber already listening. data.publish
    // notifies this window's data.onChanged subscribers and updates the
    // in-memory cache with NO SQLite write and no cross-window broadcast, which
    // is exactly right for a high-frequency stream.
    //
    // Everything a LATE subscriber must be able to recover stays on data.set:
    // 'done' (the run is over — a caller that subscribes after the fact must
    // still see it), 'plan', 'assistantMessage', 'queueTask', 'status', and
    // every interactive request ('ask' / 'modeRequest' / 'toolRequest'), whose
    // answer the whole loop is blocked on.
    var EPHEMERAL_EVENT_KINDS = ['token', 'thinking', 'toolCall', 'toolResult'];

    function publish(ev) {
        // Best-effort: a failed publish must never break the run.
        var ephemeral = !!ev && EPHEMERAL_EVENT_KINDS.indexOf(ev.kind) !== -1;
        if (ephemeral && chatoss.data && typeof chatoss.data.publish === 'function') {
            try {
                return chatoss.data.publish(PROGRESS_KEY, ev);
            } catch (e) {
                // Fall through to data.set — an older host without data.publish
                // (or a throwing one) must still stream progress.
            }
        }
        try {
            return chatoss.data.set(PROGRESS_KEY, ev);
        } catch (e) {
            return Promise.resolve(false);
        }
    }

    /** Warn (never throw) when the caller advertises a tool the service's
     *  dispatch chain has no handler for. A declared-but-unhandled tool is a
     *  silent trap: the model sees the schema, calls it, and gets back
     *  'Error: unknown tool <name>' with no hint about why. Mirrors the Code
     *  app's dev-time registry check (codeAgentTools.ts / useChat.ts).
     *
     *  🔴 Only meaningful when the SERVICE executes the tools. An app in
     *  caller-executor mode (both Code and Create pass executor: 'caller')
     *  executes its OWN tools, so the service's handler set says nothing about
     *  it — running this there produced false alarms for every app-specific
     *  tool (Create's publish_app / preview_check / search_docs), training the
     *  reader to ignore the one warning that matters. */
    function validateToolRegistry(toolDefs) {
        if (!Array.isArray(toolDefs) || toolDefs.length === 0) return;
        var handled = ServiceTools.handledToolNames();
        var missing = toolDefs
            .filter(function (d) { return d && d.function && !handled.has(d.function.name); })
            .map(function (d) { return d.function.name; });
        if (missing.length > 0) {
            var msg = 'WARNING: these advertised tools have no handler: ' + missing.join(', ') + ' — they will return "unknown tool"';
            console.warn(msg);
            // Publish a progress event if the publish fn is available — best-effort.
            try { publish({ kind: 'status', status: msg }); } catch (e) {}
        }
    }

    /** Ask the caller (via the progress channel + answer API) and await the
     *  reply. Resolves null on timeout — the engine proceeds autonomously. */
    function requestFromCaller(callId, kind, payload) {
        return new Promise(function (resolve) {
            var id = uid(kind);
            var timer = setTimeout(function () {
                delete pendingRequests[id];
                resolve(null);
            }, REQUEST_TIMEOUT_MS);
            pendingRequests[id] = { callId: callId, resolve: resolve, timer: timer };
            var ev = {
                kind: kind,
                id: id,
                callId: callId,
                conversationId: callConv[callId] || '',
                at: Date.now(),
            };
            for (var k in payload) ev[k] = payload[k];
            publish(ev);
        });
    }

    function settleRequest(id, value) {
        var pending = pendingRequests[id];
        if (!pending) return false;
        delete pendingRequests[id];
        clearTimeout(pending.timer);
        pending.resolve(value);
        return true;
    }

    // ── the default tool executor (service-side bridge) ──────────────────────
    function buildDefaultExecutor(callId) {
        return ServiceTools.createExecutor(
            {
                files: {
                    readFile: function (path, opts) {
                        return chatoss.files.readFile(path, opts);
                    },
                    readFileBinary: function (path) {
                        return chatoss.files.readFile(path, { binary: true });
                    },
                    writeFile: function (path, contents) {
                        return chatoss.files.writeFile(path, contents);
                    },
                    listDir: function (path) {
                        return chatoss.files.listDir(path);
                    },
                    search: function (query, opts) {
                        return chatoss.files.search(query, opts);
                    },
                },
                terminal: {
                    exec: function (cmd, opts) {
                        return chatoss.terminal.exec(cmd, opts);
                    },
                },
                web: {
                    search: function (q, n) {
                        return chatoss.web.search(q, n);
                    },
                    fetch: function (url) {
                        return chatoss.web.fetch(url);
                    },
                },
                http: {
                    request: function (opts) {
                        return chatoss.http.request(opts);
                    },
                },
                boards: chatoss.boards || null,
                proposeTask: chatoss.proposeTask || null,
                notifications: chatoss.notifications || null,
                scopedData: chatoss.scopedData || null,
                headless: false, // the service's own bridge is rooted by the host
                declaredPrefixes: declaredPrefixes(),
                // The shell the service's terminal.exec routes to (cmd.exe on
                // Windows) decides how git arguments must be quoted.
                hostOs: Engine.detectHostOs(),
            },
            { publish: publish, callId: callId, subagentConcurrency: SUBAGENT_CONCURRENCY },
        );
    }

    function declaredPrefixes() {
        // Mirror the manifest list (the bridge enforces it too — this is for
        // our own headless pre-check and honesty in tool results).
        return ['git', 'ls', 'grep', 'rg', 'node', 'npm', 'npx', 'tsc', 'cargo', 'go', 'mkdir', 'cp', 'mv', 'find', 'cat', 'head', 'tail', 'sed', 'awk', 'diff', 'wc', 'stat', 'file', 'which', 'echo', 'pwd', 'env', 'date', 'uname', 'python3', 'rustc'];
    }

    // ── verify: tsc gate (mirrors the built-in verify gate) ──────────────────
    async function tscVerify(projectRoot, changedFiles) {
        if (!projectRoot) return null;
        var hasTsconfig = false;
        try {
            var text = await chatoss.files.readFile(String(projectRoot).replace(/\/+$/, '') + '/tsconfig.json');
            hasTsconfig = !!text;
        } catch (e) {
            hasTsconfig = false;
        }
        if (!hasTsconfig) return null; // plain HTML/CSS/JS projects: skip silently
        publish({ kind: 'status', status: 'Verifying with tsc --noEmit…' });
        var r = await chatoss.terminal.exec('npx tsc --noEmit', { cwd: projectRoot, timeoutMs: 120000 });
        if (r === null) return null; // user denied — don't loop on it
        if (r.exitCode === 0) return null;
        var out = String(r.output || '');
        return out.slice(0, 4000) + '\n(exit code ' + r.exitCode + ')';
    }

    // ── Orchestrate: sub-agents in git worktrees (service-side) ─────────────
    var SUBAGENT_CONCURRENCY = 3;

    async function runGitSteps(steps) {
        var log = [];
        for (var i = 0; i < steps.length; i += 1) {
            var step = steps[i];
            var r;
            try {
                r = await chatoss.terminal.exec(step.command, { cwd: step.cwd || null, timeoutMs: 120000 });
            } catch (e) {
                log.push('$ ' + step.command + '\nError: ' + (e && e.message ? e.message : String(e)));
                return { ok: false, log: log };
            }
            if (r === null) {
                log.push('$ ' + step.command + '\n(denied by the user)');
                return { ok: false, log: log };
            }
            log.push('$ ' + step.command + '\n' + (r.output || '(no output)') + '\n(exit code ' + (r.exitCode === undefined ? '?' : r.exitCode) + ')');
            if (r.exitCode !== 0) return { ok: false, log: log };
        }
        return { ok: true, log: log };
    }

    /** Spawn a sub-agent: its own worktree + a nested runTurn (isSubagent). */
    async function spawnSubAgent(task, parentArgs, spawnOpts) {
        spawnOpts = spawnOpts || {};
        var root = parentArgs.projectRoot || null;
        var model = parentArgs.model || null;
        var branch = 'chatoss/' + Engine.sanitizeBranch('engine-' + Date.now().toString(36) + '-' + task.title);
        var wtRoot = null;
        var worktree = task.worktree !== false && root;

        if (worktree) {
            var created = await runGitSteps(Engine.buildCreateWorktreeSteps(root, branch));
            if (!created.ok) throw new Error('could not create worktree: ' + created.log.join('\n'));
            wtRoot = Engine.worktreePath(root, branch);
        }

        var subArgs = {
            conversationId: uid('sub'),
            messages: [
                {
                    role: 'user',
                    content:
                        'You are a sub-agent. Complete this task and report a summary:\n\n' +
                        task.title +
                        '\n\n' +
                        task.description,
                },
            ],
            tools: parentArgs.tools || [],
            mode: 'agent',
            model: model,
            projectRoot: wtRoot || root,
            projectRoots: [wtRoot || root].filter(Boolean),
            verify: parentArgs.verify !== false,
            executor: spawnOpts.forceDefaultExecutor ? 'default' : (parentArgs.executor || 'default'),
            isSubagent: true,
            // The sub-agent needs the project context too (Host OS above all —
            // it writes the shell commands).
            hostOs: parentArgs.hostOs || undefined,
            // Only claim the worktree branch when a worktree was actually made —
            // otherwise the sub-agent runs on the parent's branch.
            gitBranch: worktree ? branch : (parentArgs.gitBranch || null),
            worktree: worktree ? { path: wtRoot, mainRoot: root } : null,
            headless: !!parentArgs.headless,
            declaredPrefixes: parentArgs.declaredPrefixes || [],
        };
        var result = await handleRunTurn(subArgs);
        var summary =
            (result.finalMessage && result.finalMessage.content) ||
            (result.aborted ? 'Sub-agent aborted.' : 'Sub-agent finished with no message.');
        if (worktree) {
            var merged = await runGitSteps(Engine.buildMergeWorktreeSteps(root, branch));
            if (!merged.ok) {
                summary += '\n(merge failed: ' + merged.log.join('\n') + ')';
            }
        }
        return summary;
    }

    // ── runTurn ───────────────────────────────────────────────────────────────
    async function handleRunTurn(args) {
        args = args || {};
        var convId = String(args.conversationId || '');
        if (!convId) throw new Error('runTurn needs a "conversationId".');
        if (!Array.isArray(args.messages)) throw new Error('runTurn needs a "messages" array.');

        var callId = uid('run');
        var controller = new AbortController();
        var run = { callId: callId, controller: controller, startedAt: Date.now(), round: 0, done: false };
        runs[convId] = run;
        callConv[callId] = convId;

        var mode = args.mode || 'agent';
        var model = args.model || null;
        var projectRoot = args.projectRoot || null;
        var projectRoots = (Array.isArray(args.projectRoots) && args.projectRoots.length
            ? args.projectRoots.slice()
            : (projectRoot ? [projectRoot] : [])
        ).filter(Boolean);
        var executorMode = args.executor === 'caller' ? 'caller' : 'default';

        // The engine builds + prepends the system prompt itself (transient —
        // never returned to the caller). 🔴 Everything the `# Project` block
        // needs comes from the caller's args: without gitBranch / openFile /
        // changedFiles the block still carries Root, Folder name, Host OS and
        // the run_command cwd line, which is the part that keeps the model from
        // writing POSIX commands on Windows and from asking which directory.
        var systemPrompt = Engine.buildSystemPrompt(mode, {
            projectRoot: projectRoot,
            projectRoots: projectRoots,
            headless: !!args.headless,
            declaredPrefixes: Array.isArray(args.declaredPrefixes) ? args.declaredPrefixes : [],
            hostOs: typeof args.hostOs === 'string' && args.hostOs ? args.hostOs : Engine.detectHostOs(),
            gitBranch: typeof args.gitBranch === 'string' ? args.gitBranch : null,
            openFile: args.openFile && args.openFile.name ? args.openFile : null,
            changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : [],
            rightSidebarOpen: !!args.rightSidebarOpen,
            worktree: args.worktree && args.worktree.path ? args.worktree : null,
        });
        if (typeof args.systemPrompt === 'string' && args.systemPrompt) {
            systemPrompt += '\n\n' + args.systemPrompt;
        }
        var conv = {
            id: convId,
            mode: mode,
            model: model,
            projectRoot: projectRoot,
            projectRoots: projectRoots,
            compaction: null,
            messages: [{ role: 'system', content: systemPrompt }].concat(args.messages),
        };

        var publishRun = function (ev) {
            ev.callId = callId;
            ev.conversationId = convId;
            ev.at = Date.now();
            return publish(ev);
        };

        // 🔴 Engine-owned tools the caller did not advertise (spawn_subagents,
        // worktree_status) are injected into the tool list here — otherwise the
        // model never sees a schema for them and the handlers are dead code. An
        // INJECTED tool is always executed by the SERVICE, never sent to a
        // caller-mode executor: the caller has no handler for a tool it never
        // advertised, so asking it would just burn the request timeout.
        var augmented = Engine.augmentToolDefs(mode, Array.isArray(args.tools) ? args.tools : []);
        var injectedTools = augmented.injected;
        var defaultExecutor = buildDefaultExecutor(callId);

        // Resolve a tool path argument exactly the way the default executor
        // does, so the engine's read cache and edit-retry tracker key on the
        // same string in BOTH executor modes (see runAgentLoop's pathKey hook).
        var pathKey = function (raw, turnCtx) {
            var tgt = ServiceTools.resolveTarget(turnCtx || {}, raw);
            return tgt && tgt.abs ? tgt.abs : String(raw || '');
        };
        // The project-relative form the default executor reports in changedFiles
        // (the verify gate lists them back to the model).
        var relPathOf = function (raw, turnCtx) {
            var tgt = ServiceTools.resolveTarget(turnCtx || {}, raw);
            return tgt && tgt.rel ? tgt.rel : String(raw || '');
        };

        // The tool executor: the service's default, or the caller's own via the
        // progress channel + answer API (the engine's hook design preserved).
        var executeTool;
        if (executorMode === 'caller') {
            executeTool = async function (name, toolArgs, turnCtx) {
                if (injectedTools.indexOf(name) !== -1) {
                    return defaultExecutor(name, toolArgs, turnCtx);
                }
                var result = await requestFromCaller(callId, 'toolRequest', {
                    name: name,
                    args: toolArgs,
                    turnCtx: {
                        mode: turnCtx.mode,
                        readOnly: turnCtx.readOnly,
                        projectRoot: turnCtx.projectRoot,
                        projectRoots: turnCtx.projectRoots,
                        isSubagent: !!turnCtx.isSubagent,
                    },
                });
                if (result === null) {
                    return 'Error: the calling app did not answer the tool request in time.';
                }
                // 🔴 Keep the engine's reliability mechanisms working even though
                // the CALLER executed the tool. Both were silently inert here:
                //   • the read cache was never consulted, so a duplicate read of
                //     an unchanged file in one tool batch spent its full content
                //     in context again instead of the short "[unchanged …]" hit;
                //   • edit-retry failures were keyed on the RAW argument
                //     ("src/a.ts") while the breaker check keys on the resolved
                //     path, so 3 failed edits never tripped the circuit breaker.
                if (name !== 'read_file' && name !== 'edit_file' && name !== 'write_file') return result;
                var key = pathKey((toolArgs && toolArgs.path) || '', turnCtx);
                var rel = relPathOf(toolArgs && toolArgs.path, turnCtx);
                if (name === 'read_file' && turnCtx.readCache) {
                    // The caller returned the file's rendered content; a second
                    // read in the same batch that produces the identical result
                    // is the duplicate the cache exists to collapse.
                    var dup = turnCtx.readCache.checkDuplicate(key, String(result));
                    if (dup) return dup;
                    turnCtx.readCache.record(key, String(result));
                } else if (name === 'edit_file') {
                    if (/^Error: old_string not found/.test(String(result))) {
                        turnCtx.editRetries.recordFailure(key, Engine.lineFromEditError(result));
                    } else if (/^Edited /.test(String(result))) {
                        turnCtx.editRetries.recordSuccess(key);
                        turnCtx.changedFiles.add(rel);
                        if (turnCtx.readCache) turnCtx.readCache.invalidate(key);
                    }
                } else if (name === 'write_file' && /^Wrote /.test(String(result))) {
                    turnCtx.changedFiles.add(rel);
                    if (turnCtx.readCache) turnCtx.readCache.invalidate(key);
                }
                return result;
            };
        } else {
            executeTool = defaultExecutor;
        }

        // Tool-registry validation: the caller's advertised tool definitions are
        // checked against the service's dispatch handlers BEFORE the loop runs.
        // A declared-but-unhandled tool would otherwise surface only as a bare
        // 'Error: unknown tool <name>' to the model — warn loudly instead. Never
        // throws: a missing handler must not break the run. Skipped entirely in
        // caller-executor mode (the caller's handlers are not ours to know).
        if (executorMode !== 'caller') validateToolRegistry(args.tools);

        var result;
        try {
            result = await Engine.runAgentLoop({
                chat: chatoss.chat,
                conv: conv,
                toolDefs: augmented.defs,
                executeTool: executeTool,
                pathKey: pathKey,
                signal: controller.signal,
                projectRoot: projectRoot,
                projectRoots: projectRoots,
                maxRounds: typeof args.maxRounds === 'number' && args.maxRounds > 0 ? args.maxRounds : 24,
                verify:
                    args.verify === false
                        ? null
                        : function (changedFiles) {
                              return tscVerify(projectRoot, changedFiles);
                          },
                isSubagent: !!args.isSubagent,
                askUser: function (question, options) {
                    return requestFromCaller(callId, 'ask', { question: question, options: options || [] });
                },
                updatePlan: function (steps, explanation) {
                    publishRun({ kind: 'plan', steps: steps, explanation: explanation || '' });
                    return Promise.resolve();
                },
                requestAgentMode: function (requested) {
                    return requestFromCaller(callId, 'modeRequest', { requested: requested || '' });
                },
                spawnSubAgent: function (task) {
                    // 🔴 A sub-agent spawned by an INJECTED spawn_subagents runs
                    // its own nested conversation, whose id the calling app never
                    // saw — so it would never answer that run's tool requests and
                    // every tool would burn the 5-minute request timeout. Nested
                    // runs of an engine-owned spawn therefore use the SERVICE's
                    // own executor (built-in trust, full bridge).
                    return spawnSubAgent(task, args, {
                        forceDefaultExecutor: injectedTools.indexOf('spawn_subagents') !== -1,
                    });
                },
                queueTask: function (item) {
                    publishRun({ kind: 'queueTask', item: item });
                    return Promise.resolve('queued');
                },
                onToken: function (t) {
                    publishRun({ kind: 'token', text: t });
                },
                onThinking: function (t) {
                    publishRun({ kind: 'thinking', text: t });
                },
                onTool: function (kind, data) {
                    publishRun({
                        kind: kind === 'call' ? 'toolCall' : 'toolResult',
                        name: data.name,
                        args: data.args,
                        result: data.result,
                        blocked: !!data.blocked,
                        breaker: !!data.breaker,
                    });
                },
                onAssistantMessage: function (msg) {
                    publishRun({ kind: 'assistantMessage', message: msg });
                },
            });
        } finally {
            // 🔴 A thrown runTurn must NOT leave the run marked running, and the
            // callId → conversationId entry must not leak (one per turn, forever).
            run.done = true;
            delete callConv[callId];
            if (runs[convId] === run) delete runs[convId];
        }

        publishRun({ kind: 'done', aborted: result.aborted, rounds: result.rounds });
        return {
            messages: result.messages,
            finalMessage: result.finalMessage,
            aborted: result.aborted,
            rounds: result.rounds,
        };
    }

    // ── register the exported APIs ────────────────────────────────────────────
    chatoss.apps.registerApi('runTurn', handleRunTurn);

    chatoss.apps.registerApi('status', function (args) {
        args = args || {};
        var run = runs[String(args.conversationId || '')];
        if (!run) return null;
        return {
            running: !run.done,
            callId: run.callId,
            startedAt: run.startedAt,
            round: run.round,
        };
    });

    chatoss.apps.registerApi('cancel', function (args) {
        args = args || {};
        var run = runs[String(args.conversationId || '')];
        if (!run || run.done) return { cancelled: false };
        run.controller.abort();
        return { cancelled: true };
    });

    chatoss.apps.registerApi('answer', function (args) {
        args = args || {};
        var id = String(args.id || '');
        var pending = pendingRequests[id];
        if (!pending) return { answered: false };
        if (args.callId && pending.callId !== String(args.callId)) return { answered: false };
        settleRequest(id, args.value !== undefined ? args.value : null);
        return { answered: true };
    });

    chatoss.apps.registerApi('buildSystemPrompt', function (args) {
        args = args || {};
        return Engine.buildSystemPrompt(args.mode || 'agent', {
            projectRoot: args.projectRoot || null,
            projectRoots: Array.isArray(args.projectRoots) ? args.projectRoots : [],
            headless: !!args.headless,
            declaredPrefixes: Array.isArray(args.declaredPrefixes) ? args.declaredPrefixes : [],
            // The same project-context args runTurn accepts, so a caller
            // previewing the prompt sees exactly the prompt the run will use.
            hostOs: typeof args.hostOs === 'string' && args.hostOs ? args.hostOs : Engine.detectHostOs(),
            gitBranch: typeof args.gitBranch === 'string' ? args.gitBranch : null,
            openFile: args.openFile && args.openFile.name ? args.openFile : null,
            changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : [],
            rightSidebarOpen: !!args.rightSidebarOpen,
            worktree: args.worktree && args.worktree.path ? args.worktree : null,
        });
    });

    chatoss.apps.registerApi('shouldCompact', function (args) {
        args = args || {};
        return Engine.shouldCompact(Array.isArray(args.messages) ? args.messages : [], args.compaction || null);
    });

    chatoss.apps.registerApi('compact', async function (args) {
        args = args || {};
        var conv = {
            messages: Array.isArray(args.messages) ? args.messages : [],
            compaction: args.compaction || null,
            model: args.model || null,
        };
        var done = await Engine.compactConversation(chatoss.chat, conv, args.model || null);
        return done;
    });
})();
