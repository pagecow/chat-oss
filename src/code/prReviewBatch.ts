import type { CodeConversation } from './types';
import type { ChatMessage } from '../components/ChatPanel';
import type { ThinkLevel } from '../lib/ollama';
import { parsePrRef, prLabel } from '../lib/prReviewRef';
import { OFFER_FOLLOW_UP_REVIEW_NAME } from '../lib/prReviewTools';
import { isInterruptedText } from './turn/reloadRecovery';
import { formatPrReviewPriorFindings, type PrReviewFindingSnapshot, type PrReviewSynthesis } from '../lib/prReviewFindings';

export const MAX_PR_REVIEW_MODELS = 3;
export const MAX_PR_REVIEW_REPORT_CHARS = 20_000;
/** An EARLIER round's report in the parent's context: enough to compare against. The
 *  latest round always gets the full MAX_PR_REVIEW_REPORT_CHARS. */
export const MAX_PR_REVIEW_EARLIER_REPORT_CHARS = 6_000;
/** How many rounds before the latest still bring their reports into the parent's context. */
export const MAX_PR_REVIEW_EARLIER_ROUNDS = 2;
/** The longest follow-up brief a round accepts: it is part of every lane's first message. */
export const MAX_PR_REVIEW_FOCUS_CHARS = 4_000;

const THINK_LEVELS: readonly ThinkLevel[] = ['low', 'medium', 'high', 'max'];
export const isThinkLevel = (value: unknown): value is ThinkLevel =>
    typeof value === 'string' && (THINK_LEVELS as readonly string[]).includes(value);

/** One reviewer as the setup form or a follow-up box chooses it. No `thinkLevel` = the
 *  model has no effort control, or the app's default effort applies (every review
 *  started before v1.36.0 ran that way). */
export interface PrReviewReviewer {
    model: string;
    thinkLevel?: ThinkLevel;
}

export interface PrReviewAgent extends PrReviewReviewer {
    conversationId: string;
}

/** One ROUND of a parallel review, owned by the visible parent conversation. Each agent
 *  points at a real, independently persisted PR Review conversation; the child points
 *  back through CodeConversation.prReviewParentId. The first round is the parent's
 *  `prReviewBatch`; later rounds are `prReviewFollowUps`, oldest first. */
export interface PrReviewBatch {
    url: string;
    label: string;
    agents: PrReviewAgent[];
    startedAt: number;
    /** Follow-up rounds: what the reviewers were asked to concentrate on (part of every
     *  lane's first message, so "Run again" briefs a lane exactly like the original). */
    focus?: string;
    /** Follow-up rounds: the parent message whose box started this round. The round's
     *  columns render under that message, in the conversation's own order. */
    offerMessageId?: string;
    /** FIRST round only: the last visible parent-chat message when the round was started,
     *  for a review started MID-conversation (typed in Auto, then switched to PR Review).
     *  The columns render right after that message — where the setup form stood — instead
     *  of teleporting to the top of the transcript. Absent on an empty chat (columns at
     *  the top, as before) and on rounds created before this field existed. */
    anchorMessageId?: string;
    /** The model the automatic final reviewer runs on. Absent on legacy rounds, which
     *  keep the old behavior of using the parent conversation's model. */
    synthesisModel?: string;
    /** The reasoning effort the automatic final reviewer runs at. Absent = the default
     *  effort (Settings → Default effort level), then the model's own — the same rule as
     *  a reviewer with no chosen effort. */
    synthesisThinkLevel?: ThinkLevel;
    /** New rounds only: the automatic parent pass that deduplicates and independently
     *  verifies the lanes' candidate findings. Absent on legacy rounds, which never
     *  start a surprise model call when opened after an update. */
    synthesis?: PrReviewSynthesis;
    /** The canonical baseline carried into a follow-up round and every one of its lanes. */
    priorFindings?: PrReviewFindingSnapshot;
}

