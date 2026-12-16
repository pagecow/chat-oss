// RemixDrawer — the right-side remix agent that opens over a RUNNING .aip app
// when the user clicks "Remix" in the app's titlebar.
//
// The second of the two remix surfaces (the first is the Code section's Remix
// tab). It sits BELOW the app's titlebar (the app's own Update / close buttons
// stay reachable) and the app area to its left shows either the installed app
// or — with "Live preview" on — the remix WORKSPACE rendered live, so the
// user watches the agent's edits land without applying anything (App.tsx
// renders that preview layer; this drawer owns the toggle).
//
// It opens IMMEDIATELY on click and shows the setup (cloning can take a while)
// and any failure in place — the old drawer only opened after a successful
// setup, so a slow clone looked like a dead button and a failure was a silent
// console warning.
//
// Mounted only while open for the foreground app (App.tsx): an unmounted pane
// cannot fight the Code section's pane for the same engine, and the engine
// itself lives at the app root so closing the drawer never stops a turn.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import CodeChatPane from './CodeChatPane';
import type { CodeChatProps } from './CodeSection';
import type { CodeChatEngine } from './useChat';
import type { CodeSession } from './useCodeSession';
import { samePath } from '../lib/paths';
import type { RemixWorkspaceController } from './useRemixWorkspace';
import {
    RemixActions,
    RemixConflictBanner,
    RemixDeleteConfirm,
    RemixNoticeLine,
    RemixPrSheet,
    RemixStateCard,
    shortRepo,
    userRequestsFor,
} from './RemixParts';
import './remix.css';

interface RemixDrawerProps {
    /** The app this drawer is for (the foreground .aip app). */
    appId: string;
    /** Its display name — shown before the workspace exists. */
    appName: string;
    onClose: () => void;
    controller: RemixWorkspaceController;
    /** The remix engine + its composer bundle (owned at the app root). */
    chat: CodeChatProps;
    engine: CodeChatEngine;
    session: CodeSession;
    /** Project open/close plumbing shared with the Code section. */
    onOpenFolder: () => void;
    /** Whether the app area shows the live workspace preview. */
    livePreview: boolean;
    onToggleLivePreview: () => void;
    noModels?: boolean;
    paidCloudUser?: boolean;
}

