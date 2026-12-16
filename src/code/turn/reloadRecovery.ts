// 🎼 A parked orchestrator survives a web-view restart — the pure half.
//
// 🔴 THE FAILURE THIS EXISTS FOR (owner-reported 2026-10-19): macOS killed a window's
// web content process while an orchestrator was parked on three parallel sub-agents.
// v1.29.1 made the reloaded page land on the right chat; it did NOT bring the
// orchestration back. Everything the auto-resume lived on is in memory —
// `pendingSubagentsRef` (who the orchestrator is parked on), every run status, the
// watched snapshot — so after the reload nothing was waiting for anything: the
// sub-agents were dead, the orchestrator idled silently, and only the user asking
// "did you finish?" woke it (to discover all three had died before committing).
//
// Worse, nothing could tell a DEAD sub-agent from a FINISHED one. The registry
// re-derive stamps every sub-agent `done`, and check_subagent's text classifier says
// `done` for any non-empty reply without a failure marker — a turn cut off mid-edit
// reads exactly like one that ended.
//
// What survives a restart is SQLite, and that is enough, if the park is written down:
//   • the orchestrator carries `subagentWait` (which sub-agents it is parked on, and
//     WHO owned the park), written when it parks, erased when the wait ends;
//   • a sub-agent's in-flight assistant message is persisted ~1/s while it streams,
//     with `turnLive` set — and every normal turn end (finish, catch, stop) clears it.
//     So "not running now, yet its last assistant message still has `turnLive`" is,
//     by construction, a turn that DIED.
//
// This module decides, from those two facts alone, what a booting engine should do.
// It is dependency-free so `npx tsx src/code/turn/reloadRecovery.test.ts` runs it in
// a bare process — the engine's effect (useChat.ts) only gathers the inputs and
// applies the verdict.
//
// THE RULES THAT MATTER (each is pinned by the test):
//   1. Only a PROVABLY dead owner is ever recovered. Another live window's park, and a
//      park this very page owns, are never touched.
//   2. A turn that never ended is INTERRUPTED, not done — and a dead message that was
//      already finalised stays interrupted (a second reload must not forget it).
//   3. Act automatically only where it is safe: a restart of THIS window while the user
//      is sitting there, with the model backend ready, inside a small budget. Anything
//      else (a cold relaunch, a crash loop, a backend that is down) gets a card the user
//      can click — never silence, never agents started behind their back.
//   4. Never start a turn on a model list that has not loaded. `chat.models` is empty
//      for the first moments after a boot, and a local model missing from it runs with
//      NO TOOLS (runTurn derives `toolsEnabled` from it).

import type { SubagentRef } from '../../lib/orchestratorTools';

/** Who ran a park: the window, and which page of that window. A reload mints a new epoch. */
export interface RunOwner {
    win: string;
    epoch: string;
}

/**
 * The durable record on an ORCHESTRATOR conversation: which sub-agents it is parked
 * on. Written by the park, erased when the wait ends (the finished signal is
 * delivered, the user stops it, a recovery finishes). It lives in SQLite with the
 * conversation, so it survives both a web-view restart and an app relaunch.
 */
export interface SubagentWait {
    /** The sub-agent conversation ids, in spawn order, de-duplicated. */
    ids: string[];
    /** When it parked (ms since the epoch). */
    at: number;
    owner: RunOwner;
    /**
     * How many times the engine has already recovered THIS batch automatically. A batch
     * whose sub-agents keep killing the page (a memory hog) must not be relaunched
     * forever: past MAX_AUTO_RECOVERIES it asks instead.
     */
    recoveries: number;
}

/** Automatic recoveries per batch before the engine only asks. */
export const MAX_AUTO_RECOVERIES = 2;

/**
 * How long the engine waits for the model backend to finish loading before it stops
 * waiting and offers a card instead — a backend that never settles (Ollama installed
 * but not running, a hung probe) must not leave a parked orchestrator unrecovered and
 * unexplained.
 */
export const RECOVERY_BACKEND_DEADLINE_MS = 20_000;

