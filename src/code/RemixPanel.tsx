// RemixPanel — the right column of the Code section's Remix tab.
//
// Two states, one surface:
//   • no active workspace (or "Switch app") → the PICKER: your remixes first,
//     then the installed apps you haven't remixed;
//   • an active workspace → the WORKSPACE view, top to bottom: which app and
//     where it lives, the state card (what the dock runs, what hasn't been
//     applied, what upstream has), a conflict banner when a merge is open, the
//     actions (Apply first — it's the common one; Pull only when upstream has
//     something; Submit PR; ⋯ for Reveal / Restore original / Delete), the
//     status line, and a Live preview | Changes pane.
//
// The ACTIONS run through useRemixWorkspace (the shared controller); this
// component holds presentation state only. No git here.

import React, { useEffect, useMemo, useState } from 'react';
import CreatePreview from '../apps/CreatePreview';
import { useExternalApps } from '../lib/externalApps';
import { joinPath } from '../lib/remix';
import { samePath } from '../lib/paths';
import type { CodeChatEngine } from './useChat';
import type { RemixWorkspaceController } from './useRemixWorkspace';
import {
    RemixActions,
    RemixAppIcon,
    RemixChangesList,
    RemixConflictBanner,
    RemixDeleteConfirm,
    RemixNoticeLine,
    RemixPicker,
    RemixPrSheet,
    RemixStateCard,
    displayPath,
    shortRepo,
    useRemixChanges,
    userRequestsFor,
} from './RemixParts';
import './remix.css';

interface RemixPanelProps {
    controller: RemixWorkspaceController;
    /** The remix engine — read for the user's requests (the PR default). */
    engine?: CodeChatEngine | null;
    /** Open the Apps app (the picker's empty state links to the Store). */
    onOpenApps?: () => void;
}

const TAB_KEY = 'chatoss.remix.panelTab.v1';

const loadTab = (): 'preview' | 'changes' => {
    try {
        return localStorage.getItem(TAB_KEY) === 'changes' ? 'changes' : 'preview';
    } catch {
        return 'preview';
    }
};

const RemixPanel: React.FC<RemixPanelProps> = ({ controller, engine, onOpenApps }) => {
    const apps = useExternalApps();
    const { active } = controller;
    const [showPicker, setShowPicker] = useState(false);
    const [sheet, setSheet] = useState<'none' | 'pr' | 'delete'>('none');
    const [tab, setTab] = useState<'preview' | 'changes'>(loadTab);
    const [against, setAgainst] = useState<'applied' | 'original'>('applied');

    useEffect(() => {
        setSheet('none');
    }, [active?.appId]);
    useEffect(() => {
        try {
            localStorage.setItem(TAB_KEY, tab);
        } catch {
            // non-essential UI state — ignore.
        }
    }, [tab]);

    const changes = useRemixChanges(controller, against, `${controller.previewKey}:${active?.appId ?? ''}`, tab === 'changes' && !!active && !showPicker);
    const conversations = engine?.conversations;
    const requests = useMemo(
        () => (active && conversations ? userRequestsFor({ conversations }, active.folder, samePath) : []),
        [active, conversations],
    );

    if (!active || showPicker) {
        return (
            <div className="remix-panel" aria-label="Remix">
                {active && (
                    <button type="button" className="remix-panel__back" onClick={() => setShowPicker(false)}>
                        ← Back to {active.appName}
                    </button>
                )}
                <RemixPicker controller={controller} apps={apps} onPicked={() => setShowPicker(false)} onOpenApps={onOpenApps} />
            </div>
        );
    }

    const app = apps.find((entry) => entry.id === active.appId) ?? null;
    const appFolder = joinPath(active.folder, active.subdir || '.');

    return (
        <div className="remix-panel remix-panel--workspace" aria-label={`Remix ${active.appName}`}>
            <div className="remix-panel__top">
                <div className="remix-head">
                    <RemixAppIcon app={app} name={active.appName} size="md" />
                    <div className="remix-head__title">
                        <span className="remix-head__name">{active.appName}</span>
                        <span className="remix-head__sub" title={`Workspace: ${displayPath(active.folder, 200)}`}>
                            {active.upstreamUrl ? `Remix of ${shortRepo(active.upstreamUrl)}` : 'Local-only remix'} · branch {active.branch}
                        </span>
                    </div>
                    <button
                        type="button"
                        className="remix-btn remix-btn--ghost"
                        disabled={!!controller.busy}
                        onClick={() => setShowPicker(true)}
                    >
                        Switch app
                    </button>
                </div>

                {controller.chatOutsideWorkspace && (
                    <div className="remix-warn" role="status">
                        <span>The remix chat is open on a different folder, so the agent isn’t editing {active.appName}.</span>
                        <button type="button" className="remix-link-btn" onClick={controller.returnToWorkspace}>
                            Back to {active.appName}
                        </button>
                    </div>
                )}

                <RemixStateCard controller={controller} record={active} />
                <RemixConflictBanner controller={controller} record={active} />
                <RemixActions controller={controller} record={active} onOpenPr={() => setSheet('pr')} onDelete={() => setSheet('delete')} />
                <RemixNoticeLine controller={controller} appId={active.appId} />
                {sheet === 'delete' && <RemixDeleteConfirm controller={controller} record={active} onDone={() => setSheet('none')} />}
            </div>

            {sheet === 'pr' ? (
                <div className="remix-panel__scroll">
                    <RemixPrSheet controller={controller} record={active} requests={requests} onClose={() => setSheet('none')} />
                </div>
            ) : (
                <>
                    <div className="remix-tabs" role="tablist" aria-label="Remix views">
                        <button type="button" role="tab" aria-selected={tab === 'preview'} className={`remix-tab ${tab === 'preview' ? 'is-active' : ''}`} onClick={() => setTab('preview')}>
                            Live preview
                        </button>
                        <button type="button" role="tab" aria-selected={tab === 'changes'} className={`remix-tab ${tab === 'changes' ? 'is-active' : ''}`} onClick={() => setTab('changes')}>
                            Changes
                        </button>
                    </div>
                    {tab === 'preview' ? (
                        <div className="remix-panel__preview">
                            <CreatePreview folderPath={appFolder} reloadKey={controller.previewKey} badge="Your remix — not installed until you Apply" />
                        </div>
                    ) : (
                        <div className="remix-panel__scroll">
                            <div className="remix-changes__head">
                                <label className="remix-changes__label" htmlFor="remix-changes-against">
                                    Show
                                </label>
                                <select
                                    id="remix-changes-against"
                                    className="remix-select"
                                    value={against}
                                    onChange={(event) => setAgainst(event.target.value === 'original' ? 'original' : 'applied')}
                                >
                                    <option value="applied">Changes not in your dock yet</option>
                                    <option value="original">Everything your remix changed</option>
                                </select>
                            </div>
                            <RemixChangesList
                                controller={controller}
                                set={changes.set}
                                loading={changes.loading}
                                emptyText={
                                    against === 'applied'
                                        ? 'Nothing waiting — your dock already runs everything in this remix.'
                                        : 'No changes yet. Ask the agent to change something.'
                                }
                            />
                        </div>
                    )}
                </>
            )}
        </div>
    );
};

export default RemixPanel;
