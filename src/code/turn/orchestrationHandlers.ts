// 🎼 The six sub-agent tools an Orchestrate-mode turn gets on top of the normal
// Code toolset: spawn_subagent, check_subagent, message_subagent, stop_subagent,
// list_subagents, view_subagent_conversation.
//
// One shape runs through all six: the orchestrator addresses a sub-agent by id,
// and an id it does not OWN must be refused. `checkSubagent`/`messageSubagent`/
// `stopSubagent`/`listSubagents` are injected already bound to this
// orchestration, so ownership is enforced by the engine and a handler's job is
// to turn a miss into a result the model can act on rather than a silent no-op.
//
// The mode guards are defence in depth: assembleCodeTools only advertises these
// in Orchestrate mode, but a model that calls one anyway must get a real error
// paired with its call — a dangling tool_call breaks the OpenRouter replay.
//
// Extracted from the ~1,100-line if/else in useChat.ts.

import { isCustomModelName } from '../../lib/apiKeys';
import { isCloudModelName, type OllamaModel, type ThinkLevel } from '../../lib/ollama';
import { isOrchestrateMode } from '../codeEngineTypes';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** What the user picked in the sub-agent model/effort card. */
export interface SubagentSpawnChoice {
    model: string;
    thinkLevel?: ThinkLevel;
    /** "use this for the rest of the conversation" — skip the card next time. */
    useDefault: boolean;
}

/** What `check_subagent` reads back off a sub-agent conversation. */
export interface SubagentCheck {
    status: string;
    summary: string | null;
    lastAssistant: string | null;
    filesChanged: { path: string; kind: 'add' | 'modify' }[];
}

/**
 * One rendered line of `view_subagent_conversation` — the orchestrator's window
 * into a running sub-agent's FULL live transcript, in order. A tool message is
 * flattened to its `tool_name — content` pair so the orchestrator reads it like
 * the chat it would see if it opened the sub-agent conversation directly.
 */
export interface SubagentTranscriptEntry {
    role: 'user' | 'assistant' | 'tool';
    content: string;
    /** Present on tool messages — the tool that produced this result. */
    toolName?: string;
}

/** `view_subagent_conversation`'s payload — a sub-agent's live status + the
 *  full ordered transcript. Read-only: building it never mutates the sub-agent. */
export interface SubagentTranscript {
    status: string;
    entries: SubagentTranscriptEntry[];
}

/** One row of `list_subagents`. */
export interface SubagentListEntry {
    id: string;
    task: string;
    model: string;
    status: string;
    summary?: string | null;
}