export function makeSubagentWait(input: {
    ids: readonly string[];
    at: number;
    owner: RunOwner;
    recoveries?: number;
}): SubagentWait {
    return {
        ids: Array.from(new Set(input.ids)),
        at: input.at,
        owner: { win: input.owner.win, epoch: input.owner.epoch },
        recoveries: input.recoveries ?? 0,
    };
}

/**
 * Is the page that owned a park gone for good?
 *
 *   • This window, an EARLIER page → that was my predecessor; a window holds exactly
 *     one page at a time, so it is dead (this is the web-view restart, a reload, an
 *     HMR full-reload, and — because the label survives — an app relaunch).
 *   • This window, THIS page → alive. Never recover your own live run.
 *   • ANOTHER window → alive while that window exists; dead only when it provably no
 *     longer does. `liveWindows` unknown means "cannot prove it" → leave it alone.
 *     Guessing a live run dead would start a SECOND copy of it.
 */
export function isOwnerDead(owner: RunOwner, me: RunOwner, liveWindows?: ReadonlySet<string>): boolean {
    if (owner.win === me.win) return owner.epoch !== me.epoch;
    if (!liveWindows) return false;
    return !liveWindows.has(owner.win);
}

// ── Is a sub-agent finished, or cut off? ─────────────────────────────────────────

/** The slice of a stored message this module reads (structural — no component imports). */
export interface RecoveryMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** Set at turn start, cleared at EVERY normal turn end — see the header. */
    turnLive?: unknown;
}

/** The slice of a stored conversation this module reads. */
export interface RecoveryConversation {
    id: string;
    orchestratorId?: string | null;
    messages: readonly RecoveryMessage[];
    /** `false` marks a sidebar stub whose messages still live in SQLite. */
    messagesLoaded?: boolean;
}

export type SubagentFate =
    /** Its last turn ended — done, failed or stopped by the normal rules. */
    | 'settled'
    /** Its last turn never ended: the page died under it. */
    | 'interrupted'
    /** It has no messages at all — it never started, so there is nothing to continue. */
    | 'empty'
    /** A sidebar stub: its messages are not loaded, so it cannot be judged yet. */
    | 'unloaded'
    /** The conversation no longer exists. */
    | 'missing';

/**
 * Classify one waited-on sub-agent from its persisted conversation.
 *
 * `unloaded` is a distinct verdict on purpose: a stub has `messages: []`, which would
 * otherwise read as "never started" — and any caller that treated a stub as settled
 * would merge half-finished work or drop a sub-agent that was mid-flight.
 */
export function subagentFate(conversation: RecoveryConversation | undefined): SubagentFate {
    if (!conversation) return 'missing';
    if (conversation.messagesLoaded === false) return 'unloaded';
    if (conversation.messages.length === 0) return 'empty';
    let last: RecoveryMessage | undefined;
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
        if (conversation.messages[index].role === 'assistant') {
            last = conversation.messages[index];
            break;
        }
    }
    // Instructions persisted but no reply to them: the turn that should answer never ended.
    if (!last) return 'interrupted';
    if (last.turnLive !== undefined && last.turnLive !== null) return 'interrupted';
    if (isInterruptedText(last.content)) return 'interrupted';
    return 'settled';
}

// ── The words written into transcripts ───────────────────────────────────────────

export type RecoveryCause = 'reload' | 'relaunch';

/** The phrase that makes an interruption note recognisable afterwards. */
export const INTERRUPTED_CUT_OFF_PHRASE = 'so its turn was cut off before it finished';

/**
 * The note appended to a dead sub-agent's last message.
 *
 * 🔴 It STARTS with the engine's own stop marker `_Stopped._`. Every existing
 * classifier (check_subagent, list_subagents, the transcript status, the spawn
 * continue-candidate scan, the settle path) keys on that substring, so a finalised
 * dead turn is reported `stopped` — never `done` — by all of them with no change to
 * any of them. The cut-off phrase is what lets the new code say "interrupted" rather
 * than the generic "stopped".
 */
