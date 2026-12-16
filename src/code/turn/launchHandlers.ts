// 🚀 The nine terminal-agent tools a LAUNCH-mode turn gets on top of the normal
// Code toolset: spawn_terminal_agent(s), send_to / read / wait_for /
// list_terminal_agents, answer_terminal_prompt, close / merge_terminal_agent.
//
// Same contract as every other handler group here (see turn/toolContext.ts):
// exactly ONE `ctx.toolResult` per call, `'next' | 'endTurn'` instead of the
// loop's continue/break, and every impure dependency injected through the
// context rather than imported — so launchHandlers.test.ts can drive all nine
// from a plain object under bare `npx tsx`, with no PTY and no Tauri bridge.
//
// The mode guard is defence in depth: assembleCodeTools only advertises these in
// Launch mode, but a model that calls one anyway must get a real error PAIRED
// with its call — a dangling tool_call breaks the OpenRouter replay.
//
// 🔴 The one structural difference from orchestrationHandlers: an agent id may be
// OMITTED. The orchestrator is usually driving one agent at a time and models
// reliably drop the id when they think it is obvious, so every id-taking tool
// resolves an absent id to the most recent live agent rather than erroring. A
// wrong-but-plausible id is still an error — that one is a real mistake.

import { isLaunchMode } from '../codeEngineTypes';
import {
    launchCliInfo,
    launchCliFlavor,
    normalizeLaunchCli,
    LAUNCH_CLI_OPTIONS,
    TERMINAL_STATUS_BLURB,
    type LaunchCliOption,
    type TerminalAgentRef,
    type TerminalAgentStatus,
} from '../../lib/launchTools';
import { launchCliCarriesEffort, normalizeLaunchEffort } from '../../lib/launchCommand';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** One task in a spawn call, after arg normalization. Both spawn tools funnel
 *  through the same shape so the single and batch paths cannot diverge. */
export interface TerminalAgentSpec {
    name: string;
    prompt: string;
    cli?: string;
    model?: string;
    worktree?: boolean;
    cwd?: string;
    /** Only the batch tool reads this; kept here so both share one type. */
    complexity?: string;
}

/** What the engine hands back from one spawn attempt. */
export interface TerminalSpawnOutcome {
    ok: boolean;
    id?: string;
    name: string;
    branch?: string | null;
    cli?: LaunchCliOption;
    model?: string | null;
    /** The per-launch reasoning effort this agent was launched with, if any. */
    effort?: string | null;
    /** The model-facing message for this spec. */
    message: string;
    /** A non-error note the orchestrator should relay to the user — e.g. a model
     *  pin that was dropped because the user's default is a direct CLI. */
    note?: string;
}

export interface LaunchToolContext extends TurnToolContext {
    /** The Launch chat's own model — the fallback for every terminal agent. */
    readonly model: string;

    /** Start one terminal agent. Resolves with an outcome, never throws: a batch
     *  must be able to report a per-task failure without losing the successes.
     *  `effort` is the agent's OWN reasoning level (card 11) — null means "let
     *  the launch server fall back to the model→effort map". */
    spawnTerminalAgent(spec: {
        name: string;
        prompt: string;
        cli: LaunchCliOption;
        model: string | null;
        effort: string | null;
        worktree: boolean;
        cwd?: string;
    }): Promise<TerminalSpawnOutcome>;
    /** Has the user pressed Stop? Checked between agents in a batch. */
    aborted(): boolean;

    /** Every terminal agent of THIS conversation, read live. */
    listTerminalAgents(): readonly TerminalAgentRef[];
    /** Resolve an omitted/explicit id to a real agent id, or null on a miss. */
    resolveTerminalAgent(id?: string | null): string | null;

    sendToTerminalAgent(id: string, input: { text?: string; key?: string }): Promise<{ ok: boolean; error?: string }>;
    readTerminalAgent(id: string, opts: { maxChars?: number; full?: boolean }): Promise<string>;
    /** Card 5: full session diagnostics (stats + kill attribution + recent
     *  captured webview errors) for one terminal session id. */
    diagnoseTerminal(id: string): Promise<string>;
    waitForTerminalAgent(
        id: string,
        opts: { timeoutMs?: number; waitFor?: 'idle' | 'exit' },
    ): Promise<{
        status: TerminalAgentStatus;
        timedOut: boolean;
        /** Other agents blocked on a question — the wait ends early when any exist. */
        blockedSiblings?: readonly TerminalAgentRef[];
    }>;
    answerTerminalPrompt(id: string, option: number): Promise<{ ok: boolean; label?: string; error?: string }>;
    closeTerminalAgent(id: string, reason?: string): Promise<{ ok: boolean; error?: string }>;
    mergeTerminalAgent(
        id: string,
        opts: { keepWorktree?: boolean },
    ): Promise<{ ok: boolean; error?: string; conflicts?: string[]; committed?: boolean }>;

    /** Settings → Launch: the CLI to use when the model doesn't name one.
     *  `'ask'` means pause and let the user pick. */
    defaultLaunchCli(): LaunchCliOption | 'ask';
    /** Settings → Launch: always pin terminal agents to this chat's own model. */
    launchAlwaysDefaultModel(): boolean;
    /** Settings → Launch: pick the model from the complexity mapping. */
    launchAutoSelectModels(): boolean;
    launchModelLow(): string | null;
    launchModelMedium(): string | null;
    launchModelHigh(): string | null;
    /** Settings → Launch: the reasoning effort mapped to each complexity tier
     *  (card 11 — travels WITH the tier's model, per launch, instead of being
     *  flattened into the model→effort map where two tiers on one model collide). */
    launchEffortLow(): string | null;
    launchEffortMedium(): string | null;
    launchEffortHigh(): string | null;
    /** Settings → Agents → "Default effort level": the effort EVERY terminal
     *  agent runs at unless something more specific (a tier's effort, the setup
     *  card) chose another. Null only when nothing is configured at all. */
    launchDefaultEffort(): string | null;
    /** Settings → Launch → "Auto-approve everything terminal agents ask": decides
     *  what the spawn summary tells the orchestrator about command approvals. */
    launchAutoApproveAll(): boolean;

    /**
     * Pause and let the user set up ONE terminal agent: its coding CLI, model
     * and reasoning effort, pre-filled with what it would have used anyway, and
     * shown alongside that agent's FULL task. Resolves with the choice, or null
     * when the user pressed Stop / closed the card.
     * 🔴 This must NOT appear when the setting is a concrete default —
     * "ask every time" is the only reason to pause.
     */
    askTerminalAgentSetup(agent: TerminalSpawnCardAgent): Promise<TerminalSpawnChoice | null>;

