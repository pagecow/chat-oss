// 🎼 Which of an orchestrator's sub-agents are still working?
//
// The turn loop asks this in three places and MUST get the same answer in all
// three, because they enforce one rule between them: an orchestrator never does
// file or system work while a sub-agent it owns is still running.
//
//   1. The dispatch chain's orchestrator guard — bounce any tool that isn't
//      spawn / check / message / stop / list / update_plan while work is pending.
//   2. The model-stopped path — don't end the turn; park it and let the
//      auto-resume effect hand back the sub-agents' results.
//   3. After every tool round — same parking check, so the orchestrator can't
//      barrel ahead into a fresh inference round.
//
// They were three hand-rolled copies and had DRIFTED: only (3) folded in the ids
// spawned during this turn, so (1) and (2) could miss a sub-agent whose registry
// entry hadn't synced yet (`orchestratorSubagents` is React state mirrored into a
// ref by an effect, so it can be a render behind a spawn that just happened) —
// exactly the race (3)'s comment was written to describe.
//
// Three sources, deliberately unioned rather than trusting any one of them:
//   • the registry — the orchestrator's own list of what it spawned;
//   • the conversation list — every chat stamped with this orchestrator's id,
//     which is synchronous and so survives a registry lag;
//   • the ids spawned during this turn, for the window before either updates.
//
// Keep this module dependency-free so `npx tsx src/code/turn/pendingSubagents.test.ts`
// keeps working.

/** A registry entry — the id matters to the scan; status is optional but, when
 * present and terminal (stopped / failed / done), excludes the sub-agent from
 * `pending` even if its run-status still says 'running' (the abort's finally
 * hasn't cleared runStatusById yet). */
export interface ScannedSubagentRef {
    id: string;
    status?: string;
}

/**
 * A conversation — a sub-agent is one stamped with its orchestrator's id.
 * `null` is admitted alongside `undefined` because that's how a persisted
 * CodeConversation spells "not a sub-agent".
 */
export interface ScannedConversation {
    id: string;
    orchestratorId?: string | null;
}

export interface SubagentScanInput {
    /** The orchestrator conversation whose sub-agents we're scanning. */
    orchestratorId: string;
    /** `orchestratorSubagentsRef.current[orchestratorId]` — may be undefined. */
    registry: readonly ScannedSubagentRef[] | undefined;
    /** `conversationsRef.current` — read live, so a fresh spawn is visible. */
    conversations: readonly ScannedConversation[];
    /** Ids spawned during this turn, for the window before the two above catch up. */
    spawnedThisTurn?: Iterable<string>;
    /** `runStatusByIdRef.current` — 'running' is the only non-terminal state here. */
    runStatusById: Readonly<Record<string, string | undefined>>;
}

export interface SubagentScan {
    /** Every sub-agent id known to belong to this orchestrator. */
    all: string[];
    /** The subset still running — what "should I wait?" is actually decided on. */
    pending: string[];
}

/**
 * Union the three id sources, then split by live status.
 *
 * Note what "pending" does NOT include: a sub-agent sitting at 'awaiting'. Those
 * are unreachable in practice — a sub-agent's `ask_question` and command
 * approvals auto-answer precisely because there is no user behind it — and
 * treating one as pending would park the orchestrator forever on a sub-agent
 * nobody can unblock. Only 'running' counts.
 *
 * A sub-agent also does NOT count as pending if its registry entry is already in
 * a terminal state (stopped / failed / done), even if runStatusById still says
 * 'running'. The registry is stamped synchronously by stopSubagent (the instant
 * the user clicks Stop) and by checkSubagent (when a sub-agent settles), while
 * runStatusById only clears once the aborted turn's finally block runs — which
 * is async and can lag by a full tool-round. Without this, a stopped sub-agent
 * was still counted as pending, so the orchestrator guard blocked the
 * orchestrator from working and the "Waiting for N…" indicator never dropped.
 */
const TERMINAL_REGISTRY_STATUSES = new Set(['stopped', 'failed', 'done']);

export function scanSubagents(input: SubagentScanInput): SubagentScan {
    const ids = new Set<string>();
    for (const entry of input.registry ?? []) ids.add(entry.id);
    for (const id of input.spawnedThisTurn ?? []) ids.add(id);
    for (const conversation of input.conversations) {
        if (conversation.orchestratorId === input.orchestratorId) ids.add(conversation.id);
    }
    const all = Array.from(ids);
    // Build a quick id → registry-status lookup so the pending filter can
    // exclude sub-agents already terminal in the registry.
    const registryStatus = new Map<string, string>();
    for (const entry of input.registry ?? []) {
        if (entry.status) registryStatus.set(entry.id, entry.status);
    }
    return {
        all,
        pending: all.filter((id) => {
            if (input.runStatusById[id] !== 'running') return false;
            const regStatus = registryStatus.get(id);
            if (regStatus && TERMINAL_REGISTRY_STATUSES.has(regStatus)) return false;
            return true;
        }),
    };
}

/** The "Waiting for 2 sub-agents…" indicator label, pluralised. */
export function waitingLabel(pendingCount: number): string {
    return `Waiting for ${pendingCount} sub-agent${pendingCount === 1 ? '' : 's'}…`;
}

/**
 * The visible acknowledgement an orchestrator emits into its transcript when it
 * parks waiting on its sub-agents.
 *
 * 🎼 WHY THIS EXISTS. When the orchestrator spawns sub-agents its turn ENDS
 * (parkOnSubagents breaks out of the streaming loop) and an auto-resume effect
 * re-fires it once every sub-agent has settled. During that wait the engine
 * keeps run-status 'running' so the sidebar shows the working dot and the
 * WorkingIndicator paints "Waiting for N sub-agents…" — but that is a UI
 * INDICATOR, not a transcript message. Without this note the only thing in the
 * transcript is the spawn `⚙ gear` line, so the user sees the orchestrator
 * "thinking" with no acknowledgement that it delegated and is waiting — the
 * "hangs silently until the user re-prompts" bug. This note makes the wait
 * explicit and tells the user the orchestrator is STILL AVAILABLE for interim
 * questions while the sub-agents run (the intermission-turn mechanism + the
 * ORCHESTRATOR_ALLOWED_TOOLS guard make that possible — a parked orchestrator's
 * runsRef entry is gone, so a new `send` starts a fresh intermission turn that
 * may use board tools / answer questions without disturbing the sub-agents).
 *
 * Pure (a function of the pending count alone) so it can be unit-tested under
 * `npx tsx` — the React turn loop that emits it cannot be exercised outside a
 * live hook + Tauri bridge, but the message it must produce can. Italic
 * (`_…_`) to match the other system-level `note()` lines (the `_${stopped}_`,
 * `_Spawn guard: …_` family) and clearly distinct from the model's own prose.
 */
export function parkingAcknowledgement(pendingCount: number): string {
    const noun = pendingCount === 1 ? 'sub-agent' : 'sub-agents';
    return `_Waiting for ${pendingCount} ${noun} to finish — I'll review their results automatically when they're done. I'm still here, so ask me anything while we wait._`;
}
