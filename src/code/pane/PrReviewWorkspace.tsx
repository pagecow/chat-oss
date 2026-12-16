import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment } from '../../lib/images';
import type { ChatMessage } from '../../components/ChatPanel';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import ModelSelector from '../../components/ModelSelector';
import EffortSelector, { EFFORT_LABELS } from '../../components/EffortSelector';
import ScrollToBottomButton from '../../components/ScrollToBottomButton';
import { useStickToBottom } from '../../lib/useStickToBottom';
import { isCustomModelName, modelDisplayName } from '../../lib/apiKeys';
import { isCloudModelName, type ThinkLevel } from '../../lib/ollama';
import { parsePrRef, prLabel } from '../../lib/prReviewRef';
import type { CodeChatEngine } from '../codeEngineTypes';
import type { CodeConversation } from '../types';
import { visibleMessages } from '../quietTurns';
import PaneMessage from './PaneMessage';
import { buildSpawnModelOptions } from './spawnModelOptions';
import { defaultSpawnEffort } from './defaultSpawnEffort';
import {
    MAX_PR_REVIEW_FOCUS_CHARS,
    MAX_PR_REVIEW_MODELS,
    PR_REVIEW_LAST_LINEUP_KEY,
    canContinuePrReviewAgent,
    latestPrReviewRound,
    prReviewAgentStatus,
    prReviewSynthesisFromDefaults,
    readLastPrReviewLineup,
    readLastPrReviewUnifiedEffort,
    readLastPrReviewUnifiedModel,
    rememberPrReviewUnifiedEffort,
    rememberPrReviewUnifiedModel,
    reviewersFromDefaults,
    prReviewLaneIds,
    prReviewOfferState,
    type PrReviewAgent,
    type PrReviewAgentStatus,
    type PrReviewBatch,
    type PrReviewOffer,
    type PrReviewReviewer,
} from '../prReviewBatch';
import './PrReviewWorkspace.css';

/** Kept for older imports: the remembered lineup now lives in prReviewBatch.ts. */
export const PR_REVIEW_MODELS_KEY = PR_REVIEW_LAST_LINEUP_KEY;

/** Each reviewer's effort ladder and default, from the SAME source the Orchestrate and
 *  Launch spawn cards use (spawnModelOptions.ts), so the three pickers can't drift. A model
 *  with no ladder (it can't think) shows no effort picker and runs with none. */
const useReviewerEffort = (chat: KanbanChatProps, models: readonly string[]) => {
    const extraKey = models.join('\n');
    const options = useMemo(
        () => buildSpawnModelOptions(chat, models),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the models' names are the dependency
        [chat.models, chat.cloudModels, extraKey],
    );
    return useMemo(() => {
        const levelsFor = (model: string): ThinkLevel[] => options.find((option) => option.id === model)?.thinkLevels ?? [];
        const defaultFor = (model: string): ThinkLevel | undefined => {
            const option = options.find((entry) => entry.id === model);
            return defaultSpawnEffort(chat.defaultEffort, option?.thinkDefault, option?.thinkLevels ?? []);
        };
        /** The effort a row actually runs at: its own choice when the model offers it. */
        const effortOf = (reviewer: PrReviewReviewer): ThinkLevel | undefined =>
            reviewer.thinkLevel && levelsFor(reviewer.model).includes(reviewer.thinkLevel)
                ? reviewer.thinkLevel
                : defaultFor(reviewer.model);
        /** What a Start sends: every row with the effort it will run at, stated explicitly. */
        const resolve = (reviewers: readonly PrReviewReviewer[]): PrReviewReviewer[] =>
            reviewers.map((reviewer) => {
                const thinkLevel = reviewer.model ? effortOf(reviewer) : undefined;
                return thinkLevel ? { model: reviewer.model, thinkLevel } : { model: reviewer.model };
            });
        return { levelsFor, defaultFor, effortOf, resolve };
    }, [options, chat.defaultEffort]);
};

interface ReviewModelSelectorProps {
    chat: KanbanChatProps;
    model: string;
    onSelect: (model: string) => void;
}

/** One model picker wired to the shared chat/model props. Used by the parallel reviewer
 *  cards and by the compact unified-reviewer card below them. */