    /** The "use for the rest of this conversation's terminal agents" choice, if
     *  one has been made in this chat. Set by rememberTerminalSetup; read before
     *  every card, so a remembered choice skips the pause entirely. Mirrors
     *  Orchestrate's rememberedSubagentModel. */
    rememberedTerminalSetup(): TerminalSpawnSetup | null;
    rememberTerminalSetup(setup: TerminalSpawnSetup): void;
}

/** Batch ceiling. Eight terminals is already more than a screen can show, and
 *  each one is a real CLI process holding a worktree — a model that asks for
 *  thirty has misunderstood the task, and silently running thirty would be far
 *  worse than saying so. */
export const MAX_TERMINAL_AGENTS_PER_BATCH = 8;

/** The mode guard all nine share. */
function launchOnly(ctx: TurnToolContext): ToolOutcome | null {
    if (isLaunchMode(ctx.mode)) return null;
    ctx.toolResult(
        `Error: ${ctx.toolName} is only available in Launch mode. Switch the chat to Launch to drive coding CLIs in terminals.`,
    );
    return 'next';
}

/** Read an agent id off the args, resolving an omitted one. Returns the error
 *  message for a genuine miss so the caller can push it as its single result. */
function resolveId(ctx: LaunchToolContext, raw: unknown): { id: string } | { error: string } {
    const asked = String(raw ?? '').trim();
    const id = ctx.resolveTerminalAgent(asked || null);
    if (id) return { id };
    const live = ctx.listTerminalAgents();
    if (!live.length) {
        return { error: 'Error: there are no terminal agents in this session yet. Start one with spawn_terminal_agents.' };
    }
    return {
        error: `Error: no terminal agent with id "${asked}". Current agents: ${live
            .map((a) => `${a.name} [${a.id}] (${a.status})`)
            .join(', ')}.`,
    };
}

const shortLabel = (agent: TerminalAgentRef): string => `${agent.name} [${agent.id}]`;

/** Has the waited-for agent actually stopped? Mirrors isTerminalAgentSettled, kept
 *  local so this module stays importable without the runtime. */
const isTerminalAgentSettledStatus = (status: TerminalAgentStatus): boolean =>
    status !== 'working' && status !== 'starting';

// ── Model + effort resolution ────────────────────────────────────────────────

/** One terminal agent's resolved model AND reasoning effort. A TIER's effort is
 *  paired with its model: it only applies when that tier's MODEL was the one
 *  chosen — attaching a tier's effort to a model the orchestrator named
 *  explicitly would be a choice nobody made. Everything else runs at the
 *  user's default effort, which IS a choice they made. */
export interface TerminalModelEffort {
    model: string;
    /** 'low' | 'medium' | 'high' | 'max'. Null only when no default effort is
     *  configured anywhere (the launch server's model→effort map then applies). */
    effort: string | null;
}

/**
 * Which model AND effort this terminal agent runs with (card 11).
 *
 * Model order (first hit wins): the model the orchestrator named explicitly →
 * the complexity tier's model when auto-select is on → the Launch chat's own
 * model. There is deliberately NO "ask the user" step: a coding CLI opens its
 * own interactive model picker when it is given no `--model`, and an agent
 * nobody is watching would sit on that menu forever. The chat's own model is
 * always a valid answer, so this function always produces one.
 *
 * Effort: the tier's own effort when its model was chosen, otherwise the
 * user's DEFAULT effort (Settings → Agents).
 *
 * 🔴 The default is not optional. This used to return `effort: null` for the
 * explicit-model and chat-model cases, on the theory that the launch server's
 * model→effort map would fill it in — but that map is built ONLY from the
 * Settings → Launch tiers, so for every model not on a tier the agent ran with
 * NO reasoning parameter at all. With "Always use this chat's model" on (the
 * no-card path), that was every single agent: the owner's Max default never
 * reached one of them. Orchestrate's sub-agents already fall back to the
 * Settings default (their conversation has no thinkLevel of its own), so this
 * is also parity with the sibling mode.
 */
export function resolveTerminalModelEffort(ctx: LaunchToolContext, spec: TerminalAgentSpec): TerminalModelEffort {
    const fallbackEffort = normalizeLaunchEffort(ctx.launchDefaultEffort());
    const explicit = (spec.model ?? '').trim();
    if (explicit) return { model: explicit, effort: fallbackEffort };
    if (!ctx.launchAlwaysDefaultModel() && ctx.launchAutoSelectModels()) {
        const level = String(spec.complexity ?? '').toLowerCase();
        const mapped =
            level === 'low'
                ? { model: ctx.launchModelLow(), effort: ctx.launchEffortLow() }
                : level === 'high'
                  ? { model: ctx.launchModelHigh(), effort: ctx.launchEffortHigh() }
                  : level === 'medium'
                    ? { model: ctx.launchModelMedium(), effort: ctx.launchEffortMedium() }
                    : null;
        // A tier with a model but no effort runs at the default effort; a tier
        // with an effort but no model has nothing to pin it to. A tier effort
        // is passed through as stored — a corrupt one fails loudly at the
        // `chatoss` CLI rather than silently becoming the default.
        if (mapped?.model) {
            return { model: mapped.model, effort: (mapped.effort ?? '').trim() || fallbackEffort };
        }
    }
    return { model: ctx.model, effort: fallbackEffort };
}

/**
 * Which model this terminal agent runs on. Kept for the spawn paths that only
 * need the model — see resolveTerminalModelEffort for the paired decision.
 */
export function resolveTerminalModel(ctx: LaunchToolContext, spec: TerminalAgentSpec): string {
    return resolveTerminalModelEffort(ctx, spec).model;
}

// ── The per-agent spawn setup card ───────────────────────────────────────────
//
// 🔴 STRUCTURED CHOICES, NOT PARSED PROSE. This started as N serial "which CLI?"
// pickers, then became ONE ask whose answer was free text ("OpenCode for a,
// Claude Code for the rest") parsed by hand. Both failed the same way: the user
// could only choose a CLI, and the one control they had was a grammar they had
// to guess — "OpenCode for whatever is the simplest, Claude Code for the rest"
// names no agent this batch knows, so it parsed as an error and the batch
// cancelled after one re-ask.
//
// So the pause is a CARD, and it is deliberately the SAME SHAPE as Orchestrate's
// sub-agent picker (pane/TerminalSpawnCard.tsx): ONE AGENT PER CARD, shown in
// turn, each with its own coding CLI, model and reasoning effort pre-filled with
// what that agent would have used anyway.
//
// 🔴 ONE CARD PER AGENT, NOT ONE CARD WITH EVERY AGENT. The all-at-once version
// shipped and was rejected: eight stacked rows put the decision inside a scroll
// box, and the task each choice was FOR had to be squeezed into one truncated
// line to make room — so the card asked the user to choose a model without
// showing them what they were choosing it for. The task text IS the input to the
// decision; one agent per card is what leaves room to show all of it.
//
// 🔴 "Use these for the rest" is what keeps N cards from being N chores — the
// same escape hatch Orchestrate's card has, and the reason serial asking is
// tolerable for a batch of eight.
//
// 🔴 The card appears exactly where the old ask appeared: only when Settings →
// Launch → "Default coding CLI" is "Ask every time". A concrete default still
// launches with no pause at all. Making the card better must not make it more
// frequent.

