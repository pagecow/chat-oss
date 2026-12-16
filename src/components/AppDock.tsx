import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import SectionSwitcher, { sectionGlyph, sectionLabel, type AppSection } from './SectionSwitcher';
import { dockSideOf, useInstalledApps } from '../lib/appRegistry';
import { isAppWindowChrome } from '../lib/appWindowMode';
import { useUpdateCheck } from '../lib/useUpdateCheck';
import './AppDock.css';

// The bottom "dock" bar — a full-width taskbar that opens along with the left
// sidebar (see App.tsx `dockOpen`). It is the new home for two clusters that
// used to live at the top and bottom of every section's sidebar:
//   left  — the Chat | Kanban | Code section switcher (the "apps")
//   right — a Sign in button (only when cloud is configured AND signed out) +
//           the Settings gear
// When an update is available, an "Update" button slides in to the LEFT of the
// apps, shoving them right. Clicking it now performs a REAL self-update via
// Tauri's updater: it downloads the signed build in place (the button turns
// into a live progress ring / percentage), then relaunches into the new
// version — no browser, no manual drag-to-/Applications. See lib/updateCheck.ts.

const GearIcon: React.FC = () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
        <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const DownloadIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8 2v8.2m0 0 3-3m-3 3-3-3M3 13.5h10"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

// A donut progress ring drawn from a stroked circle. `pct` 0–100 fills the arc;
// `pct == null` = indeterminate (a spinning partial ring) for when the server
// sends no Content-Length. currentColor tracks the button's foreground so it
// reads on the accent fill.
const ProgressRing: React.FC<{ pct: number | null; size?: number }> = ({ pct, size = 16 }) => {
    const stroke = 2;
    const r = (size - stroke) / 2;
    const c = 2 * Math.PI * r;
    const indeterminate = pct == null;
    const clamped = Math.max(0, Math.min(100, pct ?? 0));
    const offset = indeterminate ? c * 0.72 : c * (1 - clamped / 100);
    const mid = size / 2;
    return (
        <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            className={`update-ring ${indeterminate ? 'update-ring--spin' : ''}`}
            aria-hidden="true"
        >
            <circle cx={mid} cy={mid} r={r} fill="none" stroke="currentColor" strokeOpacity={0.3} strokeWidth={stroke} />
            <circle
                cx={mid}
                cy={mid}
                r={r}
                fill="none"
                stroke="currentColor"
                strokeWidth={stroke}
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={offset}
                transform={`rotate(-90 ${mid} ${mid})`}
                style={{ transition: indeterminate ? 'none' : 'stroke-dashoffset 200ms ease' }}
            />
        </svg>
    );
};

interface AppDockProps {
    /** Whether the current section's left sidebar is open (the dock rides with it). */
    open: boolean;
    section: AppSection;
    /** The open .aip app, if any (external pills highlight on this). */
    activeExternal?: string | null;
    /** The ids of every currently-running external app (App.tsx `openApps`).
     *  An app that is open but hidden from the dock renders in a divided
     *  "running" section. Threaded straight through to the SectionSwitcher. */
    openApps?: string[];
    onChangeSection: (section: AppSection) => void;
    onOpenExternal?: (appId: string) => void;
    /** Right-click a dock app → "Open in New Window" (desktop multi-window only).
     *  Receives either a built-in section or an external app id. */
    onOpenInNewWindow?: (target: { section: AppSection } | { externalAppId: string }) => void;
    /** Cloud is only usable when the build carries Supabase creds; otherwise hide sign-in. */
    cloudConfigured: boolean;
    signedIn: boolean;
    /** Open the sign-in flow (the CloudLoginSheet). */
    onSignIn: () => void;
    onOpenSettings: () => void;
}

