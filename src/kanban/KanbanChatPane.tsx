import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ModelSelector from '../components/ModelSelector';
import MessageQuestion from '../components/MessageQuestion';
import EffortSelector from '../components/EffortSelector';
import ProjectSelector from './ProjectSelector';
import { copyToClipboard } from '../lib/clipboard';
import { PLAIN_TEXT_ENTRY_PROPS } from '../lib/plainTextEntry';
import { modelDisplayName } from '../lib/apiKeys';
import { formatTokenCount } from '../lib/context';
import { GlobeIcon, type ChatMessage, type MessagePlan } from '../components/ChatPanel';
import type { KanbanChatProps } from './KanbanSection';
import type { KanbanBoard } from './types';
import type { KanbanStore } from './useKanbanStore';
import type { KanbanChatEngine } from './useKanbanChat';
import {
    detectMentionToken,
    filterBoards,
    replaceMentionToken,
    toAttachedBoard,
    type AttachedBoard,
    type MentionToken,
} from '../lib/mentions';
import { readFileAsContext, type AttachedFile } from '../lib/files';
import { shortUrl } from '../lib/web';
import { fileToAttachment, isImageFile, type Attachment } from '../lib/images';
import { isCloudModelName, isMlxModel, type ThinkLevel } from '../lib/ollama';
import { modelSupportsCapability } from '../lib/modelCapabilities';
import { openExternal } from '../lib/desktop';
import { redactSecrets } from '../lib/redact';
import { useStickToBottom } from '../lib/useStickToBottom';
import { UNIT_KEY_ATTR, useTranscriptWindow } from '../lib/useTranscriptWindow';
import { MESSAGE_WINDOW, messageWeight } from '../lib/transcriptWindow';
import { earlierCount } from '../lib/tailPreview';
import TranscriptEarlier from '../components/TranscriptEarlier';
import ScrollToBottomButton from '../components/ScrollToBottomButton';
import MessagePreviewOverlay from '../components/MessagePreviewOverlay';
import QueuedMessages from '../code/pane/QueuedMessages';
import { isPaidCloudUser } from '../lib/cloud';
import { usePersistedDraft, clearPersistedDraft } from '../lib/usePersistedDraft';
import { MLX_IMAGE_WARNING } from '../lib/history';
import { isInEditComposerPopover } from '../components/EditComposerPopoverPortal';
import '../lib/mentions.css';
import './KanbanChatPane.css';
import { useAutosizeTextarea } from '../lib/autosizeTextarea';

// The shared ModelSelector's saved-cloud "Delete" affordance unsaves the model via
// onUnsave, fed from the same chat-props bundle as onDeleteModel (assembled in
// App.tsx). Augment KanbanChatProps with the optional handler here — where the pane
// consumes it — instead of in KanbanSection. Program-wide, so CodeChatPane picks it
// up too via the `CodeChatProps = KanbanChatProps` alias. onSaveCloudModel lets the
// user save a typed OpenRouter id straight from the picker's search box.
declare module './KanbanSection' {
    interface KanbanChatProps {
        onUnsaveModel?: (id: string) => void;
        onSaveCloudModel?: (id: string) => void;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// The chat pane: the middle column in Kanban mode. It renders the active
// conversation's transcript + composer only — the conversation list lives in the
// library sidebar to its left. It mirrors the main composer (model picker,
// Fast/Thinking toggle, @-mention context, context-window/token gauge), keeps the
// welcome state, and streams + tool-calls against the auto-attached active board.
//
// The chat engine is instantiated once in KanbanSection and shared with the
// library, so both panes read and mutate the same conversation state.
// ─────────────────────────────────────────────────────────────────────────────

interface KanbanChatPaneProps {
    chat: KanbanChatProps;
    kanban: KanbanStore;
    engine: KanbanChatEngine;
    // Recently-opened Code project folders, so the composer's "@" popup can offer
    // to attach one as read-only context.
    recentProjects?: string[];
}

const ImageIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="5.5" cy="6.5" r="1.1" fill="currentColor" />
        <path d="M3 11.5 6.5 8l2 2L11 7.5l2 2.2" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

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

const PaperclipIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M11.5 5.5 6.7 10.3a1.5 1.5 0 1 0 2.1 2.1l4.8-4.8a3 3 0 0 0-4.2-4.2L4.3 8.3a4.5 4.5 0 0 0 6.4 6.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const PlusIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M9 4v10M4 9h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
);

const FolderIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M2 4.5a1 1 0 0 1 1-1h3.2a1 1 0 0 1 .7.3l1.1 1.1a1 1 0 0 0 .7.3H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

const ChevronRightIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M4.5 3 7.5 6 4.5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const ChevronLeftIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M7.5 3 4.5 6 7.5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// Last path segment of a folder root, for display ("~/foo/bar" → "bar").
const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

// Small circular gauge for context-window usage — fills clockwise from the top.
// Mirrors the main composer's gauge so the two chats read identically.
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

// Fixed category colors for the context-breakdown popover (same palette in all
// three panes; keys match the engines' ContextCategory keys).
const CTX_COLORS: Record<string, string> = {
    system: '#5b8def',
    project: '#8b7cf6',
    board: '#8b7cf6',
    attachments: '#3fb2c4',
    tools: '#c07fd6',
    summary: '#e0a63f',
    messages: '#54b884',
    toolResults: '#e08157',
};

// Click-the-gauge breakdown: what the NEXT request contains and where it comes
// from (system prompt, board snapshot, tool schemas, messages, tool results,
// free space). Duplicated per pane like Lightbox/TokenRing (the codebase's
// small-presentational-component convention).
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
    const pct = usage.limit > 0 ? Math.round((usage.used / usage.limit) * 100) : 0;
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

// Flatten a React node tree to its text, so a code block's contents can be copied.
const nodeToText = (node: React.ReactNode): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeToText).join('');
    if (React.isValidElement(node)) return nodeToText((node.props as { children?: React.ReactNode }).children);
    return '';
};