/** One agent as its card presents it, pre-filled with the resolved defaults. */
export interface TerminalSpawnCardAgent {
    /** Index into the spawn call's `agents` array — the key the answer echoes
     *  back. Names are NOT keys: two specs in one batch may share a name. */
    index: number;
    name: string;
    /** 🔴 The agent's FULL task, never a truncated line. This is the whole
     *  reason one agent gets one card: the choice is about the task, so the
     *  task has to be readable while the choice is being made. */
    prompt: string;
    /** The CLI the orchestrator suggested, if it named one. Pre-selected. */
    suggestedCli: LaunchCliOption | null;
    /** The model this agent would run on with no user input. Pre-selected. */
    defaultModel: string;
    /** That model's resolved effort, when the tier supplied one. */
    defaultEffort: string | null;
    /** Which card this is, 1-based, and how many are coming ("2 of 5"). A
     *  serial pause has to say how long it goes on for. */
    position: number;
    total: number;
}

/** One agent's answer from its card. */
export interface TerminalSpawnChoice {
    index: number;
    cli: LaunchCliOption;
    /** The ChatOSS model to pin — null for a DIRECT flavor, which manages its
     *  own model (and account) inside the CLI. */
    model: string | null;
    /** null = no explicit effort; the launch server's model→effort map applies. */
    effort: string | null;
    /** "Use this CLI + model + effort for the rest of this conversation's
     *  terminal agents" — answers the remaining cards in this batch AND every
     *  later spawn in this chat, exactly like Orchestrate's `useDefault`. */
    useForRest?: boolean;
}

/** Everything decided for one spec before it starts. */
export interface TerminalSpawnSetup {
    cli: LaunchCliOption;
    /** null for a direct flavor — the CLI's own model picker decides. */
    model: string | null;
    effort: string | null;
    /** A note for the orchestrator when the setup silently changed something it
     *  asked for — e.g. a model pin dropped because the user's default is a
     *  direct CLI. Undefined on the card path (the user chose explicitly). */
    note?: string;
}

/** Per-spec: either a full setup or the reason this one cannot start. */
type SetupDecision = TerminalSpawnSetup | { error: string };

interface BatchSetup {
    perSpec: SetupDecision[];
}

/** A cancelled batch: `message` is reported for every spec. */
interface CancelledBatch {
    cancelled: true;
    message: string;
}

/**
 * Resolve the orchestrator's named CLI against the user's default flavor.
 *
 * 🔴 A bare name like "claude" means the CLI FAMILY, not the flavor: the
 * orchestrator cannot tell the wrapped id from the direct one (they share the
 * base name), so when the user's default is a flavor of the SAME CLI, the
 * default's flavor wins. This is the 2026-09-06 Opus-5 session: the
 * orchestrator pinned a model on a bare "claude", which silently dragged the
 * spawn onto the `chatoss launch` wrapper over the user's "Claude Code
 * (direct)" default, and every call 404'd locally. An explicit `-direct` name
 * is a deliberate flavor choice and always wins.
 */
const resolveCliFlavor = (
    suggested: LaunchCliOption | undefined,
    preference: LaunchCliOption,
): LaunchCliOption => {
    if (!suggested) return preference;
    const { base: suggestedBase, direct: suggestedDirect } = launchCliFlavor(suggested);
    if (suggestedDirect) return suggested;
    const { base: preferenceBase } = launchCliFlavor(preference);
    return preferenceBase === suggestedBase ? preference : suggested;
};

/**
 * Decide the CLI + model + effort for EVERY spec before any of them start.
 *
 * With a concrete Settings default there is NO pause at all. With "ask every
 * time" the user gets one card per agent, in order — until they tick "use for
 * the rest", which answers every remaining agent (and every later spawn in this
 * chat) from that one choice.
 *
 * 🔴 Every decision is made BEFORE the first spawn, never interleaved with them.
 * Answering card 1 must not start agent 1: a spawn is a git worktree checkout
 * plus a CLI boot, so interleaving would park the user in front of card 2 while
 * agent 1 booted, and it would make Cancel mean something different depending on
 * how far they had got. Cancel means nothing started, always.
 */