/** A follow-up review box, stored on the parent message whose agent offered it
 *  (offer_follow_up_review). Unlike the pending* approval cards it blocks no turn, so it
 *  is NOT run state (storage.ts's stripRunState leaves it alone): it survives leaving the
 *  chat and a relaunch, and stays usable until a round starts from it or a newer box. */
export interface PrReviewOffer {
    url: string;
    label: string;
    /** Preselected: the latest round's reviewers, with their models and effort levels. */
    reviewers: PrReviewReviewer[];
    /** The agent's suggested brief for the reviewers. The user can edit it in the box. */
    focus?: string;
    createdAt: number;
}

/** Settings → PR Review: one default reviewer slot. The array's length is how many
 *  reviewers a new review starts with (1–3). `model` '' = not chosen: reviewer 1 then
 *  takes the chat's model, the others start empty for the user to pick. `thinkLevel`
 *  null = the effort default (Settings → Agents), then the model's own. */
export interface PrReviewDefaultReviewer {
    model: string;
    thinkLevel: ThinkLevel | null;
}

/** A stored (or hand-edited) defaults value, made safe: an array of 1–3 slots, or null
 *  for "not set" (the setup then offers the last lineup that ran). */
export const normalizePrReviewDefaults = (raw: unknown): PrReviewDefaultReviewer[] | null => {
    if (!Array.isArray(raw)) return null;
    const slots = raw.slice(0, MAX_PR_REVIEW_MODELS).map((entry): PrReviewDefaultReviewer => {
        const record = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
        return {
            model: typeof record.model === 'string' ? record.model.trim() : '',
            thinkLevel: isThinkLevel(record.thinkLevel) ? record.thinkLevel : null,
        };
    });
    return slots.length > 0 ? slots : null;
};

/** Settings → PR Review: the final reviewer's default (the model that runs the automatic
 *  final review, and its reasoning effort). null = not set: a new setup then offers the
 *  last final-review choice that ran. `model` '' = the chat's model. `thinkLevel` null =
 *  the effort default (Settings → Agents), then the model's own. */
export interface PrReviewSynthesisDefaults {
    model: string;
    thinkLevel: ThinkLevel | null;
}

/** A stored (or hand-edited) final-review defaults value, made safe. An all-blank object
 *  IS "not set" (null), so the setup keeps following the last choice. */
export const normalizePrReviewSynthesisDefaults = (raw: unknown): PrReviewSynthesisDefaults | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const model = typeof record.model === 'string' ? record.model.trim() : '';
    const thinkLevel = isThinkLevel(record.thinkLevel) ? record.thinkLevel : null;
    return model === '' && thinkLevel === null ? null : { model, thinkLevel };
};

/** The lineup a new review's setup starts with, from the Settings defaults. A model that
 *  is no longer available is not offered: reviewer 1 falls back to the chat's model, any
 *  other reviewer starts empty — the configured COUNT always holds. */
export const reviewersFromDefaults = (
    defaults: readonly PrReviewDefaultReviewer[],
    chatModel: string,
    usable: (model: string) => boolean,
): PrReviewReviewer[] =>
    defaults.slice(0, MAX_PR_REVIEW_MODELS).map((slot, index) => {
        const model = slot.model && usable(slot.model) ? slot.model : index === 0 ? chatModel : '';
        return slot.thinkLevel ? { model, thinkLevel: slot.thinkLevel } : { model };
    });

/** The final review's starting choice for a new setup: Settings → PR Review's final-review
 *  defaults when set (a usable model, else the chat's model; a real effort), otherwise the
 *  last choice the setup ran, otherwise the chat's model. Absent effort = the default effort
 *  (Settings → Agents), then the model's own — the same rule the reviewer cards use. */