const ReviewModelSelector: React.FC<ReviewModelSelectorProps> = ({ chat, model, onSelect }) => (
    <ModelSelector
        models={chat.models}
        activeModel={model}
        ollamaState={chat.ollamaState}
        pulls={chat.pulls}
        cloudModels={chat.cloudModels}
        cloudFullCatalog={chat.cloudFullCatalog}
        cloudGate={chat.cloudGate}
        cloudSignedIn={chat.cloudSignedIn}
        onCloudSignIn={chat.onCloudSignIn}
        onUpgrade={chat.onUpgrade}
        onOpenModelsApp={chat.onOpenModelsApp}
        onSelect={onSelect}
        onOpen={chat.onRefreshModels}
        onPull={chat.onPullModel}
        onCancelPull={chat.onCancelPull}
        onDelete={chat.onDeleteModel}
        onUnsave={chat.onUnsaveModel}
        onSaveCloudModel={chat.onSaveCloudModel}
    />
);

interface ReviewerRowsProps {
    chat: KanbanChatProps;
    reviewers: PrReviewReviewer[];
    onChange: (next: PrReviewReviewer[]) => void;
    effort: ReturnType<typeof useReviewerEffort>;
    title: string;
    hint: string;
}

/** The reviewers both the setup form and a follow-up box use: up to three CARDS side by
 *  side — the same left-to-right order as the columns the review opens into — each with
 *  its model and that model's reasoning effort. A dashed card adds the next reviewer.
 *  (Narrow panes stack them; see the prreview-setup container query.) */
const ReviewerRows: React.FC<ReviewerRowsProps> = ({ chat, reviewers, onChange, effort, title, hint }) => {
    const setRow = (index: number, next: PrReviewReviewer) =>
        onChange(reviewers.map((entry, at) => (at === index ? next : entry)));
    const pickModel = (index: number, model: string) => {
        const current = reviewers[index]?.thinkLevel;
        // Keep the effort the user chose when the new model offers it; otherwise none, so the
        // card shows — and the review runs at — the default (Settings → Default effort level,
        // then the model's own), and a remembered lineup never pins a default nobody chose.
        const thinkLevel = current && effort.levelsFor(model).includes(current) ? current : undefined;
        setRow(index, thinkLevel ? { model, thinkLevel } : { model });
    };
    return (
        <>
            <div className="code-prreview-model-heading">
                <div>
                    <span>{title}</span>
                    <small>{hint}</small>
                </div>
            </div>
            <div className={`code-prreview-model-list count-${reviewers.length}`}>
                {reviewers.map((reviewer, index) => {
                    const { model } = reviewer;
                    const firstUse = model ? reviewers.findIndex((entry) => entry.model === model) : -1;
                    const duplicateOf = firstUse >= 0 && firstUse < index ? firstUse : -1;
                    const levels = model ? effort.levelsFor(model) : [];
                    const level = effort.effortOf(reviewer);
                    return (
                        <div
                            className={`code-prreview-model-row${duplicateOf >= 0 ? ' is-duplicate' : ''}`}
                            key={index}
                            role="group"
                            aria-label={`Reviewer ${index + 1}`}
                        >
                            <div className="code-prreview-model-row-head">
                                <span className="code-prreview-model-number">Reviewer {index + 1}</span>
                                {reviewers.length > 1 && (
                                    <button
                                        type="button"
                                        className="code-prreview-remove-model"
                                        onClick={() => onChange(reviewers.filter((_, at) => at !== index))}
                                        aria-label={`Remove reviewer ${index + 1}`}
                                        title="Remove reviewer"
                                    >
                                        ×
                                    </button>
                                )}
                            </div>
                            <ReviewModelSelector
                                chat={chat}
                                model={model}
                                onSelect={(next) => pickModel(index, next)}
                            />
                            <div className="code-prreview-effort-line">
                                <span className="code-prreview-effort-label">Effort</span>
                                {levels.length > 0 && level ? (
                                    <div className="code-prreview-effort" aria-label={`Reviewer ${index + 1} reasoning effort`}>
                                        <EffortSelector
                                            levels={levels}
                                            level={level}
                                            onChange={(thinkLevel) => setRow(index, { model, thinkLevel })}
                                        />
                                    </div>
                                ) : (
                                    <span
                                        className="code-prreview-effort-none"
                                        title={model ? 'This model has no reasoning-effort setting.' : undefined}
                                    >
                                        {model ? 'Not adjustable' : 'Pick a model'}
                                    </span>
                                )}
                            </div>
                            {duplicateOf >= 0 && (
                                <span className="code-prreview-model-dup">Same model as Reviewer {duplicateOf + 1} — pick another.</span>
                            )}
                        </div>
                    );
                })}
                {reviewers.length < MAX_PR_REVIEW_MODELS && (
                    <button
                        type="button"
                        className="code-prreview-add-model"
                        onClick={() => onChange([...reviewers, { model: '' }])}
                    >
                        + Add model
                    </button>
                )}
            </div>
        </>
    );
};

