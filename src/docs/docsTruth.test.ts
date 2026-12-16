// Run: npx tsx src/docs/docsTruth.test.ts
//
// 🔴 THE ANTI-DRIFT TEST FOR THE FOUR PROSE DOC SURFACES.
//
// WHY IT EXISTS: an audit on 2026-08-21 found the .aip doc surfaces documenting
// APIs that did not exist (`session.onDegenerateOutput` with no host handler),
// wrong argument shapes (`webview.close({ id })`, contradicted by the next
// sentence of the same prompt), a `delete_file` tool that exists in no toolset,
// a boards API described as unable to create or delete boards when it can, and
// a headless capability matrix wrong in three places. The Create agent writes
// .aip apps FROM these surfaces, so every drift is a defect factory: that one
// wrong boards line shipped the Kanban .aip without five agent tools and with a
// UI telling the user to go use the built-in instead.
//
// Prose cannot be verified by a test. The LOAD-BEARING parts can, and those are
// exactly the ones that turn into defects:
//   (a) every `window.chatoss.<ns>.<method>` any surface mentions resolves to a
//       real function on the REAL bridge (or on the proxy's client-side
//       conveniences);
//   (b) every capability name any surface names is a member of appManifest.ts's
//       AppCapability union — the definition of "legal";
//   (c) every tool name promised to the Create agent exists in a real toolset;
//   (d) no surface mentions the DELETED Auto app.
//
// 🔴 THIS TEST LOADS THE SHIPPED ARTIFACTS. It never re-implements the surface
// it checks:
//   • the truth for (a) is the object `buildAppBridge()` actually returns
//     (imported, with the same asset-stub loader + fake desktop bridge
//     platformApi.test.ts uses) UNION the client-side methods the real
//     src/lib/appBridgeProxy.js defines when vm-evaluated in a fake iframe —
//     because `webview.mount` / `terminal.mount` live only in the proxy and are
//     genuinely part of the app-visible API;
//   • the truth for (b) is appManifest.ts's own union text. It is read as
//     SOURCE rather than imported because the union is a compile-time type with
//     no runtime value. Deliberately NOT `ALL_CAPABILITIES` (= Object.keys of
//     capabilities.ts's registry): that registry is a SECOND mirror of the
//     union, so testing docs against it would test docs against a mirror that
//     can itself lag — and the union is what validateAppManifest's legality
//     ultimately means;
//   • the truth for (c) is `HANDLED_CODE_TOOL_NAMES` (imported), the union of
//     every real toolset name the Code/Create tool loop dispatches;
//   • three of the four surfaces are the exported strings themselves, and the
//     Create surface is the ASSEMBLED prompt from buildCodeSystemContent({
//     isCreate: true }) — the real thing the model receives, not a re-read of
//     its ingredients. Only DocsSection.tsx is read as source text: its prose
//     lives inside JSX with no string export, so the file IS the artifact.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { register } from 'node:module';
import vm from 'node:vm';

// ── Stub Vite-only asset specifiers (same hook as platformApi.test.ts) ───────
// apps.listApis() dynamically imports appToAppApi.ts → appRegistry.ts, which
// transitively pulls `./appTheme.css` / `?raw` specifiers Node cannot load
// outside Vite. Stubs ONLY those asset specifiers; every TypeScript module
// under test still resolves through tsx, so the code exercised is the real
// shipped code.
const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

// A fake desktop bridge, installed before the modules under test load —
// buildAppBridge's transitive dependencies (terminalApi, desktop, …) read
// `window`/__TAURI_INTERNALS__ at module-load and call time.
const fakeInvoke = async (cmd: string): Promise<unknown> =>
    cmd === 'plugin:app|version' ? '0.0.0-test' : [];