export function interruptedNote(cause: RecoveryCause): string {
    const what =
        cause === 'reload'
            ? 'ChatOSS reloaded this window while this sub-agent was working'
            : 'ChatOSS was closed while this sub-agent was working';
    return `_Stopped._ _${what}, ${INTERRUPTED_CUT_OFF_PHRASE}. Its files and worktree are exactly as it left them._`;
}

/** True for a message carrying an interruption note (and NOT for a plain user Stop). */
export function isInterruptedText(text: string): boolean {
    return text.includes('_Stopped._') && text.includes(INTERRUPTED_CUT_OFF_PHRASE);
}

/**
 * The id of the notice (and card) a recovery writes into the orchestrator's transcript,
 * derived from the park record it recovers — NOT minted. Two windows can recover the same
 * park at the same moment (after a relaunch the leader sees a not-yet-reopened window's
 * park as dead while that window's own boot recovers it too); with a minted id each would
 * append its own copy and the user would see the card twice. With a derived id the second
 * writer finds the message already there. Stable across a JSON round trip.
 */
export function recoveryMessageId(wait: Pick<SubagentWait, 'at' | 'owner'>): string {
    return `recovery-${wait.at}-${wait.owner.epoch}`;
}

/** A dead message's content with the note appended — idempotent. */
export function finalizeInterruptedContent(content: string, cause: RecoveryCause): string {
    if (isInterruptedText(content)) return content;
    const body = content.trimEnd();
    return body ? `${body}\n\n${interruptedNote(cause)}` : interruptedNote(cause);
}

/**
 * The follow-up turn handed to an interrupted sub-agent — the same primitive the
 * engine's time-box nudge uses (a user turn on the SAME conversation, so it keeps its
 * history and its worktree). It is not a respawn: no new conversation, nothing
 * re-stated, and the sub-agent is told plainly that nothing it did caused this.
 */
export function subagentResumeMessage(cause: RecoveryCause): string {
    const what =
        cause === 'reload'
            ? 'The ChatOSS window was reloaded while you were working (the OS reclaimed its web view)'
            : 'ChatOSS was closed and reopened while you were working';
    return (
        `[ChatOSS] ${what}, so your last turn was cut off before it finished — you did NOT fail, and nothing you did caused this. ` +
        `Your worktree and every file you wrote are exactly as you left them; only your in-memory progress was lost.\n\n` +
        `Continue the SAME task from where you stopped. First check the real state: run \`git status\` and \`git diff\` in your worktree and re-read any file you were editing — ` +
        `a command may have been cut off part way, so verify rather than assume, and do not redo work that is already on disk. ` +
        `When the task is complete, finish the way your instructions say (commit / merge_worktree) and write your final report.`
    );
}

// ── The plan ─────────────────────────────────────────────────────────────────────

export type RecoveryAction =
    /** Nothing to do (a live owner, or nothing left to recover). */
    | 'none'
    /** Inputs are not ready (stubs not hydrated, model backend still probing) — ask again later. */
    | 'wait'
    /** Continue the interrupted sub-agents and re-park the orchestrator on them. */
    | 'continue'
    /** Nothing was cut off, but the orchestrator never heard: re-park so the auto-resume settles it. */
    | 'rearm'
    /** Show the user a card; start nothing. */
    | 'offer';

export interface RecoveryPlan {
    orchestratorId: string;
    action: RecoveryAction;
    cause: RecoveryCause;
    /** Every waited-on sub-agent that still exists, in park order. */
    ids: string[];
    /** Cut off mid-turn. */
    interrupted: string[];
    /** Finished before the page died (or never started — `settleAsFailed`). */
    settled: string[];
    /** Deleted since the park. */
    missing: string[];
    /** How many automatic recoveries this batch had BEFORE this one. */
    recoveries: number;
    /** True when the stored park record belongs to a dead owner (so it may be erased/replaced). */
    recordDead: boolean;
    /** Why — for the console and the card. */
    reason: string;
}