export const prReviewSynthesisFromDefaults = (
    defaults: PrReviewSynthesisDefaults | null | undefined,
    remembered: PrReviewReviewer | undefined,
    chatModel: string,
    usable: (model: string) => boolean,
): PrReviewReviewer => {
    const pick = (candidate: string, fallback: string): string => (candidate && usable(candidate) ? candidate : fallback);
    if (defaults) {
        const model = pick(defaults.model, chatModel);
        return defaults.thinkLevel ? { model, thinkLevel: defaults.thinkLevel } : { model };
    }
    const model = pick(remembered?.model ?? '', chatModel);
    return remembered?.thinkLevel && isThinkLevel(remembered.thinkLevel)
        ? { model, thinkLevel: remembered.thinkLevel }
        : { model };
};

/** The lineup of the last review that started — what a new setup offers when Settings
 *  sets no defaults. `{ model, thinkLevel }` rows since v1.36.0; plain model names (older
 *  builds) still read. */
export const PR_REVIEW_LAST_LINEUP_KEY = 'chatoss.prReview.models.v1';
/** The last model chosen for the unified/final reviewer in the setup form. */
export const PR_REVIEW_LAST_UNIFIED_MODEL_KEY = 'chatoss.prReview.unifiedModel.v1';
/** The last reasoning effort CHOSEN for the unified/final reviewer in the setup form.
 *  Absent = the user left it at default, so the next setup follows Settings again
 *  (the same "only chosen efforts are remembered" rule as the reviewer lineup). */
export const PR_REVIEW_LAST_UNIFIED_EFFORT_KEY = 'chatoss.prReview.unifiedEffort.v1';

export const readLastPrReviewUnifiedModel = (): string => {
    try {
        const raw = localStorage.getItem(PR_REVIEW_LAST_UNIFIED_MODEL_KEY);
        return typeof raw === 'string' ? raw.trim() : '';
    } catch {
        return '';
    }
};

export const rememberPrReviewUnifiedModel = (model: string): void => {
    try {
        const trimmed = model.trim();
        if (trimmed) localStorage.setItem(PR_REVIEW_LAST_UNIFIED_MODEL_KEY, trimmed);
    } catch {
        // Storage full / unavailable — the choice simply isn't remembered.
    }
};

export const readLastPrReviewUnifiedEffort = (): ThinkLevel | undefined => {
    try {
        const raw = localStorage.getItem(PR_REVIEW_LAST_UNIFIED_EFFORT_KEY);
        return isThinkLevel(raw) ? raw : undefined;
    } catch {
        return undefined;
    }
};

export const rememberPrReviewUnifiedEffort = (thinkLevel: ThinkLevel | undefined): void => {
    try {
        if (thinkLevel) localStorage.setItem(PR_REVIEW_LAST_UNIFIED_EFFORT_KEY, thinkLevel);
        else localStorage.removeItem(PR_REVIEW_LAST_UNIFIED_EFFORT_KEY);
    } catch {
        // Storage full / unavailable — the choice simply isn't remembered.
    }
};

export const readLastPrReviewLineup = (): PrReviewReviewer[] => {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(PR_REVIEW_LAST_LINEUP_KEY) ?? 'null');
        if (!Array.isArray(parsed)) return [];
        const seen = new Set<string>();
        const reviewers: PrReviewReviewer[] = [];
        for (const entry of parsed) {
            const record = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
            const model = typeof entry === 'string' ? entry : typeof record?.model === 'string' ? record.model : '';
            if (!model.trim() || seen.has(model)) continue;
            seen.add(model);
            reviewers.push(isThinkLevel(record?.thinkLevel) ? { model, thinkLevel: record.thinkLevel } : { model });
        }
        return reviewers.slice(0, MAX_PR_REVIEW_MODELS);
    } catch {
        return [];
    }
};

type RoundsOwner = Pick<CodeConversation, 'prReviewBatch' | 'prReviewFollowUps'>;

/** Every round of a parallel review, first to latest; [] for a chat that owns none. */
export const prReviewRounds = (conversation: RoundsOwner | null | undefined): PrReviewBatch[] =>
    conversation?.prReviewBatch ? [conversation.prReviewBatch, ...(conversation.prReviewFollowUps ?? [])] : [];