const AppDockBar: React.FC<AppDockProps> = ({
    open,
    section,
    activeExternal,
    openApps,
    onChangeSection,
    onOpenExternal,
    onOpenInNewWindow,
    cloudConfigured,
    signedIn,
    onSignIn,
    onOpenSettings,
}) => {
    const { state: update, startUpdate } = useUpdateCheck();
    // Right-side (utility) apps — pinned, icon-only, in a FIXED owner-chosen
    // order: Connect, Docs (then the Settings gear, then Sign in). Apps moved
    // to the left side as a colorful tile (owner decision 2026-07-20).
    const UTILITY_ORDER: AppSection[] = ['connect', 'docs'];
    const installedApps = useInstalledApps();
    const utilityApps = installedApps
        .filter((app) => app.origin !== 'external' && dockSideOf(app.module) === 'right')
        .map((app) => app.module as AppSection)
        .sort((a, b) => UTILITY_ORDER.indexOf(a) - UTILITY_ORDER.indexOf(b));

    // Right-click context menu for the utility apps (Connect, Docs) → "Open in
    // New Window". Same portaled pattern as SectionSwitcher's pill menu; reuses
    // the shared `.dock-ctx-menu` styles. (These right-side apps are PINNED —
    // always in the dock — so unlike the left-side pills there's no "Remove from
    // Dock" option here.)
    const [ctxMenu, setCtxMenu] = useState<{ section: AppSection; x: number; y: number } | null>(null);
    const ctxMenuRef = useRef<HTMLDivElement | null>(null);
    // Open the menu UPWARD from the icon (bottom edge above the cursor) so it
    // never covers the icon and never bleeds off the bottom. Measured height
    // drives the clamp; falls back to opening downward if there's no room above.
    const [menuH, setMenuH] = useState(0);
    useLayoutEffect(() => {
        if (!ctxMenu) {
            setMenuH(0);
            return;
        }
        if (ctxMenuRef.current) setMenuH(ctxMenuRef.current.offsetHeight);
    }, [ctxMenu]);
    useEffect(() => {
        if (!ctxMenu) return;
        const onDown = (event: MouseEvent) => {
            if (ctxMenuRef.current && !ctxMenuRef.current.contains(event.target as Node)) {
                setCtxMenu(null);
            }
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setCtxMenu(null);
        };
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown, true);
            document.removeEventListener('keydown', onKey);
        };
    }, [ctxMenu]);

    // ── Responsive compact mode ──────────────────────────────────────────────
    // When the full labeled dock would overflow the window, pills drop their
    // labels (icons + hover tooltips). Hysteresis: the full width is measured
    // only while labels are shown and cached, so compact→full flips back the
    // moment the window is wide enough again — no feedback loop.
    const surfaceRef = useRef<HTMLDivElement | null>(null);
    const fullWidthRef = useRef(0);
    const compactRef = useRef(false);
    const [compact, setCompact] = useState(false);
    useEffect(() => {
        compactRef.current = compact;
    }, [compact]);
    useEffect(() => {
        const measure = () => {
            const surface = surfaceRef.current;
            if (!surface) return;
            if (!compactRef.current) fullWidthRef.current = surface.scrollWidth;
            const available = window.innerWidth - 32; // the dock's side padding
            const next = fullWidthRef.current > available;
            if (next !== compactRef.current) {
                compactRef.current = next;
                setCompact(next);
            }
        };
        measure();
        window.addEventListener('resize', measure);
        // Re-measure when pills change (apps installed/removed, update button).
        const observer = new ResizeObserver(measure);
        if (surfaceRef.current) observer.observe(surfaceRef.current);
        return () => {
            window.removeEventListener('resize', measure);
            observer.disconnect();
        };
    }, []);

    const busy =
        update.status === 'downloading' ||
        update.status === 'installing' ||
        update.status === 'ready';
    // Show the button whenever there's a version to get: an available update, an
    // in-flight install, or an error AFTER we'd found one (so "retry" is offered).
    const showUpdate =
        update.status === 'available' || busy || (update.status === 'error' && !!update.latestVersion);

    // Per-state button content + tooltip.
    let ring: React.ReactNode = <DownloadIcon />;
    let label = 'Update';
    let title = update.latestVersion
        ? `Update available — ChatOSS ${update.latestVersion}${
              update.currentVersion ? ` (you have ${update.currentVersion})` : ''
          }. Click to download & install.`
        : 'Update available';
    if (update.status === 'downloading') {
        ring = <ProgressRing pct={update.downloadProgress} />;
        label = update.downloadProgress != null ? `${Math.round(update.downloadProgress)}%` : 'Downloading…';
        title = `Downloading ChatOSS ${update.latestVersion ?? ''}…`;
    } else if (update.status === 'installing') {
        ring = <ProgressRing pct={100} />;
        label = 'Installing…';
        title = 'Installing the update…';
    } else if (update.status === 'ready') {
        ring = <ProgressRing pct={100} />;
        label = 'Restarting…';
        title = 'Restarting into the new version…';
    } else if (update.status === 'error') {
        label = 'Update failed';
        title = `${update.error || 'Update failed.'} Click to retry.`;
    }

    return (
        <div
            className={`app-dock ${open ? 'app-dock--open' : 'app-dock--closed'}`}
            role="toolbar"
            aria-label="Dock"
            aria-hidden={!open}
        >
            <div className={`app-dock-surface ${compact ? 'app-dock-surface--compact' : ''}`} ref={surfaceRef}>
                <div className="app-dock-left">
                    <div className={`app-dock-update ${showUpdate ? 'app-dock-update--show' : ''}`}>
                        <button
                            type="button"
                            className={`app-dock-update-btn ${busy ? 'app-dock-update-btn--busy' : ''} ${
                                update.status === 'error' ? 'app-dock-update-btn--error' : ''
                            }`}
                            tabIndex={showUpdate ? 0 : -1}
                            disabled={busy}
                            title={title}
                            aria-label={title}
                            onClick={() => {
                                if (busy) return;
                                // available OR error(retry) → kick off the self-update.
                                startUpdate();
                            }}
                        >
                            {ring}
                            <span>{label}</span>
                        </button>
                    </div>
                    <div className={`app-dock-apps ${showUpdate ? 'app-dock-apps--nudged' : ''}`}>
                        <SectionSwitcher
                            value={section}
                            activeExternal={activeExternal}
                            openApps={openApps}
                            compact={compact}
                            onChange={onChangeSection}
                            onOpenExternal={onOpenExternal}
                            onOpenInNewWindow={onOpenInNewWindow}
                        />
                    </div>
                </div>

                <div className="app-dock-divider" aria-hidden="true" />

                <div className="app-dock-right">
                    {/* Utility apps (settings-adjacent: Connect, Docs) — pinned on
                        this side, icon-only, with a hover tooltip for the name. */}
                    {utilityApps.map((module) => {
                        const Glyph = sectionGlyph(module);
                        const label = sectionLabel(module);
                        return (
                            <button
                                key={module}
                                type="button"
                                className={`dock-utility-btn ${!activeExternal && section === module ? 'active' : ''}`}
                                aria-label={label}
                                data-tooltip={label}
                                onClick={() => onChangeSection(module)}
                                onContextMenu={(event) => {
                                    if (!onOpenInNewWindow) return;
                                    event.preventDefault();
                                    setCtxMenu({ section: module, x: event.clientX, y: event.clientY });
                                }}
                            >
                                <Glyph />
                            </button>
                        );
                    })}
                    <button
                        type="button"
                        className="dock-settings-btn"
                        aria-label="Settings"
                        data-tooltip="Settings"
                        onClick={onOpenSettings}
                    >
                        <GearIcon />
                    </button>
                    {cloudConfigured && !signedIn && (
                        <button type="button" className="dock-signin-btn" onClick={onSignIn}>
                            Sign in
                        </button>
                    )}
                </div>
            </div>
            {ctxMenu &&
                onOpenInNewWindow &&
                createPortal(
                    <div
                        className="dock-ctx-menu"
                        role="menu"
                        ref={ctxMenuRef}
                        style={(() => {
                            // Open the menu ABOVE the dock icon: its bottom edge
                            // sits just above the cursor (which is on the icon), so
                            // it never covers the icon and never bleeds off the
                            // bottom. Clamp within the viewport on both axes; fall
                            // back to opening downward if there's no room above.
                            const MENU_W = 180;
                            const GAP = 6;
                            const h = menuH || 44; // measured; one-item fallback
                            const left = Math.max(8, Math.min(ctxMenu.x, window.innerWidth - MENU_W - 8));
                            let top = ctxMenu.y - h - GAP; // open upward
                            if (top < 8) top = ctxMenu.y + GAP; // fall back downward
                            top = Math.min(top, window.innerHeight - h - 8);
                            return { left, top };
                        })()}
                    >
                        <button
                            type="button"
                            className="dock-ctx-item"
                            role="menuitem"
                            onClick={() => {
                                const menu = ctxMenu;
                                setCtxMenu(null);
                                if (menu) onOpenInNewWindow({ section: menu.section });
                            }}
                        >
                            Open in New Window
                        </button>
                    </div>,
                    document.body,
                )}
        </div>
    );
};

// 🔴 A floating .aip app window renders NO dock (src/lib/appWindowMode.ts): the
// app fills the whole window, like a Terminal window on a Mac. That is the
// entire "app-window chrome mode" — the dock is the last flex row of .app-root,
// so not rendering it hands its 68px straight back to the app area above; there
// is no other host chrome to hide.
//
// It is a WRAPPER rather than an early `return null` inside AppDockBar because
// AppDockBar calls hooks: bailing out before them would be a conditional hook
// call. The condition is fixed for a window's lifetime (it reads the window's
// Tauri label), so the wrapper mounts exactly one of the two shapes and never
// switches.
const AppDock: React.FC<AppDockProps> = (props) =>
    isAppWindowChrome() ? null : <AppDockBar {...props} />;

export default AppDock;
