import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ThinkLevel } from '../lib/ollama';
import { EditComposerPopoverPortal } from './EditComposerPopoverPortal';

// Reasoning-effort selector for thinking models — sits right of the model
// selector in every chat composer (Chat, Kanban, Code, Models, Connect, Auto).
// The available levels are looked up per model (family-dependent: gpt-oss
// offers low/medium/high; other thinking models add max), so the option list is
// passed in and the selector is only rendered when non-empty. Reuses the global
// .reasoning-popover / .reasoning-opt row styling + the .effort-* trigger styles
// (the latter live in KanbanChatPane.css so every pane picks them up).

export const EFFORT_LABELS: Record<ThinkLevel, string> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    max: 'Max',
};

const EFFORT_SUBS: Record<ThinkLevel, string> = {
    low: 'Shortest reasoning, fastest',
    medium: 'Balanced reasoning',
    high: 'Deeper reasoning',
    max: 'Maximum reasoning effort',
};

const ReasoningChevron: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

interface EffortSelectorProps {
    levels: ThinkLevel[];
    level: ThinkLevel;
    onChange: (level: ThinkLevel) => void;
}

const EffortSelector: React.FC<EffortSelectorProps> = ({ levels, level, onChange }) => {
    const [open, setOpen] = useState(false);
    const [dropUp, setDropUp] = useState(true); // Default to opening upward (matches CSS)
    const rootRef = useRef<HTMLDivElement>(null);
    // In an edit composer the popover is PORTALED to document.body (outside
    // rootRef), so the outside-click check must consult it too — same
    // portal-aware guard ModelSelector uses.
    const popoverRef = useRef<HTMLDivElement>(null);

    // Flip the popover direction based on available space. Default is upward
    // (bottom: calc(100% + 8px) in CSS). Flip to downward when there isn't
    // room above but there is room below (trigger near top of screen).
    // Note: EditComposerPopoverPortal handles this for edit composers (.msg.editing);
    // this logic applies to non-edit contexts (main composers).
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
            const target = event.target as Node;
            const inside =
                rootRef.current?.contains(target) || popoverRef.current?.contains(target) || false;
            if (!inside) setOpen(false);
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

    // Fall back to the first available level if the active one isn't offered by
    // the current model (e.g. switching from a max-capable model to gpt-oss,
    // which tops out at high). Keeps the trigger label honest.
    const current = levels.includes(level) ? level : levels[0];

    const popover = open && (
        <div
            ref={popoverRef}
            className={`reasoning-popover effort-popover ${dropUp ? '' : 'drop-down'}`}
            role="menu"
            aria-label="Reasoning effort"
        >
            {levels.map((value) => (
                <button
                    key={value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={current === value}
                    className={`reasoning-opt ${current === value ? 'active' : ''}`}
                    onClick={() => {
                        if (value !== level) onChange(value);
                        setOpen(false);
                    }}
                >
                    <span className="reasoning-check" aria-hidden="true">
                        {current === value ? '✓' : ''}
                    </span>
                    <span className="reasoning-opt-main">
                        <span className="reasoning-opt-name">{EFFORT_LABELS[value]}</span>
                        <span className="reasoning-opt-sub">{EFFORT_SUBS[value]}</span>
                    </span>
                </button>
            ))}
        </div>
    );

    return (
        <div className="effort-selector" ref={rootRef}>
            <button
                type="button"
                className="effort-btn"
                onClick={() => setOpen((value) => !value)}
                title={`Reasoning effort — ${EFFORT_LABELS[current]}`}
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <span className="effort-btn-name">{EFFORT_LABELS[current]}</span>
                <ReasoningChevron />
            </button>
            {popover && (
                <EditComposerPopoverPortal
                    rootRef={rootRef}
                    align="left"
                    open={open}
                    estimatedHeight={220}
                >
                    {popover}
                </EditComposerPopoverPortal>
            )}
        </div>
    );
};

export default EffortSelector;