import React, { useLayoutEffect, useRef } from 'react';
import { hasDesktopBridge } from '../lib/desktop';

// The Terminal VIEW. The real terminal — the PTY process AND its xterm.js
// instance — is owned by useCodeSession (created per open project, parked in an
// off-screen holder while no view is mounted; see its header comment). This
// component just re-parents the session's live xterm DOM into its host on attach
// and hands it back on detach, so the shell, its on-screen state, and scrollback
// all survive leaving/returning to the Code section, work-area tab switches, and
// drawer collapse — with no byte replay (replaying raw PTY output into a fresh
// xterm rendered stacked, wrongly-wrapped prompt garbage; don't reintroduce it).
// WorkArea keys this component by projectRoot so the attach/detach cycle lines up
// with the session's own kill-old/spawn-new on a project switch.
interface TerminalProps {
    visible: boolean;
    // True once the session's xterm exists (its creation is async) — attach then.
    ready: boolean;
    // useCodeSession.attachTerminal / fitTerminal / focusTerminal.
    attach: (host: HTMLElement) => () => void;
    onFit: () => void;
    onFocus: () => void;
}

const Terminal: React.FC<TerminalProps> = ({ visible, ready, attach, onFit, onFocus }) => {
    const hostRef = useRef<HTMLDivElement>(null);

    // Adopt the session's xterm while mounted; park it back on unmount. useLayoutEffect
    // (not useEffect) so attach runs before paint — useEffect could miss the first frame
    // when ready flips true, leaving the xterm parked off-screen (blank white pane).
    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!ready || !host) return;
        return attach(host);
    }, [ready, attach]);

    // Keep the PTY sized to the host (fitTerminal ignores parked/absurd sizes).
    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const observer = new ResizeObserver(() => onFit());
        observer.observe(host);
        return () => observer.disconnect();
    }, [onFit]);

    // A display:none / zero-width drawer can't measure — re-fit + refocus when revealed.
    useLayoutEffect(() => {
        if (!visible || !ready) return;
        const raf = requestAnimationFrame(() => {
            onFit();
            onFocus();
        });
        return () => cancelAnimationFrame(raf);
    }, [visible, ready, onFit, onFocus]);

    if (!hasDesktopBridge()) {
        return <div className="code-terminal-placeholder">Open the desktop app to use the terminal.</div>;
    }

    return <div className="code-terminal-xterm" ref={hostRef} />;
};

export default Terminal;