// Replaces the default <pre> in rendered Markdown with a code block that has a
// hover copy button in the top-right corner (Codex-style). Mirrors the Chat
// section's CodeBlock (see components/ChatPanel.tsx).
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
    // Wrap markdown tables in a horizontal-scroll container so a wide table
    // (kept whole by .msg-body th/td word-break: keep-all) scrolls instead of
    // stretching the pane or mid-word-breaking a narrow first column.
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
        const imageNote =
            message.images && message.images.length
                ? `_[${message.images.length} image${message.images.length === 1 ? '' : 's'} attached]_\n\n`
                : '';
        return `## ${label}\n\n${imageNote}${message.content}`.trimEnd();
    });
    return redactSecrets(`# ${title}\n\n${blocks.join('\n\n')}\n`);
};

// Full-screen image viewer (click a sent image to confirm exactly what was
// attached). Mirrors the Chat section's Lightbox.
const Lightbox: React.FC<{ src: string; onClose: () => void }> = ({ src, onClose }) => {
    useEffect(() => {
        // CAPTURE phase + stopPropagation: while the lightbox is up, Escape belongs to IT alone. It is opened from
        // edit-and-resend boxes too, and without this the same keypress also reached that box's own Escape handler
        // (React's root listener, later in the event path) — one Escape closed the lightbox AND discarded the edit.
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [onClose]);

    return (
        <div className="lightbox" onClick={onClose}>
            <button type="button" className="lightbox-close" aria-label="Close" onClick={onClose}>
                ×
            </button>
            <img src={src} alt="" className="lightbox-img" onClick={(event) => event.stopPropagation()} />
        </div>
    );
};

// Kanban's transcript is a flat list of messages (no turn grouping), so the window's unit is
// one message. Module-level so the hook sees a stable function identity.
const kanbanMessageKey = (message: ChatMessage): string => message.id;
const NO_MESSAGES: ChatMessage[] = []; // stable identity: a fresh [] per render would re-run stick-to-bottom's effect

// Collapsible reasoning trace, mirroring the Chat section's Thinking block.
const PaneThinking: React.FC<{ text: string; durationMs?: number; live: boolean }> = ({ text, durationMs, live }) => {
    // 🔴 Mount CLOSED unless the trace is live. It used to mount OPEN and only fold in the
    // effect below, so every historic message of a long chat pushed its WHOLE reasoning trace
    // (often tens of KB) through the markdown parser, painted it, then threw it away a frame
    // later — the single biggest line item when a long chat opened, and a layout shift above
    // the viewport for every message mounted while scrolling up (see lib/useTranscriptWindow).
    const [open, setOpen] = useState(live);
    const bodyRef = useRef<HTMLDivElement>(null);

    // Fold the trace away once the model starts answering.
    useEffect(() => {
        if (!live) setOpen(false);
    }, [live]);

    // The body has a capped height (see .thinking-body), so a live trace needs
    // its own auto-scroll to keep the newest reasoning in view as it streams.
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

// "N columns · M cards" summary shown beside a board in the @ mention list.
const boardMentionMeta = (board: KanbanBoard): string => {
    const cards = board.columns.reduce((sum, column) => sum + column.cards.length, 0);
    const columnLabel = `${board.columns.length} ${board.columns.length === 1 ? 'column' : 'columns'}`;
    const cardLabel = `${cards} ${cards === 1 ? 'card' : 'cards'}`;
    return `${columnLabel} · ${cardLabel}`;
};

interface PaneComposerProps {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    canSubmit: boolean;
    placeholder?: string;
    autoFocus?: boolean;
    onEscape?: () => void;
    // Streaming + stop only apply to the main composer; the edit box can't edit
    // while a reply streams, so it never shows the stop button.
    isStreaming?: boolean;
    onStop?: () => void;
    className?: string;
    // Model + reasoning effort. Passed explicitly so the edit box can drive its
    // own copy without touching the pane's active model / effort selection.
    chat: KanbanChatProps;
    modelName: string;
    onModelChange: (value: string) => void;
    thinkingSupported: boolean;
    effortLevels: ThinkLevel[];
    effort: ThinkLevel;
    onEffortChange: (level: ThinkLevel) => void;
    // Optional "@" mention support — only the main composer wires these. When
    // onAttachBoard is set, "@" opens a board picker plus an "add a file" action,
    // and attached boards/files show as removable chips. excludeBoardId hides the
    // auto-attached active board (it's already in context).
    boards?: KanbanBoard[];
    excludeBoardId?: string | null;
    mentionBoards?: AttachedBoard[];
    onAttachBoard?: (board: AttachedBoard) => void;
    onRemoveBoard?: (id: string) => void;
    mentionFiles?: AttachedFile[];
    onAttachFile?: (file: AttachedFile) => void;
    onRemoveFile?: (id: string) => void;
    // Other code projects attachable via "@" for read-only context.
    recentProjects?: string[];
    attachedProjectRoots?: string[];
    onAttachProject?: (path: string) => void;
    onDetachProject?: (path: string) => void;
    // Image attachments — only wired when the active model supports vision.
    attachments?: Attachment[];
    onFiles?: (files: File[]) => void;
    onRemoveAttachment?: (id: string) => void;
    // Click an attached thumbnail to view it full-screen (the pane's lightbox) — the
    // same affordance as the Code composer's. Both live call sites pass it.
    onOpenImage?: (src: string) => void;
    visionSupported?: boolean;
}

// The Kanban composer, reused for both the bottom input and the inline
// edit-and-resend box. Textarea + @mention popover/chips (optional) + the
// reasoning/model controls + send (or stop) button.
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
    boards,
    excludeBoardId,
    mentionBoards,
    onAttachBoard,
    onRemoveBoard,
    mentionFiles,
    onAttachFile,
    onRemoveFile,
    recentProjects,
    attachedProjectRoots,
    onAttachProject,
    onDetachProject,
    attachments,
    onFiles,
    onRemoveAttachment,
    onOpenImage,
    visionSupported,
}) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const addBtnRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const [mentionDropUp, setMentionDropUp] = useState(true); // Default to opening upward (matches CSS)
    // Paid users get background web search always on — hide the globe toggle.
    const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
    const webToggleVisible = chat.webSearchAvailable && !paidCloud;

    // @mentions are inert unless onAttachBoard is wired (i.e. only the main input).
    const mentionsEnabled = !!onAttachBoard;
    const filesEnabled = !!onAttachFile;
    const projectsEnabled = !!onAttachProject && (recentProjects?.length ?? 0) > 0;
    // Once anything is attached, the chips take the spot above the input.
    const hasAttachedContext =
        (mentionBoards?.length ?? 0) > 0 || (mentionFiles?.length ?? 0) > 0 || (attachedProjectRoots?.length ?? 0) > 0;
    const [mentionToken, setMentionToken] = useState<MentionToken | null>(null);
    const [mentionIndex, setMentionIndex] = useState(0);
    // The same popover can also be opened by the "+" button (no "@" in the text).
    const [plusOpen, setPlusOpen] = useState(false);
    // Drill-down view inside the popover: null = the root category menu, 'project'
    // = the attachable-projects list. (Boards stay inline in the root menu, as
    // before — only projects need a second level because they share the menu with
    // boards + files.)
    const [plusView, setPlusView] = useState<'project' | null>(null);
    const [plusQuery, setPlusQuery] = useState('');

    // Popover is open via a typed "@" token OR the "+" button.
    const mentionOpen = mentionsEnabled && (mentionToken !== null || plusOpen);

    // Flip the mention popover direction based on available space. Default is
    // upward (bottom: calc(100% + 8px) in CSS). Flip to downward when there
    // isn't room above but there is room below (trigger near top of screen).
    useLayoutEffect(() => {
        if (!mentionOpen) return;
        const trigger = addBtnRef.current;
        const popover = popoverRef.current;
        if (!trigger || !popover) return;
        const margin = 8;
        const triggerRect = trigger.getBoundingClientRect();
        const popoverRect = popover.getBoundingClientRect();
        const spaceAbove = triggerRect.top - margin;
        const spaceBelow = window.innerHeight - (triggerRect.bottom + margin);
        // Default is upward; flip to downward when there's not enough room
        // above for the popover AND there is enough room below.
        if (spaceAbove < popoverRect.height && spaceBelow >= popoverRect.height) {
            setMentionDropUp(false);
        } else {
            setMentionDropUp(true);
        }
    }, [mentionOpen, plusView, plusQuery]);

    const mentionCandidates = useMemo(() => {
        if (!mentionOpen) return [];
        const excludeIds = [
            ...(excludeBoardId ? [excludeBoardId] : []),
            ...(mentionBoards ?? []).map((board) => board.id),
        ];
        return filterBoards(boards ?? [], mentionToken?.query ?? '', excludeIds);
    }, [mentionOpen, mentionToken, boards, excludeBoardId, mentionBoards]);

    // When opened by "+", close on an outside click or Escape (the textarea's own
    // handlers cover the "@" case). Reset the drill-down state on close.
    useEffect(() => {
        if (!plusOpen) return;
        const onDown = (event: MouseEvent) => {
            const target = event.target as Node;
            if (addBtnRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
            setPlusOpen(false);
            setPlusView(null);
            setPlusQuery('');
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                if (plusView) {
                    setPlusView(null);
                    setPlusQuery('');
                    return;
                }
                setPlusOpen(false);
            }
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [plusOpen, plusView]);

    // Projects available to attach: recent Code folders not already attached.
    const plusProjectCandidates = useMemo(() => {
        const attached = new Set(attachedProjectRoots ?? []);
        const available = (recentProjects ?? []).filter((path) => !attached.has(path));
        const trimmed = plusQuery.trim().toLowerCase();
        if (!trimmed) return available;
        return available.filter(
            (path) => baseName(path).toLowerCase().includes(trimmed) || path.toLowerCase().includes(trimmed),
        );
    }, [recentProjects, attachedProjectRoots, plusQuery]);

    const refreshMention = (text: string, caret: number) => {
        if (!mentionsEnabled) return;
        const token = detectMentionToken(text, caret);
        if (!token) {
            setMentionToken(null);
            return;
        }
        // Typing "@" opens the root category menu — reset any drill-down.
        setPlusView(null);
        setPlusQuery('');
        setMentionIndex(0);
        setMentionToken(token);
    };

    // Strip the in-text "@token" (used after picking anything from the popover).
    const stripMentionToken = () => {
        if (!mentionToken) return;
        const { text, caret } = replaceMentionToken(value, mentionToken, '');
        onChange(text);
        requestAnimationFrame(() => {
            const element = textareaRef.current;
            if (element) {
                element.focus();
                element.setSelectionRange(caret, caret);
            }
        });
    };

    const selectPlusProject = (path: string) => {
        onAttachProject?.(path);
        stripMentionToken();
        setMentionToken(null);
        setPlusOpen(false);
        setPlusView(null);
        setPlusQuery('');
    };

    const selectMentionBoard = (board: KanbanBoard) => {
        if (!onAttachBoard) return;
        onAttachBoard(toAttachedBoard(board));
        // If the picker was opened by typing "@", strip that token and restore the
        // caret; if opened by "+", there's no token to remove.
        if (mentionToken) {
            const { text, caret } = replaceMentionToken(value, mentionToken, '');
            onChange(text);
            requestAnimationFrame(() => {
                const element = textareaRef.current;
                if (element) {
                    element.focus();
                    element.setSelectionRange(caret, caret);
                }
            });
        }
        setMentionToken(null);
        setPlusOpen(false);
    };

    // The "add a file" action in the popover: drop any "@…" token, close the
    // popover, and open the OS file picker. Picked files are read in below.
    const openContextFilePicker = () => {
        if (mentionToken) {
            const { text } = replaceMentionToken(value, mentionToken, '');
            onChange(text);
        }
        setMentionToken(null);
        setPlusOpen(false);
        fileInputRef.current?.click();
    };

    const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const files = Array.from(event.clipboardData.files).filter(isImageFile);
        if (files.length > 0) {
            event.preventDefault();
            onFiles?.(files);
        }
    };

    // Route picked files: images go to the vision attach path, everything else is
    // read in as text context (silently skipping anything too large or binary).
    const handleContextFilePick = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const picked = Array.from(event.target.files ?? []);
        event.target.value = '';
        const images = picked.filter(isImageFile);
        if (images.length) onFiles?.(images);
        for (const file of picked) {
            if (isImageFile(file)) continue;
            const attached = await readFileAsContext(file);
            if (attached) onAttachFile?.(attached);
        }
    };

    // Auto-grow to a cap, then scroll internally — no manual resize handle.
    useAutosizeTextarea(textareaRef, value);

    // When opened for editing, focus and drop the caret at the end of the text.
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
            {mentionsEnabled && hasAttachedContext && (
                <div className="mention-chips">
                    {mentionBoards?.map((board) => (
                        <span key={board.id} className="mention-chip" title={board.name}>
                            <span className="mention-chip-at" aria-hidden="true">
                                @
                            </span>
                            <span className="mention-chip-name">{board.name}</span>
                            <button
                                type="button"
                                className="mention-chip-remove"
                                aria-label={`Remove ${board.name} from context`}
                                onClick={() => onRemoveBoard?.(board.id)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    {mentionFiles?.map((file) => (
                        <span key={file.id} className="mention-chip is-file" title={file.name}>
                            <span className="mention-chip-icon" aria-hidden="true">
                                <PaperclipIcon />
                            </span>
                            <span className="mention-chip-name">{file.name}</span>
                            <button
                                type="button"
                                className="mention-chip-remove"
                                aria-label={`Remove ${file.name} from context`}
                                onClick={() => onRemoveFile?.(file.id)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    {attachedProjectRoots?.map((path) => (
                        <span key={path} className="mention-chip is-file" title={path}>
                            <span className="mention-chip-icon" aria-hidden="true">
                                <FolderIcon />
                            </span>
                            <span className="mention-chip-name">{baseName(path)}</span>
                            <button
                                type="button"
                                className="mention-chip-remove"
                                aria-label={`Remove ${baseName(path)} from context`}
                                onClick={() => onDetachProject?.(path)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                </div>
            )}

            {attachments && attachments.length > 0 && (
                <div className="attachments">
                    {attachments.map((attachment) => (
                        <div key={attachment.id} className="attachment">
                            <img
                                src={attachment.dataUrl}
                                alt={attachment.name}
                                style={onOpenImage ? { cursor: 'zoom-in' } : undefined}
                                title={onOpenImage ? 'View full screen' : undefined}
                                onClick={onOpenImage ? () => onOpenImage(attachment.dataUrl) : undefined}
                            />
                            <button
                                type="button"
                                className="attachment-remove"
                                aria-label={`Remove ${attachment.name}`}
                                onClick={() => onRemoveAttachment?.(attachment.id)}
                            >
                                ×
                            </button>
                        </div>
                    ))}
                </div>
            )}

            <div className="composer-input-wrap">
                {mentionOpen && (
                    // Keep focus in the textarea on click so selection still works.
                    <div
                        ref={popoverRef}
                        className={`mention-popover ${plusView ? 'mention-popover-plus' : ''} ${mentionDropUp ? '' : 'drop-down'}`}
                        role={plusView ? 'listbox' : undefined}
                        onMouseDown={(event) => event.preventDefault()}
                    >
                        {plusView === 'project' ? (
                            <div className="plus-list">
                                <div className="plus-list-header">
                                    <button
                                        type="button"
                                        className="plus-back"
                                        onClick={() => {
                                            setPlusView(null);
                                            setPlusQuery('');
                                        }}
                                        aria-label="Back"
                                    >
                                        <ChevronLeftIcon />
                                    </button>
                                    <span>Add a code project</span>
                                </div>
                                <input
                                    type="text"
                                    className="plus-search"
                                    placeholder="Search projects…"
                                    value={plusQuery}
                                    onChange={(event) => setPlusQuery(event.target.value)}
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
                                        if (event.key === 'Escape') {
                                            event.preventDefault();
                                            setPlusView(null);
                                            setPlusQuery('');
                                        }
                                    }}
                                />
                                {plusProjectCandidates.length > 0 ? (
                                    plusProjectCandidates.map((path) => (
                                        <button
                                            type="button"
                                            key={`pp-${path}`}
                                            role="option"
                                            className="mention-row mention-row-project"
                                            onClick={() => selectPlusProject(path)}
                                        >
                                            <span className="mention-row-icon" aria-hidden="true">
                                                <FolderIcon />
                                            </span>
                                            <span className="mention-row-body">
                                                <span className="mention-row-name">{baseName(path)}</span>
                                                <span className="mention-row-meta">project</span>
                                            </span>
                                        </button>
                                    ))
                                ) : (
                                    <div className="mention-empty">No other projects available.</div>
                                )}
                            </div>
                        ) : (
                            <>
                                {filesEnabled && (
                                    <>
                                        <button
                                            type="button"
                                            className="mention-row mention-row-action"
                                            onClick={openContextFilePicker}
                                        >
                                            <span className="mention-row-action-icon" aria-hidden="true">
                                                <PaperclipIcon />
                                            </span>
                                            <span className="mention-row-name">Add a file from your computer…</span>
                                        </button>
                                        <div className="mention-popover-divider" role="separator" />
                                    </>
                                )}
                                {projectsEnabled && (
                                    <>
                                        <button
                                            type="button"
                                            className="mention-row mention-row-action mention-row-drill"
                                            onClick={() => setPlusView('project')}
                                        >
                                            <span className="mention-row-action-icon" aria-hidden="true">
                                                <FolderIcon />
                                            </span>
                                            <span className="mention-row-name">Add a code project</span>
                                            <span className="mention-row-chevron" aria-hidden="true">
                                                <ChevronRightIcon />
                                            </span>
                                        </button>
                                        <div className="mention-popover-divider" role="separator" />
                                    </>
                                )}
                                <div className="mention-popover-header">Your Kanban boards</div>
                                {mentionCandidates.length > 0 ? (
                                    mentionCandidates.map((board, index) => (
                                        <button
                                            type="button"
                                            key={board.id}
                                            role="option"
                                            aria-selected={index === mentionIndex}
                                            className={`mention-row ${index === mentionIndex ? 'active' : ''}`}
                                            onMouseEnter={() => setMentionIndex(index)}
                                            onClick={() => selectMentionBoard(board)}
                                        >
                                            <span className="mention-row-name">{board.name}</span>
                                            <span className="mention-row-meta">{boardMentionMeta(board)}</span>
                                        </button>
                                    ))
                                ) : (
                                    <div className="mention-empty">
                                        {(boards?.length ?? 0) === 0 ? 'No projects yet.' : 'No other boards to attach.'}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                )}
                <textarea
                    ref={textareaRef}
                    className="composer-input"
                    {...PLAIN_TEXT_ENTRY_PROPS}
                    placeholder={placeholder}
                    rows={1}
                    value={value}
                    onChange={(event) => {
                        onChange(event.target.value);
                        refreshMention(event.target.value, event.target.selectionStart);
                    }}
                    onClick={(event) => refreshMention(value, event.currentTarget.selectionStart)}
                    onBlur={() => setMentionToken(null)}
                    onPaste={handlePaste}
                    onKeyDown={(event) => {
                        // Prevent arrow keys from inserting control characters at boundaries
                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                event.preventDefault();
                                return;
                            }
                            if (
                                target.selectionStart === target.value.length &&
                                target.selectionEnd === target.value.length &&
                                event.key === 'ArrowRight'
                            ) {
                                event.preventDefault();
                                return;
                            }
                        }
                        if (mentionOpen) {
                            if (event.key === 'ArrowDown') {
                                event.preventDefault();
                                setMentionIndex((i) => (mentionCandidates.length ? (i + 1) % mentionCandidates.length : 0));
                                return;
                            }
                            if (event.key === 'ArrowUp') {
                                event.preventDefault();
                                setMentionIndex((i) =>
                                    mentionCandidates.length ? (i - 1 + mentionCandidates.length) % mentionCandidates.length : 0,
                                );
                                return;
                            }
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                setMentionToken(null);
                                return;
                            }
                            // Enter/Tab pick the highlighted board; with no matches they
                            // fall through to the normal handlers below.
                            if (
                                ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') &&
                                mentionCandidates.length > 0
                            ) {
                                event.preventDefault();
                                selectMentionBoard(mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)]);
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
                    {(mentionsEnabled || visionSupported) && (
                        <button
                            ref={addBtnRef}
                            type="button"
                            className="composer-add-btn"
                            title={mentionsEnabled ? 'Add a board or file as context' : 'Attach image'}
                            aria-label={mentionsEnabled ? 'Add context' : 'Attach image'}
                            aria-haspopup={mentionsEnabled ? 'listbox' : undefined}
                            aria-expanded={mentionsEnabled ? mentionOpen : undefined}
                            onClick={() => {
                                if (mentionsEnabled) setPlusOpen((open) => !open);
                                else fileInputRef.current?.click();
                            }}
                        >
                            <PlusIcon />
                        </button>
                    )}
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

            {filesEnabled && <input ref={fileInputRef} type="file" multiple hidden onChange={handleContextFilePick} />}
        </form>
    );
};

// Per-step glyph: a hollow dot while pending, a spinner while running, a check
// when done, a cross on error.
const PlanStepIcon: React.FC<{ status: MessagePlan['steps'][number]['status']; active?: boolean }> = ({
    status,
    active = true,
}) => {
    if (status === 'done') {
        return (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        );
    }
    if (status === 'error') {
        return (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
        );
    }
    if (status === 'running') {
        // The spin animation only while the TURN is live — a step left "running"
        // when the turn ended renders as the same arc, static (it used to spin
        // forever). Mirrors the Code pane's copy.
        return (
            <svg className={active ? 'plan-spinner' : undefined} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
        );
    }
    return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5" stroke="currentColor" strokeWidth="1.5" opacity="0.5" />
        </svg>
    );
};

// The agent's to-do list for a complex board build, ticked off live as each step
// lands (see useKanbanChat's applyPlan). `active` = the owning turn is running.
const PlanChecklist: React.FC<{ plan: MessagePlan; active?: boolean }> = ({ plan, active }) => (
    <div className="plan-checklist">
        <div className="plan-title">{plan.title || 'Plan'}</div>
        <ul className="plan-steps">
            {plan.steps.map((step, index) => (
                <li key={index} className={`plan-step is-${step.status}`}>
                    <span className="plan-step-icon" aria-hidden="true">
                        <PlanStepIcon status={step.status} active={active} />
                    </span>
                    <span className="plan-step-label">{step.label}</span>
                </li>
            ))}
        </ul>
    </div>
);

// The edit-and-resend wiring for one user message: its draft text plus the model
// + reasoning effort the resend should use (seeded from the pane when editing opens).
interface PaneEdit {
    text: string;
    attachments: Attachment[];
    model: string;
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    thinkingSupported: boolean;
    visionSupported: boolean;
    onText: (text: string) => void;
    onAddFiles: (files: File[]) => void;
    onRemoveAttachment: (id: string) => void;
    onModel: (model: string) => void;
    onEffortChange: (level: ThinkLevel) => void;
    onSubmit: () => void;
    onCancel: () => void;
}

interface PaneMessageProps {
    message: ChatMessage;
    streaming: boolean;
    // False while a reply streams — editing is blocked until the turn finishes.
    canEdit: boolean;
    editing: boolean;
    chat: KanbanChatProps;
    edit: PaneEdit;
    onStartEdit: (id: string, content: string, images: string[]) => void;
    onPreview: (content: string, images?: string[]) => void;
    onAnswer?: (answer: string) => void;
    onOpenImage?: (src: string) => void;
}

const PaneMessage: React.FC<PaneMessageProps> = ({
    message,
    streaming,
    canEdit,
    editing,
    chat,
    edit,
    onStartEdit,
    onPreview,
    onAnswer,
    onOpenImage,
}) => {
    const [copied, setCopied] = useState(false);
    const editWrapRef = useRef<HTMLDivElement>(null);

    // Clicking outside the edit box cancels — same affordance as the Chat section's
    // edit composer (Escape is handled on the textarea inside PaneComposer).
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
                <article className="msg user editing" {...{ [UNIT_KEY_ATTR]: message.id }}>
                    <div ref={editWrapRef}>
                        <PaneComposer
                            className="kanban-chat-edit"
                            value={edit.text}
                            onChange={edit.onText}
                            onSubmit={edit.onSubmit}
                            canSubmit={edit.text.trim().length > 0 || edit.attachments.length > 0}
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
                            attachments={edit.attachments}
                            onFiles={edit.onAddFiles}
                            onRemoveAttachment={edit.onRemoveAttachment}
                            onOpenImage={onOpenImage}
                            visionSupported={edit.visionSupported}
                        />
                    </div>
                </article>
            );
        }
        const imagesEl =
            message.images && message.images.length > 0 ? (
                <div className="msg-images">
                    {message.images.map((src, index) => (
                        <img
                            key={index}
                            src={src}
                            alt=""
                            className="msg-image"
                            title="View full screen"
                            onClick={(event) => {
                                event.stopPropagation();
                                onOpenImage?.(src);
                            }}
                        />
                    ))}
                </div>
            ) : null;

        return (
            <article className="msg user" {...{ [UNIT_KEY_ATTR]: message.id }}>
                <div
                    className="msg-bubble kanban-chat-bubble"
                    role="button"
                    tabIndex={0}
                    title={canEdit ? 'Click to edit & resend' : 'Click to view'}
                    onClick={() => {
                        if (canEdit) onStartEdit(message.id, message.content, message.images ?? []);
                        else onPreview(message.content, message.images ?? []);
                    }}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            if (canEdit) onStartEdit(message.id, message.content, message.images ?? []);
                            else onPreview(message.content, message.images ?? []);
                        }
                    }}
                >
                    {imagesEl}
                    {message.content}
                </div>
            </article>
        );
    }

    const hasContent = message.content.length > 0;
    // While a plan checklist is running, it stands in for the typing indicator.
    const showTyping = streaming && !hasContent && !message.thinking && !message.plan;

    const copy = async () => {
        if (await copyToClipboard(message.content)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    return (
        <article className="msg assistant" {...{ [UNIT_KEY_ATTR]: message.id }}>
            <div className="msg-role">{modelDisplayName(message.model)}</div>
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
            {message.plan && message.plan.steps.length > 0 && <PlanChecklist plan={message.plan} active={streaming} />}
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

const KanbanChatPane: React.FC<KanbanChatPaneProps> = ({ chat, kanban, engine, recentProjects }) => {
    const { activeConversation } = engine;
    // The composer draft persists across section switches and conversation
    // switches — without this, anything typed but not sent is lost the moment
    // the pane unmounts (e.g. switching to Chat and back). Keyed per-conversation.
    const draftKey = `kanban:${activeConversation?.id ?? 'none'}`;
    const [input, setInput] = usePersistedDraft(draftKey);
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    const [isDraggingFiles, setIsDraggingFiles] = useState(false);
    const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
    // Read-only preview of a past user message opened while an agent is working.
    const [previewMessage, setPreviewMessage] = useState<{ content: string; images?: string[] } | null>(null);
    const dragDepth = useRef(0);
    // Inline edit-and-resend: which user message is open for editing, its draft,
    // and the model + reasoning the resend should use (seeded when editing opens,
    // then diverging independently of the pane's active settings).
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editText, setEditText] = useState('');
    // Images on the message being edited — seeded from the original so they stay
    // visible (and attached) through an edit-and-resend. Mirrors ChatPanel's flow.
    const [editAttachments, setEditAttachments] = useState<Attachment[]>([]);
    const [editModel, setEditModel] = useState(engine.modelName);
    const [editEffort, setEditEffort] = useState<ThinkLevel>(engine.effort);
    const [convCopied, setConvCopied] = useState(false);
    // 🔴 A lazy stub's messages are still on disk: paint the engine's display-only TAIL (or
    // nothing) meanwhile — never the empty welcome — and keep Copy chat off until the real
    // transcript lands. See CodeChatEngine.activeTailPreview; the stub itself is untouched.
    const historyPending =
        !!activeConversation && activeConversation.messagesLoaded === false && (activeConversation.messageCount ?? 1) > 0;
    const tailPreview = historyPending ? (engine.activeTailPreview ?? null) : null;
    const messages: ChatMessage[] = historyPending ? (tailPreview?.messages ?? NO_MESSAGES) : (activeConversation?.messages ?? NO_MESSAGES);
    const isEmpty = messages.length === 0 && !historyPending;
    const boardName = kanban.activeBoard?.name ?? null;

    const activeModelInfo = chat.models.find((m) => m.name === engine.modelName);
    const mlxActive = activeModelInfo ? isMlxModel(activeModelInfo) : false;
    // MLX models may not process images (a reported Ollama bug), but we still
    // allow image attach and send the pixels anyway — Ollama may fix this in the
    // future. The composer shows a warning note (MLX_IMAGE_WARNING) instead of
    // gating vision off. The note auto-hides after ~3s so it informs without
    // lingering; re-arms when the active model flips to an MLX build, clears
    // when it leaves.
    const [mlxNoteVisible, setMlxNoteVisible] = useState(false);
    useEffect(() => {
        if (!mlxActive) {
            setMlxNoteVisible(false);
            return;
        }
        setMlxNoteVisible(true);
        const timer = window.setTimeout(() => setMlxNoteVisible(false), 3000);
        return () => window.clearTimeout(timer);
    }, [mlxActive]);
    const visionSupported = modelSupportsCapability(
        engine.modelName,
        'vision',
        chat.models,
        chat.cloudCapabilityModels ?? chat.cloudModels,
    );

    const handleAddImages = async (files: File[]) => {
        const imageFiles = files.filter(isImageFile);
        if (!imageFiles.length || !visionSupported) return;
        for (const file of imageFiles) {
            const attachment = await fileToAttachment(file);
            setAttachments((prev) => [...prev, attachment]);
        }
    };
    const handleRemoveAttachment = (id: string) => {
        setAttachments((prev) => prev.filter((a) => a.id !== id));
    };

    const dragHasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
    const handleDragEnter = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        // Cancel dragenter too — Safari/WKWebView (Tauri's engine) only treats an
        // element as a valid drop target when both dragenter and dragover are
        // canceled, so without this the drop never fires in the desktop app.
        event.preventDefault();
        dragDepth.current += 1;
        if (dragDepth.current === 1) setIsDraggingFiles(true);
    };
    const handleDragOver = (event: React.DragEvent) => {
        if (dragHasFiles(event)) event.preventDefault();
    };
    const handleDragLeave = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) {
            dragDepth.current = 0;
            setIsDraggingFiles(false);
        }
    };
    const handleDrop = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setIsDraggingFiles(false);
        void handleAddImages(Array.from(event.dataTransfer.files));
    };

    // Whether the edit composer's chosen model can reason (gates its effort
    // selector, independent of the pane's active model) — and whether it can see
    // images (gates adding NEW images while editing; existing ones stay visible).
    const editModelInfo = chat.models.find((model) => model.name === editModel);
    // Cloud (OpenRouter) models aren't in the local list — treat them as
    // thinking-capable so the effort selector renders for them too.
    const editThinkingSupported =
        (editModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(editModel);
    const editEffortLevels: ThinkLevel[] = editThinkingSupported
        ? (editModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max'])
        : [];
    const editVisionSupported = modelSupportsCapability(
        editModel,
        'vision',
        chat.models,
        chat.cloudCapabilityModels ?? chat.cloudModels,
    );

    const { ref: threadRef, handleScroll: handleThreadScroll, stick: stickToLatest, jumpVisible, jumpToBottom } = useStickToBottom<HTMLDivElement>(
        [messages, engine.isStreaming],
        activeConversation?.id,
    );

    // 🔴 Mount only the TAIL of a long transcript (lib/transcriptWindow.ts); earlier messages
    // mount as the user scrolls toward them. RENDERING only — `messages` is untouched.
    const messageWindow = useTranscriptWindow({
        units: messages,
        keyOf: kanbanMessageKey,
        weightOf: messageWeight,
        resetKey: activeConversation?.id,
        scrollRef: threadRef,
        policy: MESSAGE_WINDOW,
    });
    const lastMessageId = messages.length ? messages[messages.length - 1].id : null;

    // Drop any in-progress edit when the active conversation changes — the open
    // editingId belongs to the chat we just left.
    useEffect(() => {
        setEditingId(null);
        setEditText('');
        setAttachments([]);
    }, [activeConversation?.id]);

    // Drop pending images if the active model loses vision support.
    useEffect(() => {
        if (!visionSupported && attachments.length > 0) setAttachments([]);
    }, [visionSupported]); // eslint-disable-line react-hooks/exhaustive-deps

    // Nothing may be sent while the chat's history is still being READ (see historyPending above):
    // the engine would wait for the whole transcript before the message appeared. Typing stays on.
    const canSend = (input.trim().length > 0 || attachments.length > 0) && !engine.isStreaming && !historyPending;

    const handleSend = () => {
        if (!canSend) return;
        const text = input;
        const images = attachments.map((a) => a.dataUrl);
        setInput('');
        clearPersistedDraft(draftKey);
        setAttachments([]);
        stickToLatest();
        void engine.send(text, images.length ? images : undefined);
    };

    const startEdit = (id: string, content: string, images: string[]) => {
        setEditingId(id);
        setEditText(content);
        setEditAttachments(images.map((dataUrl, index) => ({ id: `edit-${index}-${id}`, dataUrl, name: '' })));
        // Snapshot this chat's current model + reasoning so the edit starts where the
        // main composer is, then diverges independently.
        setEditModel(engine.modelName);
        setEditEffort(engine.effort);
    };
    const cancelEdit = () => {
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
    };
    // Add/remove images while editing (mirrors the main composer's attach flow).
    const handleAddEditImages = async (files: File[]) => {
        const imageFiles = files.filter(isImageFile);
        if (!imageFiles.length || !editVisionSupported) return;
        for (const file of imageFiles) {
            const attachment = await fileToAttachment(file);
            setEditAttachments((prev) => [...prev, attachment]);
        }
    };
    const handleRemoveEditAttachment = (id: string) => {
        setEditAttachments((prev) => prev.filter((a) => a.id !== id));
    };
    const submitEdit = () => {
        if (!editingId || (editText.trim().length === 0 && editAttachments.length === 0)) return;
        const id = editingId;
        const text = editText;
        const images = editAttachments.map((attachment) => attachment.dataUrl);
        const model = editModel;
        const think = editThinkingSupported ? editEffort : undefined;
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
        stickToLatest();
        void engine.editMessage(id, text, { model, think }, images.length > 0 ? images : undefined);
    };

    const usage = engine.tokenUsage;
    const pct = usage.limit > 0 ? Math.round((usage.used / usage.limit) * 100) : 0;

    // Context-breakdown popover: click the token gauge to see what's in the next
    // request. Outside-click / Escape close it.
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

    // Project selector (bottom-left of the composer). The board pane shows
    // kanban.activeBoard, so that id is the "project the user is in".
    const handleSelectProject = (boardId: string | null) => {
        // Re-point the active chat at the chosen project (this also follows the board
        // pane and drops "@" context); then sync the board pane — moveConversationToBoard
        // skips that step for the null ("no project") case, so do it unconditionally.
        if (engine.activeConversation) {
            engine.moveConversationToBoard(engine.activeConversation.id, boardId);
        }
        kanban.setActiveBoardId(boardId);
    };
    const handleCreateProject = (name: string) => {
        // createBoard seeds a blank To Do + Done board and makes it active; bind the
        // current chat to it so the new project owns this conversation.
        const board = kanban.createBoard(name);
        if (engine.activeConversation) {
            engine.moveConversationToBoard(engine.activeConversation.id, board.id);
        }
        kanban.setActiveBoardId(board.id);
    };

    return (
        <section
            className="kanban-chat-pane"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {/* A draggable strip across the top so the window can be moved by grabbing
                the chat column — the library and board already allow this. Content
                flows below it, so the transcript and composer stay interactive. Also
                hosts the whole-conversation copy, mirroring Chat's topbar "Copy chat". */}
            <div className="kanban-chat-titlebar" data-tauri-drag-region>
                <div className="kanban-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
                {messages.length > 0 && !historyPending && (
                    <button
                        type="button"
                        className={`topbar-action kanban-copy-chat ${convCopied ? 'copied' : ''}`}
                        onClick={async () => {
                            const markdown = conversationToMarkdown(
                                activeConversation?.title ?? 'Kanban chat',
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
                        <span>{convCopied ? 'Copied' : 'Copy chat'}</span>
                    </button>
                )}
            </div>
            {isDraggingFiles && (
                <div className="drop-overlay">
                    <div className="drop-card">
                        <ImageIcon />
                        <span>
                            {visionSupported
                                ? 'Drop images to attach'
                                : mlxActive
                                  ? 'Images may not work on MLX models'
                                  : `${engine.modelName} can't see images`}
                        </span>
                    </div>
                </div>
            )}
            <div className="kanban-chat-thread" ref={threadRef} onScroll={handleThreadScroll}>
                {isEmpty ? (
                    <div className="kanban-chat-welcome">
                        <h1>Kanban Agent</h1>
                        <p>
                            {boardName ? (
                                <>
                                    Tell Kanban Agent what to create, edit, or delete in this project. Or tell it to
                                    create a new project.
                                </>
                            ) : (
                                <>Tell Kanban Agent to create a new project, or open one to start editing it.</>
                            )}
                        </p>
                    </div>
                ) : (
                    <div className={`kanban-chat-messages${historyPending ? ' transcript-preview' : ''}`} aria-busy={historyPending || undefined} inert={historyPending || undefined}>
                        <TranscriptEarlier
                            hiddenCount={messageWindow.hiddenCount}
                            loadingHistory={
                                (tailPreview !== null && earlierCount(tailPreview) > 0) || (historyPending && messages.length === 0)
                            }
                            onShow={messageWindow.showEarlier}
                        />
                        {messageWindow.visible.map((message) => (
                            <PaneMessage
                                key={message.id}
                                message={message}
                                streaming={engine.isStreaming && message.id === lastMessageId}
                                canEdit={!engine.isStreaming}
                                editing={editingId === message.id}
                                chat={chat}
                                edit={{
                                    text: editText,
                                    attachments: editAttachments,
                                    model: editModel,
                                    effort: editEffort,
                                    effortLevels: editEffortLevels,
                                    thinkingSupported: editThinkingSupported,
                                    visionSupported: editVisionSupported,
                                    onText: setEditText,
                                    onAddFiles: handleAddEditImages,
                                    onRemoveAttachment: handleRemoveEditAttachment,
                                    onModel: setEditModel,
                                    onEffortChange: setEditEffort,
                                    onSubmit: submitEdit,
                                    onCancel: cancelEdit,
                                }}
                                onStartEdit={startEdit}
                                onPreview={(content, images) => setPreviewMessage({ content, images })}
                                onAnswer={engine.answerActive}
                                onOpenImage={setLightboxSrc}
                            />
                        ))}
                    </div>
                )}
            </div>

            {mlxNoteVisible && (
                <div className="composer-note">
                    {MLX_IMAGE_WARNING} The image is still attached in case Ollama fixes this bug in the future.
                </div>
            )}

            {/* 🔴 Mid-turn queued messages: visible instantly, drained into a
                follow-up turn when the live one ends (the anti-drop fix). */}
            <QueuedMessages
                messages={engine.queuedMessages}
                onCancel={engine.cancelQueued}
                onSendNow={engine.sendQueuedNow}
                onOpenImage={setLightboxSrc}
            />

            <PaneComposer
                className="kanban-chat-composer"
                value={input}
                onChange={setInput}
                onSubmit={handleSend}
                canSubmit={canSend}
                placeholder={historyPending ? 'Loading this conversation…' : engine.isActiveAwaiting ? 'Answer the question…' : 'Your message…'}
                isStreaming={engine.isStreaming}
                onStop={engine.stop}
                chat={chat}
                modelName={engine.modelName}
                onModelChange={engine.setModelName}
                thinkingSupported={engine.thinkingSupported}
                effortLevels={engine.effortLevels}
                effort={engine.effort}
                onEffortChange={engine.setEffort}
                boards={kanban.boards}
                excludeBoardId={kanban.activeBoardId}
                mentionBoards={engine.attachedBoards}
                onAttachBoard={engine.attachBoard}
                onRemoveBoard={engine.removeBoard}
                mentionFiles={engine.attachedFiles}
                onAttachFile={engine.attachFile}
                onRemoveFile={engine.removeFile}
                recentProjects={recentProjects}
                attachedProjectRoots={engine.attachedProjectRoots}
                onAttachProject={engine.attachProject}
                onDetachProject={engine.detachProject}
                attachments={attachments}
                onFiles={handleAddImages}
                onRemoveAttachment={handleRemoveAttachment}
                onOpenImage={setLightboxSrc}
                visionSupported={visionSupported}
            />

            <div className="kanban-chat-hint">
                {/* The project selector sits on its own line BELOW the composer, on
                    the left, mirroring the token count on the right — plain text, no
                    chip/button background (see .kanban-chat-hint .project-trigger). */}
                <ProjectSelector
                    boards={kanban.boards}
                    currentBoardId={kanban.activeBoardId}
                    onSelect={handleSelectProject}
                    onCreate={handleCreateProject}
                />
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

            {lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
            {previewMessage && (
                <MessagePreviewOverlay
                    content={previewMessage.content}
                    images={previewMessage.images}
                    onClose={() => setPreviewMessage(null)}
                />
            )}
        </section>
    );
};

export default KanbanChatPane;