async function resolveBatchSetup(
    ctx: LaunchToolContext,
    specs: TerminalAgentSpec[],
): Promise<BatchSetup | CancelledBatch> {
    // Card 14: normalize the stored Settings choice through the alias map so a
    // preference saved under the legacy id ('claude-code') resolves onto the
    // canonical id ('claude') — the spawn argv and the availability probe only
    // ever see the binary name. An unreadable value falls back to 'ask' (the
    // picker), never a guessed launch.
    const rawPreference = ctx.defaultLaunchCli();
    const preference: LaunchCliOption | 'ask' =
        rawPreference === 'ask' ? 'ask' : (normalizeLaunchCli(rawPreference) ?? 'ask');
    // The user's default effort. A DIRECT flavor runs at this (or the card's
    // choice), never at a tier's effort: a tier's effort is paired with the
    // tier's MODEL, and a direct CLI never runs that model.
    const defaultEffort = normalizeLaunchEffort(ctx.launchDefaultEffort());
    const perSpec: SetupDecision[] = [];
    // Phase 1 — settle everything that needs no card, and collect the rest. The
    // count has to be known before the FIRST card so it can say "1 of 5".
    const asking: {
        index: number;
        spec: TerminalAgentSpec;
        suggested: LaunchCliOption | null;
        resolved: TerminalModelEffort;
    }[] = [];
    specs.forEach((spec, index) => {
        // A spec that cannot run at all (no name / no prompt) never reaches a
        // card: never spend one of the user's decisions on an agent that is
        // about to be rejected anyway.
        const problem = validateSpec(spec);
        if (problem) {
            perSpec[index] = { error: `Error: ${problem}.` };
            return;
        }
        const raw = (spec.cli ?? '').trim();
        const suggested = raw ? normalizeLaunchCli(raw) : undefined;
        if (raw && !suggested) {
            perSpec[index] = {
                error: `Error: "${raw}" is not a coding CLI Launch can start. Choose one of: ${LAUNCH_CLI_OPTIONS.map((cli) => cli.id).join(', ')}.`,
            };
            return;
        }
        const resolved = resolveTerminalModelEffort(ctx, spec);
        if (preference !== 'ask') {
            // 🔴 A DIRECT flavor owns its model: null, never a ChatOSS fallback —
            // the same rule the card answers below. This is the no-card path
            // (Settings → Launch has a concrete default CLI, or the orchestrator
            // named one), and it used to attach `resolved.model` — the Launch
            // chat's own model — to a direct spawn UNCHECKED. A direct terminal
            // then wore "· chat-model" in its header while running on the CLI's
            // own account/model picker, because buildLaunchCommand drops model
            // and effort for direct flavors (pinned in launchCommand.test.ts:
            // "direct carries NO launch subcommand, NO model, NO effort").
            // Pinning a model the CLI provably never receives is a silent
            // downgrade of the same kind the card path guards against.
            //
            // 🔴 The flavor itself comes from resolveCliFlavor: a bare "claude"
            // resolves onto the user's default flavor of Claude (direct wins),
            // so an orchestrator's model pin can never drag a spawn onto the
            // wrapper over a direct default. When that happens the pin is
            // dropped — a direct CLI cannot be pinned — and the orchestrator is
            // TOLD, via the setup note, instead of silently losing the model.
            const chosen = resolveCliFlavor(suggested, preference);
            const { direct } = launchCliFlavor(chosen);
            const pinned = (spec.model ?? '').trim();
            perSpec[index] = {
                cli: chosen,
                model: direct ? null : resolved.model,
                // A direct flavor carries the effort through its own CLI flag
                // where it has one (Claude Code, Codex) — see directEffortFlags.
                effort: !launchCliCarriesEffort(chosen) ? null : direct ? defaultEffort : resolved.effort,
                note:
                    direct && pinned
                        ? `dropped the model pin "${pinned}": the user's default is ${launchCliInfo(chosen)?.label ?? chosen}, which runs on its own account and models — a direct CLI cannot be pinned.`
                        : undefined,
            };
            return;
        }
        asking.push({ index, spec, suggested: suggested ?? null, resolved });
    });
    if (!asking.length) return { perSpec };

    // A choice the user has already made — by ticking "use for the rest" earlier
    // in THIS batch, or on an earlier spawn in this conversation. Either way it
    // answers the remaining cards without showing them.
    let standing: TerminalSpawnSetup | null = ctx.rememberedTerminalSetup();

    // Phase 2 — one card per agent, in order.
    for (const [position, entry] of asking.entries()) {
        if (standing) {
            perSpec[entry.index] = { ...standing };
            continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const answer = await ctx.askTerminalAgentSetup({
            index: entry.index,
            name: entry.spec.name,
            prompt: entry.spec.prompt,
            suggestedCli: entry.suggested,
            defaultModel: entry.resolved.model,
            defaultEffort: entry.resolved.effort,
            position: position + 1,
            total: asking.length,
        });
        ctx.setRunning();
        // null = Stop / closed the card. That is "stop the batch", not "skip
        // this one": a user who declines to configure agent 3 of 5 has not asked
        // for 1, 2, 4 and 5 to run without them.
        if (answer === null || answer === undefined) {
            return { cancelled: true, message: 'Error: cancelled — you closed the terminal-agent setup card.' };
        }
        // 🔴 Validate the card's answer instead of trusting it. The card cannot
        // produce a bad choice today, but the alternative to a check here is the
        // failure class this whole file is built against: a missing choice
        // silently becoming a default, i.e. an agent launched on a CLI nobody
        // picked.
        const cli = normalizeLaunchCli(answer.cli);
        if (!cli) {
            return {
                cancelled: true,
                message: `Error: cancelled — the setup card returned no usable coding CLI for "${entry.spec.name}".`,
            };
        }
        // A blank model means "the pre-filled one", which is the value the user
        // was shown and left alone — not a guess.
        // 🔴 A DIRECT flavor owns its model: null, never a ChatOSS fallback —
        // the whole point of direct is the CLI's own account and model picker,
        // so pinning the chatoss default there would be a silent downgrade.
        const { direct } = launchCliFlavor(cli);
        const model = direct ? null : (answer.model ?? '').trim() || entry.resolved.model;
        // A blank effort means the card showed no effort control (a model with
        // no known levels): the pre-filled effort when the model is still the
        // pre-filled one, otherwise the user's default — never NO effort, which
        // is what left agents off the Settings default before. A flavor that
        // cannot carry an effort at all (direct OpenCode) gets none.
        const pickedEffort = (answer.effort ?? '').trim();
        const effort = !launchCliCarriesEffort(cli)
            ? null
            : pickedEffort || (!direct && model === entry.resolved.model ? entry.resolved.effort : defaultEffort);
        const setup: TerminalSpawnSetup = { cli, model, effort };
        perSpec[entry.index] = setup;
        if (answer.useForRest) {
            standing = setup;
            ctx.rememberTerminalSetup(setup);
        }
    }
    return { perSpec };
}

// ── Spawn ────────────────────────────────────────────────────────────────────

function readSpec(entry: unknown): TerminalAgentSpec {
    const raw = (entry ?? {}) as Record<string, unknown>;
    return {
        name: String(raw.name ?? '').trim(),
        prompt: String(raw.prompt ?? '').trim(),
        cli: String(raw.cli ?? '').trim() || undefined,
        model: String(raw.model ?? '').trim() || undefined,
        // `worktree` defaults to TRUE and only an explicit `false` opts out —
        // never `Boolean(raw.worktree)`, which would turn an omitted field into
        // "share the main checkout" and let parallel agents clobber each other.
        worktree: raw.worktree === undefined ? undefined : raw.worktree !== false,
        cwd: String(raw.cwd ?? '').trim() || undefined,
        complexity: String(raw.complexity ?? '').trim() || undefined,
    };
}

function validateSpec(spec: TerminalAgentSpec): string | null {
    if (!spec.name) return 'every agent needs a short kebab-case `name`';
    if (!spec.prompt) return `"${spec.name}" has no \`prompt\` — an agent with no task does nothing`;
    return null;
}

async function spawnAll(ctx: LaunchToolContext, specs: TerminalAgentSpec[]): Promise<TerminalSpawnOutcome[]> {
    // 🔴 Say WHICH agent, and WHAT is happening to it. A batch is a git worktree
    // checkout plus a CLI boot per agent, run one at a time — minutes, during
    // which the spinner read a fixed "starting 5 agents" that never changed. That
    // is indistinguishable from a hang, and it is what a stalled batch looked
    // like: the user could not tell a slow checkout from a dead turn.
    const step = (index: number, name: string, phase: string): void =>
        ctx.progress(`agent ${index + 1}/${specs.length} · ${name} — ${phase}`);

    // 1) The CLI, model and effort for every agent, decided BEFORE any of them
    //    start: ONE card for the batch — never N serial pickers — and never a
    //    pause at all when the setting is a concrete default.
    ctx.progress(`choosing the CLI and model for ${specs.length} agent${specs.length === 1 ? '' : 's'}`);
    const decisions = await resolveBatchSetup(ctx, specs);
    if ('cancelled' in decisions) {
        // A cancelled ask means "stop", not "skip one": no agent starts, and
        // each one says why in the summary the model sees.
        return specs.map((spec) => ({
            ok: false,
            name: spec.name || '(unnamed)',
            message: decisions.message,
        }));
    }
    // An unreadable CLI name is a per-agent error, not a cancelled batch: the
    // other agents still start (the same rule as a bad name/prompt).
    const setupFor = (index: number): SetupDecision => {
        const decision = decisions.perSpec[index];
        if (decision === undefined) return { error: 'Error: no coding CLI was chosen for this agent.' };
        return decision;
    };

    const outcomes: TerminalSpawnOutcome[] = [];
    for (const [index, spec] of specs.entries()) {
        // 🔴 Stop between agents, and it RETURNS rather than continuing. Each
        // spawn is a worktree checkout plus a CLI boot, so a batch of five is
        // minutes long; without a check here Stop did nothing visible until the
        // whole batch finished. `continue` was still wrong: it kept walking the
        // remaining specs to push a message for each, and — worse — the batch
        // handler then treated a partly-successful batch as a normal result and
        // let the turn carry on making requests after the user had stopped it.
        if (ctx.aborted()) {
            outcomes.push({ ok: false, name: spec.name || '(unnamed)', message: 'Error: cancelled — you pressed Stop.' });
            for (const rest of specs.slice(index + 1)) {
                outcomes.push({ ok: false, name: rest.name || '(unnamed)', message: 'Error: not started — you pressed Stop.' });
            }
            return outcomes;
        }
        // The setup pass already rejected an unusable spec (no name / no
        // prompt) with the same message, so a bad spec surfaces there.
        const resolved = setupFor(index);
        if ('error' in resolved) {
            outcomes.push({ ok: false, name: spec.name || '(unnamed)', message: resolved.error });
            continue;
        }
        // 🔴 Say WHAT the agent is starting on — and for a direct flavor, that is
        // NOT a model (there is none; the CLI's own picker decides), so the
        // progress line must not print one either.
        step(
            index,
            spec.name,
            resolved.model
                ? `starting ${resolved.cli} on ${resolved.model} (worktree, then boot)`
                : `starting ${resolved.cli} (worktree, then boot)`,
        );
        // 🔴 Sequential, not Promise.all. Each spawn creates a git worktree, and
        // concurrent `git worktree add` calls on one repo race on the index lock —
        // the failures are intermittent and read as "the 2nd and 3rd agents died
        // for no reason", which is exactly the silent-parallel-spawn failure class
        // AGENTS.md records for the in-app orchestrator. The CLIs themselves run
        // in parallel; only their creation is serialized.
        // eslint-disable-next-line no-await-in-loop
        const outcome = await ctx.spawnTerminalAgent({
            name: spec.name,
            prompt: spec.prompt,
            cli: resolved.cli,
            // 🔴 The model + effort the SETUP decided, not a second
            // resolution here. The card's per-agent choice lives in that
            // decision; re-deriving it at spawn time would silently throw
            // the user's pick away and relaunch on the Settings default.
            model: resolved.model,
            effort: resolved.effort,
            worktree: spec.worktree !== false,
            cwd: spec.cwd,
        });
        // A setup note (e.g. a dropped model pin) rides along on the outcome so
        // the summary the orchestrator reads says what changed and why.
        outcomes.push(resolved.note ? { ...outcome, note: resolved.note } : outcome);
    }
    return outcomes;
}

function spawnSummary(outcomes: TerminalSpawnOutcome[], autoApproveAll: boolean): string {
    const ok = outcomes.filter((o) => o.ok);
    const failed = outcomes.filter((o) => !o.ok);
    const lines: string[] = [];
    if (ok.length) {
        lines.push(
            `Started ${ok.length} terminal agent${ok.length === 1 ? '' : 's'}:`,
            ...ok.map(
                (o) =>
                    `• ${o.name} [${o.id}] — ${o.cli}${o.model ? ` · ${o.model}` : ''}${
                        o.effort ? ` · effort ${o.effort}` : ''
                    }${o.branch ? ` · branch ${o.branch}` : ' · main checkout'}${
                        o.note ? `\n  ⚠ ${o.note}` : ''
                    }`,
            ),
        );
    }
    if (failed.length) {
        lines.push(
            `${ok.length ? 'Also, ' : ''}${failed.length} did not start:`,
            // 🔴 Include the id when there IS one. A spawn can fail with its
            // terminal still ALIVE (blocked on a folder-trust or permission
            // dialog, or a task that did not land), and the whole point of
            // keeping it alive is that the orchestrator answers it — which it
            // cannot do without the id.
            // A setup note (a dropped model pin) matters MOST when the spawn also
            // failed — it is part of why this agent is not what was asked for.
            ...failed.map((o) => `• ${o.name}${o.id ? ` [${o.id}]` : ''}: ${o.message}${o.note ? `\n  ⚠ ${o.note}` : ''}`),
        );
        // 🔴 A failed spawn is NOT permission to run a different CLI. When the user
        // answered the "which coding CLI?" card, that answer is a decision, not a
        // hint — and silently retrying with another CLI both ignores them and hides
        // the real fault (the first time this happened the CLI was installed and
        // merely missing from the app's PATH, so the substitution buried a bug).
        lines.push(
            '',
            '🔴 Do NOT retry these with a DIFFERENT coding CLI. If the user chose a CLI, that choice stands. Report the failure to them, say what the error was, and ask whether to fix the install or use another CLI — then do what they say.',
        );
    }
    if (ok.length) {
        lines.push(
            '',
            `Each agent sees ONLY the prompt you gave it, and each runs in AUTO MODE — ${
                autoApproveAll
                    ? 'the user turned on "Auto-approve everything terminal agents ask", so it approves its own file edits AND commands and should never stop for permission (if one ever does, approve it yourself and say so).'
                    : 'it approves its own FILE EDITS, so it never stalls on an edit prompt. It may still ask before running a COMMAND: when it does, put that request to the USER with ask_question (name the agent, quote the command) and relay their decision — approving commands on their behalf is what Settings → Launch → "Auto-approve everything terminal agents ask" is for, and it is theirs to turn on.'
            } They are running now; a live snapshot of every terminal is in your context each turn, so read that before reaching for a tool. Monitor with wait_for_terminal_agent (once per agent; a coding CLI does NOT exit when it finishes, it goes quiet at its prompt). 🔴 WHEN AN AGENT FINISHES THE ENGINE MERGES ITS BRANCH INTO YOURS AUTOMATICALLY — you do not call merge_terminal_agent, and you do NOT need to read its transcript to check the work. You get the merge outcome; act on it: nothing to do if it merged, resolve it if it conflicted. Once the batch is in, run the project's tests once against the merged result.`,
        );
    }
    return lines.join('\n') || 'No agents were started.';
}

/** `spawn_terminal_agents` — the BATCH spawn, and the primary path. */
export async function handleSpawnTerminalAgents(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const raw = ctx.args.agents;
    if (!Array.isArray(raw) || raw.length === 0) {
        ctx.toolResult(
            'Error: spawn_terminal_agents needs a non-empty "agents" array — one object per task, each with "name" and "prompt".',
        );
        return 'next';
    }
    if (raw.length > MAX_TERMINAL_AGENTS_PER_BATCH) {
        ctx.toolResult(
            `Error: ${raw.length} agents is too many for one batch (max ${MAX_TERMINAL_AGENTS_PER_BATCH}). Each one is a real CLI process holding its own git worktree. Start the most important ${MAX_TERMINAL_AGENTS_PER_BATCH}, then spawn the rest as those merge.`,
        );
        return 'next';
    }
    const specs = raw.map(readSpec);
    const outcomes = await ctx.withRunningTool('spawn_terminal_agents', `starting ${specs.length} agents`, () =>
        spawnAll(ctx, specs),
    );
    // 🔴 STOP ends the turn even when some agents already started. This used to
    // end the turn only if EVERY agent failed, so pressing Stop on a batch whose
    // first agent had spawned returned an ordinary tool result and the model
    // carried straight on — more requests, more tool calls — which is a large
    // part of why Stop read as "did nothing". Whether the user stopped a batch is
    // not a function of how far it got.
    //
    // A cancelled CLI PICKER is deliberately NOT the same thing: the user
    // declined one choice, not the whole turn, so the model still gets a request
    // and can tell them what did and did not start. That distinction is why this
    // tests the abort signal rather than the outcome messages.
    if (ctx.aborted()) {
        ctx.toolResult(spawnSummary(outcomes, ctx.launchAutoApproveAll()));
        return 'endTurn';
    }
    if (outcomes.every((outcome) => !outcome.ok) && outcomes.some((o) => o.message.includes('cancelled'))) {
        ctx.toolResult(spawnSummary(outcomes, ctx.launchAutoApproveAll()));
        return 'endTurn';
    }
    const started = outcomes.filter((o) => o.ok);
    if (started.length) {
        ctx.gear(
            'spawn_terminal_agents',
            `started ${started.length} terminal agent${started.length === 1 ? '' : 's'}: ${started.map((o) => o.name).join(', ')}`,
        );
    }
    ctx.toolResult(spawnSummary(outcomes, ctx.launchAutoApproveAll()));
    return 'next';
}

/** `spawn_terminal_agent` — one agent. Kept for a lone task and for follow-ups. */
export async function handleSpawnTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const spec = readSpec(ctx.args);
    const problem = validateSpec(spec);
    if (problem) {
        ctx.toolResult(`Error: ${problem}.`);
        return 'next';
    }
    const [outcome] = await ctx.withRunningTool('spawn_terminal_agent', `starting ${spec.name}`, () =>
        spawnAll(ctx, [spec]),
    );
    if (ctx.aborted() || (!outcome.ok && outcome.message.includes('cancelled'))) {
        ctx.toolResult(outcome.message);
        return 'endTurn';
    }
    if (outcome.ok) ctx.gear('spawn_terminal_agent', `started “${spec.name}” (${outcome.cli}${outcome.branch ? ` · ${outcome.branch}` : ''})`);
    // The SAME summary as the batch path, for a failure too: it is what carries
    // the "do NOT retry this with a different CLI" rule. A lone spawn that failed
    // used to hand back the bare error WITHOUT it — so the one-agent path was
    // exactly the case where the orchestrator felt free to substitute a CLI.
    ctx.toolResult(spawnSummary([outcome], ctx.launchAutoApproveAll()));
    return 'next';
}

