import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ModelSelector from '../../components/ModelSelector';
import EffortSelector from '../../components/EffortSelector';
import { GlobeIcon } from '../../components/ChatPanel';
import { detectMentionToken, filterBoards, replaceMentionToken, type MentionToken } from '../../lib/mentions';
import { readFileAsContext, type AttachedFile } from '../../lib/files';
import { PLAIN_TEXT_ENTRY_PROPS } from '../../lib/plainTextEntry';
import { isImageFile, type Attachment } from '../../lib/images';
import { isPaidCloudUser } from '../../lib/cloud';
import type { ThinkLevel } from '../../lib/ollama';
import type { KanbanBoard } from '../../kanban/types';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import type { CodeMode } from '../codeEngineTypes';
import { COMPACT_SLASH_COMMAND } from '../codeEngineTypes';
import ComposerContextChips from './ComposerContextChips';
import ComposerContextPicker from './ComposerContextPicker';
import ModeSelector, { MODE_OPTIONS } from './ModeSelector';
import { baseName } from './format';
import { visibleModes } from '../../lib/modeVisibility';
import { PlusIcon, SendIcon, StopIcon } from './icons';
import '../../lib/mentions.css';
import { useAutosizeTextarea } from '../../lib/autosizeTextarea';

// Composer: textarea + (optional) +/@ context picker + reasoning pill + (optional)
// mode pill + model selector + send/stop. The rich extras turn on only when their
// props are supplied (the main composer); the edit-in-place composer omits them.
interface ComposerProps {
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
    // Reasoning effort selector (thinking models only). levels is empty for
    // non-thinking models, in which case the selector isn't rendered.
    effortLevels: ThinkLevel[];
    thinkLevel: ThinkLevel | undefined;
    onEffortChange: (level: ThinkLevel) => void;
    // Context attachment (+ / @) — Kanban boards and files picked from the computer.
    mentionsEnabled?: boolean;
    boards?: KanbanBoard[];
    attachedBoardIds?: string[];
    onAttachBoard?: (id: string) => void;
    onDetachBoard?: (id: string) => void;
    // Files picked from the user's computer (content captured at attach time).
    contextFiles?: AttachedFile[];
    onAddContextFiles?: (files: AttachedFile[]) => void;
    onRemoveContextFile?: (id: string) => void;
    // Other code projects attachable to this chat for read-only context.
    projectRoot: string | null;
    recentProjects: string[];
    attachedProjectRoots?: string[];
    onAttachProject?: (path: string) => void;
    onDetachProject?: (path: string) => void;
    // Agent/Plan/Ask mode pill.
    mode?: CodeMode;
    onModeChange?: (mode: CodeMode) => void;
    // Restrict the modes offered (pill + slash palette) — Remix has no
    // Orchestrate/Launch. Absent = every mode.
    allowedModes?: readonly CodeMode[];
    // Manual compaction, offered in the slash palette as '/compact' — the SAME
    // engine entry point (compactNow) the token gauge's Compact button calls.
    // Optional: composers without a compaction-capable engine just omit the item.
    onCompact?: () => void;
    // "Work through board" runner (shown when a board is attached).
    boardAttached?: boolean;
    onStartBoardRun?: () => void;
    // Image attachments (drag-drop / paste).
    attachments?: Attachment[];
    onAddImages?: (files: File[]) => void;
    onRemoveAttachment?: (id: string) => void;
    // Click an attached thumbnail to view it full-screen (lightbox).
    onOpenImage?: (src: string) => void;
}

// Every mode value, in the canonical order — DERIVED from MODE_OPTIONS (never hand-listed), the
// list the user's "hidden modes" setting is applied to (lib/modeVisibility.ts).
const ALL_MODE_VALUES: CodeMode[] = MODE_OPTIONS.map((option) => option.value);

// One entry in the composer's slash palette: a MODE switch (from the shared
// MODE_OPTIONS array — the same source the pane's whole-input check derives
// from) or a non-mode COMMAND like '/compact'. `run` is what Enter/Tab/click
// executes; the "/word" token is removed either way, so a command can never
// leave its text behind and a mode switch never sends the token as a message.
interface SlashItem {
    value: string;
    name: string;
    sub: string;
    run: () => void;
    isCommand?: boolean;
}

