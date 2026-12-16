// 🔴 THE ENGINE PARITY LEDGER — the frozen contract between the app's TWO
// coding-agent engine implementations, and the guard that stops them drifting.
//
// WHY THIS FILE EXISTS
// ────────────────────
// ChatOSS has two implementations of "the coding agent engine":
//
//   1. src/code/useChat.ts (+ src/code/turn/*, src/lib/codeTools.ts …) —
//      the REAL engine. ~8.5k lines of TypeScript, pinned by ~150 test files.
//      Code AND Create both run on it: they are two useChat({…}) instances
//      in App.tsx, differing only in props (Create passes no `launch`, no
//      approval ports; Code passes both). Its advertised/dispatched tool
//      registry is HANDLED_CODE_TOOL_NAMES in src/code/codeAgentTools.ts.
//
//   2. src/lib/engineService/engine.js (+ serviceTools.js) — the built-in
//      Agent Engine service, com.chatoss.engine. Plain JavaScript, delivered to
//      a sandboxed offscreen iframe as a RAW STRING (Vite `?raw`, see
//      src/lib/engineService.ts), so it CANNOT import from src/. Its own header
//      says it "reimplements the built-in Code engine's core semantics". Its
//      registry is ServiceTools.handledToolNames() in serviceTools.js.
//
// Because (2) is a raw script string it can never `import` (1). It is a HARD
// FORK by construction — and forks drift silently. They did: when this ledger
// was first written the real engine handled 79 tools and the service handled
// 59, with 35 real-engine tools missing from the service and 15 service-only
// names, including three tools (repo_outline / find_files / search_files) that
// had landed in the real engine days earlier and were never mirrored.
//
// 🔴 THE DRIFT WAS INVITED BY A DELETED CHECK. engineService.test.ts's header
// still records the decision that removed it: it must not "certify
// src/code/codeAgentTools (the BUILT-IN React app's tool list) — that is the
// artifact the service REPLACES, not the one shipping." That premise is wrong
// in the direction that matters: the service replaces nothing today (it has
// zero built-in callers; Code and Create both run the real engine), so
// dropping the cross-check just made the fork's divergence invisible. This
// file restores the check in the form the old one lacked — a REVIEWED LEDGER
// with explicit, reasoned deferrals, not a naive "the two sets must be equal"
// assertion that would be permanently and uselessly red.
//
// WHAT THIS GUARD ACTUALLY ENFORCES
// ─────────────────────────────────
// Every tool name in EITHER registry must be classified in exactly one bucket
// below. That is the load-bearing part: a tool added to the real engine and
// not mirrored into the service lands in NO bucket and fails this test with an
// instruction to decide. Silence is no longer an option — the author must
// either mirror the tool or record why it is deferred.
//
// The buckets are also asserted in BOTH directions, so the ledger cannot rot:
//   • PARITY      — both engines handle it. Fails if either side loses it.
//   • SERVICE_GAP — real engine only, deferred with a reason. Fails if it is
//                   still missing AND fails once it lands (promote it to
//                   PARITY) — so closing a gap forces a ledger update.
//   • SERVICE_EXTRA — service only, deliberately. Fails if the real engine
//                   grows the name (then it is PARITY).
//
// Run: npx tsx src/lib/engineParity.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { HANDLED_CODE_TOOL_NAMES } from '../code/codeAgentTools';

// Repo-root-relative read that does not care about the caller's cwd (golden
// rule #9: no POSIX-only assumptions, no cwd guessing).
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

