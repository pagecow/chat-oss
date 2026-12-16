import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ModelSelector from '../components/ModelSelector';
import MessageQuestion from '../components/MessageQuestion';
import EffortSelector from '../components/EffortSelector';
import { copyToClipboard } from '../lib/clipboard';
import { formatTokenCount } from '../lib/context';
import { PLAIN_TEXT_ENTRY_PROPS } from '../lib/plainTextEntry';
import { contextUsagePct } from '../lib/contextGauge';
import { ORDER_HOLD_MS, compareByRecency, useFrozenOrderWhileRunning } from '../lib/conversationRecency';
import { GlobeIcon, type ChatMessage } from '../components/ChatPanel';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { ModelsChatEngine, ModelsConversation } from './useModelsChat';
import { isCloudModelName, type ThinkLevel } from '../lib/ollama';
import { openExternal } from '../lib/desktop';
import { redactSecrets } from '../lib/redact';
import { shortUrl } from '../lib/web';
import { useStickToBottom } from '../lib/useStickToBottom';
import ScrollToBottomButton from '../components/ScrollToBottomButton';
import MessagePreviewOverlay from '../components/MessagePreviewOverlay';
import { usePersistedDraft, clearPersistedDraft } from '../lib/usePersistedDraft';
import { isInEditComposerPopover } from '../components/EditComposerPopoverPortal';
import { useRemoteRunStatus } from '../lib/runStatusSync';
import QueuedMessages from '../code/pane/QueuedMessages';
import { useAutosizeTextarea } from '../lib/autosizeTextarea';

// ─────────────────────────────────────────────────────────────────────────────
// The Models chat pane: the middle column of the Models section — an AI
// assistant with tool access to the model catalog + the picker (see
// useModelsChat.ts / lib/modelsTools.ts). A trimmed sibling of
// KanbanChatPane.tsx: same transcript/composer anatomy and global chat
// primitives (.composer, .msg, .thinking, .ctxpop, .reasoning-*), minus the
// board-specific machinery (@-mentions, image attach, plan checklist, project
// selector). Conversation switching lives in a titlebar history popover
// instead of a library sidebar.
// ─────────────────────────────────────────────────────────────────────────────

interface ModelsChatPaneProps {
    chat: KanbanChatProps;
    engine: ModelsChatEngine;
}

const SendIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 13V3.5M8 3.5 4 7.5M8 3.5l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const StopIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="8" height="8" rx="1.6" fill="currentColor" />
    </svg>
);

const ClipboardIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="4" y="3" width="8" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3.1v-.5A1.1 1.1 0 0 1 7.1 1.5h1.8A1.1 1.1 0 0 1 10 2.6v.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const ComposeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V7.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M11 1.9 14.1 5l-5.1 5.1H6V7L11 1.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

const HistoryIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2.5 8a5.5 5.5 0 1 1 1.6 3.9M2.5 8H1m1.5 0V6.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8 5.2V8l2 1.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const TrashIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 4.5h10M6.5 4.5v-1A1 1 0 0 1 7.5 2.5h1a1 1 0 0 1 1 1v1M5 4.5l.6 8.2a1 1 0 0 0 1 .8h2.8a1 1 0 0 0 1-.8l.6-8.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// Small circular gauge for context-window usage (same as the other panes).
const TokenRing: React.FC<{ pct: number }> = ({ pct }) => {
    const radius = 5.25;
    const circumference = 2 * Math.PI * radius;
    const filled = Math.max(0, Math.min(100, pct));
    return (
        <svg className="token-ring" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
            <circle cx="7" cy="7" r={radius} fill="none" stroke="var(--token-track)" strokeWidth="2" />
            <circle
                cx="7"
                cy="7"
                r={radius}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - filled / 100)}
                transform="rotate(-90 7 7)"
            />
        </svg>
    );
};

// Category colors for the context-breakdown popover (keys match the engine's
// ContextCategory keys; 'picker' takes the slot 'board' has in Kanban).
const CTX_COLORS: Record<string, string> = {
    system: '#5b8def',
    picker: '#8b7cf6',
    tools: '#c07fd6',
    summary: '#e0a63f',
    messages: '#54b884',
    toolResults: '#e08157',
};