export interface RecoveryPlanInput {
    orchestrator: { id: string; subagentWait?: SubagentWait | null };
    conversations: readonly RecoveryConversation[];
    me: RunOwner;
    /** Labels of the windows that exist right now, when known. */
    liveWindows?: ReadonlySet<string>;
    /** `take_webview_restart` reported a restart of THIS window for this boot. */
    restartedThisWindow: boolean;
    /** Whether the model backend the recovery would run on is ready (see backendStateFor). */
    backend: 'ready' | 'checking' | 'unavailable';
}

export function planRecovery(input: RecoveryPlanInput): RecoveryPlan {
    const wait = input.orchestrator.subagentWait ?? null;
    const base: RecoveryPlan = {
        orchestratorId: input.orchestrator.id,
        action: 'none',
        cause: 'relaunch',
        ids: [],
        interrupted: [],
        settled: [],
        missing: [],
        recoveries: wait?.recoveries ?? 0,
        recordDead: false,
        reason: 'no park record',
    };
    if (!wait || wait.ids.length === 0) return base;
    if (!isOwnerDead(wait.owner, input.me, input.liveWindows)) {
        return { ...base, reason: 'its owner is still alive' };
    }

    const byId = new Map(input.conversations.map((conversation) => [conversation.id, conversation]));
    const fates = wait.ids.map((id) => [id, subagentFate(byId.get(id))] as const);
    const ids = fates.filter(([, fate]) => fate !== 'missing').map(([id]) => id);
    const missing = fates.filter(([, fate]) => fate === 'missing').map(([id]) => id);
    const interrupted = fates.filter(([, fate]) => fate === 'interrupted').map(([id]) => id);
    const settled = fates.filter(([, fate]) => fate === 'settled' || fate === 'empty').map(([id]) => id);
    // Predecessor of THIS window AND the boot was reported as a restart of it → the user
    // is sitting at a window that just reloaded under them. Anything else is a relaunch
    // (or a dev reload): a longer gap, and the user may not want agents started for them.
    const cause: RecoveryCause = wait.owner.win === input.me.win && input.restartedThisWindow ? 'reload' : 'relaunch';
    const recoveries = wait.recoveries ?? 0;
    const plan: RecoveryPlan = { ...base, cause, ids, interrupted, settled, missing, recoveries, recordDead: true };

    if (ids.length === 0) return { ...plan, action: 'none', reason: 'every waited-on sub-agent was deleted' };
    if (fates.some(([, fate]) => fate === 'unloaded')) {
        return { ...plan, action: 'wait', reason: 'a sub-agent conversation is not loaded yet' };
    }
    const automatic = cause === 'reload' && recoveries < MAX_AUTO_RECOVERIES;
    if (!automatic) {
        return {
            ...plan,
            action: 'offer',
            reason:
                cause === 'relaunch'
                    ? 'ChatOSS was relaunched — asking before starting agents'
                    : `this batch was already recovered ${recoveries} time(s) — asking instead of looping`,
        };
    }
    if (input.backend === 'checking') return { ...plan, action: 'wait', reason: 'the model backend is still being checked' };
    if (input.backend === 'unavailable') {
        return { ...plan, action: 'offer', reason: 'the model backend is not available right now' };
    }
    if (interrupted.length > 0) return { ...plan, action: 'continue', reason: 'the window reloaded under running sub-agents' };
    return { ...plan, action: 'rearm', reason: 'every sub-agent had already finished — only the orchestrator was never told' };
}

// ── Model backend readiness ──────────────────────────────────────────────────────

export interface BackendContext {
    ollamaState: 'checking' | 'online' | 'offline';
    /**
     * The local models Ollama reports installed (`chat.models`), each with whether its
     * CAPABILITIES have loaded. `/api/tags` carries none; they arrive when the list is
     * enriched from `/api/show`, a moment after the list itself — and `runTurn` derives
     * `toolsEnabled` from them, so a turn started in that gap runs with no tools.
     */
    installedModels: ReadonlyMap<string, boolean>;
    isCloud: (model: string) => boolean;
    isCustom: (model: string) => boolean;
}