export interface OrchestrationToolContext extends TurnToolContext {
    /** The orchestrator's own model — the default for a sub-agent. */
    readonly model: string;
    /**
     * Create the sub-agent. Resolves to null when the chat has no project.
     *
     * The result carries an explicit `fresh` flag rather than leaving the caller
     * to infer "was this a new spawn or a returned existing id?" by re-reading
     * the registry afterwards. That inference was broken: spawnSubagent stamps
     * the freshly-spawned node onto the registry ref SYNCHRONOUSLY before it
     * returns, so a post-spawn read of `spawnedTasks()` ALWAYS saw the just-
     * spawned task — making a genuinely fresh spawn look like a duplicate and
     * producing the false "Sub-agent X is already running" message. The `fresh`
     * flag is the spawn's own authoritative answer, immune to that read-after-
     * write race.
     */
    spawnSubagent(spec: {
        task: string;
        instructions: string;
        model: string;
        thinkLevel?: ThinkLevel;
        worktree: boolean;
        /** Kanban card this task came from; the engine drives its column moves. */
        cardId?: string;
        /** Previous sub-agent id this spawn repairs; the engine injects the
         *  previous attempt's report + file changes into the instructions. */
        repairOf?: string;
        /** Previous sub-agent id this spawn RESUMES (stronger than repairOf):
         *  the engine injects the previous attempt's FULL recent transcript so
         *  the new sub-agent continues where the failed one left off. When both
         *  resumeOf and repairOf are set, resumeOf wins. */
        resumeOf?: string;
    }): Promise<{ id: string; fresh: boolean; error?: string } | null>;
    /** Read a sub-agent's live status, last message and recorded file changes.
     *  Async because it also reads the worktree's actual `git diff` to detect
     *  changes the sub-agent made via `run_command` (which don't get recorded
     *  as `fileChanges` on the conversation messages). */
    checkSubagent(subId: string): Promise<SubagentCheck | null>;
    /** Read a sub-agent's FULL live transcript (every user/assistant/tool message
     *  in order) + its current status. Read-only — never affects the sub-agent.
     *  Returns null when the id is not owned by this orchestration. */
    getSubagentTranscript(subId: string): Promise<SubagentTranscript | null>;
    /** Send a message and start a fresh turn on the sub-agent. */
    messageSubagent(subId: string, message: string): Promise<boolean>;
    /** Abort the sub-agent's active turn (its conversation + worktree are kept). */
    stopSubagent(subId: string): boolean;
    /** Every sub-agent of this orchestration. */
    listSubagents(): SubagentListEntry[];
    /** Remember this id for the turn's "should I wait?" scan, dupes included. */
    trackSpawned(subId: string): void;
    /** Tasks already spawned by this orchestration, read LIVE. */
    spawnedTasks(): readonly string[];
    /** Settings → "always use the orchestrator model" — skips the picker card. */
    alwaysUseOrchestratorModel(): boolean;
    /** Settings → "auto-select sub-agent models by complexity" — skips the picker when a model is mapped. */
    orchestratorAutoSelectModels(): boolean;
    /** Settings → "always use a specific model for sub-agents" — one model for
     *  every sub-agent, independent of the orchestrator's own model and of the
     *  task's complexity. Applies only when `subagentFixedModel()` is set. */
    orchestratorFixedSubagentModel(): boolean;
    /** The model every sub-agent runs on while the fixed-model mode is ON
     *  (null = unset → fall through to the picker card). */
    subagentFixedModel(): string | null;
    /** The user's mapped model for each complexity level (null = unset). */
    subagentModelLow(): string | null;
    subagentModelMedium(): string | null;
    subagentModelHigh(): string | null;
    /** The user's mapped effort for each complexity level (null = unset → use model default). */
    subagentEffortLow(): string | null;
    subagentEffortMedium(): string | null;
    subagentEffortHigh(): string | null;
    /** The user's earlier "use this for the rest of the conversation" choice. */
    rememberedSubagentModel(): { model: string; thinkLevel?: ThinkLevel } | undefined;
    /** Store that choice for the rest of this conversation. */
    rememberSubagentModel(model: string, thinkLevel?: ThinkLevel): void;
    /** The live model list — `[]` at mount, which is why it must be a getter. */
    models(): readonly OllamaModel[];
    /** The user's global default reasoning effort. */
    defaultEffort(): ThinkLevel | undefined;
    /**
     * Show the model/effort picker, pause the turn, and resolve with the user's
     * choice — or null if they pressed Stop instead.
     */
    awaitSpawnChoice(card: {
        task: string;
        summary: string;
        defaultModel: string;
        effortLevels: ThinkLevel[];
        defaultEffort?: ThinkLevel;
    }): Promise<SubagentSpawnChoice | null>;
}

/**
 * A safety cap on the sub-agent message handed back to the orchestrator.
 *
 * Deliberately generous. This used to be the 200-char summary the bar tooltip
 * shows, which was far too little: the orchestrator calls check_subagent to read
 * a sub-agent's actual findings, and a 200-char excerpt showed only which files
 * were touched, never the conclusions. The context gauge and compaction layer
 * trim realistic report sizes; this only stops a pathological runaway.
 */
export const MAX_CHECK_SUBAGENT = 200_000;

