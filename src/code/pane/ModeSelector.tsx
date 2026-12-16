import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CodeMode } from '../codeEngineTypes';
import { ReasoningChevron } from './icons';

// Agent / Auto / Plan / Ask / PR Review / Orchestrate / Launch selector — mirrors
// ReasoningSelector's mechanics; reuses the global .reasoning-popover /
// .reasoning-opt rows for a consistent dropdown.
//
// 🔴 ORDER IS DELIBERATE and is the order the user asked for: the two everyday
// full-tools modes first, the two read-only ones next, PR Review (a review-only
// mode: it reads everything and changes nothing, so it sits with the read-only
// ones) after them, then the two DELEGATING modes (Orchestrate = in-app
// sub-agents, Launch = real CLIs in terminals) last, because those two change the
// whole shape of the session. The slash palette (`/agent`, `/pr-review`,
// `/launch`, …) filters this same list, so it inherits the order.
//
// 🔴 Each `sub` is ONE LINE. The popover is widened (.mode-popover in code.css)
// to fit them on a single line rather than wrapping to two — seven modes wrapping
// to two lines each turned the menu into a wall of text. Keep new entries short
// enough to fit; the pill's `title` shows the same text on hover.
export const MODE_OPTIONS: { value: CodeMode; name: string; sub: string }[] = [
    { value: 'agent', name: 'Agent', sub: 'Full tools — asks before it changes anything' },
    { value: 'auto', name: 'Auto', sub: 'Full tools — only risky commands need approval' },
    { value: 'plan', name: 'Plan', sub: 'Read-only — investigates, then writes a plan' },
    { value: 'ask', name: 'Ask', sub: 'Read-only — answers questions, changes nothing' },
    { value: 'pr-review', name: 'PR Review', sub: 'Reviews a GitHub PR — posts only what you approve' },
    { value: 'orchestrate', name: 'Orchestrate', sub: 'Delegates to parallel sub-agents in their own worktrees' },
    { value: 'launch', name: 'Launch', sub: 'Delegates to OpenCode / Claude Code / Codex in live terminals' },
];

const ModeSelector: React.FC<{
    mode: CodeMode;
    onChange: (mode: CodeMode) => void;
    /** Restrict the menu (Remix offers no Orchestrate/Launch). */
    allowed?: readonly CodeMode[];
}> = ({ mode, onChange, allowed }) => {
    const options = allowed ? MODE_OPTIONS.filter((option) => allowed.includes(option.value)) : MODE_OPTIONS;
    const [open, setOpen] = useState(false);
    const [dropUp, setDropUp] = useState(true); // Default to opening upward (matches CSS)
    const rootRef = useRef<HTMLDivElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);

    // Flip the popover direction based on available space. Default is upward
    // (bottom: calc(100% + 8px) in CSS). Flip to downward when there isn't
    // room above but there is room below (trigger near top of screen).
    useLayoutEffect(() => {
        if (!open) return;
        const trigger = rootRef.current;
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
            setDropUp(false);
        } else {
            setDropUp(true);
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    // The pill names the chat's REAL mode even when the menu does not list it (a mode the user
    // hid, or one this surface does not offer): look it up in the whole list, never in `options`
    // — falling back to options[0] would show "Agent" on a chat that is in Launch.
    const current = MODE_OPTIONS.find((option) => option.value === mode) ?? options[0];

    return (
        <div className="mode-selector" ref={rootRef}>
            <button
                type="button"
                className={`pill mode-pill mode-${mode}`}
                onClick={() => setOpen((value) => !value)}
                title={`${current.name} — ${current.sub}`}
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <span className="mode-dot" aria-hidden="true" />
                <span className="mode-pill-name">{current.name}</span>
                <ReasoningChevron />
            </button>
            {open && (
                <div
                    ref={popoverRef}
                    className={`reasoning-popover mode-popover ${dropUp ? '' : 'drop-down'}`}
                    role="menu"
                    aria-label="Agent mode"
                >
                    {options.map((option) => (
                        <button
                            key={option.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={mode === option.value}
                            className={`reasoning-opt ${mode === option.value ? 'active' : ''}`}
                            onClick={() => {
                                if (option.value !== mode) onChange(option.value);
                                setOpen(false);
                            }}
                        >
                            <span className="reasoning-check" aria-hidden="true">
                                {mode === option.value ? '✓' : ''}
                            </span>
                            <span className="reasoning-opt-main">
                                <span className="reasoning-opt-name">{option.name}</span>
                                <span className="reasoning-opt-sub">{option.sub}</span>
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

export default ModeSelector;
