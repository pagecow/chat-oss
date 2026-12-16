import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { dockSideOf, isDockPinned, setAppDockVisible, useInstalledApps } from '../lib/appRegistry';
import { opensInOwnWindow } from '../lib/appManifest';
import { getExternalApp } from '../lib/externalApps';
import { openAppWindow } from '../lib/windowState';
import { openButNotDocked, type DockRunningApp } from '../lib/dockSections';
import { broadcastSetting, onSettingChanged } from '../lib/settingsSync';
import './SectionSwitcher.css';

// Reorderable app pills in the bottom dock: the built-in left-side apps PLUS
// every installed .aip app (rendered with its manifest icon). The visual order
// is user-owned and persisted here; WHICH apps appear comes from the app
// registry (lib/appRegistry.ts — installed + dockVisible); section routing
// remains owned by App.tsx.

export type AppSection = 'chat' | 'kanban' | 'code' | 'models' | 'connect' | 'files' | 'apis' | 'apps' | 'docs';

const ALL_SECTIONS: AppSection[] = ['chat', 'kanban', 'code', 'models', 'connect', 'files', 'apis', 'apps', 'docs'];
const DEFAULT_ORDER: AppSection[] = ['code', 'kanban', 'chat', 'files', 'models', 'connect', 'apps', 'apis', 'docs'];
const ORDER_KEY = 'chatoss.sectionOrder.v1';

const isBuiltinSection = (id: string): id is AppSection => (ALL_SECTIONS as string[]).includes(id);

// ── Floating app windows (dock-pill routing) ────────────────────────────────
// An installed .aip app whose manifest declares `"window": { "floating": true }`
// opens in its OWN dock-free OS window instead of taking over the main window's
// app area. The manifest declaration is the DEFAULT route for its dock pill;
// "Open in Main Window" in the pill's right-click menu is the escape hatch back
// to the inline behaviour. Everything else (a manifest with no `window` block)
// keeps opening inline exactly as before.
//
// Resolution is SYNCHRONOUS (getExternalApp reads the in-memory records and
// opensInOwnWindow is pure), so a click never has to wait to know where the app
// belongs; only the invoke that actually opens the window is async.
const isFloatingApp = (appId: string): boolean => {
    const record = getExternalApp(appId);
    return !!record && opensInOwnWindow(record.manifest);
};

// ── Left-side app icons: filled "app tiles" ─────────────────────────────────
// The five working apps render as miniature app icons — a full-bleed rounded
// tile with a soft vertical gradient and a white glyph — the same species as
// installed .aip apps' manifest icons (see the Notepad example). Right-side
// utilities and Settings deliberately stay monochrome outlines: apps are
// colorful, chrome is quiet (owner decision, 2026-07-16).