/**
 * Safety cap on the full transcript handed back by `view_subagent_conversation`.
 * Deliberately generous — this tool exists so the orchestrator can read a stuck
 * sub-agent's ENTIRE conversation, not an excerpt. The context gauge + compaction
 * layer trim real sizes; this only stops a pathological runaway. When the
 * serialized transcript would exceed it, the MOST RECENT messages are kept (a
 * stuck agent's problem is usually near the end, where it's looping).
 */
export const MAX_VIEW_SUBAGENT_TRANSCRIPT = 200_000;

/** The mode-guard error every one of these five shares. */
function orchestrateOnly(ctx: TurnToolContext): ToolOutcome | null {
    if (isOrchestrateMode(ctx.mode)) return null;
    ctx.toolResult(`Error: ${ctx.toolName} is only available in Orchestrate mode.`);
    return 'next';
}

/**
 * Which reasoning-effort levels the picker card should offer for a model.
 *
 * 🔴 Reads the model list through a getter, never a captured value: App.tsx loads
 * models asynchronously, so `chat.models` is `[]` at mount — and because the turn
 * loop is built once and never rebuilt, a direct read resolved NO effort levels
 * for local thinking models and the selector silently never rendered (0.9.6).
 */
export function subagentEffortOptions(
    ctx: Pick<OrchestrationToolContext, 'models' | 'defaultEffort'>,
    model: string,
): { levels: ThinkLevel[]; fallback: ThinkLevel | undefined } {
    const info = ctx.models().find((m) => m.name === model);
    const thinks =
        (info?.capabilities?.includes('thinking') ?? false) ||
        isCloudModelName(model) ||
        isCustomModelName(model);
    if (!thinks) return { levels: [], fallback: undefined };
    return {
        levels: info?.thinkLevels ?? ['low', 'medium', 'high', 'max'],
        fallback: info?.thinkDefault ?? ctx.defaultEffort(),
    };
}

/**
 * One task spec for the batch spawn tool — and the shared shape the single
 * `spawn_subagent` handler normalizes its args into, so both tools run the
 * exact same per-task spawn path.
 */
export interface SubagentSpawnSpec {
    task: string;
    instructions: string;
    model?: string;
    complexity?: string;
    card_id?: string;
    worktree?: boolean;
    repair_of?: string;
    resume_of?: string;
}

/**
 * The outcome of one spawn attempt inside a handler. The CALLER owns the tool
 * result (the single tool pushes one result per call; the batch tool collects
 * every outcome and pushes ONE combined result), so this carries the message
 * instead of pushing it.
 */
export interface SpawnOneOutcome {
    kind: 'spawned' | 'duplicate' | 'error' | 'cancelled';
    /** The sub-agent conversation id (set when a spawn was attempted). */
    id?: string;
    /** The model-facing message for this spec. */
    message: string;
    /** The visible gear annotation (set when a spawn was attempted). */
    gearLabel?: string;
}

/**
 * The shared per-task spawn path behind BOTH `spawn_subagent` and
 * `spawn_subagents`. Resolves the model/effort for one spec and calls
 * `ctx.spawnSubagent`, tracking the id either way.
 *
 * `allowPicker` controls whether an unresolved model may PAUSE for the user's
 * picker card: the single tool may (one pause is fine), the batch tool never
 * does — N pauses would be unusable — so it falls back to the orchestrator's
 * own model instead.
 */
