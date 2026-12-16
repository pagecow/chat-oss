// "Computer on during work" — the toggle for the OS sleep assertion.
//
// 🔴 NAMED FOR THE USER, NOT FOR THE MECHANISM. It read "Keep awake" with a
// bare "Sleep allowed" underneath, and the owner's report was simply "i didn't
// know what this meant." A power-assertion toggle has to say what it does to
// the MACHINE. The label says exactly what turning it ON buys: the computer
// is kept from sleeping WHILE AGENTS ARE WORKING. (v1.20.1 relabel, owner's
// words: "Computer on during work" — the "Keep" prefix was dropped and the
// hover card was cut to short sentences.)
//
// Lives at the BOTTOM of the Code sidebar's projects section. Two jobs:
//
//   1. The SWITCH arms the automatic behaviour. On ⇒ hold the assertion while
//      agents work and release it (after the settle window) when they stop.
//      Off ⇒ NEVER hold it — the machine is free to sleep at any time, even
//      mid-run. That asymmetry is the v1.20.0 design, at the owner's request:
//      activity alone must never engage the assertion; only the user's
//      explicit toggle does. (The old "keep on regardless" pin + its auto-off
//      timers were removed with it.)
//   2. The STATUS LINE reports what the OS is ACTUALLY doing right now, which
//      is not the same thing as the switch position. A switch alone would lie
//      in both directions, so the row always says which of "agents working" /
//      "settling" / "auto, sleep allowed" / "sleep allowed" is in force, with
//      a matching dot.
//
// Hidden entirely when the platform has no assertion primitive we're willing to
// use (Linux — see src-tauri/src/power.rs's header) or off-desktop, rather than
// rendering a control that does nothing.
//
// Styling is tokens-only (var(--…)), so light and dark both work; the "on" track
// pairs var(--accent) with var(--accent-fg) — never a hardcoded #fff, which has
// broken buttons in this repo before.

import React, { useCallback } from 'react';
import { setKeepAwakeArmed, sleepReasonLabel, useSleepBlocker } from '../lib/sleepBlocker';
import './KeepAwakeToggle.css';

// Two glyphs rather than one, deliberately: the state is then readable WITHOUT
// reading the text — a sun while the machine is being kept awake, a moon while
// it is free to sleep. Both are legible at 14px (a single "moon with a strike
// through it" turns into an unreadable squiggle at this size — checked in the
// browser, not assumed).
const SunIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path
            d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"
            strokeLinecap="round"
        />
    </svg>
);

const MoonIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const KeepAwakeToggle: React.FC = () => {
    const state = useSleepBlocker();

    const toggle = useCallback(() => {
        setKeepAwakeArmed(!state.armed);
    }, [state.armed]);

    // No primitive on this platform (or no desktop bridge) ⇒ don't render a
    // control that cannot do anything. Reporting "unsupported" honestly beats a
    // dead switch or a leaky `caffeinate` child.
    if (!state.supported) return null;

    const status = sleepReasonLabel(state.reason);
    // The hover card. Two short plain-language sentences — what it does and
    // its one limit — then the live state. Paragraphs are separated by '\n\n'
    // (the CSS renders with `white-space: pre-line`, so each blank line is
    // real spacing between paragraphs — the owner asked for visible paragraph
    // gaps, and a single '\n' collapsed the card into one wall of text). The
    // OS primitive name is deliberately NOT here: it meant nothing to the user
    // and it is still available from `sleepBlockerSnapshot()` for diagnostics.
    const tooltip = [
        'Stops your computer from sleeping while agents work.',
        'Your screen can still turn off.',
        state.armed
            ? 'On — sleep is blocked while agents work, then allowed again.'
            : 'Off — your computer can sleep at any time.',
        state.sources.length > 0
            ? `Working now: ${state.sources.join(', ')}`
            : state.foreignHolders.length > 0
              ? // v1.22.1: another window is the one holding the assertion —
                // this row already says "Awake — agents working" from the
                // process-global mirror; the card names WHERE the work is.
                'Working now: another ChatOSS window'
              : null,
    ]
        .filter(Boolean)
        .join('\n\n');

    return (
        <div className="code-keepawake">
            <button
                type="button"
                role="switch"
                aria-checked={state.armed}
                className={`code-keepawake-btn ${state.armed ? 'is-pinned' : ''}`}
                // The EFFECTIVE reason drives the icon's colour, so the icon and
                // the dot can never disagree (`is-pinned` alone is the SWITCH's
                // position and says nothing about what the OS is doing).
                data-reason={state.reason}
                onClick={toggle}
                data-tooltip={tooltip}
                aria-label={`Computer on during work. ${status}.`}
            >
                <span className="code-keepawake-icon" aria-hidden="true">
                    {state.hold ? <SunIcon /> : <MoonIcon />}
                </span>
                <span className="code-keepawake-text">
                    <span className="code-keepawake-label">Computer on during work</span>
                    {/* 🔴 The EFFECTIVE state, not the switch position — this is
                        what stops the row from lying. "armed" (on, nothing
                        running) and "idle" (off) both mean sleep is allowed
                        right now, and the line says which one is in force. */}
                    <span className={`code-keepawake-status is-${state.reason}`}>
                        <span className="code-keepawake-dot" aria-hidden="true" />
                        {status}
                    </span>
                </span>
                <span className="code-keepawake-track" aria-hidden="true">
                    <span className="code-keepawake-knob" />
                </span>
            </button>
        </div>
    );
};

export default KeepAwakeToggle;