const Tile: React.FC<{ id: string; from: string; to: string; children: React.ReactNode }> = ({
    id,
    from,
    to,
    children,
}) => (
    <svg width="16" height="16" viewBox="0 0 64 64" aria-hidden="true">
        <defs>
            <linearGradient id={`tile-${id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={from} />
                <stop offset="1" stopColor={to} />
            </linearGradient>
        </defs>
        <rect x="0" y="0" width="64" height="64" rx="16" fill={`url(#tile-${id})`} />
        {children}
    </svg>
);

const ChatGlyph: React.FC = () => (
    <Tile id="chat" from="#27b3f5" to="#0787d6">
        <path
            d="M32 15c-10.5 0-19 6.9-19 15.4 0 4.9 2.8 9.2 7.2 12v7.3c0 1.3 1.5 2 2.5 1.2l6.4-4.6c1 .1 1.9.2 2.9.2 10.5 0 19-6.9 19-15.5S42.5 15 32 15Z"
            fill="#fff"
        />
    </Tile>
);

const KanbanGlyph: React.FC = () => (
    <Tile id="kanban" from="#2fbd6b" to="#189050">
        <rect x="13" y="13" width="16" height="38" rx="5" fill="#fff" />
        <rect x="35" y="13" width="16" height="24" rx="5" fill="#fff" opacity="0.92" />
    </Tile>
);

const CodeGlyph: React.FC = () => (
    <Tile id="code" from="#4a83f2" to="#2258d6">
        <path
            d="M25 22 15 32l10 10M39 22l10 10-10 10"
            fill="none"
            stroke="#fff"
            strokeWidth="6"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </Tile>
);

// Stacked layers — a catalog/collection of models to browse and save.
const ModelsGlyph: React.FC = () => (
    <Tile id="models" from="#8f6fe8" to="#6a48c8">
        <path d="M32 12 50 21.5 32 31 14 21.5 32 12Z" fill="#fff" />
        <path d="M14 31.5 32 41l18-9.5" fill="none" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" opacity="0.85" />
        <path d="M14 41.5 32 51l18-9.5" fill="none" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" opacity="0.6" />
    </Tile>
);

// Node/plug glyph — servers wired into ChatOSS.
const ConnectGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="2.8" cy="3.2" r="1.4" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="13.2" cy="3.2" r="1.4" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="8" cy="13.6" r="1.4" stroke="currentColor" strokeWidth="1.2" />
        <path d="M3.8 4.2 6.5 6.6M12.2 4.2 9.5 6.6M8 10.1v2.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
);

// A folder — the Files app (ChatOSS Drive made visible, docs/drive-design.md).
const FilesGlyph: React.FC = () => (
    <Tile id="files" from="#5bb8e0" to="#2f8fc2">
        <rect x="13" y="16" width="18" height="9" rx="3" fill="#fff" opacity="0.92" />
        <rect x="13" y="22" width="38" height="26" rx="6" fill="#fff" />
    </Tile>
);

// A 2×2 app grid — the OS's app manager. Apps is a real left-side app now, so
// it renders as a colorful filled tile (like Code/Kanban/Chat), not a quiet
// outline. The Apps manager's own rows reuse this same glyph.
const AppsGlyph: React.FC = () => (
    <Tile id="apps" from="#5b8def" to="#3a63c8">
        <rect x="14" y="14" width="15" height="15" rx="4.5" fill="#fff" />
        <rect x="35" y="14" width="15" height="15" rx="4.5" fill="#fff" opacity="0.9" />
        <rect x="14" y="35" width="15" height="15" rx="4.5" fill="#fff" opacity="0.9" />
        <rect x="35" y="35" width="15" height="15" rx="4.5" fill="#fff" />
    </Tile>
);

// An open book — the documentation app.
const DocsGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8 3.4C6.9 2.5 5.4 2.2 3.2 2.2c-.4 0-.7.3-.7.7v8.4c0 .4.3.7.7.7 2.2 0 3.7.3 4.8 1.2 1.1-.9 2.6-1.2 4.8-1.2.4 0 .7-.3.7-.7V2.9c0-.4-.3-.7-.7-.7-2.2 0-3.7.3-4.8 1.2Zm0 0v9.8"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

/** API Explorer — braces, the universal "this is an interface" mark. */
const ApisGlyph: React.FC = () => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M7 3.5C5 3.5 5.5 8 3.5 9c2 1 1.5 5.5 3.5 5.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M11 3.5c2 0 1.5 4.5 3.5 5.5-2 1-1.5 5.5-3.5 5.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const SECTION_CONFIG: Record<AppSection, { label: string; glyph: React.FC }> = {
    // Left-side (working) apps use filled tile icons (see Tile above); the
    // right-side utilities keep monochrome outline glyphs.
    code: { label: 'Code', glyph: CodeGlyph },
    kanban: { label: 'Kanban', glyph: KanbanGlyph },
    chat: { label: 'Chat', glyph: ChatGlyph },
    models: { label: 'Models', glyph: ModelsGlyph },
    connect: { label: 'Connect', glyph: ConnectGlyph },
    files: { label: 'Drive', glyph: FilesGlyph },
    apis: { label: 'APIs', glyph: ApisGlyph },
    apps: { label: 'Apps', glyph: AppsGlyph },
    docs: { label: 'Docs', glyph: DocsGlyph },
};

/** Shared: a section's glyph + label (the Apps manager's rows, the dock's
 *  utility side in AppDock). */
export const sectionGlyph = (section: AppSection): React.FC => SECTION_CONFIG[section]?.glyph ?? AppsGlyph;
export const sectionLabel = (section: AppSection): string => SECTION_CONFIG[section]?.label ?? section;

// A saved order is honored for the ids it knows; new built-ins and newly
// installed apps are appended, so a custom order survives updates instead of
// being discarded on a length mismatch. Ids may be built-in sections OR
// external app ids ("com.example.notepad").
const loadOrder = (): string[] => {
    try {
        const stored = JSON.parse(localStorage.getItem(ORDER_KEY) || 'null');
        if (Array.isArray(stored)) {
            const known = stored.filter(
                (id, index): id is string => typeof id === 'string' && stored.indexOf(id) === index,
            );
            if (known.length > 0) return known;
        }
    } catch {
        // Malformed/nonexistent UI state falls back to the default order.
    }
    return DEFAULT_ORDER;
};

// Read the persisted dock order (built-in apps + installed .aip apps) without
// mounting the switcher.
export const loadSectionOrder = loadOrder;

interface PillItem {
    id: string;
    label: string;
    glyph?: React.FC;
    /** External apps: the manifest icon as a data URL. */
    icon?: string;
    external: boolean;
}

interface SectionSwitcherProps {
    value: AppSection;
    /** The open .aip app, if any — external pills highlight on this, and no
     *  built-in pill is active while an external app is in front. */
    activeExternal?: string | null;
    /** The ids of every currently-running external app (App.tsx `openApps`;
     *  `activeExternal` is the foreground one). An app that is open but hidden
     *  from the dock (dockVisible false) has no pill of its own, so it is
     *  rendered in a separate divided "running" section after the pinned pills
     *  — the macOS-dock style. */
    openApps?: string[];
    /** Compact mode (narrow window): icons only, names as hover tooltips. */
    compact?: boolean;
    onChange: (section: AppSection) => void;
    onOpenExternal?: (appId: string) => void;
    /** Right-click a pill → "Open in New Window" (desktop multi-window only).
     *  Receives either a built-in section or an external app id. */
    onOpenInNewWindow?: (target: { section: AppSection } | { externalAppId: string }) => void;
}

const SectionSwitcher: React.FC<SectionSwitcherProps> = ({
    value,
    activeExternal,
    openApps,
    compact,
    onChange,
    onOpenExternal,
    onOpenInNewWindow,
}) => {
    const [order, setOrder] = useState<string[]>(loadOrder);
    const [dragging, setDragging] = useState<string | null>(null);
    const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
    // The OS registry decides WHICH apps show; `order` only decides where.
    const installed = useInstalledApps();

    // Right-click context menu ("Open in New Window"). Pinned to the cursor and
    // portaled to document.body (mirrors CodeSidebar's `.code-ctx-menu` pattern),
    // so it isn't clipped by the dock's overflow or stacking context. The menu
    // stores the pill it was opened from so the action knows whether it's a
    // built-in section or an external .aip app.
    const [ctxMenu, setCtxMenu] = useState<{ id: string; external: boolean; x: number; y: number } | null>(null);
    const ctxMenuRef = useRef<HTMLDivElement | null>(null);
    // The menu opens UPWARD from the dock icon (its bottom edge sits just above
    // the icon) so it never covers the icon it was opened from. We measure the
    // real rendered height after mount and clamp within the viewport — if there
    // isn't room above, it falls back to opening downward below the cursor.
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
        // Capture phase so the same right-click that OPENED the menu can't
        // immediately close it (the contextmenu fires after mousedown).
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown, true);
            document.removeEventListener('keydown', onKey);
        };
    }, [ctxMenu]);

    useEffect(() => {
        try {
            localStorage.setItem(ORDER_KEY, JSON.stringify(order));
        } catch {
            // Non-essential UI state — ignore write failures.
        }
    }, [order]);

    // Cross-window settings sync: another window reordered the dock — re-read the
    // shared order and apply it. Uses the raw setOrder (not the drop handler), so
    // this can't re-broadcast. No-op off-desktop. See lib/settingsSync.ts.
    useEffect(() => onSettingChanged('sectionOrder', () => setOrder(loadOrder())), []);

    const items = useMemo(() => {
        // Left-side built-in pills + every installed .aip app. Utility
        // (right-side) apps render icon-only in AppDock and are pinned there.
        const entries = new Map<string, PillItem>();
        for (const app of installed) {
            if (!app.dockVisible) continue;
            if (app.origin === 'external') {
                entries.set(app.module, {
                    id: app.module,
                    label: app.name ?? app.module,
                    icon: app.icon,
                    external: true,
                });
            } else if (isBuiltinSection(app.module) && dockSideOf(app.module) === 'left') {
                entries.set(app.module, {
                    id: app.module,
                    label: SECTION_CONFIG[app.module].label,
                    glyph: SECTION_CONFIG[app.module].glyph,
                    external: false,
                });
            }
        }
        const ordered = order.filter((id) => entries.has(id));
        const missing = [...entries.keys()].filter((id) => !ordered.includes(id));
        // 🔴 The Apps app is ALWAYS pinned to the far right of the left-side pills
        // (immediately left of the dock divider), so every newly installed app
        // lands to its LEFT. Force it last here regardless of the saved order or
        // install order — a drag that moves it just snaps back on re-render.
        const combined = [...ordered, ...missing].filter((id) => id !== 'apps');
        if (entries.has('apps')) combined.push('apps');
        return combined.map((id) => entries.get(id)!);
    }, [order, installed]);

    // The divided "running" section: external apps that are OPEN (mounted,
    // state preserved) but hidden from the dock (dockVisible false) — they have
    // no pill of their own. Rendered after a macOS-style divider so the user
    // can see + click back to a running app that isn't pinned. Pure selection
    // lives in lib/dockSections.ts so it can be unit-tested without React. An
    // open app that IS dockVisible already has a pill (and highlights as the
    // active app), so it is deliberately not duplicated here.
    const runningApps = useMemo<DockRunningApp[]>(
        () => openButNotDocked(openApps ?? [], installed),
        [openApps, installed],
    );

    // Click an external app's pill: its own floating window when the manifest
    // declares one, otherwise the inline overlay (today's behaviour). A refusal
    // — the browser preview, an uninstalled record, an invalid declaration —
    // falls back to inline, so a click is NEVER a no-op.
    const openExternal = (appId: string) => {
        if (isFloatingApp(appId)) {
            void openAppWindow(appId, value).then((label) => {
                if (!label) onOpenExternal?.(appId);
            });
            return;
        }
        onOpenExternal?.(appId);
    };

    const updateDropTarget = (event: React.DragEvent<HTMLButtonElement>, id: string) => {
        event.preventDefault();
        if (!dragging) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const after = event.clientX >= rect.left + rect.width / 2;
        setDropTarget((previous) =>
            previous?.id === id && previous.after === after ? previous : { id, after },
        );
    };

    const handleDrop = (event: React.DragEvent<HTMLButtonElement>, id: string) => {
        event.preventDefault();
        event.stopPropagation();
        if (!dragging) return;

        // Reorder against the RENDERED list (order may be missing new ids).
        const renderedIds = items.map((item) => item.id);
        const fromIndex = renderedIds.indexOf(dragging);
        let toIndex = renderedIds.indexOf(id);
        if (fromIndex < 0 || toIndex < 0) return;
        if (dropTarget?.id === id && dropTarget.after) toIndex += 1;
        if (fromIndex < toIndex) toIndex -= 1;

        const next = [...renderedIds];
        next.splice(fromIndex, 1);
        next.splice(toIndex, 0, dragging);
        setOrder(next);
        setDropTarget(null);
        // Dock order is a shared user setting — persist synchronously (the effect
        // below also writes it, but after commit) and tell the other windows to
        // re-read it. See lib/settingsSync.ts. Receivers reload via loadOrder()
        // (not this handler), so a remote apply can't echo back.
        try {
            localStorage.setItem(ORDER_KEY, JSON.stringify(next));
        } catch {
            // non-essential UI state — the effect will retry the write
        }
        broadcastSetting('sectionOrder');
    };

    const endDrag = () => {
        setDragging(null);
        setDropTarget(null);
    };

    return (
        <div className={`section-switcher ${compact ? 'section-switcher--compact' : ''}`} role="tablist" aria-label="Section">
            {items.map(({ id, label, glyph: Glyph, icon, external }) => {
                const active = external ? activeExternal === id : !activeExternal && value === id;
                const beingDragged = dragging === id;
                const dropBefore = dropTarget?.id === id && !dropTarget.after;
                const dropAfter = dropTarget?.id === id && dropTarget.after;
                return (
                    <button
                        key={id}
                        type="button"
                        role="tab"
                        draggable={id !== 'apps'}
                        aria-selected={active}
                        aria-label={label}
                        data-tooltip={label}
                        className={`section-switcher-opt ${active ? 'active' : ''} ${
                            beingDragged ? 'is-dragging' : ''
                        } ${dropBefore ? 'drop-before' : ''} ${dropAfter ? 'drop-after' : ''}`}
                        onClick={() => {
                            if (external) openExternal(id);
                            else onChange(id as AppSection);
                        }}
                        onContextMenu={(event) => {
                            // Right-click → "Open in New Window" context menu.
                            // The Apps app is the OS control panel (not an app
                            // you'd pop into its own window), so skip it there.
                            if (!onOpenInNewWindow || id === 'apps') return;
                            event.preventDefault();
                            setCtxMenu({ id, external, x: event.clientX, y: event.clientY });
                        }}
                        onDragStart={(event) => {
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('text/plain', id);
                            setDragging(id);
                        }}
                        // WKWebView requires BOTH events to be cancelled before it
                        // treats an element as a valid HTML5 drop target.
                        onDragEnter={(event) => updateDropTarget(event, id)}
                        onDragOver={(event) => updateDropTarget(event, id)}
                        onDragLeave={() =>
                            setDropTarget((previous) => (previous?.id === id ? null : previous))
                        }
                        onDrop={(event) => handleDrop(event, id)}
                        onDragEnd={endDrag}
                    >
                        {icon ? (
                            <img className="section-switcher-icon" src={icon} alt="" />
                        ) : Glyph ? (
                            <span className="section-switcher-glyph">
                                <Glyph />
                            </span>
                        ) : (
                            <span className="section-switcher-letter" aria-hidden="true">
                                {label.slice(0, 1).toUpperCase()}
                            </span>
                        )}
                        <span className="section-switcher-label">{label}</span>
                    </button>
                );
            })}
            {/* ── Running section ─────────────────────────────────────────────
                A macOS-dock-style divider separates the pinned (reorderable)
                pills from the running-but-unpinned apps: external apps that are
                OPEN (mounted) but hidden from the dock (dockVisible false) — they
                have no pill of their own. The divider renders ONLY when there is
                at least one such app (no empty divider). Clicking a running pill
                focuses that app, exactly like its docked counterpart would. */}
            {runningApps.length > 0 && (
                <>
                    <span className="section-switcher-divider" aria-hidden="true" />
                    {runningApps.map((app) => {
                        const active = activeExternal === app.id;
                        return (
                            <button
                                key={`running:${app.id}`}
                                type="button"
                                role="tab"
                                // Running apps are not reorderable into the pinned
                                // section — no draggable.
                                aria-selected={active}
                                aria-label={app.name}
                                data-tooltip={app.name}
                                className={`section-switcher-opt section-switcher-opt--running ${
                                    active ? 'active' : ''
                                }`}
                                onClick={() => openExternal(app.id)}
                            >
                                {app.icon ? (
                                    <img className="section-switcher-icon" src={app.icon} alt="" />
                                ) : (
                                    <span className="section-switcher-letter" aria-hidden="true">
                                        {app.name.slice(0, 1).toUpperCase()}
                                    </span>
                                )}
                                <span className="section-switcher-label">{app.name}</span>
                            </button>
                        );
                    })}
                </>
            )}
            {ctxMenu &&
                onOpenInNewWindow &&
                createPortal(
                    <div
                        className="dock-ctx-menu"
                        role="menu"
                        ref={ctxMenuRef}
                        style={(() => {
                            // Position the menu ABOVE the dock icon it was opened
                            // from: its bottom edge sits just above the cursor (which
                            // is on the icon), so the popup never covers the icon
                            // and never bleeds off the bottom of the screen. Clamp
                            // within the viewport on both axes; if there isn't room
                            // above, fall back to opening downward below the cursor.
                            const MENU_W = 180;
                            const GAP = 6; // gap between the menu's bottom and the icon
                            const h = menuH || 80; // measured; 2-item fallback until measured
                            const left = Math.max(8, Math.min(ctxMenu.x, window.innerWidth - MENU_W - 8));
                            let top = ctxMenu.y - h - GAP; // open upward
                            if (top < 8) {
                                // Not enough room above — open downward below the cursor.
                                top = ctxMenu.y + GAP;
                            }
                            // Last-resort clamp so it never bleeds off the bottom.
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
                                if (!menu) return;
                                if (menu.external) {
                                    onOpenInNewWindow({ externalAppId: menu.id });
                                } else {
                                    onOpenInNewWindow({ section: menu.id as AppSection });
                                }
                            }}
                        >
                            Open in New Window
                        </button>
                        {/* The escape hatch for a manifest-declared floating app:
                            open it INLINE in this window's app area instead of in
                            its own window. Offered only for apps that would
                            otherwise float, so the menu stays a one-liner for
                            every other app. */}
                        {ctxMenu.external && isFloatingApp(ctxMenu.id) && (
                            <button
                                type="button"
                                className="dock-ctx-item"
                                role="menuitem"
                                onClick={() => {
                                    const menu = ctxMenu;
                                    setCtxMenu(null);
                                    if (menu) onOpenExternal?.(menu.id);
                                }}
                            >
                                Open in Main Window
                            </button>
                        )}
                        {/* "Remove from dock": hide the pill from the dock. Pinned
                            right-side utility apps (Connect, Docs) can't be hidden,
                            so the option is only offered for non-pinned apps — the
                            built-in left-side sections + every installed .aip app.
                            Built-ins are permanent (still reachable from the Apps
                            app); .aip apps can be re-shown there too. */}
                        {!isDockPinned(ctxMenu.id) && (
                            <button
                                type="button"
                                className="dock-ctx-item dock-ctx-item--danger"
                                role="menuitem"
                                onClick={() => {
                                    const menu = ctxMenu;
                                    setCtxMenu(null);
                                    if (!menu) return;
                                    setAppDockVisible(menu.id, false);
                                }}
                            >
                                Remove from Dock
                            </button>
                        )}
                    </div>,
                    document.body,
                )}
        </div>
    );
};

export default SectionSwitcher;