async function spawnOneSubagent(
    ctx: OrchestrationToolContext,
    spec: SubagentSpawnSpec,
    opts: { allowPicker: boolean },
): Promise<SpawnOneOutcome> {
    const task = String(spec.task ?? '').trim();
    const instructions = String(spec.instructions ?? '').trim();
    if (!task || !instructions) {
        return {
            kind: 'error',
            message: 'Error: every task needs both a task title and full instructions.',
        };
    }
    const modelArg = String(spec.model ?? '').trim() || undefined;
    const useWorktree = spec.worktree !== false;
    // The Kanban card this task came from, when the model supplied one. The ENGINE
    // owns both board moves from here — In Progress at spawn, In Review on a clean
    // finish (see spawnSubagent and the auto-resume effect in useChat). Models
    // were told to call move_card themselves and routinely didn't, so finished work
    // sat on a board that still read as untouched; the workflow no longer depends on
    // the model remembering.
    const cardId = String(spec.card_id ?? '').trim() || undefined;
    // 🔁 repair_of: the previous sub-agent this spawn is repairing. The engine
    // injects the previous attempt's report + file changes into the new
    // sub-agent's instructions (see spawnSubagent), so the repair sees what was
    // already done instead of starting blind — the fix for the old contextless
    // retry loop.
    const repairOf = String(spec.repair_of ?? '').trim() || undefined;
    // 🔁 resume_of: the previous sub-agent this spawn is RESUMING — a stronger
    // variant of repair_of for a sub-agent that died mid-work (model overload,
    // crash, usage limit, an Ollama 503). The engine injects the previous
    // attempt's FULL recent transcript so the new sub-agent continues where the
    // failed one left off instead of starting over. When both resume_of and
    // repair_of are set, the engine lets resume_of win (a full transcript
    // subsumes the summary); the handler forwards both and lets the engine
    // decide — see spawnSubagent in useChat.
    const resumeOf = String(spec.resume_of ?? '').trim() || undefined;

    // Model + effort selection. The default is to PAUSE and let the user choose
    // (orchestrator's model pre-selected). An explicit `model` arg from the
    // orchestrator is only the STARTING value — the user's own decisions then
    // override it, in this order: (1) an earlier "use this for the rest of the
    // conversation" in this same chat, (2) Settings' "always use a specific model
    // for sub-agents" when one is picked — the orchestrator/worker split,
    // independent of both the chat's model and the task's complexity, (3)
    // Settings' "auto-select by complexity" when the chosen complexity level has a
    // model mapped, (4) Settings' "always use the orchestrator model". Anything
    // else falls through to the picker card — or, in the batch tool (allowPicker
    // false), to the orchestrator's own model, because a batch must never pause.
    let subModel = modelArg ?? ctx.model;
    let subEffort: ThinkLevel | undefined;
    // Read once: it is used both as a mode switch (blank = fall through) and as
    // the model itself. Never assume the switch implies a pick — an ON switch with
    // a blank model must still ask rather than silently inherit the orchestrator.
    const fixedModel = ctx.subagentFixedModel();
    const remembered = ctx.rememberedSubagentModel();
    if (remembered) {
        subModel = remembered.model;
        subEffort = remembered.thinkLevel;
    } else if (ctx.orchestratorFixedSubagentModel() && fixedModel) {
        subModel = fixedModel;
        // Effort is the fixed model's own thinking default, then the global
        // default — the same fallback the complexity tiers use when no explicit
        // per-tier effort is mapped.
        subEffort = subagentEffortOptions(ctx, subModel).fallback;
    } else if (ctx.orchestratorAutoSelectModels()) {
        // Auto-select: look up the model the user mapped to the task's complexity.
        // When the complexity is missing OR no model is mapped for it, fall through
        // to the picker card (graceful degradation — the user still gets asked).
        const complexity = String(spec.complexity ?? '').trim() || null;
        const mapped =
            complexity === 'low'
                ? ctx.subagentModelLow()
                : complexity === 'medium'
                  ? ctx.subagentModelMedium()
                  : complexity === 'high'
                    ? ctx.subagentModelHigh()
                    : null;
        if (mapped) {
            subModel = mapped;
            // Check for a user-mapped effort for this complexity level.
            // If set, use it; otherwise derive from the mapped model's thinking
            // levels (fallback to the global default effort when the model is
            // non-thinking or carries no explicit default).
            const mappedEffort =
                complexity === 'low'
                    ? ctx.subagentEffortLow()
                    : complexity === 'medium'
                      ? ctx.subagentEffortMedium()
                      : complexity === 'high'
                        ? ctx.subagentEffortHigh()
                        : null;
            subEffort = (mappedEffort as ThinkLevel | null) ?? subagentEffortOptions(ctx, subModel).fallback;
        } else if (opts.allowPicker) {
            // No mapping for this complexity (or no complexity passed) → picker.
            const effort = subagentEffortOptions(ctx, ctx.model);
            const choice = await ctx.awaitSpawnChoice({
                task,
                summary: instructions,
                defaultModel: subModel,
                effortLevels: effort.levels,
                defaultEffort: effort.fallback,
            });
            if (choice === null) {
                // Stop while the card was up — don't spawn anything.
                return { kind: 'cancelled', message: '(Sub-agent spawn cancelled — the user stopped.)' };
            }
            subModel = choice.model;
            subEffort = choice.thinkLevel;
            if (choice.useDefault) ctx.rememberSubagentModel(choice.model, choice.thinkLevel);
        }
        // Batch + no mapping → the orchestrator's own model (no card).
    } else if (opts.allowPicker && !ctx.alwaysUseOrchestratorModel()) {
        const effort = subagentEffortOptions(ctx, ctx.model);
        const choice = await ctx.awaitSpawnChoice({
            task,
            summary: instructions,
            defaultModel: subModel,
            effortLevels: effort.levels,
            defaultEffort: effort.fallback,
        });
        if (choice === null) {
            // Stop while the card was up — don't spawn anything.
            return { kind: 'cancelled', message: '(Sub-agent spawn cancelled — the user stopped.)' };
        }
        subModel = choice.model;
        subEffort = choice.thinkLevel;
        if (choice.useDefault) ctx.rememberSubagentModel(choice.model, choice.thinkLevel);
    }

    const spawned = await ctx.spawnSubagent({
        task,
        instructions,
        model: subModel,
        thinkLevel: subEffort,
        worktree: useWorktree,
        cardId,
        repairOf,
        resumeOf,
    });
    if (!spawned) {
        return {
            kind: 'error',
            message:
                'Error: could not spawn the sub-agent (no project attached to this chat). Attach a project first.',
        };
    }
    const { id: subId, fresh, error } = spawned;
    if (error) {
        return { kind: 'error', message: `Error: ${error}` };
    }
    // 🔴 `fresh` is the spawn's own authoritative answer to "did I create this,
    // or hand back an existing active sub-agent?" The old code inferred it with
    // `ctx.spawnedTasks().includes(task)` read AFTER the spawn — but
    // spawnSubagent stamps the just-spawned node onto the registry ref
    // synchronously before returning, so that read was ALWAYS true (even for a
    // genuinely fresh spawn), and the orchestrator was told "already running"
    // for a sub-agent it had just launched. That false "already running" is
    // what made back-to-back spawns in one turn misbehave: the first spawn was
    // misreported as a duplicate, and a later legitimate re-spawn of a task
    // whose earlier sub-agent had FAILED was deduped against the dead one (the
    // dedup matched done/failed/stopped sub-agents too) and returned a
    // finished conversation — "no changes produced". The `fresh` flag fixes
    // both: the handler no longer reads the registry at all.
    const whereLabel = useWorktree ? ' (in a new worktree)' : ' (in the main checkout)';
    // Track the id whichever case it was: the orchestrator must wait on it.
    ctx.trackSpawned(subId);
    return {
        kind: fresh ? 'spawned' : 'duplicate',
        id: subId,
        gearLabel: fresh ? `launched “${task}”${whereLabel}` : `sub-agent “${task}” is already running`,
        message: fresh
            ? `Spawned sub-agent “${task}” (conversation id: ${subId})${
                  useWorktree ? ' in its own git worktree' : ' in the main checkout'
              }. It is now running in Auto mode and sees ONLY the instructions you gave it — not this conversation. Check on it with check_subagent when you need its status or output. You CAN spawn more independent sub-agents in parallel (each gets its own worktree), but if a new task depends on this one's results, wait for it to finish first. Do NOT spawn the same task twice.`
            : `Sub-agent “${task}” is already running (conversation id: ${subId}). Do NOT spawn it again — check on it with check_subagent instead, and wait for it to finish before spawning a dependent task.`,
    };
}