(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

const repoFile = (relative: string): string => readFileSync(join(process.cwd(), relative), 'utf8');

let failures = 0;
const ok = (cond: boolean, msg: string, detail?: string): void => {
    if (cond) {
        console.log(`  ✓ ${msg}`);
        return;
    }
    console.log(`  ✗ ${msg}`);
    if (detail) console.log(`    ${detail}`);
    failures += 1;
};

// ── (a) The real API surface ──────────────────────────────────────────────────

/** namespace → method names, from the object buildAppBridge() really returns. */
const realBridgeSurface = async (): Promise<Map<string, Set<string>>> => {
    const { buildAppBridge } = await import('../lib/appBridge');
    // A manifest declaring NOTHING is fine here: a capability changes what a
    // call DOES, not whether the function exists on the object.
    const bridge = buildAppBridge({
        id: 'com.test.docstruth',
        name: 'Docs Truth Test App',
        version: '1.0.0',
        description: 'declares nothing',
        entry: 'index.html',
        capabilities: [],
        dataStoreRequests: [],
        toolsStoreRequests: [],
    } as unknown as Parameters<typeof buildAppBridge>[0]) as unknown as Record<string, unknown>;
    const out = new Map<string, Set<string>>();
    for (const ns of Object.keys(bridge)) {
        const value = bridge[ns];
        if (!value || typeof value !== 'object') continue; // `v1` (a string) falls out here
        const methods = new Set<string>();
        for (const method of Object.keys(value as Record<string, unknown>)) {
            if (typeof (value as Record<string, unknown>)[method] === 'function') methods.add(method);
        }
        out.set(ns, methods);
    }
    return out;
};

/** The client-side methods the REAL appBridgeProxy.js adds on top of the host
 *  bridge (today: webview.mount + terminal.mount). They are part of the API an
 *  app programs against, so a doc mentioning them is telling the truth — but
 *  they are not on the host object, so the bridge alone would reject them.
 *  Loaded by vm-evaluating the shipped file in a fake iframe window, the same
 *  way appBridgeProxy.test.ts does. Namespaces built by makeProxy() are JS
 *  Proxies with only a `get` trap, so Object.keys returns [] for them and they
 *  contribute nothing — exactly right, since those forward to the host object
 *  the bridge check already covers. */
const proxySurface = (): Map<string, Set<string>> => {
    const source = repoFile('src/lib/appBridgeProxy.js');
    const win: Record<string, unknown> = {
        addEventListener: () => {},
        removeEventListener: () => {},
        postMessage: () => {},
        parent: { postMessage: () => {} },
        location: { href: 'about:srcdoc' },
        navigator: { userAgent: 'node' },
        document: {
            createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {} },
            addEventListener: () => {},
            readyState: 'complete',
            getElementById: () => null,
            querySelectorAll: () => [],
        },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        AbortSignal,
    };
    win.window = win;
    win.self = win;
    win.top = win;
    win.globalThis = win;
    const ctx = vm.createContext(win);
    vm.runInContext(source, ctx, { filename: 'appBridgeProxy.js' });
    const chatoss = win.chatoss as Record<string, unknown> | undefined;
    assert.ok(chatoss, 'appBridgeProxy.js must define window.chatoss');
    const out = new Map<string, Set<string>>();
    for (const ns of Object.keys(chatoss)) {
        const value = chatoss[ns];
        if (!value || typeof value !== 'object') continue;
        const methods = new Set<string>();
        for (const method of Object.keys(value as Record<string, unknown>)) {
            if (typeof (value as Record<string, unknown>)[method] === 'function') methods.add(method);
        }
        out.set(ns, methods);
    }
    return out;
};

// ── Mention extraction ───────────────────────────────────────────────────────

/** `window.chatoss.<ns>.<method>` or the bare `chatoss.<ns>.<method>`.
 *  🔴 The `(?<!\.)` guard is load-bearing: the docs also mention the global TOOL
 *  names exported apps get (`com.chatoss.engine.runTurn`), and without it
 *  `chatoss.engine.runTurn` reads as a namespace called `engine`. */
const API_MENTION = /(?<!\.)(?:window\.)?chatoss\.([a-zA-Z][a-zA-Z0-9]*)\.([a-zA-Z][a-zA-Z0-9]*)/g;
/** The `/ .method` continuation the capability tables use
 *  (`window.chatoss.files.readFile / .writeFile / .pickFolder`). Sticky, so it
 *  only ever consumes text immediately following a real mention — a nearby CSS
 *  class list (`.btn / .btn-primary`) can never be swept in. */