export const latestPrReviewRound = (conversation: RoundsOwner | null | undefined): PrReviewBatch | undefined => {
    const rounds = prReviewRounds(conversation);
    return rounds[rounds.length - 1];
};

/** Every lane of every round: what deleting the parent must take with it (golden rule #12). */
export const prReviewLaneIds = (conversation: RoundsOwner | null | undefined): string[] =>
    prReviewRounds(conversation).flatMap((round) => round.agents.map((agent) => agent.conversationId));

/** The round a lane belongs to, if any. */
export const prReviewRoundOf = (
    conversation: RoundsOwner | null | undefined,
    laneId: string,
): PrReviewBatch | undefined =>
    prReviewRounds(conversation).find((round) => round.agents.some((agent) => agent.conversationId === laneId));

/** Why the follow-up box cannot start right now — null when it can.
 *
 *  🔴 ORDER IS LOAD-BEARING: the automatic final review runs as a turn ON the parent
 *  conversation, so the parent's own run status is 'running' for the final review's WHOLE
 *  duration. Checking the parent first made an open follow-up box say "Waiting for the
 *  reply to finish…" for minutes after the user's chat reply had already ended, and made
 *  the final-review branch unreachable while it ran. Check the round's synthesis state
 *  first; the parent's own run only when no final review is running. An 'awaiting' parent
 *  is paused on the user (a question / approval card) — not a reply in progress. */
export const prReviewFollowUpBlocked = (
    conversation: (RoundsOwner & Pick<CodeConversation, 'id'>) | null | undefined,
    statuses: Record<string, 'running' | 'awaiting' | undefined>,
): string | null => {
    const synthesis = latestPrReviewRound(conversation)?.synthesis?.status;
    if (synthesis === 'running') return 'Wait for the final review to finish, or retry it if it was interrupted.';
    if (prReviewLaneIds(conversation).some((id) => Boolean(statuses[id]))) {
        return 'A reviewer is still working or waiting for you. Start this once it’s done, or stop it.';
    }
    const parentStatus = conversation ? statuses[conversation.id] : undefined;
    if (parentStatus === 'awaiting') return 'The agent is waiting for your answer — answer it, then start this.';
    if (parentStatus) return 'Waiting for the reply to finish…';
    if (synthesis === 'pending') return 'Wait for the final review to finish, or retry it if it was interrupted.';
    return null;
};

/** The chat the follow-up tool belongs to: the parent of a parallel review, never a lane. */
export const ownsPrReview = (
    conversation: (RoundsOwner & Pick<CodeConversation, 'prReviewParentId'>) | null | undefined,
): boolean => Boolean(conversation?.prReviewBatch) && !conversation?.prReviewParentId;

/** Patch the synthesis state of ONE round without confusing a follow-up with round one. */
export const withPrReviewRoundSynthesis = (
    conversation: CodeConversation,
    roundStartedAt: number,
    synthesis: PrReviewSynthesis,
): CodeConversation => ({
    ...conversation,
    ...(conversation.prReviewBatch?.startedAt === roundStartedAt
        ? { prReviewBatch: { ...conversation.prReviewBatch, synthesis } }
        : {}),
    prReviewFollowUps: conversation.prReviewFollowUps?.map((round) =>
        round.startedAt === roundStartedAt ? { ...round, synthesis } : round,
    ),
});

export type PrReviewSynthesisReadiness = 'wait' | 'ready' | 'empty';

/** Whether EVERY lane finished with a report the parent can verify. A stopped,
 *  interrupted, missing or still-loading lane keeps synthesis waiting: the user may
 *  continue/restart it, and only a complete set of reviewers may feed the final pass. */