const ContextPopover: React.FC<{
    usage: { used: number; limit: number; breakdown: Array<{ key: string; label: string; tokens: number }> };
    compacting?: boolean;
    // Cloud plan + monthly usage (from /api/me/status) for the "Cloud usage
    // limit this month" footer; free / signed-out users get an upgrade CTA.
    cloudStatus?: import('../lib/cloud').CloudAccountStatus | null;
    onUpgrade?: () => void;
}> = ({ usage, compacting, cloudStatus, onUpgrade }) => {
    const rows = usage.breakdown.filter((category) => category.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const free = Math.max(0, usage.limit - usage.used);
    // RC-9: clamped to 100 — the gauge can never read past the window.
    const pct = contextUsagePct(usage.used, usage.limit);
    const denom = Math.max(usage.limit, usage.used, 1);
    const pctOf = (tokens: number): string => `${Math.round((tokens / denom) * 1000) / 10}%`;
    // Cloud usage: mirror the Settings > Usage panel — display-only, shown as a
    // percentage of the plan, never a dollar amount. Free / signed-out users see
    // an upgrade call-to-action instead (the button opens chatoss.ai/account).
    const cloudCap = cloudStatus?.usageCapUsd ?? null;
    const cloudSpend = cloudStatus?.usageSpendUsd ?? 0;
    const cloudPct = cloudCap && cloudCap > 0 ? Math.min(100, (cloudSpend / cloudCap) * 100) : 0;
    const cloudPctLabel = cloudSpend > 0 && cloudPct < 1 ? '<1%' : `${Math.round(cloudPct)}%`;
    const cloudNear = cloudPct >= 80;
    const isPaid = !!cloudStatus && cloudStatus.tier.id !== 'free';
    const showCloud = !!cloudStatus || !!onUpgrade;
    return (
        <div className="ctxpop" role="dialog" aria-label="Context window breakdown">
            <div className="ctxpop-head">
                <span>Context window</span>
                <span className="ctxpop-total">
                    {formatTokenCount(usage.used)} / {formatTokenCount(usage.limit)} ({pct}%)
                </span>
            </div>
            <div className="ctxpop-bar" aria-hidden="true">
                {rows.map((category) => (
                    <span
                        key={category.key}
                        style={{ width: pctOf(category.tokens), background: CTX_COLORS[category.key] ?? '#94a3b8' }}
                    />
                ))}
            </div>
            <ul className="ctxpop-rows">
                {rows.map((category) => (
                    <li key={category.key}>
                        <span className="ctxpop-dot" style={{ background: CTX_COLORS[category.key] ?? '#94a3b8' }} />
                        <span className="ctxpop-label">{category.label}</span>
                        <span className="ctxpop-tokens">{formatTokenCount(category.tokens)}</span>
                        <span className="ctxpop-pct">{pctOf(category.tokens)}</span>
                    </li>
                ))}
                <li className="is-free">
                    <span className="ctxpop-dot" />
                    <span className="ctxpop-label">Free space</span>
                    <span className="ctxpop-tokens">{formatTokenCount(free)}</span>
                    <span className="ctxpop-pct">{pctOf(free)}</span>
                </li>
            </ul>
            {compacting && <div className="ctxpop-note">Summarizing older history in the background…</div>}
            {showCloud && (
                <div className="ctxpop-cloud">
                    <div className="ctxpop-cloud-head">ChatOSS cloud usage</div>
                    {cloudStatus && isPaid && cloudCap != null ? (
                        <>
                            <div className="ctxpop-cloud-row">
                                <span className="ctxpop-cloud-label">{cloudStatus.tier.name} plan</span>
                                <span className="ctxpop-cloud-value">
                                    {cloudPctLabel} <span className="ctxpop-cloud-dim">used</span>
                                </span>
                            </div>
                            <div
                                className="ctxpop-cloud-bar"
                                role="progressbar"
                                aria-valuenow={Math.round(cloudPct)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                            >
                                <span
                                    className={`ctxpop-cloud-bar-fill ${cloudNear ? 'near' : ''}`}
                                    style={{ width: `${cloudPct}%` }}
                                />
                            </div>
                        </>
                    ) : cloudStatus?.tier.id === 'byok' ? (
                        // BYOK is a PAID plan with no cloud usage (cloud models are
                        // intentionally locked — the user runs their own keys), so the
                        // upgrade CTA below would be wrong. Mirror Settings → Usage.
                        <div className="ctxpop-cloud-row">
                            <span className="ctxpop-cloud-label">BYOK plan</span>
                            <span className="ctxpop-cloud-value">
                                <span className="ctxpop-cloud-dim">no cloud usage</span>
                            </span>
                        </div>
                    ) : (
                        <div className="ctxpop-cloud-cta">
                            <p>
                                {cloudStatus
                                    ? 'Cloud usage is a paid feature.'
                                    : 'Sign in and upgrade for cloud usage.'}
                            </p>
                            {onUpgrade && (
                                <button type="button" className="ctxpop-cloud-upgrade" onClick={onUpgrade}>
                                    Upgrade
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

const nodeToText = (node: React.ReactNode): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeToText).join('');
    if (React.isValidElement(node)) return nodeToText((node.props as { children?: React.ReactNode }).children);
    return '';
};

const CodeBlock: React.FC<React.ComponentProps<'pre'>> = ({ children, ...props }) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        const text = nodeToText(children).replace(/\n+$/, '');
        if (await copyToClipboard(text)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    return (
        <div className="code-block">
            <button
                type="button"
                className={`code-copy ${copied ? 'copied' : ''}`}
                onClick={copy}
                aria-label={copied ? 'Copied' : 'Copy code'}
            >
                {copied ? <CheckIcon /> : <ClipboardIcon />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <pre {...props}>{children}</pre>
        </div>
    );
};

const ExternalLink: React.FC<React.ComponentProps<'a'>> = ({ href, children, ...props }) => {
    const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (!href) return;
        if (/^(https?:|mailto:)/i.test(href)) {
            event.preventDefault();
            void openExternal(href);
        }
    };
    return (
        <a href={href} {...props} onClick={handleClick}>
            {children}
        </a>
    );
};

const markdownComponents: Components = {
    pre: ({ node, ...props }) => <CodeBlock {...props} />,
    a: ({ node, ...props }) => <ExternalLink {...props} />,
    table: ({ node, ...props }) => (
        <div className="msg-table-wrap">
            <table {...props} />
        </div>
    ),
};

// Serialize the conversation as Markdown with role labels (for pasting the whole
// thread elsewhere) — same format as the Chat section's "Copy chat".
//
// 🔴 SECRET REDACTION (postmortem card 10): the exported markdown runs through
// `redactSecrets` before it leaves the app — a whole-thread export is exactly
// what gets pasted into other tools. Idempotent, so already-redacted content
// passes untouched. Same one-liner as ChatPanel.tsx and code/pane/format.ts.
const conversationToMarkdown = (title: string, messages: ChatMessage[]): string => {
    const blocks = messages.map((message) => {
        const label =
            message.role === 'user' ? 'User' : message.model ? `Assistant (${message.model})` : 'Assistant';
        return `## ${label}\n\n${message.content}`.trimEnd();
    });
    return redactSecrets(`# ${title}\n\n${blocks.join('\n\n')}\n`);
};

// Collapsible reasoning trace (same as the other panes).
const PaneThinking: React.FC<{ text: string; durationMs?: number; live: boolean }> = ({ text, durationMs, live }) => {
    const [open, setOpen] = useState(true);
    const bodyRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!live) setOpen(false);
    }, [live]);

    useLayoutEffect(() => {
        if (live && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }, [text, live]);

    const label = live ? 'Thinking…' : durationMs ? `Thought for ${(durationMs / 1000).toFixed(1)}s` : 'Reasoning';

    return (
        <div className={`thinking ${open ? 'open' : ''}`}>
            <button type="button" className="thinking-toggle" onClick={() => setOpen((value) => !value)}>
                <span className={`thinking-caret ${open ? 'open' : ''}`} aria-hidden="true">
                    ›
                </span>
                <span className={live ? 'shimmer' : ''}>{label}</span>
            </button>
            {open && (
                <div className="thinking-body" ref={bodyRef}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                        {text}
                    </ReactMarkdown>
                </div>
            )}
        </div>
    );
};

interface PaneComposerProps {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    canSubmit: boolean;
    placeholder?: string;
    autoFocus?: boolean;
    onEscape?: () => void;
    isStreaming?: boolean;
    onStop?: () => void;
    className?: string;
    chat: KanbanChatProps;
    modelName: string;
    onModelChange: (value: string) => void;
    thinkingSupported: boolean;
    effortLevels: ThinkLevel[];
    effort: ThinkLevel;
    onEffortChange: (level: ThinkLevel) => void;
    // Web search: paying users get server-side search on cloud models, so the
    // globe shows for them even without an Ollama sign-in (local client tools).
    webToggleVisible: boolean;
}

// The Models composer — textarea + globe + effort + model picker + send/stop.
// Same shell classes as the other panes' composers (global .composer styles).
const PaneComposer: React.FC<PaneComposerProps> = ({
    value,
    onChange,
    onSubmit,
    canSubmit,
    placeholder,
    autoFocus,
    onEscape,
    isStreaming = false,
    onStop,
    className,
    chat,
    modelName,
    onModelChange,
    thinkingSupported,
    effortLevels,
    effort,
    onEffortChange,
    webToggleVisible,
}) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    useAutosizeTextarea(textareaRef, value);

    useLayoutEffect(() => {
        if (!autoFocus) return;
        const element = textareaRef.current;
        if (!element) return;
        element.focus();
        const end = element.value.length;
        element.setSelectionRange(end, end);
        // Run once on mount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
        <form
            className={`composer ${className ?? ''}`}
            onSubmit={(event) => {
                event.preventDefault();
                onSubmit();
            }}
        >
            <div className="composer-input-wrap">
                <textarea
                    ref={textareaRef}
                    className="composer-input"
                    {...PLAIN_TEXT_ENTRY_PROPS}
                    placeholder={placeholder}
                    rows={1}
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                    onKeyDown={(event) => {
                        // Prevent arrow keys from inserting control characters at boundaries
                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                event.preventDefault();
                                return;
                            }
                            if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                event.preventDefault();
                                return;
                            }
                        }
                        if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            onSubmit();
                        } else if (event.key === 'Escape' && onEscape) {
                            event.preventDefault();
                            onEscape();
                        }
                    }}
                />
            </div>

            <div className="composer-row">
                <div className="composer-controls">
                    {webToggleVisible && (
                        <button
                            type="button"
                            className={`composer-globe-btn ${chat.webSearchEnabled ? 'on' : ''}`}
                            title={chat.webSearchEnabled ? 'Web search is on' : 'Web search is off'}
                            aria-label="Toggle web search"
                            aria-pressed={chat.webSearchEnabled}
                            onClick={chat.onToggleWebSearch}
                        >
                            <GlobeIcon />
                        </button>
                    )}
                    {thinkingSupported && effortLevels.length > 0 && (
                        <EffortSelector levels={effortLevels} level={effort} onChange={onEffortChange} />
                    )}
                </div>
                <div className="composer-actions">
                    <ModelSelector
                        models={chat.models}
                        activeModel={modelName}
                        ollamaState={chat.ollamaState}
                        pulls={chat.pulls}
                        cloudModels={chat.cloudModels}
                        cloudFullCatalog={chat.cloudFullCatalog}
                        cloudGate={chat.cloudGate}
                        cloudSignedIn={chat.cloudSignedIn}
                        onCloudSignIn={chat.onCloudSignIn}
                        onUpgrade={chat.onUpgrade}
                        onOpenModelsApp={chat.onOpenModelsApp}
                        onSelect={onModelChange}
                        onOpen={chat.onRefreshModels}
                        onPull={chat.onPullModel}
                        onCancelPull={chat.onCancelPull}
                        onDelete={chat.onDeleteModel}
                        onUnsave={chat.onUnsaveModel}
                        onSaveCloudModel={chat.onSaveCloudModel}
                    />
                    {isStreaming ? (
                        <button type="button" className="composer-send stop" onClick={onStop} title="Stop">
                            <StopIcon />
                        </button>
                    ) : (
                        <button type="submit" className="composer-send" disabled={!canSubmit} title="Send">
                            <SendIcon />
                        </button>
                    )}
                </div>
            </div>
        </form>
    );
};

// Edit-and-resend wiring for one user message (text-only in this pane).
interface PaneEdit {
    text: string;
    model: string;
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    thinkingSupported: boolean;
    onText: (text: string) => void;
    onModel: (model: string) => void;
    onEffortChange: (level: ThinkLevel) => void;
    onSubmit: () => void;
    onCancel: () => void;
}

interface PaneMessageProps {
    message: ChatMessage;
    streaming: boolean;
    canEdit: boolean;
    editing: boolean;
    chat: KanbanChatProps;
    edit: PaneEdit;
    webToggleVisible: boolean;
    onStartEdit: (id: string, content: string) => void;
    onPreview: (content: string) => void;
    onAnswer?: (answer: string) => void;
}

const PaneMessage: React.FC<PaneMessageProps> = ({
    message,
    streaming,
    canEdit,
    editing,
    chat,
    edit,
    webToggleVisible,
    onStartEdit,
    onPreview,
    onAnswer,
}) => {
    const [copied, setCopied] = useState(false);
    const editWrapRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!editing) return;
        const onPointerDown = (event: MouseEvent) => {
            // Portaled edit popovers live under document.body — a click on an
            // option is INSIDE the edit, not a cancel.
            if (isInEditComposerPopover(event.target)) return;
            if (editWrapRef.current && !editWrapRef.current.contains(event.target as Node)) {
                edit.onCancel();
            }
        };
        document.addEventListener('mousedown', onPointerDown);
        return () => document.removeEventListener('mousedown', onPointerDown);
    }, [editing, edit]);

    if (message.role === 'user') {
        if (editing) {
            return (
                <article className="msg user editing">
                    <div ref={editWrapRef}>
                        <PaneComposer
                            className="models-chat-edit"
                            value={edit.text}
                            onChange={edit.onText}
                            onSubmit={edit.onSubmit}
                            canSubmit={edit.text.trim().length > 0}
                            placeholder="Your message…"
                            autoFocus
                            onEscape={edit.onCancel}
                            chat={chat}
                            modelName={edit.model}
                            onModelChange={edit.onModel}
                            thinkingSupported={edit.thinkingSupported}
                            effortLevels={edit.effortLevels}
                            effort={edit.effort}
                            onEffortChange={edit.onEffortChange}
                            webToggleVisible={webToggleVisible}
                        />
                    </div>
                </article>
            );
        }
        return (
            <article className="msg user">
                <div
                    className="msg-bubble models-chat-bubble"
                    role="button"
                    tabIndex={0}
                    title={canEdit ? 'Click to edit & resend' : 'Click to view'}
                    onClick={() => {
                        if (canEdit) onStartEdit(message.id, message.content);
                        else onPreview(message.content);
                    }}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            if (canEdit) onStartEdit(message.id, message.content);
                            else onPreview(message.content);
                        }
                    }}
                >
                    {message.content}
                </div>
            </article>
        );
    }

    const hasContent = message.content.length > 0;
    const showTyping = streaming && !hasContent && !message.thinking;

    const copy = async () => {
        if (await copyToClipboard(message.content)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    return (
        <article className="msg assistant">
            <div className="msg-role">{message.model ?? 'assistant'}</div>
            {message.notice && <div className="msg-notice">{message.notice}</div>}
            {message.fetchedUrls && message.fetchedUrls.length > 0 && (
                <div className="msg-fetched">
                    {message.fetchedUrls.map((page, index) => (
                        <span
                            key={index}
                            className={`msg-fetched-item ${page.ok ? '' : 'is-failed'}`}
                            title={page.url}
                        >
                            {page.ok ? 'Read ' : 'Couldn’t read '}
                            {shortUrl(page.url)}
                        </span>
                    ))}
                </div>
            )}
            {message.thinking && (
                <PaneThinking text={message.thinking} durationMs={message.thinkingMs} live={streaming && !hasContent} />
            )}
            <div className="msg-body">
                {hasContent ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                        {message.content}
                    </ReactMarkdown>
                ) : showTyping ? (
                    <span className="typing" aria-label="Thinking">
                        <span />
                        <span />
                        <span />
                    </span>
                ) : null}
            </div>
            {message.pendingQuestion && (
                <MessageQuestion
                    messageId={message.id}
                    pendingQuestion={message.pendingQuestion}
                    questionOptions={message.questionOptions}
                    onAnswer={onAnswer}
                />
            )}
            {hasContent && !streaming && (
                <div className="msg-actions">
                    <button
                        type="button"
                        className={`msg-action ${copied ? 'copied' : ''}`}
                        onClick={copy}
                        title="Copy response"
                        aria-label={copied ? 'Copied' : 'Copy response'}
                    >
                        {copied ? <CheckIcon /> : <ClipboardIcon />}
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                    </button>
                </div>
            )}
        </article>
    );
};