const API_CONTINUATION = /\s*\/\s*\.([a-zA-Z][a-zA-Z0-9]*)/y;

const extractApiMentions = (text: string): Map<string, Set<number>> => {
    const out = new Map<string, Set<number>>();
    const add = (key: string, at: number): void => {
        if (!out.has(key)) out.set(key, new Set());
        out.get(key)!.add(at);
    };
    API_MENTION.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = API_MENTION.exec(text))) {
        add(`${m[1]}.${m[2]}`, m.index);
        API_CONTINUATION.lastIndex = API_MENTION.lastIndex;
        let c: RegExpExecArray | null;
        while ((c = API_CONTINUATION.exec(text)) !== null) add(`${m[1]}.${c[1]}`, c.index);
        API_MENTION.lastIndex = Math.max(API_MENTION.lastIndex, API_CONTINUATION.lastIndex);
    }
    return out;
};

/** Capability names, taken ONLY from the constructions the docs actually use to
 *  name one — a `"capabilities": [...]` array, a `capability: "x"` /
 *  `capabilities: "x" / "y"` parenthetical, or `declare "x"`. Deliberately NOT
 *  "every quoted lowerCamelCase word": the surfaces quote plenty of strings
 *  that are not capabilities (data keys, model ids, event kinds), and a
 *  scattergun match would make the test noisy and then get muted. */