export const prReviewSynthesisReadiness = (
    round: PrReviewBatch,
    conversations: readonly CodeConversation[],
    statuses: Record<string, 'running' | 'awaiting' | null | undefined>,
): PrReviewSynthesisReadiness => {
    const lanes = round.agents.map((agent) => ({
        agent,
        conversation: conversations.find((conversation) => conversation.id === agent.conversationId),
        status: prReviewAgentStatus(
            conversations.find((conversation) => conversation.id === agent.conversationId),
            statuses[agent.conversationId] ?? undefined,
        ),
    }));
    if (lanes.some((lane) => lane.status !== 'finished')) return 'wait';
    const hasReport = lanes.every((lane) =>
        lane.conversation?.messages.some((message) => message.role === 'assistant' && (message.content.trim().length > 0 || message.pendingPrReview)),
    );
    return hasReport ? 'ready' : 'empty';
};
/** What starting a review writes onto the visible parent chat: its PR title, PR Review
 *  mode and the first round. 🔴 The parent's own `model` is deliberately NOT touched — the
 *  composer/input model is the user's own choice and is disconnected from the reviewers'
 *  models (each lane runs on its own model). Stamping the parent with reviewer 1's model
 *  silently switched the user's input model the moment a review started; a parent with no
 *  saved model keeps falling back to the app-wide input model (`chat.modelName`). */
export const withStartedPrReviewBatch = (conversation: CodeConversation, batch: PrReviewBatch): CodeConversation => ({
    ...conversation,
    title: `Review ${batch.label}`,
    mode: 'pr-review',
    prReviewBatch: batch,
});

/** A follow-up brief as a round stores it: trimmed, bounded, absent when blank. */
export const normalizePrReviewFocus = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return trimmed.length > MAX_PR_REVIEW_FOCUS_CHARS ? trimmed.slice(0, MAX_PR_REVIEW_FOCUS_CHARS).trimEnd() : trimmed;
};

export type PrReviewSetupResult =
    | { ok: true; url: string; label: string; models: string[]; reviewers: PrReviewReviewer[] }
    | { ok: false; error: string };

/** Validate the dedicated setup form (or a follow-up box) before any conversation or
 *  model run is created. A round is one PR, one to three distinct models, and no blank
 *  row. A reviewer's effort is kept only when it is a real level. */
export const validatePrReviewSetup = (
    rawUrl: string,
    rawReviewers: readonly (string | PrReviewReviewer)[],
): PrReviewSetupResult => {
    const parsed = parsePrRef(rawUrl);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const reviewers: PrReviewReviewer[] = rawReviewers.map((entry) => {
        const reviewer: Partial<PrReviewReviewer> = typeof entry === 'string' ? { model: entry } : (entry ?? {});
        const model = typeof reviewer.model === 'string' ? reviewer.model.trim() : '';
        return isThinkLevel(reviewer.thinkLevel) ? { model, thinkLevel: reviewer.thinkLevel } : { model };
    });
    const models = reviewers.map((reviewer) => reviewer.model);
    if (models.length < 1 || models.length > MAX_PR_REVIEW_MODELS) {
        return { ok: false, error: `Choose between 1 and ${MAX_PR_REVIEW_MODELS} review models.` };
    }
    if (models.some((model) => !model)) return { ok: false, error: 'Choose a model for every reviewer.' };
    if (new Set(models).size !== models.length) {
        return { ok: false, error: 'Choose a different model for each reviewer.' };
    }
    const url = rawUrl.trim();
    return { ok: true, url, label: prLabel(parsed.ref), models, reviewers };
};

/** The first message of every review lane — one source for a round's start and a lane's
 *  "Run again", so a restarted lane is briefed exactly like the original. A follow-up
 *  round's brief is appended in the user's (or the offering agent's) words. */