/**
 * `spawn_subagent` — launch a parallel sub-agent, usually PAUSING first so the
 * user picks its model and effort.
 */
export async function handleSpawnSubagent(ctx: OrchestrationToolContext): Promise<ToolOutcome> {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const outcome = await spawnOneSubagent(
        ctx,
        {
            task: String(ctx.args.task ?? ''),
            instructions: String(ctx.args.instructions ?? ''),
            model: String(ctx.args.model ?? '') || undefined,
            complexity: String(ctx.args.complexity ?? '') || undefined,
            card_id: String(ctx.args.card_id ?? '') || undefined,
            worktree: ctx.args.worktree === undefined ? undefined : ctx.args.worktree !== false,
            repair_of: String(ctx.args.repair_of ?? '') || undefined,
            resume_of: String(ctx.args.resume_of ?? '') || undefined,
        },
        { allowPicker: true },
    );
    if (outcome.gearLabel) ctx.gear('spawn_subagent', outcome.gearLabel);
    ctx.toolResult(outcome.message);
    return outcome.kind === 'cancelled' ? 'endTurn' : 'next';
}

/**
 * `spawn_subagents` — the BATCH spawn: ONE call that launches EVERY task at
 * once. This is the primary spawn path for multi-task work. The recurring
 * "orchestrator spawns 1 of N then stops" failure needs N separate
 * spawn_subagent calls, and a single batch call removes that failure mode
 * entirely — there is no "after the first call" to stop at.
 *
 * Never pauses for the model picker (N pauses would be unusable): each spec
 * resolves its model as explicit `model` → remembered choice → auto-select by
 * complexity → the orchestrator's own model. Every spec is validated and every
 * outcome (spawned / already running / error) is reported in the ONE combined
 * tool result, so a bad spec is visible without hiding the good ones.
 */
