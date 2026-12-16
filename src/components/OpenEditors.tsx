import React, { useState } from 'react';
import FileIcon from './FileIcon';
import { gitLetterClass, type FileDecoration } from '../code/ideModel';
import type { CodeSession } from '../code/useCodeSession';

export const OPEN_EDITORS_COLLAPSED_KEY = 'chatoss.code.ide.openEditorsCollapsed.v1';

const loadCollapsed = (): boolean => {
    try {
        return localStorage.getItem(OPEN_EDITORS_COLLAPSED_KEY) === 'true';
    } catch {
        return false;
    }
};

/** A compact second route to open tabs when the horizontal strip overflows.
 *  Activation only: bulk/single close actions live in the tab's safe menu, so an
 *  unsaved buffer can never bypass IdeEditor's confirmation dialog here. */
const OpenEditors: React.FC<{
    code: CodeSession;
    decorations?: Record<string, FileDecoration>;
    onFilePicked?: () => void;
}> = ({ code, decorations, onFilePicked }) => {
    const [collapsed, setCollapsed] = useState(loadCollapsed);
    if (code.openTabs.length === 0) return null;
    const toggle = () => {
        setCollapsed((previous) => {
            const next = !previous;
            try {
                localStorage.setItem(OPEN_EDITORS_COLLAPSED_KEY, String(next));
            } catch {
                // Non-essential UI state.
            }
            return next;
        });
    };
    return (
        <section className="code-open-editors" aria-label="Open Editors">
            <button type="button" className="code-open-editors-toggle" onClick={toggle} aria-expanded={!collapsed}>
                <svg className={collapsed ? '' : 'is-open'} width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="m4 2 4 4-4 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span>Open Editors</span>
                <span className="code-open-editors-count">{code.openTabs.length}</span>
            </button>
            {!collapsed && (
                <div className="code-open-editors-list" role="list">
                    {code.openTabs.map((tab) => {
                        const decoration = decorations?.[tab.path];
                        const active = tab.path === code.activeTabPath;
                        return (
                            <button
                                key={tab.path}
                                type="button"
                                className={`code-open-editor-row ${active ? 'is-active' : ''}`}
                                title={tab.path}
                                onClick={() => {
                                    code.noteManualTabClick();
                                    code.activateTab(tab.path);
                                    onFilePicked?.();
                                }}
                            >
                                <FileIcon name={tab.name} size={14} />
                                <span className="code-open-editor-name">{tab.name}</span>
                                {tab.unsaved ? (
                                    <span className="code-open-editor-dirty" title="Unsaved changes" aria-label="Unsaved changes" />
                                ) : decoration?.unviewed ? (
                                    <span className="code-open-editor-unviewed" title="Edited by the agent — not viewed" aria-label="Edited by the agent" />
                                ) : decoration?.git ? (
                                    <span className={`file-tree-git file-tree-git--${gitLetterClass(decoration.git)}`}>{decoration.git}</span>
                                ) : null}
                            </button>
                        );
                    })}
                </div>
            )}
        </section>
    );
};

export default OpenEditors;