// ── Drive ────────────────────────────────────────────────────────────────────

/** `send_to_terminal_agent` — type text and/or one keypress into a live agent. */
export async function handleSendToTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const text = typeof ctx.args.text === 'string' ? ctx.args.text : '';
    const key = String(ctx.args.key ?? '').trim();
    if (!text && !key) {
        ctx.toolResult('Error: pass `text` to type, `key` to press, or both (e.g. { text: "do X instead", key: "enter" }).');
        return 'next';
    }
    const agent = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    const result = await ctx.withRunningTool('send_to_terminal_agent', agent?.name ?? resolvedId.id, () =>
        ctx.sendToTerminalAgent(resolvedId.id, { text, key }),
    );
    if (!result.ok) {
        ctx.toolResult(`Error: ${result.error ?? 'could not send to that terminal agent.'}`);
        return 'next';
    }
    const what = [text ? `typed ${text.length} chars` : '', key ? `pressed ${key}` : ''].filter(Boolean).join(' + ');
    ctx.gear('send_to_terminal_agent', `${agent?.name ?? resolvedId.id} — ${what}`);
    // 🔴 Only an Enter submits. Text with NO key used to get "give it a moment,
    // then wait" — but send() only pastes it, so the text sat unsubmitted in the
    // input box, the agent went quiet, read as idle, and the wait reported it
    // COMPLETE with an auto-merge of nothing.
    ctx.toolResult(
        `Sent to ${agent ? shortLabel(agent) : resolvedId.id}: ${what}.${
            key === 'enter'
                ? ' Give it a moment, then wait_for_terminal_agent to see what it does.'
                : text && !key
                  ? ' 🔴 It was only TYPED — it is sitting in the input box, NOT submitted. Send { key: "enter" } to submit it.'
                  : ' Nothing was submitted (no Enter) — send { key: "enter" } when you want it to act.'
        }`,
    );
    return 'next';
}