export const prReviewLaneInstructions = (url: string, focus?: string, priorFindings?: PrReviewFindingSnapshot): string => {
    const base =
        `Review this GitHub pull request: ${url}\n\n` +
        'Open it with pr_open, complete the review workflow, and brief me with your findings. ' +
        'This is one independent lane of a parallel review. Do not post anything unless I explicitly ask and approve the exact review. ' +
        'Do not stage a review or offer another round in this lane; the visible parent handles the final review and follow-ups.';
    const previous = priorFindings
        ? `\n\n${formatPrReviewPriorFindings(priorFindings)}\n\nIn your report, give every earlier finding's status and evidence before listing any new findings.`
        : '';
    const brief = normalizePrReviewFocus(focus);
    return brief
        ? `${base}${previous}\n\nThis is a follow-up review of the same pull request. What to concentrate on this time:\n${brief}`
        : `${base}${previous}`;
};

/** A lane's state as its column shows it.
 *  - `queued`   the lane exists but its first turn has not written anything yet;
 *  - `loading`  its saved transcript is still being read from disk (an unopened stub);
 *  - `missing`  the batch points at a conversation that no longer exists — it was deleted.
 *               🔴 Never shown as "Starting…": that is how a deleted lane looked like a
 *               lane about to run, forever (v1.34.1). */
export type PrReviewAgentStatus =
    | 'queued'
    | 'loading'
    | 'running'
    | 'awaiting'
    | 'finished'
    /** No run, and its last turn never ended — a reload/quit cut it off mid-review. */
    | 'interrupted'
    /** No run, and its last turn was stopped (the user pressed Stop). */
    | 'stopped'
    | 'missing';

export const prReviewAgentStatus = (
    conversation: CodeConversation | undefined,
    runStatus: 'running' | 'awaiting' | undefined,
): PrReviewAgentStatus => {
    if (runStatus) return runStatus;
    if (!conversation) return 'missing';
    // A stub (not opened since launch) is a lane whose transcript is on its way — never a
    // lane that "never started" unless its row says, in so many words, that it holds 0
    // messages. 🔴 An UNKNOWN count is loading: "queued" offers Start, and Start replaces
    // (deletes) the lane.
    if (conversation.messagesLoaded === false) return conversation.messageCount === 0 ? 'queued' : 'loading';
    if (conversation.messages.length === 0) return 'queued';
    return prReviewLaneOutcome(conversation.messages);
};

/** How a settled lane's LAST turn ended, from its transcript. A lane whose turn was
 *  cut off (its assistant message still carries the live-turn marker, or there is no
 *  answer to its instructions at all) is NOT finished — "Finished" over half a review
 *  is how a reloaded lane hid the fact that it never briefed. */
export const prReviewLaneOutcome = (
    messages: readonly Pick<CodeConversation['messages'][number], 'role' | 'content' | 'turnLive'>[],
): 'finished' | 'interrupted' | 'stopped' => {
    let last: (typeof messages)[number] | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].role === 'assistant') {
            last = messages[index];
            break;
        }
    }
    if (!last) return 'interrupted';
    if (last.turnLive !== undefined && last.turnLive !== null) return 'interrupted';
    if (isInterruptedText(last.content)) return 'interrupted';
    if (last.content.includes('_Stopped._')) return 'stopped';
    return 'finished';
};

/** A settled lane the user may send on: "Continue" keeps its transcript and resumes it. */
export const canContinuePrReviewAgent = (status: PrReviewAgentStatus): boolean =>
    status === 'interrupted' || status === 'stopped';

/** The user turn a lane's "Continue" sends (visible in the lane, so the transcript says why it resumed). */
export const PR_REVIEW_CONTINUE_TEXT =
    'Continue this review from where you stopped, then brief me with your complete findings. Do not post anything.';

/** A lane the user may start again from its column: one whose conversation is gone,
 *  or that never wrote a single message (a first turn that never ran). A lane with a
 *  transcript is never replaced by this — its findings are the user's. */
export const canRestartPrReviewAgent = (status: PrReviewAgentStatus): boolean =>
    status === 'missing' || status === 'queued';

/** One round's live state, for the sidebar. Awaiting wins over running because an
 *  approval card needs the user. */