// ── The service's registry, read from the file that actually ships ──────────
// serviceTools.js is a plain IIFE that assigns globalThis.ServiceTools, so a vm
// sandbox is the honest way to read it: no parallel copy of the list to drift.
const loadServiceToolNames = (): Set<string> => {
    const sandbox: Record<string, unknown> = { console };
    vm.createContext(sandbox);
    vm.runInContext(read('src/lib/engineService/serviceTools.js'), sandbox, {
        filename: 'serviceTools.js',
    });
    const ST = sandbox.ServiceTools as { handledToolNames?: () => Set<string> } | undefined;
    assert.ok(
        ST && typeof ST.handledToolNames === 'function',
        'serviceTools.js must export handledToolNames() — the service tool registry moved, ' +
            'so this guard is reading nothing. Re-point it at the new registry.',
    );
    // 🔴 Cross-realm: the Set built inside the vm is NOT `instanceof Set` out
    // here (different realm, different intrinsics), so never instanceof-check
    // it — spread it into an outer-realm Set instead. An instanceof guard here
    // fails on a perfectly healthy registry.
    const raw = ST!.handledToolNames!() as Iterable<string>;
    assert.ok(
        raw && typeof (raw as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function',
        'handledToolNames() did not return something iterable',
    );
    const names = new Set<string>([...raw]);
    assert.ok(names.size > 0, 'handledToolNames() returned no names');
    return names;
};

// ═══════════════════════════════════════════════════════════════════════════
// THE LEDGER
// ═══════════════════════════════════════════════════════════════════════════

/** Handled by BOTH engines. The genuinely unified surface. */
const PARITY: readonly string[] = [
    // File + shell + search primitives
    'read_file',
    'write_file',
    'edit_file',
    'file_info',
    'list_dir',
    'search',
    'run_command',
    // Repo self-documentation
    'agents_index',
    'read_agents_section',
    // Conversation control
    'ask_question',
    'update_plan',
    'request_agent_mode',
    'end_conversation',
    'propose_task',
    // Web
    'web_search',
    'web_fetch',
    'agent_http_request',
    // Worktrees (the two the agent may call itself)
    'merge_worktree',
    'leave_worktree',
    // Sub-agent spawning (management verbs are a SERVICE_GAP, below)
    'spawn_subagent',
    'spawn_subagents',
    // Kanban surface the service mirrors
    'get_board',
    'add_card',
    'create_card',
    'move_card',
    'update_card',
    'delete_card',
    'add_column',
    'create_column',
    'rename_column',
    'delete_column',
    'add_subtask',
    'delete_subtask',
    'create_label',
    'rename_label',
    'delete_label',
    'add_label_option',
    'delete_label_option',
    'set_card_label',
    'clear_card_label',
    'add_comment',
    'edit_comment',
    'delete_comment',
    'remove_attachment',
];

/**
 * Real engine only — deliberately NOT in the service yet, each with the reason
 * and why it is deferred.
 *
 * 🔴 THESE GAPS ARE NOT A MIRRORING BACKLOG. The owner's goal (AGENTS.md, "THE
 * GOAL, IN THE OWNER'S OWN WORDS") is to make the REAL engine serve
 * com.chatoss.engine host-side and RETIRE engine.js — so every entry here is
 * closed at once by that migration, not one hand-ported tool at a time. This
 * list exists to (a) stop the gap widening in the meantime and (b) be the exact
 * inventory the host-side implementation must cover.
 *
 * 🔴 This is a deferral list, not a wish list: a name here is asserted ABSENT
 * from the service. Mirror the tool and the test fails until you promote it to
 * PARITY. That is intentional — it keeps the ledger honest in both directions.
 */
const SERVICE_GAP: Readonly<Record<string, string>> = {
    // ── Launch mode (9). Needs the PTY-backed terminal-agent lifecycle in
    // src/code/useLaunchTerminals.ts + worktree auto-merge + per-terminal model
    // selection. The service frame has only the term_* primitives (see
    // SERVICE_EXTRA), which are a keystroke API, not an agent lifecycle.
    // The largest single gap, and the reason Code cannot move onto the fork.
    spawn_terminal_agent: 'Launch mode: PTY agent lifecycle lives in the host (useLaunchTerminals.ts).',
    spawn_terminal_agents: 'Launch mode: parallel terminal-agent spawn, host-owned.',
    send_to_terminal_agent: 'Launch mode: bracketed-paste + submit into a live PTY.',
    read_terminal_agent: 'Launch mode: rendered-screen read via the host HeadlessTerminal.',
    wait_for_terminal_agent: 'Launch mode: host-side idle/prompt detection.',
    answer_terminal_prompt: 'Launch mode: answers a CLI prompt detected by the host.',
    close_terminal_agent: 'Launch mode: kills the process group (killpg) — host privilege.',
    merge_terminal_agent: 'Launch mode: lands a terminal agent worktree into the parent branch.',
    list_terminal_agents: 'Launch mode: enumerates host-owned PTY agent sessions.',
    diagnose_terminal: 'Launch mode: host terminal diagnostics (terminalDiagnostics.ts).',

    // ── Sub-agent MANAGEMENT (5). Spawning is at parity; observing and
    // steering a running sub-agent needs the host spawn registry + live
    // transcript store (src/code/lib/subagentSpawnRegistry.ts, turn/*).
    check_subagent: 'Needs the host spawn registry + resumeSettle effectiveStatus.',
    list_subagents: 'Needs the host spawn registry.',
    message_subagent: 'Needs the host run registry to reach a live sub-agent.',
    stop_subagent: 'Needs the host run registry (and must stay unraced — see npm run guards).',
    view_subagent_conversation: 'Needs the host transcript store.',

    // ── PR Review mode (8). 🔎 Every one needs the host: the gh CLI through the
    // guarded exec bridge, the per-chat PR session store (useChat's prSessions), an
    // app-data temp file for the one atomic POST, and — for pr_post_review — the
    // exact-text approval card. These are NOT a mirroring backlog: a third-party
    // .aip caller must never get a route to post a review under the user's name
    // that skips the card, so the service gap is the intended end state.
    pr_open: 'PR Review mode: gh through the host exec bridge + the per-chat PR session store.',
    pr_diff: 'PR Review mode: reads the host-owned per-chat PR session.',
    pr_read_file: 'PR Review mode: gh contents API through the host exec bridge.',
    pr_checks: 'PR Review mode: gh check-run and run-log reads through the host exec bridge.',
    pr_checkout: 'PR Review mode: adds a git worktree for the PR head — host privilege.',
    pr_stage_comment: 'PR Review mode: anchor + wording gates over the host-owned PR session.',
    pr_unstage_comment: 'PR Review mode: edits the host-owned PR session.',
    pr_post_review: 'PR Review mode: posts under the user’s name — only ever behind the host approval card.',
    offer_follow_up_review:
        'PR Review mode, parallel-review parent only: paints a follow-up box in the Code pane whose Start runs new review lanes (startPrReviewFollowUp) — app UI the service has no surface for.',

    // ── Search tools (3). 🔴 PURE AND PORTABLE — no host privilege needed.
    // These landed in the real engine in fa0b923 and were never mirrored; they
    // are the concrete proof that this guard was needed.
    repo_outline: 'Portable, needs no host privilege. Landed fa0b923, never mirrored.',
    find_files: 'Portable, needs no host privilege. Landed fa0b923, never mirrored.',
    search_files: 'Portable, needs no host privilege. Landed fa0b923, never mirrored.',

    // ── Host-subsystem tools (6). Each needs a host capability the sandboxed
    // service frame does not have.
    monitor: 'Needs the host monitor loop + reportSleepActivity keep-awake assertion.',
    check_background_task: 'Needs the host background-task mirror (code/backgroundTasks.ts).',
    cancel_background_task: 'Needs the host background-task registry (shares agent_kill with stop).',
    cancel_monitor: 'Needs the host monitor registry — a monitor id only resolves in-engine.',
    append_memory: 'Needs host filesystem write to the project memory dir.',
    preview_check: 'Create-only: needs the host live-preview pane.',
    publish_app: 'Needs the host .aip packaging + install pipeline.',
    publish_to_store: 'Needs the host App Store pipeline (cloud listing + the AI review charged to the account).',
    search_docs: 'Needs the host docs index (src/docs/docsIndex.ts).',

    // ── Kanban breadth (11). The service mirrors a SUBSET of the board
    // toolset. Project CRUD, board planning, and the status/ordering verbs are
    // absent, so golden rule #6 (every Kanban feature is agent-CRUD-able) holds
    // for the real engine but not for the service.
    create_project: 'Service board toolset is a subset — no project CRUD.',
    rename_project: 'Service board toolset is a subset — no project CRUD.',
    delete_project: 'Service board toolset is a subset — no project CRUD.',
    list_projects: 'Service board toolset is a subset — no project CRUD.',
    open_project: 'Service board toolset is a subset — no project CRUD.',
    plan_board: 'Service board toolset is a subset — no board planning verb.',
    move_column: 'Service has reorder_columns instead (see ALIAS_DRIFT).',
    set_card_status: 'Service board toolset is a subset — no card status verb.',
    set_subtask_status: 'Service has update_subtask instead (see ALIAS_DRIFT).',
    rename_subtask: 'Service has update_subtask instead (see ALIAS_DRIFT).',
    edit_label_option: 'Service has update_label_option instead (see ALIAS_DRIFT).',
};

/**
 * Service only — deliberately absent from the real engine, with the reason.
 * Asserted absent from the real engine, so if Code ever grows the name the
 * ledger must move it to PARITY.
 */
const SERVICE_EXTRA: Readonly<Record<string, string>> = {
    // Worktree verbs the real engine drives from its own UI/host ops
    // (useWorktreeOps.ts) rather than advertising to the model.
    create_worktree: 'Real engine creates worktrees via host ops, not a model tool.',
    list_worktrees: 'Real engine shows worktrees in WorktreesPage, not via a model tool.',
    worktree_status: 'Engine-owned tool the service injects for third-party callers.',
    // Board CRUD the real Code engine deliberately does not expose (Code only
    // touches a board once one is @-attached — see the boardAttached guard in
    // assembleCodeTools).
    create_board: 'Code only reaches an @-attached board; board creation is Kanban-side.',
    delete_board: 'Code only reaches an @-attached board; board deletion is Kanban-side.',
    list_boards: 'Code only reaches an @-attached board; enumeration is Kanban-side.',
    queue_agent_task: 'Third-party-caller convenience; the real engine uses proposeTask.',
    // Raw terminal primitives for third-party .aip callers. NOT a substitute
    // for Launch mode's agent lifecycle (see SERVICE_GAP above).
    term_status: 'Raw PTY primitive for .aip callers; Launch mode uses the agent tools.',
    term_paste: 'Raw PTY primitive for .aip callers; Launch mode uses the agent tools.',
    term_key: 'Raw PTY primitive for .aip callers; Launch mode uses the agent tools.',
    term_kill: 'Raw PTY primitive for .aip callers; Launch mode uses the agent tools.',
    // Naming drift — same operation, different verb (see ALIAS_DRIFT).
    reorder_columns: 'Alias-drifted from the real engine move_column.',
    update_comment: 'Redundant service-side alias of the shared edit_comment (not drift).',
    update_subtask: 'Alias-drifted from the real engine rename_subtask/set_subtask_status.',
    update_label_option: 'Alias-drifted from the real engine edit_label_option.',
};

/**
 * 🔴 NAMING DRIFT: the same operation under different verbs in the two
 * engines. This is worse than a missing tool — a prompt, a doc example, or a
 * migrated caller that names one side is silently wrong on the other. Pinned
 * here so neither name can be "tidied up" on one side alone; reconciling a
 * pair means updating BOTH engines and this list in the same change.
 */
const ALIAS_DRIFT: readonly (readonly [realName: string, serviceName: string])[] = [
    ['move_column', 'reorder_columns'],
    ['rename_subtask', 'update_subtask'],
    ['edit_label_option', 'update_label_option'],
];
// NOTE: edit_comment is NOT alias drift — the service handles BOTH edit_comment
// (at parity) and update_comment (its own redundant alias), so a caller naming
// either verb works there. Only the three pairs above are one-name-per-engine.

// ═══════════════════════════════════════════════════════════════════════════
// THE GUARD
// ═══════════════════════════════════════════════════════════════════════════

const realNames = new Set(HANDLED_CODE_TOOL_NAMES);
const serviceNames = loadServiceToolNames();

const parity = new Set(PARITY);
const gap = new Set(Object.keys(SERVICE_GAP));
const extra = new Set(Object.keys(SERVICE_EXTRA));

let checks = 0;
const pass = (label: string): void => {
    checks += 1;
    void label;
};

// ── 1. Both registries loaded and non-trivial ──────────────────────────────
assert.ok(realNames.size >= 60, `real engine registry looks truncated (${realNames.size})`);
assert.ok(serviceNames.size >= 40, `service registry looks truncated (${serviceNames.size})`);
pass('registries loaded');

// ── 2. THE ANTI-DRIFT ASSERTION ────────────────────────────────────────────
// 🔴 This is the check the deleted one should have been. Every real-engine tool
// must be classified. A tool added to useChat's surface and not mirrored
// lands here with nowhere to hide.
{
    const unclassified = [...realNames].filter((n) => !parity.has(n) && !gap.has(n)).sort();
    assert.deepEqual(
        unclassified,
        [],
        'ENGINE PARITY LEDGER OUT OF DATE.\n' +
            `  These tools are handled by the REAL engine (src/code/codeAgentTools.ts)\n` +
            `  but are classified in NEITHER bucket of src/lib/engineParity.test.ts:\n` +
            unclassified.map((n) => `    • ${n}`).join('\n') +
            '\n\n' +
            '  You added a tool to the Code engine. Decide, and record it:\n' +
            '    → mirrored into src/lib/engineService/serviceTools.js?  add it to PARITY\n' +
            '    → deferred for now?                                     add it to SERVICE_GAP\n' +
            '                                                            with the reason why.\n' +
            '  (This is the guard that would have caught repo_outline / find_files /\n' +
            '   search_files sitting unmirrored for days.)',
    );
    pass('every real-engine tool is classified');
}

// ── 3. The mirror of (2): every service tool must be classified too ────────
{
    const unclassified = [...serviceNames].filter((n) => !parity.has(n) && !extra.has(n)).sort();
    assert.deepEqual(
        unclassified,
        [],
        'ENGINE PARITY LEDGER OUT OF DATE.\n' +
            '  These tools are handled by the SERVICE engine (serviceTools.js) but are\n' +
            '  classified in neither PARITY nor SERVICE_EXTRA:\n' +
            unclassified.map((n) => `    • ${n}`).join('\n') +
            '\n  → was it in SERVICE_GAP? you just CLOSED a gap: move it to PARITY. 🎉\n' +
            '  → also handled by the real engine? add it to PARITY.\n' +
            '  → service-only on purpose?         add it to SERVICE_EXTRA with the reason.',
    );
    pass('every service tool is classified');
}

// ── 4. PARITY really is parity — asserted on BOTH sides ────────────────────
for (const name of PARITY) {
    assert.ok(
        realNames.has(name),
        `PARITY lists "${name}" but the REAL engine no longer handles it. ` +
            'Either the real engine lost a tool (check for a WIP-merge loss — see AGENTS.md ' +
            'golden rule #1) or it should move to SERVICE_EXTRA.',
    );
    assert.ok(
        serviceNames.has(name),
        `PARITY lists "${name}" but the SERVICE engine no longer handles it. ` +
            'The fork regressed: mirror it back into serviceTools.js, or move it to SERVICE_GAP.',
    );
}
pass(`${PARITY.length} PARITY tools verified on both sides`);

// ── 5. SERVICE_GAP is accurate, and closing a gap forces a ledger update ───
for (const [name, reason] of Object.entries(SERVICE_GAP)) {
    assert.ok(
        realNames.has(name),
        `SERVICE_GAP lists "${name}" but the REAL engine does not handle it either. ` +
            'Stale entry — remove it (or the real engine lost the tool).',
    );
    assert.ok(
        !serviceNames.has(name),
        `SERVICE_GAP lists "${name}" as deferred, but the SERVICE engine now HANDLES it. ` +
            'Good news — promote it from SERVICE_GAP to PARITY.',
    );
    assert.ok(reason.trim().length >= 20, `SERVICE_GAP["${name}"] needs a real reason, got "${reason}"`);
}
pass(`${Object.keys(SERVICE_GAP).length} SERVICE_GAP entries verified + reasoned`);

// ── 6. SERVICE_EXTRA is accurate ───────────────────────────────────────────
for (const [name, reason] of Object.entries(SERVICE_EXTRA)) {
    assert.ok(
        serviceNames.has(name),
        `SERVICE_EXTRA lists "${name}" but the SERVICE engine does not handle it. Stale entry.`,
    );
    assert.ok(
        !realNames.has(name),
        `SERVICE_EXTRA lists "${name}" but the REAL engine now handles it too — move it to PARITY.`,
    );
    assert.ok(reason.trim().length >= 20, `SERVICE_EXTRA["${name}"] needs a real reason, got "${reason}"`);
}
pass(`${Object.keys(SERVICE_EXTRA).length} SERVICE_EXTRA entries verified + reasoned`);

// ── 7. No name is in two buckets at once ───────────────────────────────────
{
    const seen = new Map<string, string>();
    const claim = (name: string, bucket: string): void => {
        const prior = seen.get(name);
        assert.ok(!prior, `"${name}" is in both ${prior} and ${bucket} — a tool has ONE classification.`);
        seen.set(name, bucket);
    };
    for (const n of PARITY) claim(n, 'PARITY');
    for (const n of Object.keys(SERVICE_GAP)) claim(n, 'SERVICE_GAP');
    for (const n of Object.keys(SERVICE_EXTRA)) claim(n, 'SERVICE_EXTRA');
    assert.equal(PARITY.length, new Set(PARITY).size, 'PARITY has a duplicate entry');
    pass('buckets are disjoint');
}

// ── 8. Alias drift stays pinned on both sides ──────────────────────────────
for (const [realName, serviceName] of ALIAS_DRIFT) {
    assert.ok(
        realNames.has(realName),
        `ALIAS_DRIFT: the real engine no longer handles "${realName}" — reconcile the pair ` +
            `[${realName} ↔ ${serviceName}] and update ALIAS_DRIFT.`,
    );
    assert.ok(
        serviceNames.has(serviceName),
        `ALIAS_DRIFT: the service no longer handles "${serviceName}" — reconcile the pair ` +
            `[${realName} ↔ ${serviceName}] and update ALIAS_DRIFT.`,
    );
    assert.ok(
        !serviceNames.has(realName),
        `ALIAS_DRIFT: the service now ALSO handles "${realName}" — the pair is converging. ` +
            'Finish it: drop the alias and update PARITY + ALIAS_DRIFT.',
    );
}
pass(`${ALIAS_DRIFT.length} alias-drift pairs pinned`);

// ── 9. The migration's own precondition: the surfaces share ONE engine ──────
// 🔴 The card that motivated this ledger assumed Create had its own engine. It
// does not — App.tsx builds Create from the SAME hook. That precondition has since
// grown into the whole of Card 6: Chat is now mounted on it here too, and Kanban,
// Models and Connect reach it through their adapters.
//
// 🔴 THIS ASSERTION USED TO PIN THE COUNT AT EXACTLY TWO, and it fired the moment
// Chat was migrated — correctly, because a NEW engine instance in this file is
// exactly what it was watching for. But "two" was never the invariant; it was the
// number that happened to be true when it was written, and a count that must be
// edited every time the plan succeeds does not survive contact with the plan. What
// actually matters is that each instance is a KNOWN surface, so a stray one still
// gets caught. So: name them.
{
    const appTsx = read('src/App.tsx');
    const hookCalls = appTsx.match(/useChat\(\{/g) ?? [];
    // remixEngine is the Code section's Remix tab + the per-app remix drawer
    // (remix_chats domain) — the same reuse pattern as createEngine, added with
    // the remix system (2026-09-19).
    const NAMED_ENGINES = ['codeEngine', 'createEngine', 'remixEngine', 'chatEngine'];
    for (const name of NAMED_ENGINES) {
        assert.ok(
            new RegExp(`const ${name} = useChat\\(\\{`).test(appTsx),
            `App.tsx must build "${name}" from useChat — that surface is supposed to be on ` +
                'the shared engine (Card 6). If it was deliberately moved off, remove it here and ' +
                "say why in AGENTS.md's engine-unification section.",
        );
    }
    assert.equal(
        hookCalls.length,
        NAMED_ENGINES.length,
        `App.tsx builds ${hookCalls.length} useChat instances but only ` +
            `${NAMED_ENGINES.length} are named here (${NAMED_ENGINES.join(', ')}). An UNNAMED ` +
            'instance is the thing to worry about: every engine in this file is mounted for the ' +
            "life of the app, so a stray one persists to some domain forever. Add it to " +
            'NAMED_ENGINES if it is intended.',
    );
    assert.ok(
        /const createEngine = useChat\(\{/.test(appTsx),
        'createEngine must be a useChat instance — Create is engine-unified with Code already.',
    );
    assert.ok(
        /const codeEngine = useChat\(\{/.test(appTsx),
        'codeEngine must be a useChat instance.',
    );
    pass('Code + Create share one engine implementation');
}

// ── 10. The service really is un-importable (why the fork exists) ──────────
// If this ever becomes false — the service stops being an injected raw string
// — then the host-side migration (AGENTS.md phases 2-4) has begun and this
// whole ledger should be flipping from "track the gap" to "assert the fork is
// gone". Treat a failure here as a signal to re-read the plan, not to patch.
{
    const svc = read('src/lib/engineService.ts');
    assert.ok(
        svc.includes('?raw'),
        'engineService.ts no longer loads the service via Vite ?raw string injection. ' +
            'The service can now share modules with the real engine — revisit the ' +
            'unification plan: extraction beats mirroring.',
    );
    const engineJs = read('src/lib/engineService/engine.js');
    assert.ok(
        !/^\s*import\s/m.test(engineJs),
        'engine.js gained an ESM import — it is injected as a raw script string into a ' +
            'sandboxed frame, so an import will fail at runtime in the packaged app.',
    );
    pass('service delivery is still raw-string injection');
}

console.log(
    `engineParity: ${checks} checks passed — ` +
        `${PARITY.length} at parity, ${Object.keys(SERVICE_GAP).length} deferred gaps, ` +
        `${Object.keys(SERVICE_EXTRA).length} service-only, ${ALIAS_DRIFT.length} alias pairs ` +
        `(real engine ${realNames.size} tools, service ${serviceNames.size}).`,
);