// React.memo so the Composer (the textarea + controls) does NOT re-render when
// the parent CodeChatPane re-renders on every sub-agent token / runStatusById
// change — only when one of ITS props actually changes. This is the primary fix
// for Orchestrate input lag: with 3 sub-agents streaming, the pane re-renders
// ~3× the normal rate, and an unmemoized composer re-rendered each time, so the
// textarea's keystroke handler competed with full-tree reconciliation for the
// main thread and letters appeared noticeably after typing. The stable
// empty-array constants in useChat + the useCallback'd handlers in the pane
// keep prop identity stable so this memo can actually short-circuit.
const Composer = React.memo(function Composer({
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
    effortLevels,
    thinkLevel,
    onEffortChange,
    mentionsEnabled = false,
    boards,
    attachedBoardIds,
    onAttachBoard,
    onDetachBoard,
    contextFiles,
    onAddContextFiles,
    onRemoveContextFile,
    projectRoot,
    recentProjects,
    attachedProjectRoots,
    onAttachProject,
    onDetachProject,
    mode,
    onModeChange,
    allowedModes,
    onCompact,
    boardAttached = false,
    onStartBoardRun,
    attachments,
    onAddImages,
    onRemoveAttachment,
    onOpenImage,
}: ComposerProps) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // Paid users get background web search always on — hide the globe toggle.
    const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
    const webToggleVisible = chat.webSearchAvailable && !paidCloud;
    const popoverRef = useRef<HTMLDivElement>(null);
    const addBtnRef = useRef<HTMLButtonElement>(null);
    const contextFileInputRef = useRef<HTMLInputElement>(null);
    const [mentionToken, setMentionToken] = useState<MentionToken | null>(null);
    const [plusOpen, setPlusOpen] = useState(false);
    const [mentionDropUp, setMentionDropUp] = useState(true); // Default to opening upward (matches CSS)
    // When the user clicks the "+" button, the popover shows a root menu. Picking a
    // category drills into a searchable list view. `null` means the root menu.
    const [plusView, setPlusView] = useState<'board' | 'project' | null>(null);
    const [plusQuery, setPlusQuery] = useState('');
    const plusSearchRef = useRef<HTMLInputElement>(null);
    const [slashIndex, setSlashIndex] = useState(0);
    const [slashDismissed, setSlashDismissed] = useState(false);
    const [slashDropUp, setSlashDropUp] = useState(true); // Default to opening upward (matches CSS)
    // The "/word" token under the caret, so the mode-switch popover can appear
    // anywhere in the input — not just when the whole field is "/word". Mirrors
    // the mention-token model: a "/" only starts a token at the start of the
    // input or after whitespace (so "src/lib/foo" or "http://" never trigger).
    const [slashToken, setSlashToken] = useState<{ query: string; start: number; end: number } | null>(null);

    const mentionOpen = mentionsEnabled && (mentionToken !== null || plusOpen);

    // Slash-command palette: a "/word" token under the caret (anywhere in the
    // input, not just when the whole field is "/word") suggests the Agent/Plan/Ask
    // modes filtered by what's typed — plus the whole-input COMMANDS that are not
    // modes ('/compact'). Enter/Tab applies the highlighted one — switching mode
    // (or running the command) and removing just that token, never sending a
    // message. Mutually exclusive with the @/+ mention popover.
    const slashEnabled = Boolean(mode && onModeChange);
    const slashQuery = slashEnabled && slashToken ? slashToken.query.toLowerCase() : null;
    // 🔴 Which modes the menu OFFERS: the surface's own restriction (Remix has no
    // Orchestrate/Launch) minus the ones the user hid in Settings → Agents. Hiding is about
    // the MENU only — the pane's typed-command check still derives from the whole of
    // MODE_OPTIONS, so a full `/launch` + Enter still switches (and is never sent to the
    // model as a message), and the pill below always keeps the chat's CURRENT mode.
    const hiddenModes = chat.hiddenCodeModes;
    const paletteModes = useMemo(
        () => visibleModes(ALL_MODE_VALUES, hiddenModes, { allowed: allowedModes }),
        [hiddenModes, allowedModes],
    );
    const selectorModes = useMemo(
        () => visibleModes(ALL_MODE_VALUES, hiddenModes, { allowed: allowedModes, keep: mode }),
        [hiddenModes, allowedModes, mode],
    );
    const slashItems = useMemo<SlashItem[]>(() => {
        if (slashQuery === null) return [];
        const items: SlashItem[] = MODE_OPTIONS.filter(
            (option) => option.value.startsWith(slashQuery) && paletteModes.includes(option.value),
        ).map(
            (option) => ({
                value: option.value,
                name: option.name,
                sub: option.sub,
                run: () => onModeChange?.(option.value),
            }),
        );
        // The non-mode commands. '/compact' runs the engine's manual compaction —
        // the same entry point the token gauge's Compact button calls, so the two
        // affordances can never do different things.
        if (onCompact && COMPACT_SLASH_COMMAND.slice(1).startsWith(slashQuery)) {
            items.push({
                value: COMPACT_SLASH_COMMAND.slice(1),
                name: 'Compact',
                sub: 'Summarize older messages (tool results included) — sends nothing',
                run: onCompact,
                isCommand: true,
            });
        }
        return items;
    }, [slashQuery, onModeChange, onCompact, paletteModes]);
    const slashOpen = slashItems.length > 0 && !slashDismissed && !mentionOpen;
    // The highlighted row — decides the header verb ("Switch mode" vs "Command").
    const slashActive = slashItems[Math.min(slashIndex, Math.max(0, slashItems.length - 1))];
    // Reset the highlight (and un-dismiss) whenever the typed command changes.
    useEffect(() => {
        setSlashIndex(0);
        setSlashDismissed(false);
    }, [slashQuery]);

    const applySlash = (item: SlashItem) => {
        item.run();
        // Remove just the "/word" token, keeping anything else the user typed, and
        // land the caret right after the removed span. Collapses any double space
        // left behind so the remaining text stays tidy.
        if (slashToken) {
            let next = value.slice(0, slashToken.start) + value.slice(slashToken.end);
            const leftSpace = slashToken.start > 0 && /\s/.test(value[slashToken.start - 1]);
            const rightSpace = slashToken.start < next.length && /\s/.test(next[slashToken.start]);
            if (leftSpace && rightSpace) next = next.slice(0, slashToken.start) + next.slice(slashToken.start + 1);
            const caret = Math.min(slashToken.start, next.length);
            onChange(next);
            requestAnimationFrame(() => {
                const element = textareaRef.current;
                if (element) {
                    element.focus();
                    element.setSelectionRange(caret, caret);
                }
            });
        } else {
            onChange('');
        }
        setSlashToken(null);
        setSlashIndex(0);
        setSlashDismissed(false);
        requestAnimationFrame(() => textareaRef.current?.focus());
    };

    useAutosizeTextarea(textareaRef, value);

    useLayoutEffect(() => {
        if (!autoFocus) return;
        const element = textareaRef.current;
        if (!element) return;
        element.focus();
        const end = element.value.length;
        element.setSelectionRange(end, end);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Close the popover on an outside click and reset drill-down state when it closes.
    useEffect(() => {
        if (!mentionOpen) {
            setPlusView(null);
            setPlusQuery('');
            return;
        }
        const onPointer = (event: MouseEvent) => {
            const target = event.target as Node;
            if (
                popoverRef.current &&
                !popoverRef.current.contains(target) &&
                addBtnRef.current &&
                !addBtnRef.current.contains(target)
            ) {
                setPlusOpen(false);
                setMentionToken(null);
            }
        };
        document.addEventListener('mousedown', onPointer);
        return () => document.removeEventListener('mousedown', onPointer);
    }, [mentionOpen]);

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

    // Flip the slash popover direction based on available space.
    useLayoutEffect(() => {
        if (!slashOpen) return;
        const trigger = textareaRef.current;
        const popover = popoverRef.current;
        if (!trigger || !popover) return;
        // For slash, we need to find the actual trigger position (the / token)
        // For simplicity, use the textarea's position as the anchor
        const margin = 8;
        const triggerRect = trigger.getBoundingClientRect();
        const popoverRect = popover.getBoundingClientRect();
        const spaceAbove = triggerRect.top - margin;
        const spaceBelow = window.innerHeight - (triggerRect.bottom + margin);
        // Default is upward; flip to downward when there's not enough room
        // above for the popover AND there is enough room below.
        if (spaceAbove < popoverRect.height && spaceBelow >= popoverRect.height) {
            setSlashDropUp(false);
        } else {
            setSlashDropUp(true);
        }
    }, [slashOpen]);

    // Focus the search input when drilling into a category view.
    useEffect(() => {
        if (plusView) {
            requestAnimationFrame(() => plusSearchRef.current?.focus());
        }
    }, [plusView]);

    // Drilled-down lists inside the popover: every board/project available to
    // attach, filtered by the explicit search box. These ignore the textarea mention token.
    const plusBoardCandidates = useMemo(
        () => filterBoards(boards ?? [], plusQuery, attachedBoardIds ?? []),
        [boards, plusQuery, attachedBoardIds],
    );
    const plusProjectCandidates = useMemo(() => {
        const attached = new Set([...(attachedProjectRoots ?? []), projectRoot ?? '']);
        const available = recentProjects.filter((path) => !attached.has(path));
        const trimmed = plusQuery.trim().toLowerCase();
        if (!trimmed) return available;
        return available.filter(
            (path) => baseName(path).toLowerCase().includes(trimmed) || path.toLowerCase().includes(trimmed),
        );
    }, [recentProjects, attachedProjectRoots, projectRoot, plusQuery]);

    const refreshMention = (text: string, caret: number) => {
        if (!mentionsEnabled) return;
        const token = detectMentionToken(text, caret);
        setMentionToken(token);
        // Typing "@" opens the same nested root menu as the "+" button. Reset any
        // drill-down so the category list is what appears, never a stale search view.
        if (token) {
            setPlusView(null);
            setPlusQuery('');
        }
    };

    // Find a "/word" token ending at the caret, where "/" only starts a token at
    // the start of the input or after whitespace. Lets the mode-switch popover
    // appear mid-sentence ("fix this /agent") not just at the very start.
    const refreshSlash = (text: string, caret: number) => {
        if (!slashEnabled) {
            setSlashToken(null);
            return;
        }
        for (let i = caret - 1; i >= 0; i -= 1) {
            const ch = text[i];
            if (ch === '/') {
                const precededByBoundary = i === 0 || /\s/.test(text[i - 1]);
                setSlashToken(precededByBoundary ? { query: text.slice(i + 1, caret), start: i, end: caret } : null);
                return;
            }
            if (/\s/.test(ch)) {
                setSlashToken(null);
                return;
            }
        }
        setSlashToken(null);
    };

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

    const selectPlusBoard = (board: KanbanBoard) => {
        onAttachBoard?.(board.id);
        stripMentionToken();
        setMentionToken(null);
        setPlusOpen(false);
        setPlusView(null);
        setPlusQuery('');
    };

    const selectPlusProject = (path: string) => {
        onAttachProject?.(path);
        stripMentionToken();
        setMentionToken(null);
        setPlusOpen(false);
        setPlusView(null);
        setPlusQuery('');
    };

    // "Add a file from your computer…": drop any "@…" token, close the popover, and
    // open the OS file picker. Picked files are routed in handleContextFilePick.
    const openContextFilePicker = () => {
        stripMentionToken();
        setMentionToken(null);
        setPlusOpen(false);
        contextFileInputRef.current?.click();
    };

    // Images attach to the vision path; everything else is read in as text context
    // (readFileAsContext silently skips files too large or binary).
    const handleContextFilePick = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const picked = Array.from(event.target.files ?? []);
        event.target.value = '';
        const images = picked.filter(isImageFile);
        if (images.length) onAddImages?.(images);
        const files: AttachedFile[] = [];
        for (const file of picked) {
            if (isImageFile(file)) continue;
            const attached = await readFileAsContext(file);
            if (attached) files.push(attached);
        }
        if (files.length) onAddContextFiles?.(files);
    };

    const handlePaste = (event: React.ClipboardEvent) => {
        const files = Array.from(event.clipboardData.files).filter(isImageFile);
        if (files.length) {
            event.preventDefault();
            onAddImages?.(files);
        }
    };

    return (
        <form
            className={`composer ${className ?? ''}`}
            onSubmit={(event) => {
                event.preventDefault();
                onSubmit();
            }}
        >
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
                                aria-label="Remove image"
                                onClick={() => onRemoveAttachment?.(attachment.id)}
                            >
                                ×
                            </button>
                        </div>
                    ))}
                </div>
            )}

            {mentionsEnabled && (
                <ComposerContextChips
                    boards={boards}
                    attachedBoardIds={attachedBoardIds}
                    onDetachBoard={onDetachBoard}
                    projectRoot={projectRoot}
                    attachedProjectRoots={attachedProjectRoots}
                    onDetachProject={onDetachProject}
                    contextFiles={contextFiles}
                    onRemoveContextFile={onRemoveContextFile}
                    boardAttached={boardAttached}
                    onStartBoardRun={onStartBoardRun}
                    isStreaming={isStreaming}
                />
            )}

            <div className="composer-input-wrap">
                {mentionOpen && (
                    <ComposerContextPicker
                        popoverRef={popoverRef}
                        searchRef={plusSearchRef}
                        view={plusView}
                        onView={setPlusView}
                        query={plusQuery}
                        onQuery={setPlusQuery}
                        boardCandidates={plusBoardCandidates}
                        projectCandidates={plusProjectCandidates}
                        hasBoards={(boards?.length ?? 0) > 0}
                        onPickBoard={selectPlusBoard}
                        onPickProject={selectPlusProject}
                        onPickFile={openContextFilePicker}
                        dropUp={mentionDropUp}
                    />
                )}
                {slashOpen && (
                    <div
                        className={`mention-popover slash-popover ${slashDropUp ? '' : 'drop-down'}`}
                        role="listbox"
                        aria-label="Slash commands"
                        onMouseDown={(event) => event.preventDefault()}
                    >
                        <div className="mention-popover-header">
                            {slashActive?.isCommand ? 'Command · Enter to run' : 'Switch mode · Enter to apply'}
                        </div>
                        {slashItems.map((item, index) => (
                            <button
                                type="button"
                                key={item.value}
                                role="option"
                                aria-selected={index === slashIndex}
                                className={`mention-row ${index === slashIndex ? 'active' : ''}`}
                                onMouseEnter={() => setSlashIndex(index)}
                                onClick={() => applySlash(item)}
                            >
                                <span className="mention-row-name">
                                    {item.isCommand ? `/${item.value}` : `/${item.value} · ${item.name}`}
                                </span>
                                <span className="mention-row-meta">{item.sub}</span>
                            </button>
                        ))}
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
                        refreshSlash(event.target.value, event.target.selectionStart);
                    }}
                    onClick={(event) => {
                        refreshMention(value, event.currentTarget.selectionStart);
                        refreshSlash(value, event.currentTarget.selectionStart);
                    }}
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
                        // The popover has its own search input; don't hijack arrow/enter while it's open.
                        if (mentionOpen) {
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                setMentionToken(null);
                                setPlusOpen(false);
                                setPlusView(null);
                                setPlusQuery('');
                            }
                            return;
                        }
                        if (slashOpen) {
                            if (event.key === 'ArrowDown') {
                                event.preventDefault();
                                setSlashIndex((i) => (i + 1) % slashItems.length);
                                return;
                            }
                            if (event.key === 'ArrowUp') {
                                event.preventDefault();
                                setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
                                return;
                            }
                            if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                                event.preventDefault();
                                applySlash(slashItems[Math.min(slashIndex, slashItems.length - 1)]);
                                return;
                            }
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                setSlashDismissed(true);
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
                    {mentionsEnabled && (
                        <button
                            ref={addBtnRef}
                            type="button"
                            className="composer-add-btn"
                            title="Add a board or project file as context"
                            aria-label="Add context"
                            aria-haspopup="listbox"
                            aria-expanded={mentionOpen}
                            onClick={() => {
                                setPlusOpen((open) => !open);
                                setMentionToken(null);
                                setPlusView(null);
                                setPlusQuery('');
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
                    {mode && onModeChange && <ModeSelector mode={mode} onChange={onModeChange} allowed={selectorModes} />}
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
                    {effortLevels.length > 0 && thinkLevel && (
                        <EffortSelector
                            levels={effortLevels}
                            level={thinkLevel}
                            onChange={onEffortChange}
                        />
                    )}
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
            {mentionsEnabled && (
                <input ref={contextFileInputRef} type="file" multiple hidden onChange={handleContextFilePick} />
            )}
        </form>
    );
});

export default Composer;