// Relative "2h" style timestamp for the history popover.
const relativeTime = (timestamp: number): string => {
    const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
    if (minutes < 1) return 'now';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d`;
    return `${Math.floor(days / 7)}w`;
};

// Starter prompts on the welcome screen — one click sends the message.
const STARTERS = [
    'Which model has the highest intelligence index I can use on my plan?',
    'Set me up with a fast, low-usage model for everyday chat.',
    'Compare the top models on agentic coding and SWE-bench.',
];

const ModelsChatPane: React.FC<ModelsChatPaneProps> = ({ chat, engine }) => {
    const { activeConversation } = engine;
    // Another window's live run for a chat in the History popover lights the same
    // dot here (display only); local status wins, persisted unread still shows green.
    const remoteRun = useRemoteRunStatus();
    const draftKey = `models:${activeConversation?.id ?? 'none'}`;
    const [input, setInput] = usePersistedDraft(draftKey);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editText, setEditText] = useState('');
    const [editModel, setEditModel] = useState(engine.modelName);
    const [editEffort, setEditEffort] = useState<ThinkLevel>(engine.effort);
    const [convCopied, setConvCopied] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const historyRef = useRef<HTMLDivElement>(null);
    const messages = activeConversation?.messages ?? [];
    // A lazy STUB's messages are still on disk (boot no longer hydrates each section's newest chat
    // before first render) — that is a chat that is opening, not an empty one: don't flash the welcome.
    const isEmpty =
        messages.length === 0 && !(activeConversation?.messagesLoaded === false && (activeConversation.messageCount ?? 1) > 0);

    // Paid users get background web search always on — hide the globe toggle for
    // them (it's not needed). It stays for signed-in-but-free Ollama accounts.
    const paidCloud = !!chat.cloudSignedIn && chat.cloudGate !== undefined && chat.cloudGate !== 'none';
    const webToggleVisible = chat.webSearchAvailable && !paidCloud;

    const editModelInfo = chat.models.find((model) => model.name === editModel);
    const editThinkingSupported =
        (editModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(editModel);
    const editEffortLevels: ThinkLevel[] = editThinkingSupported
        ? (editModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max'])
        : [];

    const { ref: threadRef, handleScroll: handleThreadScroll, stick: stickToLatest, jumpVisible, jumpToBottom } = useStickToBottom<HTMLDivElement>([
        messages,
        engine.isStreaming,
    ]);
    // Read-only preview of a past user message opened while an agent is working.
    const [previewMessage, setPreviewMessage] = useState<string | null>(null);

    useEffect(() => {
        setEditingId(null);
        setEditText('');
    }, [activeConversation?.id]);

    useEffect(() => {
        if (!historyOpen) return;
        const onDown = (event: MouseEvent) => {
            if (!historyRef.current?.contains(event.target as Node)) setHistoryOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setHistoryOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [historyOpen]);

    const canSend = input.trim().length > 0 && !engine.isStreaming;

    const handleSend = () => {
        if (!canSend) return;
        const text = input;
        setInput('');
        clearPersistedDraft(draftKey);
        stickToLatest();
        void engine.send(text);
    };

    const startEdit = (id: string, content: string) => {
        setEditingId(id);
        setEditText(content);
        setEditModel(engine.modelName);
        setEditEffort(engine.effort);
    };
    const cancelEdit = () => {
        setEditingId(null);
        setEditText('');
    };
    const submitEdit = () => {
        if (!editingId || editText.trim().length === 0) return;
        const id = editingId;
        const text = editText;
        const model = editModel;
        const think = editThinkingSupported ? editEffort : undefined;
        setEditingId(null);
        setEditText('');
        stickToLatest();
        void engine.editMessage(id, text, { model, think });
    };

    const usage = engine.tokenUsage;
    const pct = usage.limit > 0 ? Math.round((usage.used / usage.limit) * 100) : 0;

    const [ctxOpen, setCtxOpen] = useState(false);
    const ctxRef = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!ctxOpen) return;
        const onDown = (event: MouseEvent) => {
            if (!ctxRef.current?.contains(event.target as Node)) setCtxOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setCtxOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [ctxOpen]);

    // History rows: most recent first. Sorts through the shared `compareByRecency`
    // (`lastClickedAt ?? createdAt`) — this list used to hand-roll
    // `lastClickedAt ?? updatedAt`, and `updatedAt` is bumped on every stream
    // chunk, so a never-clicked chat jumped around while an agent worked.
    const historyByRecency = useMemo(
        () => [...engine.conversations].sort((a, b) => compareByRecency(a, b, false, false)),
        [engine.conversations],
    );

    // True while any Models agent is working, here or in another window.
    const isWorking = useMemo(
        () =>
            Object.values(engine.runStatusById).some((status) => status === 'running' || status === 'awaiting') ||
            historyByRecency.some((conversation) => {
                const status = remoteRun.get(conversation.id)?.status;
                return status === 'running' || status === 'awaiting';
            }),
        [engine.runStatusById, remoteRun, historyByRecency],
    );

    // 🔴 THE POSITION GATE (owner-dictated): rows may only change position once no
    // agent has been running for 3 minutes. Status dots and titles stay live.
    const orderedHistory = useFrozenOrderWhileRunning(
        historyByRecency,
        isWorking,
        (conversation) => conversation.id,
        ORDER_HOLD_MS,
        { prependNew: true },
    );
    // Cap AFTER the gate so the 20-row cutoff never turns a gated order into a
    // different visible set.
    const historyRows = useMemo(() => orderedHistory.slice(0, 20), [orderedHistory]);

    const selectHistory = (conversation: ModelsConversation) => {
        engine.setActiveConversationId(conversation.id);
        setHistoryOpen(false);
    };

    return (
        <section className="models-chat-pane">
            <div className="models-chat-titlebar">
                <div className="models-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
                <div className="models-chat-history" ref={historyRef}>
                    <button
                        type="button"
                        className="topbar-action"
                        title="Chat history"
                        aria-haspopup="menu"
                        aria-expanded={historyOpen}
                        onClick={() => setHistoryOpen((open) => !open)}
                    >
                        <HistoryIcon />
                        <span>History</span>
                    </button>
                    {historyOpen && (
                        <div className="models-history-popover" role="menu" aria-label="Chat history">
                            {historyRows.length === 0 ? (
                                <div className="models-history-empty">No chats yet.</div>
                            ) : (
                                historyRows.map((conversation) => (
                                    <div
                                        key={conversation.id}
                                        className={`models-history-row ${
                                            conversation.id === engine.activeConversationId ? 'active' : ''
                                        }`}
                                    >
                                        <button
                                            type="button"
                                            className="models-history-open"
                                            onClick={() => selectHistory(conversation)}
                                            title={conversation.title}
                                        >
                                            {(() => {
                                                const run =
                                                    engine.runStatusById[conversation.id] ??
                                                    remoteRun.get(conversation.id)?.status;
                                                if (run) return <span className={`models-history-dot is-${run}`} />;
                                                if (conversation.unread)
                                                    return <span className="models-history-dot is-unread" />;
                                                return null;
                                            })()}
                                            <span className="models-history-title">{conversation.title}</span>
                                            <span className="models-history-time">{relativeTime(conversation.updatedAt)}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="models-history-delete"
                                            title="Delete chat"
                                            aria-label={`Delete "${conversation.title}"`}
                                            onClick={() => engine.deleteConversation(conversation.id)}
                                        >
                                            <TrashIcon />
                                        </button>
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </div>
                <button
                    type="button"
                    className="topbar-action"
                    title="New chat"
                    aria-label="New chat"
                    onClick={() => engine.newChat()}
                >
                    <ComposeIcon />
                    <span>New</span>
                </button>
                {messages.length > 0 && (
                    <button
                        type="button"
                        className={`topbar-action ${convCopied ? 'copied' : ''}`}
                        onClick={async () => {
                            const markdown = conversationToMarkdown(
                                activeConversation?.title ?? 'Models chat',
                                messages,
                            );
                            if (await copyToClipboard(markdown)) {
                                setConvCopied(true);
                                window.setTimeout(() => setConvCopied(false), 1600);
                            }
                        }}
                        title="Copy whole conversation as Markdown"
                        aria-label={convCopied ? 'Conversation copied' : 'Copy conversation'}
                    >
                        {convCopied ? <CheckIcon /> : <ClipboardIcon />}
                        <span>{convCopied ? 'Copied' : 'Copy'}</span>
                    </button>
                )}
            </div>

            <div className="models-chat-thread" ref={threadRef} onScroll={handleThreadScroll}>
                {isEmpty ? (
                    <div className="models-chat-welcome">
                        <h1>Model scout</h1>
                        <p>
                            Describe what you’re building or ask what to run — it compares benchmarks, usage draw, and
                            context, and can add or remove models in your picker for you.
                        </p>
                        <div className="models-chat-starters">
                            {STARTERS.map((starter) => (
                                <button
                                    key={starter}
                                    type="button"
                                    className="models-chat-starter"
                                    onClick={() => {
                                        stickToLatest();
                                        void engine.send(starter);
                                    }}
                                >
                                    {starter}
                                </button>
                            ))}
                        </div>
                    </div>
                ) : (
                    <div className="models-chat-messages">
                        {messages.map((message, index) => (
                            <PaneMessage
                                key={message.id}
                                message={message}
                                streaming={engine.isStreaming && index === messages.length - 1}
                                canEdit={!engine.isStreaming}
                                editing={editingId === message.id}
                                chat={chat}
                                edit={{
                                    text: editText,
                                    model: editModel,
                                    effort: editEffort,
                                    effortLevels: editEffortLevels,
                                    thinkingSupported: editThinkingSupported,
                                    onText: setEditText,
                                    onModel: setEditModel,
                                    onEffortChange: setEditEffort,
                                    onSubmit: submitEdit,
                                    onCancel: cancelEdit,
                                }}
                                webToggleVisible={webToggleVisible}
                                onStartEdit={startEdit}
                                onPreview={(content) => setPreviewMessage(content)}
                                onAnswer={engine.answerActive}
                            />
                        ))}
                    </div>
                )}
            </div>

            {/* 🔴 Mid-turn queued messages: visible instantly, drained into a
                follow-up turn when the live one ends (the anti-drop fix). */}
            <QueuedMessages
                messages={engine.queuedMessages}
                onCancel={engine.cancelQueued}
                onSendNow={engine.sendQueuedNow}
                onOpenImage={() => {}}
            />

            <PaneComposer
                className="models-chat-composer"
                value={input}
                onChange={setInput}
                onSubmit={handleSend}
                canSubmit={canSend}
                placeholder={engine.isActiveAwaiting ? 'Answer the question…' : 'Ask about models…'}
                isStreaming={engine.isStreaming}
                onStop={engine.stop}
                chat={chat}
                modelName={engine.modelName}
                onModelChange={engine.setModelName}
                thinkingSupported={engine.thinkingSupported}
                effortLevels={engine.effortLevels}
                effort={engine.effort}
                onEffortChange={engine.setEffort}
                webToggleVisible={webToggleVisible}
            />

            <div className="models-chat-hint">
                <span className="models-chat-hint-label">Can search, compare, and edit your picker</span>
                <span className="ctxpop-anchor" ref={ctxRef}>
                    <button
                        type="button"
                        className={`composer-hint__tokens ${
                            usage.limit > 0 && usage.used / usage.limit >= 1
                                ? 'is-over'
                                : usage.limit > 0 && usage.used / usage.limit >= 0.8
                                  ? 'is-warn'
                                  : ''
                        }`}
                        title={
                            usage.used >= usage.limit
                                ? "Conversation exceeds the model's context window — the oldest messages are trimmed before sending."
                                : 'Estimated context-window usage — click for a breakdown.'
                        }
                        aria-expanded={ctxOpen}
                        onClick={() => setCtxOpen((open) => !open)}
                    >
                        {formatTokenCount(usage.used)} / {formatTokenCount(usage.limit)} tokens
                        <span className="composer-hint__sep">·</span>
                        <TokenRing pct={pct} />
                        {pct}%
                    </button>
                    {ctxOpen && <ContextPopover usage={usage} compacting={engine.isCompacting} cloudStatus={chat.cloudStatus} onUpgrade={chat.onUpgrade} />}
                </span>
            </div>

            <ScrollToBottomButton visible={jumpVisible} onJump={jumpToBottom} />
            {previewMessage && (
                <MessagePreviewOverlay content={previewMessage} onClose={() => setPreviewMessage(null)} />
            )}
        </section>
    );
};

export default ModelsChatPane;