interface SetupProps {
    chat: KanbanChatProps;
    engine: CodeChatEngine;
    /** Rendered above the composer inside a chat that already has messages (switching
     *  its mode to PR Review) instead of as the blank-state welcome. */
    embedded?: boolean;
}

/** The blank state for PR Review mode: one PR, one to three independent models. */
export const PrReviewSetup: React.FC<SetupProps> = ({ chat, engine, embedded }) => {
    const [url, setUrl] = useState('');
    // Settings → PR Review's defaults when the user set them (count, models, effort);
    // otherwise the last lineup that ran; otherwise the chat's model. A model that is no
    // longer available (deleted since) is never offered — the same availability rule the
    // picker uses to flag a missing model.
    const initialLineup = (): PrReviewReviewer[] => {
        const installed = new Set(chat.models.map((model) => model.name));
        const usable = (name: string) => installed.has(name) || isCloudModelName(name) || isCustomModelName(name);
        if (chat.prReviewDefaultReviewers && chat.prReviewDefaultReviewers.length > 0) {
            return reviewersFromDefaults(chat.prReviewDefaultReviewers, engine.modelName, usable);
        }
        const remembered = readLastPrReviewLineup().filter((reviewer) => usable(reviewer.model));
        return remembered.length > 0 ? remembered : [{ model: engine.modelName }];
    };
    const initialUnified = (): PrReviewReviewer => {
        const installed = new Set(chat.models.map((model) => model.name));
        const usable = (name: string) => installed.has(name) || isCloudModelName(name) || isCustomModelName(name);
        return prReviewSynthesisFromDefaults(
            chat.prReviewDefaultSynthesis ?? null,
            { model: readLastPrReviewUnifiedModel(), thinkLevel: readLastPrReviewUnifiedEffort() },
            engine.modelName,
            usable,
        );
    };
    const [reviewers, setReviewers] = useState<PrReviewReviewer[]>(initialLineup);
    const [synthesisModel, setSynthesisModel] = useState<string>(() => initialUnified().model);
    const [synthesisThinkLevel, setSynthesisThinkLevel] = useState<ThinkLevel | undefined>(() => initialUnified().thinkLevel);
    const unifiedTouched = useRef(false);
    // Until the user changes the lineup themselves, it follows what it is derived from: the installed-model list
    // (which can arrive AFTER this mounts — on a cold start Ollama has not answered yet, and every saved local
    // model looked "unavailable"), Settings → PR Review (saved while this setup is on screen) and the chat's model.
    const lineupTouched = useRef(false);
    useEffect(() => {
        if (lineupTouched.current) return;
        const next = initialLineup();
        setReviewers((current) =>
            current.length === next.length && current.every((reviewer, at) => reviewer.model === next[at].model && reviewer.thinkLevel === next[at].thinkLevel)
                ? current
                : next,
        );
        // eslint-disable-next-line react-hooks/exhaustive-deps -- re-derived when one of its sources changes
    }, [chat.models, chat.prReviewDefaultReviewers, engine.modelName]);
    useEffect(() => {
        if (unifiedTouched.current) return;
        const next = initialUnified();
        setSynthesisModel(next.model);
        setSynthesisThinkLevel(next.thinkLevel);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- re-derived when its sources change
    }, [chat.models, chat.prReviewDefaultSynthesis, engine.modelName]);
    const effort = useReviewerEffort(
        chat,
        [...reviewers.map((reviewer) => reviewer.model), synthesisModel],
    );
    const synthesisLevels = synthesisModel ? effort.levelsFor(synthesisModel) : [];
    const synthesisLevel = effort.effortOf({ model: synthesisModel, thinkLevel: synthesisThinkLevel });
    const [error, setError] = useState<string | null>(null);
    const parsed = url.trim() ? parsePrRef(url) : null;

    const start = () => {
        const lineup = effort.resolve(reviewers);
        const result = engine.startPrReview(url, lineup, synthesisModel, synthesisLevel);
        setError(result.ok ? null : result.error);
        if (result.ok) {
            rememberPrReviewUnifiedModel(synthesisModel);
            // Only the effort the user CHOSE: left at default, the next setup follows Settings again.
            rememberPrReviewUnifiedEffort(synthesisThinkLevel);
            try {
                // Remember the efforts the user CHOSE, not the resolved defaults: an effort left at "default"
                // follows Settings next time instead of being pinned to today's default.
                const remembered = reviewers
                    .filter((reviewer) => reviewer.model)
                    .map((reviewer) => (reviewer.thinkLevel ? { model: reviewer.model, thinkLevel: reviewer.thinkLevel } : { model: reviewer.model }));
                localStorage.setItem(PR_REVIEW_LAST_LINEUP_KEY, JSON.stringify(remembered));
            } catch {
                // Storage full / unavailable — the lineup simply isn't remembered.
            }
        }
    };

    return (
        <div className={embedded ? 'code-prreview-setup-slot' : 'code-chat-welcome code-prreview-setup-wrap'}>
            <form
                className="code-prreview-setup"
                // The model pickers open inside the chat thread (a scroll container); this lets
                // their popovers escape it instead of being cut off where the composer begins.
                data-popover-portal
                onSubmit={(event) => {
                    event.preventDefault();
                    start();
                }}
            >
                <div className="code-prreview-kicker">Parallel PR Review</div>
                <h1>Review a pull request</h1>
                <p>Run up to three models independently, then choose the model for the final review, which takes their original findings into account and gives you one verified result.</p>
                <label className="code-prreview-field">
                    <span>Pull request URL</span>
                    <input
                        type="text"
                        inputMode="url"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        value={url}
                        onChange={(event) => {
                            setUrl(event.target.value);
                            setError(null);
                        }}
                        placeholder="https://github.com/owner/repo/pull/123"
                        aria-label="Pull request URL"
                        aria-describedby="code-prreview-url-hint"
                        autoFocus
                    />
                </label>
                <div id="code-prreview-url-hint" className={`code-prreview-url-hint${parsed?.ok ? ' is-ok' : ''}`}>
                    {parsed?.ok ? `✓ ${prLabel(parsed.ref)}` : 'Paste a GitHub pull request link, or owner/repo#123.'}
                </div>
                <ReviewerRows
                    chat={chat}
                    reviewers={reviewers}
                    onChange={(next) => {
                        lineupTouched.current = true;
                        setReviewers(next);
                        setError(null);
                    }}
                    effort={effort}
                    title="Review models"
                    hint="Choose 1–3, each with its own reasoning effort. Every reviewer has its own conversation and findings."
                />
                <div className="code-prreview-unified-block">
                    <div className="code-prreview-unified-copy">
                        <span className="code-prreview-model-number">Final review</span>
                        <small>This is the final review. It runs after every parallel reviewer finishes and takes the original parallel review findings into account.</small>
                    </div>
                    <div className="code-prreview-unified-controls">
                        <div className="code-prreview-unified-picker" role="group" aria-label="Final review model">
                            <ReviewModelSelector
                                chat={chat}
                                model={synthesisModel}
                                onSelect={(next) => {
                                    unifiedTouched.current = true;
                                    setSynthesisModel(next);
                                    // Keep the effort the user chose when the new model offers it;
                                    // otherwise back to the default (Settings → Default effort level,
                                    // then the model's own).
                                    setSynthesisThinkLevel((current) =>
                                        current && effort.levelsFor(next).includes(current) ? current : undefined,
                                    );
                                    setError(null);
                                }}
                            />
                        </div>
                        <div className="code-prreview-unified-effort-line">
                            <span className="code-prreview-effort-label">Effort</span>
                            {synthesisLevels.length > 0 && synthesisLevel ? (
                                <div className="code-prreview-effort" aria-label="Final review reasoning effort">
                                    <EffortSelector
                                        levels={synthesisLevels}
                                        level={synthesisLevel}
                                        onChange={(thinkLevel) => {
                                            unifiedTouched.current = true;
                                            setSynthesisThinkLevel(thinkLevel);
                                            setError(null);
                                        }}
                                    />
                                </div>
                            ) : (
                                <span
                                    className="code-prreview-effort-none"
                                    title={synthesisModel ? 'This model has no reasoning-effort setting.' : undefined}
                                >
                                    {synthesisModel ? 'Not adjustable' : 'Pick a model'}
                                </span>
                            )}
                        </div>
                    </div>
                </div>
                {error && <div className="code-prreview-setup-error" role="alert">{error}</div>}
                <button type="submit" className="code-prreview-start">
                    Start PR Review
                    {reviewers.length > 1 && <span className="code-prreview-start-count"> · {reviewers.length} reviewers</span>}
                </button>
                <div className="code-prreview-setup-note">Nothing is posted to GitHub without your exact-text approval.</div>
            </form>
        </div>
    );
};