const RemixDrawer: React.FC<RemixDrawerProps> = ({
    appId,
    appName,
    onClose,
    controller,
    chat,
    engine,
    session,
    onOpenFolder,
    livePreview,
    onToggleLivePreview,
    noModels,
    paidCloudUser,
}) => {
    const { active, busy, records, select } = controller;
    const record = active?.appId === appId ? active : null;
    const preparing = busy?.kind === 'select' && busy.appId === appId;
    const hasRecord = records.some((entry) => entry.appId === appId);
    const [sheet, setSheet] = useState<'none' | 'pr' | 'delete'>('none');
    // The pane's narrow-window adjustments read the viewport width.
    const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1180 : window.innerWidth));
    useEffect(() => {
        const onResize = () => setWindowWidth(window.innerWidth);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    useEffect(() => {
        setSheet('none');
    }, [record?.appId]);
    // The active remix moved to another app (the Code tab) while this drawer
    // was hidden: coming back to this app makes it the active remix again, so
    // every button here acts on the app on screen.
    // ONE attempt per app: a failing select must surface its error, not retry
    // in a loop every time `busy` clears.
    const autoSelectedRef = useRef<string | null>(null);
    useEffect(() => {
        if (record || !hasRecord || busy || autoSelectedRef.current === appId) return;
        autoSelectedRef.current = appId;
        void select(appId);
    }, [record, hasRecord, busy, select, appId]);

    const conversations = engine.conversations;
    const requests = useMemo(
        () => (record ? userRequestsFor({ conversations }, record.folder, samePath) : []),
        [record, conversations],
    );

    return (
        <aside className="remix-drawer" aria-label={`Remix ${record?.appName ?? appName}`}>
            <div className="remix-drawer__header">
                <div className="remix-drawer__title">
                    <span className="remix-drawer__name">Remix · {record?.appName ?? appName}</span>
                    <span className="remix-drawer__sub">
                        {record
                            ? `${record.upstreamUrl ? shortRepo(record.upstreamUrl) : 'local-only'} · from v${record.baseVersion}`
                            : preparing
                              ? 'Setting up…'
                              : 'Not set up yet'}
                    </span>
                </div>
                {record && (
                    <button
                        type="button"
                        className={`remix-toggle ${livePreview ? 'is-on' : ''}`}
                        aria-pressed={livePreview}
                        title={
                            livePreview
                                ? 'Showing your remix live on the left — click to show the installed app'
                                : 'Showing the installed app — click to preview your remix live'
                        }
                        onClick={onToggleLivePreview}
                    >
                        <span className="remix-toggle__dot" aria-hidden="true" />
                        Live preview
                    </button>
                )}
                <button type="button" className="remix-drawer__close" onClick={onClose} aria-label="Close remix panel" title="Close">
                    ×
                </button>
            </div>

            {!record ? (
                <div className="remix-drawer__setup">
                    <div className="remix-setup-card">
                        {preparing ? (
                            <>
                                <span className="remix-spinner remix-spinner--lg" aria-hidden="true" />
                                <strong>Setting up your remix</strong>
                                <p>{busy?.label}</p>
                                <p className="remix-setup-card__hint">
                                    You get your own copy of {appName} to change with the agent. The app on the left keeps
                                    running as it is until you apply your remix.
                                </p>
                            </>
                        ) : (
                            <>
                                <strong>Remix {appName}</strong>
                                <RemixNoticeLine controller={controller} appId={appId} />
                                <button type="button" className="remix-btn remix-btn--primary" disabled={!!busy} onClick={() => void select(appId)}>
                                    {hasRecord ? `Open my remix of ${appName}` : `Set up a remix of ${appName}`}
                                </button>
                            </>
                        )}
                    </div>
                </div>
            ) : (
                <>
                    <div className="remix-drawer__top">
                        <RemixStateCard controller={controller} record={record} compact />
                        <RemixConflictBanner controller={controller} record={record} />
                        <RemixActions controller={controller} record={record} onOpenPr={() => setSheet('pr')} onDelete={() => setSheet('delete')} />
                        <RemixNoticeLine controller={controller} appId={appId} />
                        {sheet === 'delete' && <RemixDeleteConfirm controller={controller} record={record} onDone={() => setSheet('none')} />}
                        {controller.chatOutsideWorkspace && (
                            <div className="remix-warn" role="status">
                                <span>The chat is open on a different folder.</span>
                                <button type="button" className="remix-link-btn" onClick={controller.returnToWorkspace}>
                                    Back to {record.appName}
                                </button>
                            </div>
                        )}
                    </div>
                    {sheet === 'pr' ? (
                        <div className="remix-drawer__sheet">
                            <RemixPrSheet controller={controller} record={record} requests={requests} onClose={() => setSheet('none')} />
                        </div>
                    ) : (
                        <div className="remix-drawer__pane">
                            <CodeChatPane
                                chat={chat}
                                engine={engine}
                                projectName={record.appName}
                                projectRoot={session.projectRoot}
                                recentProjects={session.recentProjects}
                                onOpenProject={(path) => session.openProject(path)}
                                onOpenFolder={onOpenFolder}
                                sidebarCollapsed={false}
                                rightPanelOpen={true}
                                windowWidth={windowWidth}
                                noModels={noModels}
                                paidCloudUser={paidCloudUser}
                                remix={{ appName: record.appName, previewSide: livePreview ? 'left' : null }}
                            />
                        </div>
                    )}
                </>
            )}
        </aside>
    );
};

export default RemixDrawer;
