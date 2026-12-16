// The window.chatoss proxy that runs INSIDE every .aip app's sandboxed frame.
//
// SINGLE SOURCE, TWO CONSUMERS — keep this file plain ES5-ish JS with no
// imports and no literal "</script" sequence:
//   • Rust (src-tauri/src/aip.rs) embeds it via include_str! and injects it
//     into every text/html response served over aip:// (the desktop path).
//   • lib/appRuntime.ts imports it with Vite's ?raw and inlines it into the
//     srcdoc fallback (the browser-preview path).
//
// Protocol (sessionless — the parent routes by event.source):
//   app  → parent  { __chatoss:'v1', callId, namespace, method, args }
//   parent → app   { __chatoss:'v1', callId, result }            (call resolved)
//   parent → app   { __chatoss:'v1', cbInvoke, invokeId, args }  (invoke an app callback)
//   app  → parent  { __chatoss:'v1', cbResult: invokeId, result|error }
//   app  → parent  { __chatoss:'v1', abort: signalId }           (an AbortSignal fired)
//   parent → app   { __chatoss:'v1', drop: [files] }             (drag-and-drop payload)
//
// Function-valued arguments become {__chatossCb} markers the parent hydrates
// into invoke-back functions (return values awaited); AbortSignals become
// {__chatossSignal} markers wired to abort messages.