/**
 * Can every model in `models` run a turn RIGHT NOW? Cloud and bring-your-own-key models
 * need no daemon. A local model needs Ollama answering, the model listed, AND its
 * capabilities loaded — `chat.models` is empty for the first moments after a boot, and a
 * turn started on a local model whose capabilities are unknown runs WITHOUT TOOLS (a
 * sub-agent that cannot edit a file, "continuing" its task by describing it).
 */
export function backendStateFor(models: readonly string[], ctx: BackendContext): 'ready' | 'checking' | 'unavailable' {
    const local = models.filter((model) => model && !ctx.isCloud(model) && !ctx.isCustom(model));
    if (local.length === 0) return 'ready';
    if (ctx.ollamaState === 'checking') return 'checking';
    if (ctx.ollamaState === 'offline') return 'unavailable';
    if (local.some((model) => !ctx.installedModels.has(model))) return 'unavailable';
    return local.every((model) => ctx.installedModels.get(model) === true) ? 'ready' : 'checking';
}

// ── What the user sees ───────────────────────────────────────────────────────────

const countOf = (count: number): string => `${count} sub-agent${count === 1 ? '' : 's'}`;

const taskList = (ids: readonly string[], taskById: ReadonlyMap<string, string>): string => {
    const names = ids.map((id) => taskById.get(id) ?? id);
    const shown = names.slice(0, 4).join(', ');
    return names.length > 4 ? `${shown} and ${names.length - 4} more` : shown;
};

/**
 * The text of the notice the engine appends to the ORCHESTRATOR's transcript so it says
 * what happened instead of going quiet. It rides on a notice-only assistant message
 * (empty `content`, a `notice` — the same shape `noticeInConversation` writes): history
 * building drops an assistant turn with no prose, so it never reaches the model, and it
 * never becomes a second consecutive assistant turn that strict providers reject.
 * Plain text — `.msg-notice` is not markdown.
 */
export function orchestratorRecoveryNote(plan: RecoveryPlan, taskById: ReadonlyMap<string, string>): string {
    const where = plan.cause === 'reload' ? 'ChatOSS reloaded this window' : 'ChatOSS was closed';
    if (plan.interrupted.length === 0) {
        return plan.action === 'rearm'
            ? `${where}, but ${countOf(plan.settled.length)} had already finished — picking up their results now.`
            : `${where}; ${countOf(plan.settled.length)} had already finished. Continue from the card below.`;
    }
    const many = plan.interrupted.length > 1;
    const interrupted = `${countOf(plan.interrupted.length)} (${taskList(plan.interrupted, taskById)})`;
    const verb = many ? 'were' : 'was';
    if (plan.action === 'continue') {
        return `${where} while ${interrupted} ${verb} working. Continuing ${many ? 'them' : 'it'} from where ${many ? 'they' : 'it'} stopped — the results are reviewed automatically when ${many ? 'they finish' : 'it finishes'}.`;
    }
    return `${where} while ${interrupted} ${verb} working, so ${many ? 'they were' : 'it was'} cut off. ${many ? 'Their' : 'Its'} work is safe in ${many ? 'their worktrees' : 'its worktree'} — resume from the card below.`;
}

/** The persisted card shown on the orchestrator's notice message when the engine only offers. */
export interface InterruptedBatch {
    /** The sub-agents Resume will continue (the interrupted ones). */
    ids: string[];
    tasks: { id: string; task: string; state: 'interrupted' | 'finished' }[];
    cause: RecoveryCause;
    at: number;
    status: 'pending' | 'resumed' | 'dismissed';
}

export function buildInterruptedBatch(plan: RecoveryPlan, taskById: ReadonlyMap<string, string>, now: number): InterruptedBatch {
    const state = (id: string): 'interrupted' | 'finished' => (plan.interrupted.includes(id) ? 'interrupted' : 'finished');
    return {
        ids: [...plan.interrupted],
        tasks: plan.ids.map((id) => ({ id, task: taskById.get(id) ?? id, state: state(id) })),
        cause: plan.cause,
        at: now,
        status: 'pending',
    };
}

// ── Applying a verdict to stored data (pure, so it is tested) ────────────────────