export async function handleSpawnSubagents(ctx: OrchestrationToolContext): Promise<ToolOutcome> {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const raw = ctx.args.tasks;
    if (!Array.isArray(raw) || raw.length === 0) {
        ctx.toolResult(
            'Error: spawn_subagents needs a non-empty "tasks" array — one object per task, each with "task" and "instructions".',
        );
        return 'next';
    }
    const specs: SubagentSpawnSpec[] = raw.map((entry) => {
        const spec = (entry ?? {}) as Record<string, unknown>;
        return {
            task: String(spec.task ?? ''),
            instructions: String(spec.instructions ?? ''),
            model: String(spec.model ?? '') || undefined,
            complexity: String(spec.complexity ?? '') || undefined,
            card_id: String(spec.card_id ?? '') || undefined,
            worktree: spec.worktree === undefined ? undefined : spec.worktree !== false,
            repair_of: String(spec.repair_of ?? '') || undefined,
            resume_of: String(spec.resume_of ?? '') || undefined,
        };
    });
    const lines: string[] = [];
    let spawnedCount = 0;
    for (let i = 0; i < specs.length; i += 1) {
        const outcome = await spawnOneSubagent(ctx, specs[i], { allowPicker: false });
        if (outcome.gearLabel) ctx.gear('spawn_subagents', outcome.gearLabel);
        const title = specs[i].task.trim() || `task ${i + 1}`;
        if (outcome.kind === 'spawned') {
            spawnedCount += 1;
            lines.push(`${i + 1}. Spawned “${title}” (conversation id: ${outcome.id}).`);
        } else if (outcome.kind === 'duplicate') {
            lines.push(`${i + 1}. “${title}” is already running (conversation id: ${outcome.id}) — not spawned again.`);
        } else {
            lines.push(`${i + 1}. “${title}”: ${outcome.message}`);
        }
    }
    ctx.toolResult(
        `Spawned ${spawnedCount} of ${specs.length} task${specs.length === 1 ? '' : 's'} in one batch:\n${lines.join('\n')}`,
    );
    return 'next';
}