/** `read_terminal_agent` — the agent's status header + its visible screen. */
export async function handleReadTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const maxChars = Number(ctx.args.max_chars);
    const output = await ctx.withRunningTool('read_terminal_agent', resolvedId.id, () =>
        ctx.readTerminalAgent(resolvedId.id, {
            maxChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : undefined,
            full: ctx.args.full === true,
        }),
    );
    ctx.gear('read_terminal_agent', ctx.listTerminalAgents().find((a) => a.id === resolvedId.id)?.name ?? resolvedId.id);
    ctx.toolResult(output);
    return 'next';
}

/** `wait_for_terminal_agent` — block until the agent's turn is over. */
export async function handleWaitForTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const timeout = Number(ctx.args.timeout_ms);
    const mode = ctx.args.wait_for === 'exit' ? 'exit' : 'idle';
    const agent = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    const result = await ctx.withRunningTool(
        'wait_for_terminal_agent',
        `waiting for ${agent?.name ?? resolvedId.id}`,
        () =>
            ctx.waitForTerminalAgent(resolvedId.id, {
                timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
                waitFor: mode,
            }),
    );
    const blocked = result.blockedSiblings ?? [];
    // 🔴 Stop DURING the wait. The runtime hands back the agent's CURRENT status
    // (unsettled, not timed out, no blocked sibling) when the turn's signal
    // aborts, and the verdict below then fell into its final branch — which
    // assumed the only unsettled way out was an exit — and told the model
    // "WORKING: actively producing output. The process has exited." Say what
    // happened and end the turn, as every other Stop path does.
    if (ctx.aborted()) {
        ctx.gear('wait_for_terminal_agent', `${agent?.name ?? resolvedId.id} — interrupted`);
        ctx.toolResult(
            `Interrupted — you pressed Stop while waiting for ${agent ? shortLabel(agent) : resolvedId.id} (its status was ${result.status}). No agent was changed.`,
        );
        return 'endTurn';
    }
    ctx.gear(
        'wait_for_terminal_agent',
        `${agent?.name ?? resolvedId.id} — ${result.timedOut ? 'still working' : result.status}${
            blocked.length ? ` · ${blocked.length} other blocked` : ''
        }`,
    );
    // Hand back a SLICE of the screen with the verdict, sized to the decision the
    // orchestrator actually has to make next.
    //
    // 🔴 This used to attach 4,000 characters on every single return, and that was
    // the mode's biggest self-inflicted token cost: the owner's 2026-09-03 session
    // called wait_for_terminal_agent 21 times, so the orchestrator re-read tens of
    // thousands of characters of other agents' transcripts — work it had delegated
    // precisely so it would not have to read it — and paid for the whole growing
    // conversation again on every one of its 112 tool calls. The budget is now per
    // status: a BLOCKED or BROKEN agent needs its screen (you cannot answer or
    // diagnose blind), while a FINISHED one does not — the engine already merged
    // it and the outcome is one line on its card. read_terminal_agent is still
    // there for "the user asked me to check on it".
    const screenBudget =
        result.status === 'needs-input' || result.status === 'error-loop' || result.status === 'degenerate'
            ? 1_200
            : 500;
    const screen = await ctx.readTerminalAgent(resolvedId.id, { maxChars: screenBudget });
    // 🔴 A blocked sibling is reported FIRST and unmissably. It is the only thing
    // here that is stuck on the orchestrator specifically, and the whole reason the
    // wait ended early — burying it under the waited-for agent's screen is how two
    // terminals sat on permission prompts for minutes in a real session.
    const blockedNote = blocked.length
        ? `\n\n🔴 ${blocked.length} OTHER agent${blocked.length === 1 ? ' is' : 's are'} BLOCKED waiting for an answer, which is why this wait returned early. Deal with ${
              blocked.length === 1 ? 'it' : 'them'
          } NOW — nothing happens on ${blocked.length === 1 ? 'that agent' : 'those agents'} until you do:\n${blocked
              .map(
                  (other) =>
                      `• ${other.name} [${other.id}] — ${other.question ?? 'see its terminal'}${
                          other.questionOptions?.length
                              ? `\n  Options: ${other.questionOptions
                                    .map((option, index) => `${index + 1}) ${option}`)
                                    .join('  ')} → answer_terminal_prompt({ id: "${other.id}", option: N })`
                              : `\n  → send_to_terminal_agent({ id: "${other.id}", text: "<answer>", key: "enter" })`
                      }`,
              )
              .join('\n')}\nIf a question is one only the USER can decide, ask them with ask_question and relay the answer.`
        : '';
    if (result.timedOut) {
        ctx.toolResult(
            `Still working after the timeout — ${agent?.name ?? resolvedId.id} has not finished its turn. This is NOT a failure; substantial tasks take a while. Wait again with a longer timeout, or leave it and check the other agents.${blockedNote}\n\n${screen}`,
        );
        return 'next';
    }
    if (blocked.length && !isTerminalAgentSettledStatus(result.status)) {
        // The waited-for agent is still going; the ONLY reason we are back is the
        // blocked sibling. Say exactly that, and do not dress it up as a result.
        ctx.toolResult(
            `${agent?.name ?? resolvedId.id} is still ${result.status} — this wait returned early, not because it finished.${blockedNote}\n\nWhen you have answered the blocked agent(s), call wait_for_terminal_agent again.`,
        );
        return 'next';
    }
    const advice =
        result.status === 'idle'
            ? 'Its turn is COMPLETE and the ENGINE HAS ALREADY MERGED its branch into yours — you do not call merge_terminal_agent. Read the merge outcome on its card (below): "Auto-merged" means done, "CONFLICTED" is yours to resolve. Do NOT read its transcript to double-check work the engine already merged; run the project\'s tests once the batch is in if you want proof.'
            : result.status === 'needs-input'
              ? 'It is BLOCKED waiting for an answer. Answer a numbered picker with answer_terminal_prompt, or a free-text question with send_to_terminal_agent ({ text, key: "enter" }). If the question needs the USER, ask them with ask_question and relay their answer.'
              : result.status === 'error-loop'
                ? 'It is stuck repeating the same failure and will NOT recover on its own. Correct it with send_to_terminal_agent; close it only if it is genuinely unusable.'
                : result.status === 'degenerate'
                  ? 'Its output collapsed into a loop and it was interrupted. It is not making progress — close it and start a fresh agent on the same task.'
                  : result.status === 'exited'
                    ? 'The process has exited. Its worktree branch still holds whatever it committed.'
                    // Defensive: an unsettled status can only reach here if the
                    // runtime returned early for a reason not handled above. Never
                    // dress that up as an exit.
                    : 'It has not settled yet — this wait returned without a verdict. Call wait_for_terminal_agent again.';
    // Re-read the agent AFTER the wait: the engine writes the merge outcome onto
    // the card as the agent settles, and that one line is the whole result the
    // orchestrator needs. Handing it over here is what makes "do not go reading
    // the transcript" a realistic instruction rather than a wish.
    const settled = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    const outcome = settled?.note ? `\n\nMERGE OUTCOME: ${settled.note}` : '';
    ctx.toolResult(
        `${agent?.name ?? resolvedId.id} — ${result.status.toUpperCase()}: ${TERMINAL_STATUS_BLURB[result.status]}. ${advice}${outcome}${blockedNote}\n\n${screen}`,
    );
    return 'next';
}