const CAPABILITY_CONTEXTS: RegExp[] = [
    /"capabilities"\s*:\s*\[([^\]]*)\]/g,
    /capabilit(?:y|ies)\s*[:=]?\s*((?:\\?["'`]\s*[a-zA-Z]+\s*\\?["'`]\s*(?:[,/]|\band\b|\bor\b)?\s*)+)/g,
    /declare(?:s|d)?\s+(?:the\s+|both\s+|only\s+|ONLY\s+)?((?:\\?[`"']\s*"?[a-zA-Z]+"?\s*\\?[`"']\s*(?:[,/+]|\band\b|\bor\b)?\s*)+)/g,
];

const extractCapabilityMentions = (text: string): Set<string> => {
    const out = new Set<string>();
    for (const re of CAPABILITY_CONTEXTS) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
            for (const token of m[1].match(/[a-zA-Z]+/g) ?? []) {
                if (token === 'and' || token === 'or') continue;
                out.add(token);
            }
        }
    }
    return out;
};

/** Every snake_case identifier in a text — the shape every Code/Create tool
 *  name has. */
const extractSnakeTokens = (text: string): Set<string> =>
    new Set(text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []);

// 🔴 DELIBERATE COUNTER-EXAMPLES. A doc surface sometimes has to NAME something
// that does not exist, in order to tell the agent not to reach for it. Each
// entry here is allowed to be absent from the real surface — but the test then
// REQUIRES the prose to actually disclaim it (see DISCLAIMERS below), so this
// list can never be used to silence a genuine falsehood: an entry added for a
// name the docs present as real still fails.
const COUNTER_EXAMPLES: { name: string; surface: string; why: string }[] = [
    {
        name: 'delete_file',
        surface: 'createPrompt',
        // The Create prompt used to promise delete_file as a real tool. It now
        // names it only to say it does not exist, so the model reaches for
        // run_command instead of burning a round on an unknown-tool error.
        why: 'named only to tell the agent there is no such tool',
    },
];
/** Phrases that count as "the prose disclaims this name". */
const DISCLAIMERS = [
    'there is no',
    'there are no',
    'does not exist',
    "doesn't exist",
    'exists in no',
    'no such',
    'never',
];

/** Does `text` disclaim `name` — i.e. is one of the DISCLAIMERS within 90
 *  characters before a mention of it? */
const isDisclaimed = (text: string, name: string): boolean => {
    let from = 0;
    for (;;) {
        const at = text.indexOf(name, from);
        if (at < 0) return false;
        const before = text.slice(Math.max(0, at - 90), at).toLowerCase();
        if (DISCLAIMERS.some((phrase) => before.includes(phrase))) return true;
        from = at + name.length;
    }
};

// 🔴 THE DELETED AUTO APP. The Auto dock section is gone. What survives and must
// NOT be flagged: the engine's Agent-mode `auto` (one of its FIVE modes —
// agent/auto/plan/ask/orchestrate), the 'auto' theme setting, auto-approval,
// auto-merge, auto-resume, autofocus/automatic, and AUTO_RUNNER_PROMPT (the
// board runner inside Code, not a dock app). The discriminator is that the
// deleted thing was a NAMED DOCK SECTION, so only phrases that can only mean
// "the app" are patterns here.
const DELETED_AUTO_APP_PATTERNS: { re: RegExp; what: string }[] = [
    { re: /\bAuto app\b/i, what: '"Auto app"' },
    { re: /\bAuto section\b/i, what: '"Auto section"' },
    { re: /\bthe Auto\b(?!\s*(?:mode|-))/, what: '"the Auto" (the dock section)' },
    { re: /\bModels,\s*Auto\b/, what: 'the dock list "Models, Auto"' },
    { re: /\bKanban,\s*Auto\b/, what: 'the dock list "Kanban, Auto"' },
    { re: /\bAuto\s*\/\s*Apps\b/, what: 'the dock list "Auto / Apps"' },
    { re: /'auto'\s*(?:,|\|)\s*'apps'/, what: "'auto' listed as a built-in section id" },
];

const main = async (): Promise<void> => {
    // ── The four surfaces, as the shipped artifacts ──────────────────────────
    const { AI_BUILD_GUIDE } = await import('./aiGuide');
    const { DOCS_PAGES, AIP_GUIDE_SUMMARY } = await import('./docsIndex');
    const { buildCodeSystemContent } = await import('../code/projectContext');
    const { HANDLED_CODE_TOOL_NAMES } = await import('../code/codeAgentTools');

    // The REAL Create-agent system prompt, assembled the way the app assembles
    // it: CREATE_AGENT_INSTRUCTION + AIP_PLATFORM_HINT + AIP_GUIDE_SUMMARY +
    // AIP_RELEASE_HINT + the tool/board/publish hints. Plus projectContext.ts's
    // own source, so the read-only and orchestrate variants (which this
    // assembly does not include) are covered too.
    const createPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        isCreate: true,
        mode: 'agent',
    });
    const surfaces: Record<string, string> = {
        aiGuide: AI_BUILD_GUIDE,
        docsIndex: `${DOCS_PAGES.map((page) => `${page.keywords}\n${page.markdown}`).join('\n')}\n${AIP_GUIDE_SUMMARY}`,
        // Prose inside JSX — no string export exists, so the file is the artifact.
        DocsSection: repoFile('src/docs/DocsSection.tsx'),
        createPrompt: `${createPrompt}\n${repoFile('src/code/projectContext.ts')}`,
    };

    // Guard against a vacuous run: if a surface ever came back empty (a renamed
    // export, a moved file), every "no falsehoods" assertion below would pass
    // for the wrong reason.
    console.log('docsTruth — the four surfaces load');
    for (const [name, text] of Object.entries(surfaces)) {
        ok(text.length > 4000, `surface "${name}" loaded (${text.length} chars)`);
    }
    ok(createPrompt.includes('ChatOSS Create agent'), 'the assembled Create prompt is the Create variant');

    // ── (a) every documented window.chatoss method exists ────────────────────
    console.log('\ndocsTruth (a) — every documented window.chatoss.<ns>.<method> is real');
    const bridge = await realBridgeSurface();
    const proxy = proxySurface();
    ok(bridge.size >= 25, `the real bridge exposes ${bridge.size} namespaces`);

    const exists = (ns: string, method: string): boolean =>
        !!bridge.get(ns)?.has(method) || !!proxy.get(ns)?.has(method);

    let apiMentionCount = 0;
    const apiFalsehoods: string[] = [];
    for (const [surface, text] of Object.entries(surfaces)) {
        const mentions = extractApiMentions(text);
        apiMentionCount += mentions.size;
        for (const [key] of mentions) {
            const [ns, method] = key.split('.');
            if (exists(ns, method)) continue;
            if (isDisclaimed(text, `chatoss.${key}`)) continue; // a deliberate counter-example
            apiFalsehoods.push(`${surface}: window.chatoss.${key}`);
        }
    }
    // A healthy floor, so a broken regex can never make this check vacuous.
    ok(apiMentionCount >= 200, `extracted ${apiMentionCount} API mentions across the four surfaces`);
    ok(
        apiFalsehoods.length === 0,
        'no surface documents a window.chatoss method that does not exist',
        apiFalsehoods.join('\n    '),
    );

    // ── (b) every capability name is legal ───────────────────────────────────
    console.log('\ndocsTruth (b) — every capability name the docs use is legal');
    // The AppCapability union, parsed out of appManifest.ts. Trailing `//`
    // comments are stripped BEFORE looking for the terminating `;` — several
    // members carry a comment containing a semicolon, and not stripping it
    // truncated this list at `clipboardRead` while prototyping.
    const manifestSource = repoFile('src/lib/appManifest.ts');
    const unionLines = manifestSource
        .slice(manifestSource.indexOf('export type AppCapability ='))
        .split('\n')
        .slice(1);
    const legalCapabilities = new Set<string>();
    for (const raw of unionLines) {
        const line = raw.replace(/\/\/.*$/, '').trim();
        if (line === '') continue;
        const member = line.match(/^\|\s*'([a-zA-Z]+)'/);
        if (!member) break;
        legalCapabilities.add(member[1]);
        if (line.endsWith(';')) break;
    }
    ok(
        legalCapabilities.size >= 20 && legalCapabilities.has('drive') && legalCapabilities.has('terminal'),
        `parsed ${legalCapabilities.size} capabilities out of appManifest.ts's AppCapability union`,
    );

    // The `declare "x"` construction legitimately names manifest DECLARATION
    // FIELDS too (`declare "apiExports"`), which are not capabilities. They are
    // listed explicitly rather than pattern-matched, so a typo'd field name
    // still fails this check.
    const MANIFEST_FIELDS = new Set([
        'capabilities',
        'entry',
        'icon',
        'webviewAllowlist',
        'httpAllowlist',
        'openExternalAllowlist',
        'shortcuts',
        'terminalCommandPrefixes',
        'backgroundTasks',
        'scopedDataKeys',
        'scopedTools',
        'dataStoreRequests',
        'toolsStoreRequests',
        'apiExports',
        'apiRequests',
        'supersedes',
    ]);

    let capMentionCount = 0;
    const capFalsehoods: string[] = [];
    for (const [surface, text] of Object.entries(surfaces)) {
        const mentions = extractCapabilityMentions(text);
        capMentionCount += mentions.size;
        for (const token of mentions) {
            if (legalCapabilities.has(token) || MANIFEST_FIELDS.has(token)) continue;
            capFalsehoods.push(`${surface}: "${token}"`);
        }
    }
    ok(capMentionCount >= 40, `extracted ${capMentionCount} capability mentions across the four surfaces`);
    ok(
        capFalsehoods.length === 0,
        'no surface names a capability that is not in the AppCapability union',
        capFalsehoods.join('\n    '),
    );

    // ── (c) every tool promised to the Create agent exists ───────────────────
    console.log('\ndocsTruth (c) — every tool name promised to the Create agent is real');
    // Non-tool snake_case vocabulary that legitimately appears in the Create
    // prompt: tool PARAMETER names, table/column names, and a couple of
    // technical terms. Listed explicitly (not pattern-matched) so a bogus TOOL
    // name can never hide behind a loose rule.
    const NOT_TOOL_NAMES = new Set([
        'start_line', // read_file params
        'end_line',
        'old_string', // edit_file param
        'context_lines', // search param
        'card_id', // spawn_subagent param
        'resume_of', // spawn_subagent params
        'repair_of',
        'in_progress', // a Kanban column name
        'code_chats', // SQLite table names in the project context
        'create_chats',
        'kanban_chats',
        'tool_choice', // the debugging-doctrine case study
        'run_in_background', // run_command param (the wait-for-background hint)
    ]);
    const promisedTools = [...extractSnakeTokens(createPrompt)].filter((token) => !NOT_TOOL_NAMES.has(token));
    ok(promisedTools.length >= 15, `extracted ${promisedTools.length} tool names from the Create prompt`);
    const toolFalsehoods = promisedTools.filter((name) => {
        if (HANDLED_CODE_TOOL_NAMES.has(name)) return false;
        const allowed = COUNTER_EXAMPLES.find((c) => c.name === name && c.surface === 'createPrompt');
        // A counter-example is only excused while the prose still disclaims it.
        return !(allowed && isDisclaimed(createPrompt, name));
    });
    ok(
        toolFalsehoods.length === 0,
        'the Create prompt promises no tool that is absent from every toolset',
        toolFalsehoods.join(', '),
    );
    // The counter-example list must stay honest: an entry that names a REAL
    // tool is a mistake (it would let a typo through unnoticed).
    for (const counter of COUNTER_EXAMPLES) {
        ok(
            !HANDLED_CODE_TOOL_NAMES.has(counter.name),
            `counter-example "${counter.name}" is genuinely not a tool (${counter.why})`,
        );
    }

    // ── (d) the deleted Auto app is gone from every surface ──────────────────
    console.log('\ndocsTruth (d) — no surface mentions the deleted Auto app');
    const autoFalsehoods: string[] = [];
    for (const [surface, text] of Object.entries(surfaces)) {
        for (const pattern of DELETED_AUTO_APP_PATTERNS) {
            const hit = text.match(pattern.re);
            if (hit) autoFalsehoods.push(`${surface}: ${pattern.what} — ${JSON.stringify(hit[0])}`);
        }
    }
    ok(
        autoFalsehoods.length === 0,
        'no surface refers to the Auto dock app',
        autoFalsehoods.join('\n    '),
    );
    // The surviving `auto` uses must NOT have been scrubbed along with the app:
    // the engine really does have five modes, and one of them is 'auto'.
    ok(
        /agent \| auto \| plan \| ask \| orchestrate/.test(surfaces.aiGuide),
        "aiGuide still documents the engine's FIVE modes, including `auto`",
    );
    const { SUPERSEDABLE_MODULES } = await import('../lib/appManifest');
    ok(
        !(SUPERSEDABLE_MODULES as string[]).includes('auto'),
        "'auto' is not a supersedable built-in module (the section is gone)",
    );

    // ── Regressions the audit found, pinned by name ──────────────────────────
    // Each of these shipped as a falsehood. A generic check cannot catch a
    // WRONG-but-real claim ("boards cannot create boards" names only real
    // methods), so the specific corrections are pinned here.
    console.log('\ndocsTruth — the specific audit falsehoods stay fixed');
    const all = Object.values(surfaces).join('\n');
    ok(!/webview\.close\(\{\s*id\s*\}\)/.test(all), 'no surface documents webview.close({ id }) (it takes a bare id)');
    ok(!/not create or delete boards|no board create\/delete/i.test(all), 'no surface claims boards cannot be created or deleted');
    for (const [surface, text] of Object.entries(surfaces)) {
        ok(/createBoard/.test(text), `"${surface}" documents boards.createBoard`);
        // 🔴 `allow-modals` alone is too weak a probe: every surface already
        // mentioned it for window.print() while saying nothing about confirm(),
        // which is the failure that actually broke apps. Require both.
        ok(
            /allow-modals/.test(text) && /confirm\(\)/.test(text),
            `"${surface}" discloses that confirm() does not work (no allow-modals)`,
        );
        ok(/data-theme/.test(text), `"${surface}" documents the data-theme stamping contract`);
        ok(/unsupported/.test(text), `"${surface}" documents isWaitingForInput's third state`);
        // Anchored on the namespace, not the bare word "drive" — plain prose
        // ("drive letter", "driven by") would satisfy a loose \bdrive\b.
        ok(/chatoss\.drive\./.test(text), `"${surface}" documents the drive namespace`);
    }
    // The headless matrix: terminal and files read/write DO work headless.
    ok(
        !/terminal, clipboard\.readText/.test(all),
        'no surface lists `terminal` among the APIs that refuse headless',
    );
    ok(
        /files.{0,40}(?:READ\/WRITE|read\/write).{0,60}headless/i.test(all),
        'a surface states that files read/write works headless',
    );

    if (failures > 0) {
        console.log(`\n${failures} docsTruth assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll docsTruth tests passed.');
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