export const prReviewBatchRunStatus = (
    batch: PrReviewBatch | undefined,
    statuses: Record<string, 'running' | 'awaiting'>,
): 'running' | 'awaiting' | null => {
    if (!batch) return null;
    const live = batch.agents.map((agent) => statuses[agent.conversationId]).filter(Boolean);
    if (live.includes('awaiting')) return 'awaiting';
    return live.includes('running') ? 'running' : null;
};

/** The parent sidebar row mirrors the lanes of EVERY round without changing recency
 *  order — a follow-up round's reviewers are as live as the first round's. */
export const prReviewParentRunStatus = (
    conversation: RoundsOwner | null | undefined,
    statuses: Record<string, 'running' | 'awaiting'>,
): 'running' | 'awaiting' | null => {
    const rounds = prReviewRounds(conversation);
    if (rounds.length === 0) return null;
    return prReviewBatchRunStatus({ ...rounds[0], agents: rounds.flatMap((round) => round.agents) }, statuses);
};

/** Where a follow-up box stands. `started`: a round ran from it (its columns replace the
 *  box). `superseded`: a newer round started after the box was offered, so the box is
 *  out of date — the user asks for a fresh one. */
export type PrReviewOfferState =
    | { state: 'open' }
    | { state: 'started'; round: PrReviewBatch; roundNumber: number }
    | { state: 'superseded' };

export const prReviewOfferState = (
    conversation: RoundsOwner | null | undefined,
    offerMessageId: string,
    offer: Pick<PrReviewOffer, 'createdAt'>,
): PrReviewOfferState => {
    const rounds = prReviewRounds(conversation);
    const index = rounds.findIndex((round) => round.offerMessageId === offerMessageId);
    if (index >= 0) return { state: 'started', round: rounds[index], roundNumber: index + 1 };
    const latest = rounds[rounds.length - 1];
    if (latest && latest.startedAt > offer.createdAt) return { state: 'superseded' };
    return { state: 'open' };
};

type OfferCarrier = Pick<ChatMessage, 'id' | 'prReviewOffer'>;

/** The one message of a turn that shows its follow-up offer (its box, or the round it started): the turn's first
 *  message carrying one. The pane renders the slot with this, and `orphanedFollowUpRounds` uses the SAME rule. */
export const offerSlotMessage = <M extends OfferCarrier>(turn: readonly M[]): M | undefined => turn.find((message) => message.prReviewOffer);

/** Started follow-up rounds that no turn shows — the message that offered one is gone (an edit-and-resend or a
 *  regenerate cut the history above it), no longer carries the offer, or is not a turn's slot message. Each still
 *  owns live lanes, so the pane shows them after the last message instead of losing them. `turns` must be EVERY
 *  visible turn of the FULL history (not the mounted window; never the tail shown while history loads, where every
 *  older offer looks gone). `roundNumber` counts the first round as 1. */
export const orphanedFollowUpRounds = (
    conversation: RoundsOwner | null | undefined,
    turns: readonly (readonly OfferCarrier[])[],
): { round: PrReviewBatch; roundNumber: number }[] => {
    const followUps = conversation?.prReviewBatch ? (conversation.prReviewFollowUps ?? []) : [];
    if (followUps.length === 0) return [];
    const offered = new Set<string>();
    for (const turn of turns) {
        const slot = offerSlotMessage(turn);
        if (slot) offered.add(slot.id);
    }
    return followUps
        .map((round, index) => ({ round, roundNumber: index + 2 }))
        .filter(({ round }) => !round.offerMessageId || !offered.has(round.offerMessageId));
};

/** Keep the report itself, rather than serializing every large diff and tool
 *  response. A pending exact-text review card is included too: it can contain
 *  findings that are not present in the assistant's prose yet. */