/** `list_terminal_agents` — take stock. */
export function handleListTerminalAgents(ctx: LaunchToolContext): ToolOutcome {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const agents = ctx.listTerminalAgents();
    ctx.gear('list_terminal_agents', `${agents.length} agent${agents.length === 1 ? '' : 's'}`);
    if (!agents.length) {
        ctx.toolResult('No terminal agents in this session yet. Start them with spawn_terminal_agents.');
        return 'next';
    }
    const rows = agents.map((a) => {
        const bits = [
            `• ${a.name} [${a.id}]`,
            `${a.cli}${a.model ? ` · ${a.model}` : ''}`,
            `${a.status.toUpperCase()} — ${TERMINAL_STATUS_BLURB[a.status]}`,
            a.branch ? `branch ${a.branch}${a.merged ? ' (merged)' : ''}` : 'main checkout',
            `dir ${a.cwd}`,
        ];
        const question = a.question ? `\n    ❓ ${a.question}` : '';
        return `${bits.join(' | ')}${question}`;
    });
    ctx.toolResult(`${agents.length} terminal agent${agents.length === 1 ? '' : 's'}:\n${rows.join('\n')}`);
    return 'next';
}

/** `diagnose_terminal` — card 5: session stats + kill attribution + recent
 *  captured webview errors, so a frozen-looking terminal is diagnosed from
 *  evidence instead of guessed at from its screen. */