(function () {
    var MARK = 'v1';
    var pendingCalls = {};
    var callbacks = {};
    var dropHandlers = [];
    var counter = 0;

    function sanitize(value, depth) {
        depth = depth || 0;
        if (typeof value === 'function') {
            var cbId = 'cb-' + (++counter);
            callbacks[cbId] = value;
            return { __chatossCb: cbId };
        }
        // 🔴 Guard: only register the abort listener on a REAL AbortSignal. A
        // non-signal (undefined/null/plain object) passed as `signal` used to crash
        // with "signal.removeEventListener is not a function" — now we skip it and
        // let the caller see a clear error if they try to use it as a signal.
        if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) {
            var sigId = 'sig-' + (++counter);
            if (value.aborted) {
                setTimeout(function () {
                    parent.postMessage({ __chatoss: MARK, abort: sigId }, '*');
                }, 0);
            } else {
                value.addEventListener('abort', function () {
                    parent.postMessage({ __chatoss: MARK, abort: sigId }, '*');
                });
            }
            return { __chatossSignal: sigId };
        } else if (value && typeof value === 'object' && typeof value.addEventListener === 'function') {
            // Duck-typed AbortSignal (not instanceof AbortSignal but has the API).
            var sigId2 = 'sig-' + (++counter);
            if (value.aborted) {
                setTimeout(function () {
                    parent.postMessage({ __chatoss: MARK, abort: sigId2 }, '*');
                }, 0);
            } else {
                value.addEventListener('abort', function () {
                    parent.postMessage({ __chatoss: MARK, abort: sigId2 }, '*');
                });
            }
            return { __chatossSignal: sigId2 };
        }
        // 🔴 NEVER add a catch-all `else` to the signal chain above. Every value
        // that is not a signal MUST fall through to the array/plain-object
        // recursion below — `call()` sanitizes the whole arguments ARRAY, so a
        // catch-all replaces every bridge call's arguments and the host's
        // `(data.args ?? []).map(...)` throws, hanging every call forever. That
        // shipped once (147138b); appBridgeProxy.test.ts locks it.
        if (Array.isArray(value)) {
            return value.map(function (item) {
                return sanitize(item, depth + 1);
            });
        }
        if (value && typeof value === 'object' && depth < 4 && Object.getPrototypeOf(value) === Object.prototype) {
            var out = {};
            for (var key in value) out[key] = sanitize(value[key], depth + 1);
            return out;
        }
        return value;
    }

    // openExternal.open(url) twice within 800ms is ONE browser tab: the link guard below runs BEFORE an app's own click
    // handler (capture phase), so an app that opens the URL itself would otherwise open it twice. A REJECTED open (the
    // capability is off / the host is not on the allowlist) is forgotten, so a retry still reaches the host and gets
    // the real answer instead of a silent success.
    var recentOpens = {};
    var recentOpenCount = 0;
    function isDuplicateOpen(key) {
        var now = Date.now();
        if (recentOpens[key] !== undefined && now - recentOpens[key] < 800) return true;
        if (recentOpenCount > 50) { recentOpens = {}; recentOpenCount = 0; }
        if (recentOpens[key] === undefined) recentOpenCount++;
        recentOpens[key] = now;
        return false;
    }

    function call(namespace, method, args) {
        var openKey = null;
        if (namespace === 'openExternal' && method === 'open') {
            openKey = String(args && args.length ? args[0] : '');
            if (isDuplicateOpen(openKey)) return Promise.resolve();
        }
        var callId = 'call-' + (++counter);
        var promise = new Promise(function (resolve, reject) {
            pendingCalls[callId] = { resolve: resolve, reject: reject };
            parent.postMessage(
                {
                    __chatoss: MARK,
                    callId: callId,
                    namespace: namespace,
                    method: method,
                    args: sanitize(Array.prototype.slice.call(args)),
                },
                '*',
            );
        });
        if (openKey !== null) {
            promise.then(null, function () {
                delete recentOpens[openKey];
            });
        }
        return promise;
    }

    function makeProxy(namespace) {
        return new Proxy(
            {},
            {
                get: function (_, method) {
                    return function () {
                        return call(namespace, method, arguments);
                    };
                },
            },
        );
    }

    // process: pipe-based subprocess sessions (the sibling of terminal.spawn).
    // Same handle pattern as makeTerminal: spawn returns a SESSION ID; the proxy
    // owns the id and re-dispatches write/kill/onData/onStderr/onExit by it.
    function makeProcess() {
        function spawn(cmd, opts) {
            return call('process', 'spawn', [cmd, opts]).then(function (id) {
                if (id == null) return null;
                return {
                    id: id,
                    write: function (data) { return call('process', 'write', [id, data]); },
                    kill: function () { return call('process', 'kill', [id]); },
                    onData: function (cb) {
                        call('process', 'onData', [id, cb]);
                        return function () {};
                    },
                    onStderr: function (cb) {
                        call('process', 'onStderr', [id, cb]);
                        return function () {};
                    },
                    onExit: function (cb) {
                        call('process', 'onExit', [id, cb]);
                        return function () {};
                    },
                };
            });
        }
        return { spawn: spawn };
    }

    // apps: the app-to-app API. registerApi stores the handler LOCALLY (it must
    // run in THIS frame) and tells the host the name is registered; the host
    // then dispatches other apps' calls as { apiCall } messages, which the
    // listener below routes to the local handler and answers with { apiResult }.
    function makeApps() {
        var handlers = {};
        window.addEventListener('message', function (event) {
            if (event.source !== window.parent) return;
            var data = event.data;
            if (!data || data.__chatoss !== MARK) return;
            if (!data.apiCall || typeof data.apiCall !== 'object') return;
            var apiCall = data.apiCall;
            var handler = handlers[apiCall.method];
            if (typeof handler !== 'function') {
                parent.postMessage(
                    { __chatoss: MARK, apiResult: { callId: apiCall.callId, error: 'No handler registered for "' + apiCall.method + '".' } },
                    '*',
                );
                return;
            }
            try {
                var out = handler(apiCall.args);
                if (out && typeof out.then === 'function') {
                    out.then(
                        function (value) {
                            parent.postMessage({ __chatoss: MARK, apiResult: { callId: apiCall.callId, result: value } }, '*');
                        },
                        function (err) {
                            parent.postMessage(
                                { __chatoss: MARK, apiResult: { callId: apiCall.callId, error: String((err && err.message) || err) } },
                                '*',
                            );
                        },
                    );
                } else {
                    parent.postMessage({ __chatoss: MARK, apiResult: { callId: apiCall.callId, result: out } }, '*');
                }
            } catch (err) {
                parent.postMessage(
                    { __chatoss: MARK, apiResult: { callId: apiCall.callId, error: String((err && err.message) || err) } },
                    '*',
                );
            }
        });
        return {
            registerApi: function (name, handler) {
                handlers[name] = handler;
                return call('apps', 'registerApi', [name, handler]);
            },
            call: function (appId, method, args, opts) {
                return call('apps', 'call', [appId, method, args, opts]);
            },
            listApis: function () {
                return call('apps', 'listApis', []);
            },
        };
    }

    window.addEventListener('message', function (event) {
        // Only the host window may drive this frame.
        if (event.source !== window.parent) return;
        var data = event.data;
        if (!data || data.__chatoss !== MARK) return;

        // A bridge call resolved.
        if (data.callId && pendingCalls[data.callId]) {
            var pending = pendingCalls[data.callId];
            delete pendingCalls[data.callId];
            if (data.result && data.result.__error) pending.reject(new Error(data.result.__error));
            else pending.resolve(data.result);
            return;
        }

        // The host is invoking one of our callbacks (onToken, onToolCall, …).
        if (data.cbInvoke && callbacks[data.cbInvoke]) {
            var invokeId = data.invokeId;
            Promise.resolve()
                .then(function () {
                    return callbacks[data.cbInvoke].apply(null, data.args || []);
                })
                .then(
                    function (result) {
                        parent.postMessage({ __chatoss: MARK, cbResult: invokeId, result: result }, '*');
                    },
                    function (err) {
                        parent.postMessage(
                            { __chatoss: MARK, cbResult: invokeId, error: String((err && err.message) || err) },
                            '*',
                        );
                    },
                );
            return;
        }

        // Files dropped onto the app window (contents included).
        if (data.drop) {
            var files = data.drop.map(function (f) {
                return {
                    name: f.name,
                    type: f.type,
                    size: f.size,
                    arrayBuffer: function () {
                        return Promise.resolve(f.buffer);
                    },
                    text: function () {
                        return Promise.resolve(new TextDecoder().decode(f.buffer));
                    },
                };
            });
            dropHandlers.forEach(function (handler) {
                handler(files);
            });
        }
    });

    // webview: mostly host-routed, plus a client-side mount() convenience that
    // keeps an embedded view glued to a DOM element (ResizeObserver + scroll/
    // resize). Explicit (not makeProxy) because mount runs IN the app frame.
    function makeWebview() {
        function open(opts) { return call('webview', 'open', [opts]); }
        function close(id) { return call('webview', 'close', [id]); }
        function embed(opts) { return call('webview', 'embed', [opts]); }
        function setBounds(opts) { return call('webview', 'setBounds', [opts]); }
        function navigate(opts) { return call('webview', 'navigate', [opts]); }
        function on(id, cb) { return call('webview', 'on', [id, cb]); }
        function goBack(id) { return call('webview', 'goBack', [id]); }
        function goForward(id) { return call('webview', 'goForward', [id]); }
        function reload(id) { return call('webview', 'reload', [id]); }
        function mount(element, opts) {
            if (!element || !element.getBoundingClientRect) {
                return { ready: Promise.reject(new Error('webview.mount needs a DOM element')), close: function () {} };
            }
            var currentId = null, ro = null, disposed = false;
            function rectOf() {
                var b = element.getBoundingClientRect();
                return { x: b.left, y: b.top, width: b.width, height: b.height };
            }
            function push() { if (currentId) setBounds({ id: currentId, rect: rectOf() }); }
            var ready = embed({ url: opts && opts.url, rect: rectOf() }).then(function (res) {
                currentId = res && res.id;
                if (disposed) { if (currentId) close(currentId); return res; }
                if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(push); ro.observe(element); }
                window.addEventListener('scroll', push, true);
                window.addEventListener('resize', push);
                return res;
            });
            return {
                ready: ready,
                update: push,
                navigate: function (url) {
                    return ready.then(function () { return currentId ? navigate({ id: currentId, url: url }) : null; });
                },
                onEvent: function (cb) {
                    return ready.then(function () { return currentId ? on(currentId, cb) : null; });
                },
                close: function () {
                    disposed = true;
                    if (ro) { ro.disconnect(); ro = null; }
                    window.removeEventListener('scroll', push, true);
                    window.removeEventListener('resize', push);
                    return ready.then(function () { var id = currentId; currentId = null; return id ? close(id) : null; });
                },
            };
        }
        return {
            open: open, close: close, embed: embed, setBounds: setBounds, navigate: navigate,
            on: on, goBack: goBack, goForward: goForward, reload: reload, mount: mount,
        };
    }

    // terminal: mostly host-routed, plus a client-side mount() that renders a
    // real xterm.js terminal bound to a spawn() session (the OS injects the
    // xterm UMD assets as window.__chatossXtermAssets). Explicit (not makeProxy)
    // because spawn() returns a SESSION HANDLE whose methods each route back to
    // the host by id (a handle object can't survive the postMessage boundary —
    // functions are stripped — so the proxy owns the id and re-dispatches).
    function makeTerminal() {
        function requestSession(opts) { return call('terminal', 'requestSession', [opts]); }
        function exec(cmd, opts) { return call('terminal', 'exec', [cmd, opts]); }

        function spawn(cmd, opts) {
            return call('terminal', 'spawn', [cmd, opts]).then(function (id) {
                if (id == null) return null;
                return {
                    id: id,
                    write: function (data) { return call('terminal', 'write', [id, data]); },
                    // key/paste: input fidelity for interactive TUIs. write() is
                    // raw bytes, so write(text) followed by write('\r') reaches the
                    // child in ONE read() — an Ink TUI (Claude Code, Codex) treats a
                    // large single read as a PASTE, and the '\r' inside it becomes a
                    // literal newline in the input box instead of submitting. key()
                    // is delivered as its own read; paste() brackets the payload when
                    // the child has bracketed-paste mode on (only the host can see
                    // that), which also keeps newlines inside the text literal.
                    key: function (name) { return call('terminal', 'key', [id, name]); },
                    paste: function (text) { return call('terminal', 'paste', [id, text]); },
                    modes: function () { return call('terminal', 'modes', [id]); },
                    resize: function (cols, rows) { return call('terminal', 'resize', [id, cols, rows]); },
                    kill: function () { return call('terminal', 'kill', [id]); },
                    getOutput: function (opts) { return call('terminal', 'getOutput', [id, opts]); },
                    getScreen: function () { return call('terminal', 'getScreen', [id]); },
                    getCursor: function () { return call('terminal', 'getCursor', [id]); },
                    isWaitingForInput: function () { return call('terminal', 'isWaitingForInput', [id]); },
                    onStateChange: function (cb) {
                        call('terminal', 'onStateChange', [id, cb]);
                        return function () {};
                    },
                    onData: function (cb) {
                        // The host invokes cb via the {__chatossCb} invoke-back
                        // channel (like webview.on). The proxy can't stop a host
                        // stream by id today, so the unsubscribe is best-effort:
                        // it no-ops (the stream ends with kill()/dispose).
                        call('terminal', 'onData', [id, cb]);
                        return function () {};
                    },
                    onExit: function (cb) {
                        call('terminal', 'onExit', [id, cb]);
                        return function () {};
                    },
                    onDegenerateOutput: function (cb) {
                        call('terminal', 'onDegenerateOutput', [id, cb]);
                        return function () {};
                    },
                    getDegenerateInfo: function () { return call('terminal', 'getDegenerateInfo', [id]); },
                    answerPrompt: function (i) { return call('terminal', 'answerPrompt', [id, i]); },
                };
            });
        }

        // spawnCodingAgent: same session-handle shape as spawn(), but the host
        // builds the claude/codex auto-approval permission flags (acceptEdits /
        // bypassPermissions) so a coding sub-agent CLI never stalls in 'manual
        // mode' waiting for an edit-approval prompt. The proxy owns the id and
        // re-dispatches each method back to the host, exactly like spawn().
        function spawnCodingAgent(agent, opts) {
            return call('terminal', 'spawnCodingAgent', [agent, opts]).then(function (id) {
                if (id == null) return null;
                return {
                    id: id,
                    write: function (data) { return call('terminal', 'write', [id, data]); },
                    // key/paste: input fidelity for interactive TUIs. write() is
                    // raw bytes, so write(text) followed by write('\r') reaches the
                    // child in ONE read() — an Ink TUI (Claude Code, Codex) treats a
                    // large single read as a PASTE, and the '\r' inside it becomes a
                    // literal newline in the input box instead of submitting. key()
                    // is delivered as its own read; paste() brackets the payload when
                    // the child has bracketed-paste mode on (only the host can see
                    // that), which also keeps newlines inside the text literal.
                    key: function (name) { return call('terminal', 'key', [id, name]); },
                    paste: function (text) { return call('terminal', 'paste', [id, text]); },
                    modes: function () { return call('terminal', 'modes', [id]); },
                    resize: function (cols, rows) { return call('terminal', 'resize', [id, cols, rows]); },
                    kill: function () { return call('terminal', 'kill', [id]); },
                    getOutput: function (opts) { return call('terminal', 'getOutput', [id, opts]); },
                    getScreen: function () { return call('terminal', 'getScreen', [id]); },
                    getCursor: function () { return call('terminal', 'getCursor', [id]); },
                    isWaitingForInput: function () { return call('terminal', 'isWaitingForInput', [id]); },
                    onStateChange: function (cb) {
                        call('terminal', 'onStateChange', [id, cb]);
                        return function () {};
                    },
                    onData: function (cb) {
                        call('terminal', 'onData', [id, cb]);
                        return function () {};
                    },
                    onExit: function (cb) {
                        call('terminal', 'onExit', [id, cb]);
                        return function () {};
                    },
                    onDegenerateOutput: function (cb) {
                        call('terminal', 'onDegenerateOutput', [id, cb]);
                        return function () {};
                    },
                    getDegenerateInfo: function () { return call('terminal', 'getDegenerateInfo', [id]); },
                    answerPrompt: function (i) { return call('terminal', 'answerPrompt', [id, i]); },
                };
            });
        }

        // Persistent sessions (survive window close + app restart). The OS
        // records every spawn()'d session's metadata + output history, so an
        // app can show the user what ran before and re-adopt a live session.
        function listSessions() { return call('terminal', 'listSessions', []); }
        function attachSession(id) { return call('terminal', 'attachSession', [id]); }
        function reattachSession(id) {
            return call('terminal', 'reattachSession', [id]).then(function (sid) {
                if (sid == null) return null;
                // Same handle shape as spawn() — the proxy owns the id and
                // re-dispatches each method back to the host.
                return {
                    id: sid,
                    write: function (data) { return call('terminal', 'write', [sid, data]); },
                    key: function (name) { return call('terminal', 'key', [sid, name]); },
                    paste: function (text) { return call('terminal', 'paste', [sid, text]); },
                    modes: function () { return call('terminal', 'modes', [sid]); },
                    resize: function (cols, rows) { return call('terminal', 'resize', [sid, cols, rows]); },
                    kill: function () { return call('terminal', 'kill', [sid]); },
                    getOutput: function (opts) { return call('terminal', 'getOutput', [sid, opts]); },
                    getScreen: function () { return call('terminal', 'getScreen', [sid]); },
                    getCursor: function () { return call('terminal', 'getCursor', [sid]); },
                    isWaitingForInput: function () { return call('terminal', 'isWaitingForInput', [sid]); },
                    onStateChange: function (cb) {
                        call('terminal', 'onStateChange', [sid, cb]);
                        return function () {};
                    },
                    onData: function (cb) {
                        call('terminal', 'onData', [sid, cb]);
                        return function () {};
                    },
                    onExit: function (cb) {
                        call('terminal', 'onExit', [sid, cb]);
                        return function () {};
                    },
                };
            });
        }
        function killSession(id) { return call('terminal', 'killSession', [id]); }

        // mount a real xterm.js view onto a spawn() session. Lazily injects the
        // OS-bundled UMD assets (window.__chatossXtermAssets) the FIRST time it's
        // used, then reads the globals (window.Terminal, window.FitAddon) the
        // UMD builds set. Returns { dispose }.
        var xtermInjected = false;
        function ensureXtermAssets() {
            if (xtermInjected) return;
            xtermInjected = true;
            var a = window.__chatossXtermAssets;
            if (!a) return;
            if (document.querySelector('script[data-chatoss-xterm-js]')) return;
            // CSS first.
            var style = document.createElement('style');
            style.setAttribute('data-chatoss-xterm-css', '');
            style.textContent = a.css || '';
            document.head.appendChild(style);
            // The UMD builds assign Terminal / FitAddon to globalThis when run as
            // a plain <script> (no module system in the sandbox). We use a Blob URL
            // so the code executes in the app frame's global scope.
            function injectScript(src, marker) {
                var s = document.createElement('script');
                s.setAttribute(marker, '');
                var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
                s.src = url;
                s.onload = function () { URL.revokeObjectURL(url); };
                document.head.appendChild(s);
            }
            injectScript(a.js || '', 'data-chatoss-xterm-js');
            injectScript(a.fit || '', 'data-chatoss-xterm-fit');
        }
        // Wait for the injected UMD scripts to have run (they set globals
        // asynchronously via <script src>). Polls until Terminal + FitAddon exist.
        // The UMD builds may set these as constructor wrappers (e.g.
        // window.FitAddon = { FitAddon: class }) so we check for the presence of
        // the object, not strictly typeof === 'function'.
        function waitForXtermGlobals(cb, tries) {
            tries = tries || 0;
            var hasTerm = typeof window.Terminal === 'function' ||
                (window.Terminal && typeof window.Terminal.Terminal === 'function');
            var hasFit = typeof window.FitAddon === 'function' ||
                (window.FitAddon && typeof window.FitAddon.FitAddon === 'function');
            if (hasTerm && hasFit) {
                cb();
                return;
            }
            if (tries > 200) { // ~10s @ 50ms
                cb();
                return;
            }
            setTimeout(function () { waitForXtermGlobals(cb, tries + 1); }, 50);
        }

        function mount(element, id, opts) {
            var disposed = false;
            var term = null, fit = null;
            if (!element || !element.getBoundingClientRect) {
                return { dispose: function () {} };
            }
            ensureXtermAssets();
            waitForXtermGlobals(function () {
                if (disposed) return;
                try {
                    // The UMD builds may set globals as constructor wrappers
                    // (e.g. addon-fit sets window.FitAddon = { FitAddon: class }
                    // rather than window.FitAddon = class). Unwrap them so
                    // `new window.FitAddon()` works regardless of the UMD shape.
                    var TerminalCtor = window.Terminal;
                    if (TerminalCtor && typeof TerminalCtor !== 'function' && TerminalCtor.Terminal)
                        TerminalCtor = TerminalCtor.Terminal;
                    var FitAddonCtor = window.FitAddon;
                    if (FitAddonCtor && typeof FitAddonCtor !== 'function' && FitAddonCtor.FitAddon)
                        FitAddonCtor = FitAddonCtor.FitAddon;
                    term = new TerminalCtor(opts || {});
                    fit = new FitAddonCtor();
                    term.loadAddon(fit);
                    term.open(element);
                    try { fit.fit(); } catch (e) {}
                    // Stream session output into the terminal.
                    call('terminal', 'onData', [id, function (chunk) {
                        if (!disposed && term) term.write(chunk);
                    }]);
                    // Feed terminal input back to the session's stdin.
                    term.onData(function (d) {
                        if (!disposed) call('terminal', 'write', [id, d]);
                    });
                } catch (e) {
                    element.textContent = 'Terminal failed to load: ' + (e && e.message ? e.message : String(e));
                }
            });
            // Keep the terminal sized to its container.
            var ro = null;
            if (typeof ResizeObserver !== 'undefined' && element) {
                ro = new ResizeObserver(function () {
                    if (!disposed && fit) { try { fit.fit(); } catch (e) {} }
                });
                ro.observe(element);
            }
            return {
                dispose: function () {
                    disposed = true;
                    if (ro) { ro.disconnect(); ro = null; }
                    if (term) { try { term.dispose(); } catch (e) {} term = null; }
                },
            };
        }

        return {
            requestSession: requestSession,
            exec: exec,
            spawn: spawn,
            spawnCodingAgent: spawnCodingAgent,
            mount: mount,
            listSessions: listSessions,
            attachSession: attachSession,
            reattachSession: reattachSession,
            killSession: killSession,
        };
    }

    // db: the app's own private SQLite databases (capability "sqlite").
    //
    // 🔴 TWO SHAPES, both exposed, because apps use both:
    //   • FLAT (preferred, and what all four doc surfaces + every shipped .aip
    //     app write): chatoss.db.exec(name, sql, params) / .query(...) / .close(name).
    //   • HANDLE: open(name) resolves { exec, query, close } bound to that name.
    // The flat methods used to be MISSING — makeDb returned only { open } — so
    // `chatoss.db.exec is not a function` fired inside every app's try/catch and
    // persistence silently degraded to in-memory (Code) or the app died (Connect).
    // The handle is built out of the flat calls, so the two can't drift; the host
    // fills in the app id from the manifest, never from app args.
    function makeDb() {
        function exec(name, sql, params) { return call('db', 'exec', [name, sql, params]); }
        function query(name, sql, params) { return call('db', 'query', [name, sql, params]); }
        function close(name) { return call('db', 'close', [name]); }
        function open(name) {
            return call('db', 'open', [name]).then(function (res) {
                if (res == null) return null;
                // A handle object can't survive the postMessage boundary
                // (functions are stripped), so the proxy owns the name and
                // re-dispatches, like terminal.spawn owns its session id.
                return {
                    exec: function (sql, params) { return exec(name, sql, params); },
                    query: function (sql, params) { return query(name, sql, params); },
                    close: function () { return close(name); },
                };
            });
        }
        return { open: open, exec: exec, query: query, close: close };
    }

    // approvals: read-only window into THIS app's own pending approval prompts
    // (a terminal.spawn/exec call waiting on the permission modal). No
    // capability and no prompt — purely observability, so an app can show
    // "waiting for your approval" instead of timing out silently. pending()
    // returns the filtered list (the host filters by the calling app's appId);
    // onPending(cb) registers cb as a host-side listener fired on queue changes
    // via the {__chatossCb} invoke-back channel, like terminal.onData.
    function makeApprovals() {
        function pending() { return call('approvals', 'pending', []); }
        function onPending(cb) {
            call('approvals', 'onPending', [cb]);
            // The host stream can't be stopped by id today — best-effort no-op
            // unsubscribe, like terminal.onData. The listener lives until the
            // app closes (the runtime tears the session down).
            return function () {};
        }
        return { pending: pending, onPending: onPending };
    }

    // drive: ChatOSS-managed storage (docs/drive-design.md §4). Mostly plain
    // host-routed calls, except onChanged — explicit (not makeProxy) for the
    // SAME reason approvals.onPending is explicit: the real unsubscribe lives
    // host-side and a function can't survive the postMessage boundary, so the
    // proxy hands back a best-effort no-op (real teardown is the app's
    // session closing).
    function makeDrive() {
        function list(path) { return call('drive', 'list', [path]); }
        function stat(path) { return call('drive', 'stat', [path]); }
        function readFile(path, opts) { return call('drive', 'readFile', [path, opts]); }
        function writeFile(path, contents, opts) { return call('drive', 'writeFile', [path, contents, opts]); }
        function mkdir(path) { return call('drive', 'mkdir', [path]); }
        function move(from, to) { return call('drive', 'move', [from, to]); }
        function copy(from, to) { return call('drive', 'copy', [from, to]); }
        function remove(path, opts) { return call('drive', 'remove', [path, opts]); }
        function usage() { return call('drive', 'usage', []); }
        function onChanged(cb) {
            call('drive', 'onChanged', [cb]);
            return function () {};
        }
        function exportTo(path, destAbsolutePath) { return call('drive', 'exportTo', [path, destAbsolutePath]); }
        function importFrom(srcAbsolutePath, path) { return call('drive', 'importFrom', [srcAbsolutePath, path]); }
        return {
            list: list, stat: stat, readFile: readFile, writeFile: writeFile, mkdir: mkdir,
            move: move, copy: copy, remove: remove, usage: usage, onChanged: onChanged,
            exportTo: exportTo, importFrom: importFrom,
        };
    }

    // 🔴 EXTERNAL LINKS NEVER NAVIGATE THE APP. A plain <a href="https://…"> inside this sandboxed frame would load that
    // website INTO THE FRAME: the app is gone, there is no back button, and the user is stuck inside ChatOSS looking at a
    // web page (a Create-mode preview or an installed app with a "Docs" link). So a click on an external link is routed
    // through the same call the app can make itself — window.chatoss.openExternal.open(url) — which opens the user's
    // DEFAULT browser and is gated exactly like that call: the app must declare the "openExternal" capability and the
    // host must be on its openExternalAllowlist (mailto: always works). Not allowed → the click does nothing (the frame
    // stays put) and the console says why.
    //   • CAPTURE phase on window: it must beat a handler that calls stopPropagation() (a link inside a clickable card —
    //     a very common generated-app pattern — would otherwise be invisible to this guard and navigate the frame). An
    //     app that opens the URL itself is not opened twice (call() drops a duplicate openExternal.open within 800ms).
    //     An app that wants to take a link over — its own confirm modal, chatoss.webview.open — marks the link or a
    //     container with data-chatoss-link="app": this guard leaves it entirely alone (the app then owns what happens).
    //   • Only absolute http(s)/mailto links are touched. An app's own pages (relative hrefs), #hash links, blob:/data:
    //     downloads and other schemes keep their normal behaviour; so does a link whose target="name" is an <iframe
    //     name="name"> (or <frame>/<object>) the app loads sites into on purpose.
    //   • window.open('https://…') — a no-op in every ChatOSS webview and blocked by the sandbox (no allow-popups) — is
    //     sent the same way.
    // Same rules as lib/externalLinks.ts (the host window's guard) — keep the two in step.
    (function () {
        var EXTERNAL = /^(https?:|mailto:)/i;
        function anchorOf(event) {
            var path = typeof event.composedPath === 'function' ? event.composedPath() : [];
            for (var i = 0; i < path.length; i++) {
                var node = path[i];
                if (node && node.localName === 'a' && typeof node.hasAttribute === 'function' && node.hasAttribute('href')) return node;
            }
            var t = event.target;
            return t && typeof t.closest === 'function' ? t.closest('a[href]') : null;
        }
        function externalHref(raw) {
            raw = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
            if (raw.indexOf('//') === 0) raw = 'https:' + raw;
            return EXTERNAL.test(raw) ? raw : null;
        }
        // Does target="name" point at a frame the app owns? (window.frames[name] would also match element ids and globals.)
        function ownsFrameNamed(name) {
            if (!document || typeof document.getElementsByName !== 'function') return false;
            var named = document.getElementsByName(name);
            for (var i = 0; i < named.length; i++) {
                var tag = String(named[i].tagName || '').toUpperCase();
                if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT') return true;
            }
            return false;
        }
        function open(url) {
            call('openExternal', 'open', [url]).catch(function (e) {
                try {
                    console.warn('[chatoss] The link ' + url + ' was not opened: ' + (e && e.message ? e.message : e));
                } catch (ignored) {}
            });
        }
        function onClick(event) {
            try {
                if (event.defaultPrevented) return;
                if (event.type === 'auxclick' ? event.button !== 1 : event.button !== 0 && event.button !== undefined) return;
                var a = anchorOf(event);
                if (!a) return;
                // An external link is ours even with a `download` attribute: browsers ignore `download` on a cross-origin
                // link, so that click navigates. A relative / blob: / data: download never reaches this point (not external).
                var url = externalHref(a.getAttribute('href'));
                if (url === null) return;
                if (typeof a.closest === 'function' && a.closest('[data-chatoss-link="app"]')) return;
                var target = a.getAttribute('target');
                if (target && !/^_(self|blank|top|parent)$/i.test(target) && ownsFrameNamed(target)) return;
                event.preventDefault();
                open(url);
            } catch (ignored) {}
        }
        if (typeof window.addEventListener === 'function') {
            window.addEventListener('click', onClick, true);
            window.addEventListener('auxclick', onClick, true);
        }
        var nativeOpen = window.open;
        window.open = function (url) {
            var external = url == null ? null : externalHref(url);
            if (external !== null) {
                open(external);
                return null;
            }
            return typeof nativeOpen === 'function' ? nativeOpen.apply(window, arguments) : null;
        };
    })();

    // The API apps program against. Every method returns a Promise.
    window.chatoss = {
        v1: 'chatoss.v1',
        manifest: makeProxy('manifest'),
        // data: get/set/publish/requestSet/onChanged all route generically
        // through makeProxy. publish(key, value) is the EPHEMERAL path (no
        // SQLite write, no cross-window broadcast) for high-frequency streams
        // like agent tokens — see appBridge.ts's data namespace.
        data: makeProxy('data'),
        scopedData: makeProxy('scopedData'),
        tools: makeProxy('tools'),
        scopedTools: makeProxy('scopedTools'),
        chat: makeProxy('chat'),
        web: makeProxy('web'),
        webview: makeWebview(),
        notifications: makeProxy('notifications'),
        clipboard: makeProxy('clipboard'),
        http: makeProxy('http'),
        shortcuts: makeProxy('shortcuts'),
        openExternal: makeProxy('openExternal'),
        background: makeProxy('background'),
        terminal: makeTerminal(),
        approvals: makeApprovals(),
        files: {
            onDrop: function (handler) {
                dropHandlers.push(handler);
                call('files', 'onDrop', [function () {}]); // capability check + registration
                return function () {
                    var i = dropHandlers.indexOf(handler);
                    if (i >= 0) dropHandlers.splice(i, 1);
                };
            },
            openDialog: function (opts) {
                return call('files', 'openDialog', [opts]);
            },
            saveDialog: function (opts) {
                return call('files', 'saveDialog', [opts]);
            },
            readFile: function (path, opts) {
                return call('files', 'readFile', [path, opts]);
            },
            writeFile: function (path, contents) {
                return call('files', 'writeFile', [path, contents]);
            },
            pickFolder: function () {
                return call('files', 'pickFolder', []);
            },
            listDir: function (path) {
                return call('files', 'listDir', [path]);
            },
            search: function (query, opts) {
                return call('files', 'search', [query, opts]);
            },
            watch: function (path, cb) {
                // The parent returns void (functions can't cross postMessage),
                // so the proxy owns the watcher id and returns a synchronous
                // unsubscribe that calls files.unwatch(id). The id is unique
                // per call so two watches on the same path don't collide.
                var id = 'w-' + (++counter);
                call('files', 'watch', [path, cb, id]);
                return function () {
                    call('files', 'unwatch', [id]);
                };
            },
        },
        documents: {
            generate: function (opts) {
                return call('documents', 'generate', [opts]);
            },
            save: function (opts) {
                return call('documents', 'save', [opts]);
            },
            base64ToBytes: function (b64) {
                // Decode base64 → Uint8Array client-side (no host round-trip), so an
                // app can pass generate()'s bytesB64 straight to files.writeFile.
                try {
                    var s = atob(String(b64 == null ? '' : b64));
                    var bytes = new Uint8Array(s.length);
                    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
                    return bytes;
                } catch (e) {
                    return new Uint8Array(0);
                }
            },
        },
        boards: makeProxy('boards'),
        db: makeDb(),
        appInstall: makeProxy('appInstall'),
        preview: makeProxy('preview'),
        proposeTask: makeProxy('proposeTask'),
        process: makeProcess(),
        secrets: makeProxy('secrets'),
        mcp: makeProxy('mcp'),
        apps: makeApps(),
        // platform: read-only OS metadata + the API registry — plain
        // request/response, no callback-shaped methods, so the generic
        // forwarder is exactly right (unlike drive/approvals/terminal).
        platform: makeProxy('platform'),
        drive: makeDrive(),
    };
})();
