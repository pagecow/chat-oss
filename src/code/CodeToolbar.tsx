import React from 'react';
import type { WorkAreaTab } from './useCodeSession';

// ── The Code right-panel toolbar (Claude-desktop style) ──────────────────────
//
// Replaces the single "editor panel" toggle that used to sit to the right of
// "+ New task" with one icon per right-side view. Clicking an icon opens that
// view in the right panel; clicking the icon of the view that is ALREADY open
// closes the panel again (exactly the toggle behaviour the shortcuts have).
//
// The shortcuts mirror the Claude desktop app's top-right controls:
//   Terminal  ⌘J      Changes  ⇧⌘D      Files  ⇧⌘F
// Kanban has no shortcut (⌘K is a command-palette binding elsewhere); it is
// reachable by click and from the drawer's own tab strip.
//
// 🔴 This component only RENDERS the buttons and describes the shortcuts — the
// key handling lives in CodeSection (so the native menu accelerator and the
// capture-phase keydown share one guarded toggle; see togglePanelOnce there).
// CODE_TOOL_ENTRIES is the single source of truth for BOTH: the icons render
// from it and src/code/codeToolbar.test.ts pins the shortcut labels against
// the handlers CodeSection registers.

export interface CodeToolEntry {
    id: WorkAreaTab;
    label: string;
    /** Displayed in the tooltip, e.g. '⌘J'. */
    shortcut?: string;
    /** `event.key` (lowercase) that opens this view, when it has a shortcut. */
    key?: string;
    /** True when the shortcut needs Shift (⇧). */
    shift?: boolean;
}

export const CODE_TOOL_ENTRIES: CodeToolEntry[] = [
    { id: 'terminal', label: 'Terminal', shortcut: '⌘J', key: 'j', shift: false },
    { id: 'diff', label: 'Changes', shortcut: '⇧⌘D', key: 'd', shift: true },
    { id: 'editor', label: 'Files', shortcut: '⇧⌘F', key: 'f', shift: true },
    { id: 'kanban', label: 'Kanban' },
];

const TerminalGlyph: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2.4 4.4 5.6 8l-3.2 3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M7.6 11.6h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const ChangesGlyph: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.9" y="1.9" width="12.2" height="12.2" rx="2.4" stroke="currentColor" strokeWidth="1.35" />
        <path d="M8 5.2v5.6M5.2 8h5.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
);

const FilesGlyph: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.9 4.6a1.1 1.1 0 0 1 1.1-1.1h3.1l1.6 1.6h5.3a1.1 1.1 0 0 1 1.1 1.1v5.6a1.1 1.1 0 0 1-1.1 1.1H3a1.1 1.1 0 0 1-1.1-1.1V4.6Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

// List glyph — the Kanban view's board columns read as rows here.
const KanbanGlyph: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="3.1" cy="4.2" r="1.05" fill="currentColor" />
        <circle cx="3.1" cy="8" r="1.05" fill="currentColor" />
        <circle cx="3.1" cy="11.8" r="1.05" fill="currentColor" />
        <path d="M6.2 4.2h6.7M6.2 8h6.7M6.2 11.8h6.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
);

const GLYPHS: Record<string, React.FC> = {
    terminal: TerminalGlyph,
    diff: ChangesGlyph,
    editor: FilesGlyph,
    kanban: KanbanGlyph,
};

interface CodeToolbarProps {
    /** The work-area tab currently selected (it is only visible when panelOpen). */
    activeTab: WorkAreaTab;
    /** True while the right panel is showing (the drawer is open). */
    panelOpen: boolean;
    /** Drives the amber dot on Changes — an unsaved edit is waiting to be reviewed. */
    dirtyFile: boolean;
    /** Toggle that view: opens it, or closes the panel when it is already the one showing. */
    onToggle: (id: WorkAreaTab) => void;
    /** IDE view: the same four icons act on the IDE's surfaces (bottom terminal,
     *  Changes in the editor column, the Explorer sidebar, the Kanban view). */
    ideMode?: boolean;
    /** Which IDE surfaces are showing — drives the icons' active state. */
    ideState?: { terminal: boolean; changes: boolean; kanban: boolean; sidebar: boolean };
    /** Files changed since the last commit (shown as a count on Changes). */
    changedCount?: number;
}

const CodeToolbar: React.FC<CodeToolbarProps> = ({ activeTab, panelOpen, dirtyFile, onToggle, ideMode, ideState, changedCount }) => (
    <div className="code-toolbar" role="toolbar" aria-label="Right panel">
        {CODE_TOOL_ENTRIES.map((entry) => {
            // IDE view: the Explorer is ALWAYS on screen, so the Files icon has
            // nothing to toggle — it is not rendered there (⇧⌘F still collapses
            // the sidebar for keyboard users).
            if (ideMode && entry.id === 'editor') return null;
            const Glyph = GLYPHS[entry.id];
            // IDE: each icon mirrors the IDE surface it toggles. Agent: the icon is
            // active while its view is the one showing in the right drawer.
            const active = ideMode && ideState
                ? entry.id === 'terminal'
                    ? ideState.terminal
                    : entry.id === 'diff'
                      ? ideState.changes
                      : entry.id === 'kanban'
                        ? ideState.kanban
                        : ideState.sidebar
                : panelOpen && activeTab === entry.id;
            const count = entry.id === 'diff' ? changedCount ?? 0 : 0;
            return (
                <button
                    key={entry.id}
                    type="button"
                    className={`code-tool-btn ${active ? 'is-active' : ''}`}
                    onClick={() => onToggle(entry.id)}
                    title={entry.shortcut ? `${entry.label} (${entry.shortcut})` : entry.label}
                    aria-label={entry.shortcut ? `${entry.label} (${entry.shortcut})` : entry.label}
                    aria-pressed={active}
                >
                    <Glyph />
                    {entry.id === 'diff' && dirtyFile && count === 0 && <span className="code-tool-dot" aria-hidden="true" />}
                    {count > 0 && <span className="code-tool-count">{count > 99 ? '99+' : count}</span>}
                </button>
            );
        })}
    </div>
);

export default CodeToolbar;