export async function handleDiagnoseTerminal(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const agent = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    const report = await ctx.withRunningTool('diagnose_terminal', agent?.name ?? resolvedId.id, () =>
        ctx.diagnoseTerminal(resolvedId.id),
    );
    ctx.gear('diagnose_terminal', agent?.name ?? resolvedId.id);
    ctx.toolResult(report);
    return 'next';
}

/** `answer_terminal_prompt` — pick option N on a live multiple-choice prompt. */
export async function handleAnswerTerminalPrompt(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const option = Number(ctx.args.option);
    if (!Number.isFinite(option) || option < 1) {
        ctx.toolResult('Error: `option` must be the 1-based number of the choice to select.');
        return 'next';
    }
    // The tool is 1-based (that is how the options are numbered on screen and in
    // the snapshot); the runtime is 0-based.
    const result = await ctx.withRunningTool('answer_terminal_prompt', `option ${option}`, () =>
        ctx.answerTerminalPrompt(resolvedId.id, option - 1),
    );
    if (!result.ok) {
        ctx.toolResult(`Error: ${result.error ?? 'could not answer that prompt.'}`);
        return 'next';
    }
    ctx.gear('answer_terminal_prompt', `chose “${result.label}”`);
    ctx.toolResult(`Chose “${result.label}”. The agent should carry on — wait_for_terminal_agent to see what it does next.`);
    return 'next';
}

// ── Close + merge ────────────────────────────────────────────────────────────

/** `close_terminal_agent` — kill it, keeping its work on its branch. */
export async function handleCloseTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const agent = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    const reason = String(ctx.args.reason ?? '').trim();
    const result = await ctx.withRunningTool('close_terminal_agent', agent?.name ?? resolvedId.id, () =>
        ctx.closeTerminalAgent(resolvedId.id, reason),
    );
    if (!result.ok) {
        ctx.toolResult(`Error: ${result.error ?? 'could not close that terminal agent.'}`);
        return 'next';
    }
    ctx.gear('close_terminal_agent', `closed ${agent?.name ?? resolvedId.id}${reason ? ` — ${reason}` : ''}`);
    ctx.toolResult(
        `Closed ${agent ? shortLabel(agent) : resolvedId.id}. Any uncommitted work was committed to ${
            agent?.branch ? `its branch ${agent.branch}` : 'its working directory'
        } first, so nothing was lost — inspect or merge it when you are ready.`,
    );
    return 'next';
}

/** `merge_terminal_agent` — bring a finished agent's branch home. */
export async function handleMergeTerminalAgent(ctx: LaunchToolContext): Promise<ToolOutcome> {
    const guard = launchOnly(ctx);
    if (guard) return guard;
    const resolvedId = resolveId(ctx, ctx.args.id);
    if ('error' in resolvedId) {
        ctx.toolResult(resolvedId.error);
        return 'next';
    }
    const agent = ctx.listTerminalAgents().find((a) => a.id === resolvedId.id);
    // Merging an agent that is still WORKING would capture a half-finished tree —
    // and worse, read as success. Refuse with the wait it should have done.
    if (agent && (agent.status === 'working' || agent.status === 'starting')) {
        ctx.toolResult(
            `Error: ${shortLabel(agent)} is still ${agent.status} — merging now would capture half-finished work. Call wait_for_terminal_agent first, review what it did, then merge.`,
        );
        return 'next';
    }
    const result = await ctx.withRunningTool('merge_terminal_agent', agent?.name ?? resolvedId.id, () =>
        ctx.mergeTerminalAgent(resolvedId.id, { keepWorktree: ctx.args.keep_worktree === true }),
    );
    if (!result.ok) {
        if (result.conflicts?.length) {
            ctx.gear('merge_terminal_agent', `${agent?.name ?? resolvedId.id} — conflicts`);
            ctx.toolResult(
                `Merge conflicted on ${result.conflicts.length} file${result.conflicts.length === 1 ? '' : 's'}:\n${result.conflicts
                    .map((path) => `• ${path}`)
                    .join(
                        '\n',
                    )}\n\nThe worktree was left in place so the conflict can be resolved against real files. Either resolve it yourself with run_command, or send the agent back in with send_to_terminal_agent to rebase onto the parent branch.`,
            );
            return 'next';
        }
        ctx.toolResult(`Error: ${result.error ?? 'the merge failed.'}`);
        return 'next';
    }
    ctx.gear('merge_terminal_agent', `merged ${agent?.name ?? resolvedId.id}${agent?.branch ? ` (${agent.branch})` : ''}`);
    ctx.toolResult(
        `Merged ${agent ? shortLabel(agent) : resolvedId.id}${agent?.branch ? ` (${agent.branch} → ${agent.baseBranch ?? 'the parent branch'})` : ''}.${
            result.committed ? ' Its uncommitted work was committed first.' : ''
        } ${
            ctx.args.keep_worktree === true
                ? 'Its worktree and branch were kept.'
                : 'Its worktree and branch have been cleaned up.'
        } Commit the merged result before you merge the next agent — a dirty parent branch blocks the next merge.`,
    );
    return 'next';
}

export { launchCliInfo };