/**
 * A dead turn's messages with the LAST assistant message finalised: its stale `turnLive`
 * (and any `runningTool`) cleared and the interruption note appended.
 *
 * 🔴 Returned as a whole array because the engine passes it to `runTurn` as `history` —
 * runTurn REPLACES a conversation's messages with `[history, user, assistant]`, so a
 * finalising patch applied to state alone would be silently overwritten by the stale
 * snapshot the turn was handed. The same array is also what gets patched into state when
 * no turn follows (the card path). Idempotent.
 */
export function finalizeInterruptedMessages<M extends RecoveryMessage & { runningTool?: unknown }>(
    messages: readonly M[],
    cause: RecoveryCause,
): M[] {
    let lastAssistant = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].role === 'assistant') {
            lastAssistant = index;
            break;
        }
    }
    if (lastAssistant === -1) return [...messages];
    return messages.map((message, index) => {
        if (index !== lastAssistant) return message;
        const { turnLive: _turnLive, runningTool: _runningTool, ...rest } = message;
        return { ...rest, content: finalizeInterruptedContent(message.content, cause) } as unknown as M;
    });
}

/**
 * Stamp the interrupted sub-agents in the orchestrator's registry: `stopped` +
 * `interrupted` (never `done`). A sub-agent the registry does not know yet (the mount
 * re-derive has not run) is added from `fallback`. Returns a new record; never mutates.
 */
export function markRegistryInterrupted(
    record: Record<string, SubagentRef[]>,
    orchestratorId: string,
    ids: readonly string[],
    fallback: (id: string) => SubagentRef | null,
    now: number,
): Record<string, SubagentRef[]> {
    const list = record[orchestratorId] ?? [];
    const next: SubagentRef[] = list.map((entry) =>
        ids.includes(entry.id) ? { ...entry, status: 'stopped', interrupted: true, endedAt: entry.endedAt ?? now } : entry,
    );
    for (const id of ids) {
        if (next.some((entry) => entry.id === id)) continue;
        const made = fallback(id);
        if (made) next.push({ ...made, status: 'stopped', interrupted: true, endedAt: made.endedAt ?? now });
    }
    return { ...record, [orchestratorId]: next };
}

/**
 * The mirror of `markRegistryInterrupted`: stamp sub-agents RUNNING in the registry,
 * synchronously, BEFORE the continuation turns start. A registry entry in a terminal
 * state outranks a live 'running' status in the auto-resume decision (`effectiveStatus`
 * — that is how a user Stop shows instantly), so an entry left `done` for even one
 * render while the wait is armed would let the engine "resume" the orchestrator on
 * sub-agents that are about to run. Drops `interrupted`; adds unknown ids from `fallback`.
 *
 * 🔴 Restamps `startedAt` to `now`: the continued run gets its OWN clock. The engine's
 * time-box nudge ("you have been running for over 20 minutes — wrap up") keys on
 * `startedAt`, and an interrupted sub-agent was NOT running while the window was down —
 * left alone, a sub-agent continued after a relaunch hours later is told to wrap up the
 * instant it resumes (seen live in the browser preview). `startedAt` is read only by that
 * nudge and by the registry's duplicate tie-break; the bar's node order is the array order.
 */
export function markRegistryRunning(
    record: Record<string, SubagentRef[]>,
    orchestratorId: string,
    ids: readonly string[],
    fallback: (id: string) => SubagentRef | null,
    now: number,
): Record<string, SubagentRef[]> {
    const list = record[orchestratorId] ?? [];
    const next: SubagentRef[] = list.map((entry) => {
        if (!ids.includes(entry.id)) return entry;
        const { interrupted: _interrupted, ...rest } = entry;
        return { ...rest, status: 'running', endedAt: null, startedAt: now };
    });
    for (const id of ids) {
        if (next.some((entry) => entry.id === id)) continue;
        const made = fallback(id);
        if (made) {
            const { interrupted: _interrupted, ...rest } = made;
            next.push({ ...rest, status: 'running', endedAt: null, startedAt: now });
        }
    }
    return { ...record, [orchestratorId]: next };
}