const EMPTY_ATTACHMENTS: Attachment[] = [];
const noop = () => undefined;
const STATUS_LABEL: Record<PrReviewAgentStatus, string> = {
    queued: 'Queued',
    loading: 'Loading',
    running: 'Reviewing',
    awaiting: 'Needs your approval',
    finished: 'Finished',
    interrupted: 'Interrupted',
    stopped: 'Stopped',
    missing: 'Missing',
};
/** A lane still "Queued" this long after it was created never started (its first turn
 *  was lost — e.g. the window reloaded first). Only then is "Start" offered: a lane is
 *  legitimately queued for the instant between its creation and its first turn. */
const NEVER_STARTED_MS = 20_000;
/** How many times a column re-asks for a lane transcript that is still an unread stub. */
const MAX_LOAD_ATTEMPTS = 4;

interface ColumnProps {
    agent: PrReviewAgent;
    index: number;
    parentId: string;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
    onPreview: (content: string, images?: string[]) => void;
}

const PrReviewAgentColumn: React.FC<ColumnProps> = ({ agent, index, parentId, chat, engine, onPreview }) => {
    const conversation = engine.conversations.find((entry) => entry.id === agent.conversationId);
    const runStatus = engine.runStatusById[agent.conversationId];
    const status = prReviewAgentStatus(conversation, runStatus);
    const messages = useMemo(
        () => visibleMessages(Array.isArray(conversation?.messages) ? conversation.messages : []),
        [conversation?.messages],
    );
    // The turn is over but a background command it started is still running: the engine
    // keeps the lane "running" until that settles (and wakes it with the result).
    const lastAssistant = useMemo(() => {
        const all = conversation?.messages ?? [];
        for (let at = all.length - 1; at >= 0; at -= 1) if (all[at].role === 'assistant') return all[at];
        return undefined;
    }, [conversation?.messages]);
    const heldByBackground =
        status === 'running' &&
        Boolean(engine.backgroundWorkingByConversation[agent.conversationId]) &&
        Boolean(lastAssistant) &&
        !lastAssistant?.turnLive;
    const engineRef = useRef(engine);
    engineRef.current = engine;
    const [actionError, setActionError] = useState<string | null>(null);
    const answer = useCallback(
        (value: string) => engine.answerConversation(agent.conversationId, value),
        [agent.conversationId, engine],
    );

    // 🔴 Hydrate the lane's transcript whenever it is an unread stub — not only on mount.
    // A read that fails (an IPC / db-lock hiccup) leaves the stub in place; retry it with a
    // short backoff instead of showing a finished lane as empty for the rest of the session.
    const isStub = conversation?.messagesLoaded === false;
    const [loadAttempt, setLoadAttempt] = useState(0);
    useEffect(() => {
        if (!isStub || loadAttempt >= MAX_LOAD_ATTEMPTS) return;
        let cancelled = false;
        const timer = window.setTimeout(() => {
            void engineRef.current
                .ensureConversationLoaded(agent.conversationId)
                .catch(() => undefined)
                .finally(() => {
                    if (!cancelled) setLoadAttempt((attempt) => attempt + 1);
                });
        }, loadAttempt === 0 ? 0 : 700 * loadAttempt);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [agent.conversationId, isStub, loadAttempt]);

    // "Queued" for longer than a lane can legitimately wait → it never started.
    const createdAt = conversation?.createdAt ?? 0;
    const [clock, setClock] = useState(() => Date.now());
    useEffect(() => {
        if (status !== 'queued' || !createdAt) return;
        const remaining = createdAt + NEVER_STARTED_MS - Date.now();
        if (remaining <= 0) {
            setClock(Date.now());
            return;
        }
        const timer = window.setTimeout(() => setClock(Date.now()), remaining + 50);
        return () => window.clearTimeout(timer);
    }, [status, createdAt]);
    // Never for an unread stub: Start REPLACES the lane, and only a loaded, empty lane may go.
    const neverStarted = status === 'queued' && !isStub && createdAt > 0 && clock - createdAt >= NEVER_STARTED_MS;
    // Every re-read failed: say so (with a way to try again) instead of "Loading…" forever.
    const loadFailed = isStub && loadAttempt >= MAX_LOAD_ATTEMPTS;

    // 🔎 The column follows its newest output — it opens at the end (also when you come
    // back to the chat), and stays there while the reviewer writes — until YOU scroll up.
    // Then a ↓ button brings you back and turns following on again. The shared hook every
    // chat pane uses (lib/useStickToBottom.ts); this replaced a 160px "near the bottom?"
    // check that never pinned a column on mount and lost the end after one large update.
    const contentRef = useRef<HTMLDivElement>(null);
    const {
        ref: threadRef,
        handleScroll: handleThreadScroll,
        jumpVisible,
        jumpToBottom,
    } = useStickToBottom<HTMLDivElement>([messages, status, isStub], agent.conversationId, { content: contentRef });

    const runAgain = () => {
        setActionError(null);
        if (!engine.restartPrReviewAgent(parentId, agent.conversationId)) setActionError('This reviewer can’t be restarted right now.');
    };
    const continueLane = () => {
        setActionError(null);
        if (!engine.continuePrReviewAgent(agent.conversationId)) setActionError('This reviewer can’t continue right now.');
    };

    // The effort this lane runs at: its batch row (v1.36.0+), else the lane's own setting.
    // Absent on older reviews, which ran at the app's default — no chip rather than a guess.
    const laneEffort = agent.thinkLevel ?? conversation?.thinkLevel;
    const label = heldByBackground
        ? 'Waiting on background work'
        : loadFailed
          ? 'Couldn’t load'
          : neverStarted
            ? 'Not started'
            : STATUS_LABEL[status];
    const emptyText = loadFailed
        ? 'This reviewer’s findings couldn’t be read. They are still saved.'
        : status === 'loading'
            ? 'Loading review…'
            : status === 'running'
              ? 'Opening the pull request…'
              : status === 'missing'
                ? 'This reviewer’s conversation no longer exists, so there are no findings to show.'
                : neverStarted
                  ? 'This reviewer never started.'
                  : status === 'queued'
                    ? 'Starting this reviewer…'
                    : 'No report was produced.';

    return (
        <section
            className={`code-prreview-agent is-${status}${neverStarted ? ' is-never-started' : ''}${loadFailed ? ' is-load-failed' : ''}`}
            aria-label={`Reviewer ${index + 1}: ${modelDisplayName(agent.model)}`}
        >
            <header className="code-prreview-agent-head">
                <div className="code-prreview-agent-title">
                    <span className="code-prreview-agent-index">{index + 1}</span>
                    <strong title={agent.model}>{modelDisplayName(agent.model)}</strong>
                    {laneEffort && (
                        <span className="code-prreview-agent-effort" title={`Reasoning effort: ${EFFORT_LABELS[laneEffort]}`}>
                            {EFFORT_LABELS[laneEffort]}
                        </span>
                    )}
                </div>
                <span className={`code-prreview-agent-status is-${loadFailed ? 'load-failed' : status}`} title={heldByBackground ? 'Its turn is over; a command it started is still running. It will pick up the result when that finishes.' : undefined}>
                    {(status === 'running' || (status === 'loading' && !loadFailed)) && <span className="code-prreview-status-pulse" aria-hidden="true" />}
                    {label}
                </span>
                {(status === 'running' || status === 'awaiting') && (
                    <button type="button" onClick={() => engine.stop(agent.conversationId)} title="Stop this reviewer">
                        Stop
                    </button>
                )}
            </header>
            <div className="code-prreview-agent-thread-wrap">
            <div className="code-prreview-agent-thread" ref={threadRef} onScroll={handleThreadScroll}>
            <div className="code-prreview-agent-thread-content" ref={contentRef}>
                {messages.length === 0 && <div className="code-prreview-agent-empty">{emptyText}</div>}
                {messages.map((message: ChatMessage, messageIndex) => (
                    <PaneMessage
                        key={message.id}
                        message={message}
                        streaming={status === 'running' && messageIndex === messages.length - 1}
                        canEdit={false}
                        editing={false}
                        chat={chat}
                        editText=""
                        editAttachments={EMPTY_ATTACHMENTS}
                        onEditText={noop}
                        onAddEditImages={noop}
                        onRemoveEditAttachment={noop}
                        onSubmitEdit={noop}
                        onCancelEdit={noop}
                        onStartEdit={noop}
                        onPreview={onPreview}
                        engine={engine}
                        onAnswer={answer}
                        reviewLane
                    />
                ))}
            </div>
            </div>
            <ScrollToBottomButton visible={jumpVisible} onJump={jumpToBottom} />
            </div>
            {loadFailed && (
                <footer className="code-prreview-agent-foot">
                    <span>Reading it from disk failed.</span>
                    <button type="button" className="code-prreview-agent-action" onClick={() => setLoadAttempt(0)}>
                        Try again
                    </button>
                </footer>
            )}
            {!loadFailed && (status === 'missing' || neverStarted || canContinuePrReviewAgent(status)) && (
                <footer className="code-prreview-agent-foot">
                    <span>
                        {status === 'missing'
                            ? 'Run a fresh review with the same model.'
                            : neverStarted
                              ? 'Its first turn never ran.'
                              : status === 'interrupted'
                                ? 'It was cut off before it finished.'
                                : 'It was stopped before it finished.'}
                    </span>
                    {canContinuePrReviewAgent(status) ? (
                        <button type="button" className="code-prreview-agent-action" onClick={continueLane}>
                            Continue
                        </button>
                    ) : (
                        <button type="button" className="code-prreview-agent-action" onClick={runAgain}>
                            {status === 'missing' ? 'Run again' : 'Start'}
                        </button>
                    )}
                    {actionError && <span className="code-prreview-agent-action-error" role="alert">{actionError}</span>}
                </footer>
            )}
        </section>
    );
};

interface WorkspaceProps {
    parentId: string;
    batch: PrReviewBatch;
    /** 1 for the review's first round (the top of the chat); 2+ for a follow-up round,
     *  which renders under the message whose box started it. */
    roundNumber?: number;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
    onPreview: (content: string, images?: string[]) => void;
}

/** Live review columns. Follow-up messages are rendered by CodeChatPane directly
 *  beneath this workspace, in the parent conversation. */
export const PrReviewWorkspace: React.FC<WorkspaceProps> = ({ parentId, batch, roundNumber = 1, chat, engine, onPreview }) => {
    const statuses = batch.agents.map((agent) =>
        prReviewAgentStatus(
            engine.conversations.find((entry) => entry.id === agent.conversationId),
            engine.runStatusById[agent.conversationId],
        ),
    );
    const finished = statuses.filter((status) => status === 'finished').length;
    const working = statuses.filter((status) => status === 'running' || status === 'awaiting').length;
    const needsApproval = statuses.filter((status) => status === 'awaiting').length;
    const allFinished = statuses.length === batch.agents.length && statuses.every((status) => status === 'finished');
    const [synthesisActionError, setSynthesisActionError] = useState<string | null>(null);
    const retrySynthesis = () => {
        setSynthesisActionError(null);
        if (!engine.retryPrReviewSynthesis(parentId, batch.startedAt)) {
            setSynthesisActionError('Wait for the current review work to settle, then retry.');
        }
    };
    const stopAll = () => {
        batch.agents.forEach((agent, at) => {
            if (statuses[at] === 'running' || statuses[at] === 'awaiting') engine.stop(agent.conversationId);
        });
    };
    return (
        <section
            className={`code-prreview-workspace${roundNumber > 1 ? ' is-follow-up' : ''}`}
            aria-label={roundNumber > 1 ? `Round ${roundNumber} of the review of ${batch.label}` : `Parallel review of ${batch.label}`}
        >
            <header className="code-prreview-workspace-head">
                <div className="code-prreview-workspace-title">
                    <div className="code-prreview-kicker">
                        {roundNumber > 1 ? `Follow-up review · Round ${roundNumber}` : 'Parallel PR Review'}
                    </div>
                    <h1>{batch.label}</h1>
                    <a href={batch.url} target="_blank" rel="noreferrer" title={batch.url}>{batch.url}</a>
                    {batch.focus && (
                        <p className="code-prreview-round-focus" title={batch.focus}>
                            <span>Focus</span> {batch.focus}
                        </p>
                    )}
                </div>
                <div className="code-prreview-workspace-meta">
                    <span className="code-prreview-progress" aria-live="polite">
                        {finished} of {batch.agents.length} finished
                        {needsApproval > 0 && <span className="is-awaiting"> · {needsApproval} need{needsApproval === 1 ? 's' : ''} approval</span>}
                        {working - needsApproval > 0 && <span> · {working - needsApproval} reviewing</span>}
                    </span>
                    {working > 1 && (
                        <button type="button" className="code-prreview-stop-all" onClick={stopAll} title="Stop every reviewer that is still working">
                            Stop all
                        </button>
                    )}
                </div>
            </header>
            <div className={`code-prreview-agent-grid cols-${batch.agents.length}`}>
                {batch.agents.map((agent, index) => (
                    <PrReviewAgentColumn
                        key={agent.conversationId}
                        agent={agent}
                        index={index}
                        parentId={parentId}
                        chat={chat}
                        engine={engine}
                        onPreview={onPreview}
                    />
                ))}
            </div>
            {batch.synthesis && working === 0 && batch.synthesis.status !== 'done' && (
                <div className={`code-prreview-synthesis is-${batch.synthesis.status}`} role="status">
                    {batch.synthesis.status === 'running' ? (
                        <>
                            <span className="code-prreview-status-pulse" aria-hidden="true" />
                            <span>Final review is verifying the parallel findings…</span>
                        </>
                    ) : batch.synthesis.status === 'pending' ? (
                        <span>{allFinished ? 'Preparing final review…' : 'Final review waits for all reviewers to finish.'}</span>
                    ) : (
                        <>
                            <span>The final review didn’t finish.</span>
                            <button type="button" className="code-prreview-synthesis-retry" onClick={retrySynthesis}>
                                Retry final review
                            </button>
                            {synthesisActionError && <span role="alert">{synthesisActionError}</span>}
                        </>
                    )}
                </div>
            )}
        </section>
    );
};

interface FollowUpBoxProps {
    parent: CodeConversation;
    messageId: string;
    offer: PrReviewOffer;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
}

/** The box offer_follow_up_review paints under the agent's message: ANOTHER round of the
 *  same review, pre-filled with the latest round's reviewers (models and effort levels)
 *  and the agent's suggested focus. Nothing runs until the user presses Start. */
const PrReviewFollowUpBox: React.FC<FollowUpBoxProps> = ({ parent, messageId, offer, chat, engine }) => {
    const [reviewers, setReviewers] = useState<PrReviewReviewer[]>(() =>
        offer.reviewers.length > 0 ? offer.reviewers.map((reviewer) => ({ ...reviewer })) : [{ model: engine.modelName }],
    );
    const [focus, setFocus] = useState(offer.focus ?? '');
    const [error, setError] = useState<string | null>(null);
    const effort = useReviewerEffort(
        chat,
        reviewers.map((reviewer) => reviewer.model),
    );
    // The engine refuses a start while anything is live; say why up front instead.
    const live = (id: string) => Boolean(engine.runStatusById[id]);
    const blocked = live(parent.id)
        ? 'Waiting for the reply to finish…'
        : prReviewLaneIds(parent).some(live)
          ? 'A reviewer is still working or waiting for you. Start this once it’s done, or stop it.'
          : latestPrReviewRound(parent)?.synthesis?.status === 'pending' || latestPrReviewRound(parent)?.synthesis?.status === 'running'
            ? 'Wait for the final review to finish, or retry it if it was interrupted.'
            : null;
    const start = () => {
        const result = engine.startPrReviewFollowUp(parent.id, messageId, effort.resolve(reviewers), focus);
        setError(result.ok ? null : result.error);
    };
    return (
        <form
            className="code-prreview-setup code-prreview-followup-box"
            aria-label={`Follow-up review of ${offer.label}`}
            data-popover-portal
            onSubmit={(event) => {
                event.preventDefault();
                start();
            }}
        >
            <div className="code-prreview-kicker">Follow-up review</div>
            <h2>Review {offer.label} again</h2>
            <p>The last round’s reviewers are selected, at the same effort. Change any of them, then start.</p>
            <ReviewerRows
                chat={chat}
                reviewers={reviewers}
                onChange={(next) => {
                    setReviewers(next);
                    setError(null);
                }}
                effort={effort}
                title="Reviewers"
                hint="Each one reviews the pull request again in its own conversation."
            />
            <label className="code-prreview-field code-prreview-focus">
                <span>
                    Focus <small>optional</small>
                </span>
                <textarea
                    value={focus}
                    rows={3}
                    maxLength={MAX_PR_REVIEW_FOCUS_CHARS}
                    onChange={(event) => {
                        setFocus(event.target.value);
                        setError(null);
                    }}
                    placeholder="What should the reviewers concentrate on this time?"
                    aria-label="Follow-up review focus"
                />
            </label>
            {error && <div className="code-prreview-setup-error" role="alert">{error}</div>}
            <button type="submit" className="code-prreview-start" disabled={Boolean(blocked)}>
                Start follow-up review
                {reviewers.length > 1 && <span className="code-prreview-start-count"> · {reviewers.length} reviewers</span>}
            </button>
            <div className="code-prreview-setup-note" aria-live="polite">
                {blocked ?? 'Nothing is posted to GitHub without your exact-text approval.'}
            </div>
        </form>
    );
};

interface OfferSlotProps {
    parent: CodeConversation;
    message: ChatMessage;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
    onPreview: (content: string, images?: string[]) => void;
}

/** What stands under a message that carries a follow-up offer: the box, until a round
 *  starts from it; then that round's live columns, for good. */
export const PrReviewOfferSlot: React.FC<OfferSlotProps> = ({ parent, message, chat, engine, onPreview }) => {
    const offer = message.prReviewOffer;
    if (!offer) return null;
    const state = prReviewOfferState(parent, message.id, offer);
    if (state.state === 'started') {
        return (
            <PrReviewWorkspace
                parentId={parent.id}
                batch={state.round}
                roundNumber={state.roundNumber}
                chat={chat}
                engine={engine}
                onPreview={onPreview}
            />
        );
    }
    if (state.state === 'superseded') {
        return (
            <div className="code-prreview-followup-stale" role="note">
                A newer review of {offer.label} already ran, so this box is closed. Ask below for another one.
            </div>
        );
    }
    return <PrReviewFollowUpBox parent={parent} messageId={message.id} offer={offer} chat={chat} engine={engine} />;
};