/**
 * `check_subagent` — read a sub-agent's status, its full last message, and the
 * files it actually recorded changing.
 *
 * The file list is ground truth (the same `recordedChanges` the self-verification
 * pass uses), so the orchestrator can judge real impact instead of trusting the
 * sub-agent's prose — and can `read_file` any of them in the sub-agent's worktree.
 *
 * The last message (the sub-agent's final report) is capped at ~6k chars
 * HEAD+TAIL (added 2026-08 after a real session measured one check_subagent
 * transcript at 46k chars). The report's conclusion is usually at the END, so a
 * head-only trim would drop exactly what the orchestrator is checking for. The
 * status + files-changed list stay intact (they're small); the full transcript
 * stays available via view_subagent_conversation.
 */
const CHECK_SUBAGENT_REPORT_CAP = 6_000;
const CHECK_SUBAGENT_REPORT_HEAD = 2_000;
const CHECK_SUBAGENT_REPORT_TAIL = 4_000;

/**
 * HEAD+TAIL trim a sub-agent's final report so neither its opening summary (head)
 * nor its conclusion (tail) is lost. Pure so it has its own unit test.
 */
const trimSubagentReport = (report: string): string => {
    if (report.length <= CHECK_SUBAGENT_REPORT_CAP) return report;
    const head = report.slice(0, CHECK_SUBAGENT_REPORT_HEAD);
    const tail = report.slice(report.length - CHECK_SUBAGENT_REPORT_TAIL);
    const elided = report.length - CHECK_SUBAGENT_REPORT_HEAD - CHECK_SUBAGENT_REPORT_TAIL;
    return `${head}\n\n…[elided ${elided} chars of the report — open the sub-agent transcript to read it in full]…\n\n${tail}`;
};

export async function handleCheckSubagent(ctx: OrchestrationToolContext): Promise<ToolOutcome> {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const subId = String(ctx.args.id ?? '').trim();
    if (!subId) {
        ctx.toolResult('Error: check_subagent needs the sub-agent id.');
        return 'next';
    }
    const result = await ctx.checkSubagent(subId);
    if (!result) {
        ctx.toolResult(`Error: no sub-agent with id ${subId} belongs to this orchestration.`);
        return 'next';
    }
    const statusLabel =
        result.status === 'awaiting'
            ? 'awaiting your decision (it asked a question — use message_subagent to answer it)'
            : result.status;
    // The final report is head+tail trimmed (conclusion at the end). MAX_CHECK_SUBAGENT
    // remains the runaway safety net above this; the head+tail cap is what bounds a
    // realistic long report before it enters the orchestrator's context window.
    const fullLast = result.lastAssistant ? trimSubagentReport(result.lastAssistant) : null;
    const filesLine =
        result.filesChanged.length > 0
            ? `\n\nFiles changed (${result.filesChanged.length}):\n${result.filesChanged
                  .map((f) => `- ${f.path} (${f.kind === 'add' ? 'created' : 'modified'})`)
                  .join('\n')}`
            : '\n\nFiles changed: none recorded.';
    const lastBlock = fullLast
        ? `\n\nLast message:\n"""\n${fullLast}\n"""`
        : result.summary
          ? `\n\nLast message (short):\n"""\n${result.summary}\n"""`
          : '';
    ctx.toolResult(`Sub-agent ${subId} status: ${statusLabel}.${filesLine}${lastBlock}`);
    return 'next';
}

/**
 * `view_subagent_conversation` — read a running sub-agent's FULL live transcript
 * (every user / assistant / tool message in order) plus its current status.
 *
 * Unlike `check_subagent` (which returns only the last message + a short
 * excerpt), this hands back the whole conversation so the orchestrator can see
 * exactly what a stuck/long-running sub-agent has done so far. Read-only:
 * building the transcript never touches the sub-agent's run state.
 *
 * The serialized transcript is capped at `MAX_VIEW_SUBAGENT_TRANSCRIPT`; if it
 * would exceed that, the MOST RECENT entries are kept (a stuck agent's problem
 * is usually near the end, where it's looping).
 */