const reviewReport = (conversation: CodeConversation | undefined, cap: number): string => {
    if (!conversation) return 'Review conversation is unavailable.';
    const assistant = [...conversation.messages]
        .reverse()
        .find((message) => message.role === 'assistant' && (message.content.trim() || message.pendingPrReview));
    if (!assistant) return conversation.messagesLoaded === false ? 'Transcript is still loading.' : 'No report yet.';
    const card = assistant.pendingPrReview;
    const cardText = card
        ? [
              `Proposed verdict: ${card.verdict}`,
              card.body.trim() ? `Review body: ${card.body.trim()}` : '',
              ...card.comments.map(
                  (comment) =>
                      `Inline ${comment.path}:${comment.line} (${comment.severity}): ${comment.text.trim()}${comment.research ? `\nResearch before asking (private): ${comment.research}` : ''}`,
              ),
          ]
              .filter(Boolean)
              .join('\n')
        : '';
    const combined = [assistant.content.trim(), cardText].filter(Boolean).join('\n\n');
    if (combined.length <= cap) return combined;
    return `[Earlier output truncated.]\n${combined.slice(-cap)}`;
};

const roundReports = (round: PrReviewBatch, conversations: readonly CodeConversation[], cap: number): string[] =>
    round.agents.map((agent, index) => {
        const conversation = conversations.find((entry) => entry.id === agent.conversationId);
        return [
            `### Reviewer ${index + 1}: ${agent.model}${agent.thinkLevel ? ` (effort: ${agent.thinkLevel})` : ''}`,
            'Latest saved report and proposed findings:',
            reviewReport(conversation, cap),
        ].join('\n');
    });

/** Context for the single follow-up thread of a parallel review. It is rebuilt from the
 *  child conversations on every parent turn, so follow-ups see the latest findings
 *  rather than the snapshot that happened to start a round. With follow-up rounds, the
 *  latest round comes LAST and in full; up to two rounds before it come first, each
 *  report shorter, so the parent can say what changed between rounds. */
export const buildPrReviewFollowUpContext = (
    latest: PrReviewBatch,
    conversations: readonly CodeConversation[],
    earlier: readonly PrReviewBatch[] = [],
): string => {
    const shown = earlier.slice(-MAX_PR_REVIEW_EARLIER_ROUNDS);
    const omitted = earlier.length - shown.length;
    const roundHeading = (round: PrReviewBatch, number: number, isLatest: boolean): string =>
        [
            `## Round ${number}${isLatest ? ' (latest)' : ''}`,
            round.focus ? `What this round was asked to concentrate on: ${round.focus}` : '',
        ]
            .filter(Boolean)
            .join('\n');
    const earlierSections = shown.flatMap((round, at) => [
        roundHeading(round, omitted + at + 1, false),
        ...roundReports(round, conversations, MAX_PR_REVIEW_EARLIER_REPORT_CHARS),
    ]);
    return [
        `PARALLEL PR REVIEW CONTEXT — ${latest.label}`,
        `PR URL: ${latest.url}`,
        'The user started the independent reviews below in this conversation. Their reports and proposed inline findings are context for your answer. Compare them when useful, and never claim that you personally ran their tools or verification. Where they disagree, settle it yourself against the code at the head commit — never invent a consensus, and never hand the user the disagreement to decide: they do not read the code, they trust the review to. A review is not posted unless the user approves its exact-text card.',
        `If the user asks for another review of this pull request (a follow-up or second round, or a re-review after new commits), call ${OFFER_FOLLOW_UP_REVIEW_NAME}. It shows them a box pre-filled with the latest round's reviewers and effort levels, and they start it there. Do not run that review yourself in this thread, and never say a review started: only the user starts it.`,
        omitted > 0 ? `(Rounds 1–${omitted} are not repeated here; the discussion above covered them.)` : '',
        ...earlierSections,
        ...(earlier.length > 0 ? [roundHeading(latest, earlier.length + 1, true)] : []),
        ...roundReports(latest, conversations, MAX_PR_REVIEW_REPORT_CHARS),
    ]
        .filter(Boolean)
        .join('\n\n');
};