export async function handleViewSubagentConversation(ctx: OrchestrationToolContext): Promise<ToolOutcome> {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const subId = String(ctx.args.id ?? '').trim();
    if (!subId) {
        ctx.toolResult('Error: view_subagent_conversation needs the sub-agent id.');
        return 'next';
    }
    const result = await ctx.getSubagentTranscript(subId);
    if (!result) {
        ctx.toolResult(`Error: no sub-agent with id ${subId} belongs to this orchestration.`);
        return 'next';
    }
    const statusLabel =
        result.status === 'awaiting'
            ? 'awaiting your decision (it asked a question — use message_subagent to answer it)'
            : result.status;
    // Serialize each entry. A stuck agent's problem is usually near the end of
    // the conversation (where it's looping), so if the full transcript would
    // exceed the cap, keep the MOST RECENT entries and prefix a truncation note.
    const serialized: string[] = [];
    for (const entry of result.entries) {
        if (entry.role === 'tool') {
            serialized.push(`[tool: ${entry.toolName ?? 'tool'}]\n${entry.content}`);
        } else {
            serialized.push(`[${entry.role}]\n${entry.content}`);
        }
    }
    let body = serialized.join('\n\n');
    if (body.length > MAX_VIEW_SUBAGENT_TRANSCRIPT) {
        const kept = body.slice(-MAX_VIEW_SUBAGENT_TRANSCRIPT);
        body = `…(earlier messages truncated — the most recent ${kept.length} chars of the transcript are shown below)\n\n${kept}`;
    }
    ctx.toolResult(`Sub-agent ${subId} — full live transcript (status: ${statusLabel}).\n\n${body}`);
    return 'next';
}

/** `message_subagent` — hand a running sub-agent a note and start a new turn. */
export async function handleMessageSubagent(ctx: OrchestrationToolContext): Promise<ToolOutcome> {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const subId = String(ctx.args.id ?? '').trim();
    const message = String(ctx.args.message ?? '').trim();
    if (!subId || !message) {
        ctx.toolResult('Error: message_subagent needs the sub-agent id and a message.');
        return 'next';
    }
    const ok = await ctx.messageSubagent(subId, message);
    ctx.toolResult(
        ok
            ? `Sent your message to sub-agent ${subId} and started a new turn on it. Check on it again with check_subagent shortly.`
            : `Error: no sub-agent with id ${subId} belongs to this orchestration.`,
    );
    return 'next';
}

/** `stop_subagent` — abort its active turn only; nothing is deleted. */
export function handleStopSubagent(ctx: OrchestrationToolContext): ToolOutcome {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const subId = String(ctx.args.id ?? '').trim();
    if (!subId) {
        ctx.toolResult('Error: stop_subagent needs the sub-agent id.');
        return 'next';
    }
    const ok = ctx.stopSubagent(subId);
    ctx.toolResult(
        ok
            ? `Stopped sub-agent ${subId}. Its conversation and any worktree are kept; only the active turn was aborted.`
            : `Error: no sub-agent with id ${subId} belongs to this orchestration.`,
    );
    return 'next';
}

/** `list_subagents` — one line per sub-agent, for the orchestrator's own bookkeeping. */
export function handleListSubagents(ctx: OrchestrationToolContext): ToolOutcome {
    const guard = orchestrateOnly(ctx);
    if (guard) return guard;
    const subs = ctx.listSubagents();
    if (subs.length === 0) {
        ctx.toolResult('You have not spawned any sub-agents yet for this orchestration.');
        return 'next';
    }
    const lines = subs.map(
        (entry) =>
            `- ${entry.id} · ${entry.task} · model: ${entry.model || '(default)'} · status: ${entry.status}${
                entry.summary ? ` · last: ${entry.summary.slice(0, 80)}` : ''
            }`,
    );
    ctx.toolResult(`Your sub-agents (${subs.length}):\n${lines.join('\n')}`);
    return 'next';
}
