// useRemixWorkspace — the ONE controller behind every Remix surface.
//
// Instances live at the app root (App.tsx) like the chat engines, so:
//   • the Code section's Remix tab (the picker + workspace panel),
//   • the per-app Remix drawer (opened from an .aip app's titlebar), and
//   • the titlebar's "Update & merge remix" button
// share the same active workspace, busy state, and notices, and a running
// remix turn survives switching between them.
//
// The controller owns every async ACTION (create/select, pull, update, apply,
// restore, delete, PR, the agent hand-offs) and the state those actions need.
// Rules it enforces so no surface has to:
//   • ONE operation at a time (a double-click can't clone twice or race a
//     pull against an apply);
//   • no git action while the remix agent is mid-turn in that workspace (a
//     pull used to auto-commit half-written edits and merge under the agent);
//   • conflicts ALWAYS reach the agent — from the panel, the drawer, and the
//     titlebar Update alike — and a prompt is only sent once the chat for that
//     workspace is the active one (sending right after newChat() used to land
//     in the previously active conversation);
//   • failures are humanized into `notice`, never thrown at a click handler.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodeChatEngine } from './useChat';
import type { CodeSession } from './useCodeSession';
import {
    applyRemixToInstalledApp,
    createRemixWorkspace,
    deleteRemixWorkspace,
    getActiveRemixAppId,
    getRemixForApp,
    inferLegacyDock,
    isRemixConflictError,
    listRemixChanges,
    pullUpstreamIntoRemix,
    remixDock,
    remixFileDiff,
    remixWorkspaceStatus,
    removeRemix,
    restoreOriginalApp,
    saveRemix,
    setActiveRemixAppId,
    submitRemixPr,
    useActiveRemixAppId,
    useRemixes,
    type RemixChange,
    type RemixChangeSet,
    type RemixPullResult,
    type RemixRecord,
    type RemixWorkspaceStatus,
} from '../lib/remix';
import { checkLatestReleaseCached, describeError } from '../lib/aipUpdateCheck';
import { isExternalAppsReady, useExternalApps } from '../lib/externalApps';
import { samePath } from '../lib/paths';
import { recoverRemixes, remixAvailable, remixDeps, remixSourceForApp, startRemixSync } from '../lib/remixApp';
import { PR_DRAFT_PROMPT, conflictPrompt, parsePrDraft, shortRepo } from './remixText';

export type RemixOp = 'select' | 'pull' | 'update' | 'apply' | 'restore' | 'delete' | 'pr';

export interface RemixBusy {
    kind: RemixOp;
    appId: string;
    label: string;
}

export interface RemixNotice {
    kind: 'ok' | 'info' | 'error' | 'conflict';
    text: string;
    /** The app the notice is about (surfaces for other apps don't show it). */
    appId?: string;
    /** A link to show with the notice (the PR). */
    link?: { url: string; label: string };
    /** Files with conflicts (kind 'conflict') — offers "Resolve with the agent". */
    conflicts?: string[];
}

export interface RemixWorkspaceController {
    /** Every remix workspace, newest first (reactive). */
    records: RemixRecord[];
    /** The workspace the Remix surfaces are focused on (null before any pick). */
    active: RemixRecord | null;
    /** Remix needs the desktop app (disk + git). */
    available: boolean;
    /** The operation currently running (null when idle). */
    busy: RemixBusy | null;
    /** The last outcome, success or failure (null when none). */
    notice: RemixNotice | null;
    clearNotice: () => void;
    /** Git state of the ACTIVE workspace (null until first read). */
    workspace: RemixWorkspaceStatus | null;
    /** Git state of any workspace that has been read. */
    statusFor: (appId: string) => RemixWorkspaceStatus | null;
    /** True while the remix agent has a turn running in the active workspace. */
    agentRunning: boolean;
    /** The remix chat is open on a folder that is NOT the active workspace. */
    chatOutsideWorkspace: boolean;
    /** Bumps whenever the workspace files change — live previews reload on it. */
    previewKey: number;
    /** The last PR opened for the active app. */
    lastPrUrl: string | null;
    /** A PR title/body the agent drafted (consumed by the PR form). */
    prDraft: { title: string; body: string } | null;
    prDrafting: boolean;
    /** Make an app's workspace the active remix: create it when missing (or
     *  re-adopt a folder whose record was lost), open it in the remix session,
     *  and land in its chat. Resolves with the workspace (or null on failure,
     *  with `notice` explaining). A second call for the same app while the
     *  first is running joins it instead of cloning twice. */
    select: (appId: string) => Promise<RemixRecord | null>;
    /** Re-read the active workspace's git state (`fetch` checks upstream). */
    refresh: (opts?: { fetch?: boolean }) => Promise<void>;
    /** Merge upstream (the given release tag, else the default branch). */
    pull: (tag?: string | null) => Promise<void>;
    /** The titlebar Update for a remixed app: merge upstream (the offered
     *  release tag, else the branch) and reinstall — conflicts go to the agent. */
    updateFromUpstream: (appId: string, tag?: string | null) => Promise<void>;
    /** Rebuild the .aip from the workspace and install it in place. */
    apply: () => Promise<void>;
    /** Reinstall the version the remix started from. */
    restoreOriginal: () => Promise<void>;
    /** Delete the workspace (optionally restoring the original app first). */
    deleteRemix: (opts: { restoreFirst: boolean }) => Promise<boolean>;
    /** Hand the conflicted files to the remix agent. */
    resolveConflicts: (files?: string[]) => void;
    /** Changed files of the active workspace. */
    listChanges: (against: 'upstream' | 'applied' | 'original') => Promise<RemixChangeSet | null>;
    /** One file's diff against `base`. */
    fileDiff: (base: string, change: RemixChange) => Promise<string>;
    /** Commit, fork when needed, push, open the PR. Resolves true on success. */
    submitPr: (title: string, body: string) => Promise<boolean>;
    /** Ask the remix agent to draft the PR title + description. */
    draftPrDescription: () => void;
    clearPrDraft: () => void;
    /** Put the remix chat back on the active workspace. */
    returnToWorkspace: () => void;
}

/** How long an automatic upstream check waits before re-fetching (network). */
const AUTO_FETCH_MS = 10 * 60 * 1000;

export const useRemixWorkspace = (opts: {
    engine: CodeChatEngine | null;
    session: CodeSession | null;
}): RemixWorkspaceController => {
    // Read the engines through a ref so every callback keeps a stable identity
    // while always seeing the CURRENT engine object.
    const optsRef = useRef(opts);
    optsRef.current = opts;

    const records = useRemixes();
    const activeId = useActiveRemixAppId();
    const active = activeId ? (records.find((record) => record.appId === activeId) ?? null) : null;
    const externalApps = useExternalApps();

    const [busy, setBusy] = useState<RemixBusy | null>(null);
    const [notice, setNotice] = useState<RemixNotice | null>(null);
    const [statusByApp, setStatusByApp] = useState<Record<string, RemixWorkspaceStatus>>({});
    const [previewKey, setPreviewKey] = useState(0);
    const [lastPr, setLastPr] = useState<{ appId: string; url: string } | null>(null);
    const [prDraft, setPrDraft] = useState<{ title: string; body: string } | null>(null);
    const [prDrafting, setPrDrafting] = useState(false);
    const [sendNonce, setSendNonce] = useState(0);

    const opRef = useRef<{ kind: RemixOp; appId: string } | null>(null);
    const pendingSelectRef = useRef<{ appId: string; promise: Promise<RemixRecord | null> } | null>(null);
    const pendingSendRef = useRef<{ folder: string; text: string } | null>(null);
    // The agent's PR draft in flight: `baseline` is the chat's message count
    // when the prompt was sent (set by the send effect), so the reply is the
    // newest assistant message after it — no brittle prompt-text matching.
    const draftRef = useRef<{ folder: string; baseline: number | null } | null>(null);
    const lastFetchRef = useRef<Record<string, number>>({});
    const releaseTagRef = useRef<Record<string, string | null>>({});

    const clearNotice = useCallback(() => setNotice(null), []);

    // ── One-time wiring: cross-window sync + recovery of lost records ────────
    useEffect(() => {
        if (!remixAvailable()) return;
        startRemixSync();
        void recoverRemixes().then((recovered) => {
            if (recovered.length > 0) console.info('[chatoss] remix: re-adopted', recovered.map((r) => r.appId));
        });
    }, []);

    // Records written before the `dock` field: decide once whether the dock
    // runs the remix (see inferLegacyDock). Only for apps that are installed
    // and loaded — an unloaded list must not read as "never installed".
    useEffect(() => {
        if (!isExternalAppsReady()) return;
        for (const record of records) {
            if (record.dock) continue;
            const app = externalApps.find((entry) => entry.id === record.appId);
            if (!app) continue;
            saveRemix({ ...record, dock: inferLegacyDock(record, app.installedAt) });
        }
    }, [records, externalApps]);

    // ── Engine helpers ────────────────────────────────────────────────────────
    const agentRunningFor = useCallback((folder: string): boolean => {
        const engine = optsRef.current.engine;
        if (!engine) return false;
        return engine.conversations.some((c) => samePath(c.projectRoot, folder) && !!engine.runStatusById[c.id]);
    }, []);

    /** Point the remix session + a chat at the workspace. Reopens the newest
     *  existing chat for the folder instead of spawning a new one per visit. */
    const ensureChatFor = useCallback((record: RemixRecord): boolean => {
        const { engine, session } = optsRef.current;
        if (!engine || !session) return false;
        if (!samePath(session.projectRoot, record.folder)) session.openProject(record.folder);
        const convo = engine.activeConversation;
        if (convo && samePath(convo.projectRoot, record.folder)) return true;
        const existing = engine.conversations
            .filter((c) => samePath(c.projectRoot, record.folder))
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (existing) engine.setActiveConversationId(existing.id);
        else engine.newChat(record.folder);
        return true;
    }, []);

    /** Send a prompt to the workspace's chat — AFTER that chat is active. */
    const sendToAgent = useCallback(
        (record: RemixRecord, text: string): boolean => {
            if (!ensureChatFor(record)) return false;
            pendingSendRef.current = { folder: record.folder, text };
            setSendNonce((n) => n + 1);
            return true;
        },
        [ensureChatFor],
    );

    const engine = opts.engine;
    const activeConvo = engine?.activeConversation ?? null;
    useEffect(() => {
        const pending = pendingSendRef.current;
        if (!pending || !engine || !activeConvo || !samePath(activeConvo.projectRoot, pending.folder)) return;
        pendingSendRef.current = null;
        if (pending.text === PR_DRAFT_PROMPT && draftRef.current && draftRef.current.baseline === null) {
            draftRef.current.baseline = (activeConvo.messages ?? []).length;
        }
        void engine.send(pending.text);
    }, [engine, activeConvo, sendNonce]);

    // ── Workspace status ──────────────────────────────────────────────────────
    const refreshRecord = useCallback(async (record: RemixRecord, refreshOpts: { fetch?: boolean; force?: boolean } = {}) => {
        if (!remixAvailable()) return;
        const now = Date.now();
        const due = refreshOpts.force || now - (lastFetchRef.current[record.appId] ?? 0) > AUTO_FETCH_MS;
        const fetch = !!refreshOpts.fetch && !!record.upstreamUrl && due;
        try {
            if (fetch && record.upstreamUrl) {
                lastFetchRef.current[record.appId] = now;
                const release = await checkLatestReleaseCached(record.upstreamUrl);
                if (release.status === 'ok') releaseTagRef.current[record.appId] = release.release.tag;
                else if (release.status === 'none') releaseTagRef.current[record.appId] = null;
            }
            const status = await remixWorkspaceStatus(record, remixDeps(), {
                fetch,
                tag: releaseTagRef.current[record.appId] ?? null,
            });
            setStatusByApp((prev) => ({ ...prev, [record.appId]: status }));
        } catch (err) {
            console.warn('[chatoss] remix: status refresh failed', err);
        }
    }, []);

    const refresh = useCallback(
        async (refreshOpts: { fetch?: boolean } = {}) => {
            const id = getActiveRemixAppId();
            const record = id ? getRemixForApp(id) : undefined;
            if (record) await refreshRecord(record, { fetch: refreshOpts.fetch, force: refreshOpts.fetch });
        },
        [refreshRecord],
    );

    // Read the state whenever the active workspace changes (auto-fetch is
    // throttled), and again whenever its files change (agent edits, pulls).
    const activeKey = active?.appId ?? null;
    useEffect(() => {
        if (!activeKey) return;
        const record = getRemixForApp(activeKey);
        if (record) void refreshRecord(record, { fetch: true });
        setPreviewKey((k) => k + 1);
    }, [activeKey, refreshRecord]);

    useEffect(() => {
        if (!activeKey) return;
        let timer: number | undefined;
        const onChange = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                setPreviewKey((k) => k + 1);
                const record = getRemixForApp(activeKey);
                if (record) void refreshRecord(record);
            }, 400);
        };
        window.addEventListener('chatoss:files-changed', onChange);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('chatoss:files-changed', onChange);
        };
    }, [activeKey, refreshRecord]);

    const agentRunning = active ? agentRunningFor(active.folder) : false;
    // When the agent's turn ends, re-read (its edits change "unapplied").
    const wasRunningRef = useRef(false);
    useEffect(() => {
        if (wasRunningRef.current && !agentRunning && activeKey) {
            const record = getRemixForApp(activeKey);
            if (record) void refreshRecord(record);
        }
        wasRunningRef.current = agentRunning;
    }, [agentRunning, activeKey, refreshRecord]);

    // Follow the remix CHAT: opening an older chat (sidebar) bound to another
    // remix workspace makes that remix the active one, so the panel's buttons
    // always act on the workspace the agent is editing.
    const sessionRoot = opts.session?.projectRoot ?? null;
    useEffect(() => {
        if (!sessionRoot) return;
        const match = records.find((record) => samePath(record.folder, sessionRoot));
        if (match && match.appId !== getActiveRemixAppId()) setActiveRemixAppId(match.appId);
    }, [sessionRoot, records]);
    const chatOutsideWorkspace = !!active && !!sessionRoot && !samePath(sessionRoot, active.folder);

    // ── The agent's PR draft ──────────────────────────────────────────────────
    useEffect(() => {
        const draft = draftRef.current;
        if (!draft || draft.baseline === null || !engine || !activeConvo || !samePath(activeConvo.projectRoot, draft.folder)) return;
        if (engine.runStatusById[activeConvo.id] || pendingSendRef.current) return;
        const messages = activeConvo.messages ?? [];
        if (messages.length <= draft.baseline) return;
        const reply = messages
            .slice(draft.baseline)
            .reverse()
            .find((m) => m.role === 'assistant' && m.content.trim());
        if (!reply) return;
        draftRef.current = null;
        setPrDrafting(false);
        setPrDraft(parsePrDraft(reply.content));
    }, [engine, activeConvo]);

    // ── Operations ────────────────────────────────────────────────────────────
    const runOp = useCallback(
        async (kind: RemixOp, record: RemixRecord, label: string, fn: () => Promise<void>): Promise<boolean> => {
            if (opRef.current) {
                setNotice({ kind: 'info', appId: record.appId, text: 'Another remix action is still running — wait for it to finish.' });
                return false;
            }
            if (agentRunningFor(record.folder)) {
                setNotice({
                    kind: 'info',
                    appId: record.appId,
                    text: 'The remix agent is still working in this workspace — wait for it to finish (or press Stop), then try again.',
                });
                return false;
            }
            opRef.current = { kind, appId: record.appId };
            setBusy({ kind, appId: record.appId, label });
            setNotice(null);
            try {
                await fn();
                return true;
            } catch (err) {
                if (isRemixConflictError(err)) setNotice({ kind: 'conflict', appId: record.appId, text: err.message, conflicts: err.files });
                else setNotice({ kind: 'error', appId: record.appId, text: describeError(err) });
                return false;
            } finally {
                opRef.current = null;
                setBusy(null);
                setPreviewKey((k) => k + 1);
                const latest = getRemixForApp(record.appId);
                if (latest) void refreshRecord(latest);
            }
        },
        [agentRunningFor, refreshRecord],
    );

    const select = useCallback(
        (appId: string): Promise<RemixRecord | null> => {
            if (pendingSelectRef.current?.appId === appId) return pendingSelectRef.current.promise;
            if (opRef.current) {
                setNotice({ kind: 'info', appId, text: 'Another remix action is still running — wait for it to finish.' });
                return Promise.resolve(null);
            }
            const run = async (): Promise<RemixRecord | null> => {
                const { session, engine: currentEngine } = optsRef.current;
                if (!session || !currentEngine) {
                    setNotice({ kind: 'error', appId, text: 'The Remix workspace is not available in this window.' });
                    return null;
                }
                if (!remixAvailable()) {
                    setNotice({ kind: 'error', appId, text: 'Remix needs the ChatOSS desktop app — the browser preview has no disk access.' });
                    return null;
                }
                const existing = getRemixForApp(appId);
                const source = existing ? null : remixSourceForApp(appId);
                const name = existing?.appName ?? source?.name ?? 'the app';
                opRef.current = { kind: 'select', appId };
                setBusy({
                    kind: 'select',
                    appId,
                    label: existing
                        ? `Opening your remix of ${name}…`
                        : source?.sourceRepoUrl
                          ? `Cloning ${shortRepo(source.sourceRepoUrl)} for your remix of ${name}…`
                          : `Preparing a remix workspace for ${name}…`,
                });
                setNotice(null);
                try {
                    const deps = remixDeps();
                    let record = existing;
                    if (record && !(await deps.pathExists(record.folder))) {
                        // Definitively gone (the probe THROWS when it can't tell).
                        removeRemix(appId);
                        record = undefined;
                    }
                    if (!record) {
                        const src = source ?? remixSourceForApp(appId);
                        if (!src) throw new Error('That app is not installed in this ChatOSS — install it first, then remix it.');
                        record = await createRemixWorkspace(src, deps);
                        setNotice({
                            kind: record.upstreamError ? 'info' : 'ok',
                            appId,
                            text: record.upstreamError
                                ? `Your remix of ${record.appName} is ready, but it stays on this computer: ${record.upstreamError}`
                                : record.upstreamUrl
                                  ? `Your remix of ${record.appName} is ready — tell the agent what to change.`
                                  : `Your remix of ${record.appName} is ready (local-only — it was installed from a file, so there is no upstream to pull from or send a PR to).`,
                        });
                    }
                    setActiveRemixAppId(appId);
                    ensureChatFor(record);
                    return record;
                } catch (err) {
                    setNotice({ kind: 'error', appId, text: describeError(err) });
                    return null;
                } finally {
                    opRef.current = null;
                    setBusy(null);
                }
            };
            const promise = run().finally(() => {
                if (pendingSelectRef.current?.promise === promise) pendingSelectRef.current = null;
            });
            pendingSelectRef.current = { appId, promise };
            return promise;
        },
        [ensureChatFor],
    );

    const activeRecord = useCallback((): RemixRecord | null => {
        const id = getActiveRemixAppId();
        return id ? (getRemixForApp(id) ?? null) : null;
    }, []);

    const handlePullResult = useCallback(
        (record: RemixRecord, result: RemixPullResult, afterMerge?: string) => {
            if (result.status === 'no-upstream') {
                setNotice({ kind: 'info', appId: record.appId, text: result.detail });
            } else if (result.status === 'up-to-date') {
                setNotice({ kind: 'ok', appId: record.appId, text: `Already up to date with ${result.target.label}.` });
            } else if (result.status === 'merged') {
                setNotice({ kind: 'ok', appId: record.appId, text: afterMerge ?? `Merged ${result.target.label} into your remix. Click “Apply to my ChatOSS” to run it.` });
            } else if (result.unresolved) {
                setNotice({
                    kind: 'conflict',
                    appId: record.appId,
                    text: `${result.detail} Finish that merge first — the remix agent can resolve it.`,
                    conflicts: result.conflicts,
                });
            } else {
                const sent = sendToAgent(record, conflictPrompt(result.conflicts));
                setNotice({
                    kind: 'conflict',
                    appId: record.appId,
                    text: sent
                        ? `${result.detail}. The remix agent is resolving them — then click “Apply to my ChatOSS”.`
                        : `${result.detail}. Open the remix chat and ask the agent to resolve them.`,
                    conflicts: result.conflicts,
                });
            }
        },
        [sendToAgent],
    );

    const pull = useCallback(
        async (tag?: string | null) => {
            const record = activeRecord();
            if (!record) return;
            await runOp('pull', record, `Pulling ${tag ?? `upstream ${record.upstreamBranch ?? ''}`.trim()}…`, async () => {
                const result = await pullUpstreamIntoRemix(record, remixDeps(), { tag });
                handlePullResult(record, result);
            });
        },
        [activeRecord, runOp, handlePullResult],
    );

    const updateFromUpstream = useCallback(
        async (appId: string, tag?: string | null) => {
            const record = getRemixForApp(appId);
            if (!record) return;
            setActiveRemixAppId(appId);
            await runOp('update', record, `Updating ${record.appName}${tag ? ` to ${tag}` : ''} and keeping your remix…`, async () => {
                const deps = remixDeps();
                const result = await pullUpstreamIntoRemix(record, deps, { tag });
                if (result.status === 'conflicts' || result.status === 'no-upstream') {
                    handlePullResult(record, result);
                    return;
                }
                const applied = await applyRemixToInstalledApp(getRemixForApp(appId) ?? record, deps);
                setNotice({
                    kind: 'ok',
                    appId,
                    text:
                        result.status === 'merged'
                            ? `${applied.name} is now v${applied.version} — the update is merged and your remix changes are kept.`
                            : `${applied.name} v${applied.version} reinstalled from your remix (it already had ${result.target.label}).`,
                });
            });
        },
        [runOp, handlePullResult],
    );

    const apply = useCallback(async () => {
        const record = activeRecord();
        if (!record) return;
        await runOp('apply', record, 'Installing your remix…', async () => {
            const applied = await applyRemixToInstalledApp(record, remixDeps());
            setNotice({
                kind: 'ok',
                appId: record.appId,
                text: `Your dock now runs your remix of ${applied.name} (v${applied.version}). If the app is open, it just reloaded.`,
            });
        });
    }, [activeRecord, runOp]);

    const restoreOriginal = useCallback(async () => {
        const record = activeRecord();
        if (!record) return;
        await runOp('restore', record, `Restoring the original ${record.appName}…`, async () => {
            const restored = await restoreOriginalApp(record, remixDeps());
            setNotice({
                kind: 'ok',
                appId: record.appId,
                text: `The original ${restored.name} (v${restored.version}) is back in your dock. Your remix is kept — apply it again any time.`,
            });
        });
    }, [activeRecord, runOp]);

    const deleteRemix = useCallback(
        async ({ restoreFirst }: { restoreFirst: boolean }) => {
            const record = activeRecord();
            if (!record) return false;
            return runOp('delete', record, `Deleting your remix of ${record.appName}…`, async () => {
                const deps = remixDeps();
                if (restoreFirst && remixDock(record) === 'remix' && record.baseCommit) await restoreOriginalApp(record, deps);
                await deleteRemixWorkspace(getRemixForApp(record.appId) ?? record, deps);
                // The remix session must not keep pointing at a folder that no
                // longer exists (the chat would act on nothing).
                const { session } = optsRef.current;
                if (session) {
                    if (samePath(session.projectRoot, record.folder)) session.closeProject();
                    session.removeRecentProject(record.folder);
                }
                setStatusByApp((prev) => {
                    const next = { ...prev };
                    delete next[record.appId];
                    return next;
                });
                setNotice({
                    kind: 'ok',
                    text:
                        restoreFirst || remixDock(record) === 'original'
                            ? `Deleted your remix of ${record.appName}.`
                            : `Deleted your remix of ${record.appName}. Your dock keeps running the remixed build until the app is updated.`,
                });
            });
        },
        [activeRecord, runOp],
    );

    const resolveConflicts = useCallback(
        (files?: string[]) => {
            const record = activeRecord();
            if (!record) return;
            const list = files && files.length > 0 ? files : (statusByApp[record.appId]?.merge.unmerged ?? []);
            if (list.length === 0) return;
            sendToAgent(record, conflictPrompt(list));
            setNotice({ kind: 'info', appId: record.appId, text: 'Asked the remix agent to resolve the conflicts.' });
        },
        [activeRecord, sendToAgent, statusByApp],
    );

    const listChanges = useCallback(
        async (against: 'upstream' | 'applied' | 'original'): Promise<RemixChangeSet | null> => {
            const record = activeRecord();
            if (!record || !remixAvailable()) return null;
            try {
                return await listRemixChanges(record, remixDeps(), against);
            } catch (err) {
                console.warn('[chatoss] remix: listing changes failed', err);
                return null;
            }
        },
        [activeRecord],
    );

    const fileDiff = useCallback(
        async (base: string, change: RemixChange): Promise<string> => {
            const record = activeRecord();
            if (!record) return '';
            try {
                return await remixFileDiff(record, remixDeps(), base, change);
            } catch (err) {
                return describeError(err);
            }
        },
        [activeRecord],
    );

    const submitPr = useCallback(
        async (title: string, body: string) => {
            const record = activeRecord();
            if (!record) return false;
            return runOp('pr', record, 'Submitting your pull request…', async () => {
                const result = await submitRemixPr(record, { title, body }, remixDeps());
                setLastPr({ appId: record.appId, url: result.url });
                setNotice({
                    kind: 'ok',
                    appId: record.appId,
                    text: result.forkOwner
                        ? `Pushed to your fork (${result.forkOwner}/${result.branch}) and opened the pull request.`
                        : `Pushed ${result.branch} and opened the pull request.`,
                    link: { url: result.url, label: 'Open the pull request' },
                });
            });
        },
        [activeRecord, runOp],
    );

    const draftPrDescription = useCallback(() => {
        const record = activeRecord();
        if (!record) return;
        if (agentRunningFor(record.folder)) {
            setNotice({ kind: 'info', appId: record.appId, text: 'The remix agent is busy — try again when it finishes.' });
            return;
        }
        draftRef.current = { folder: record.folder, baseline: null };
        setPrDraft(null);
        setPrDrafting(true);
        if (!sendToAgent(record, PR_DRAFT_PROMPT)) {
            draftRef.current = null;
            setPrDrafting(false);
        }
    }, [activeRecord, agentRunningFor, sendToAgent]);

    const clearPrDraft = useCallback(() => {
        draftRef.current = null;
        setPrDraft(null);
        setPrDrafting(false);
    }, []);

    const returnToWorkspace = useCallback(() => {
        const record = activeRecord();
        if (record) ensureChatFor(record);
    }, [activeRecord, ensureChatFor]);

    const statusFor = useCallback((appId: string) => statusByApp[appId] ?? null, [statusByApp]);
    const workspace = active ? (statusByApp[active.appId] ?? null) : null;
    const lastPrUrl = active && lastPr?.appId === active.appId ? lastPr.url : null;

    return useMemo(
        () => ({
            records,
            active,
            available: remixAvailable(),
            busy,
            notice,
            clearNotice,
            workspace,
            statusFor,
            agentRunning,
            chatOutsideWorkspace,
            previewKey,
            lastPrUrl,
            prDraft,
            prDrafting,
            select,
            refresh,
            pull,
            updateFromUpstream,
            apply,
            restoreOriginal,
            deleteRemix,
            resolveConflicts,
            listChanges,
            fileDiff,
            submitPr,
            draftPrDescription,
            clearPrDraft,
            returnToWorkspace,
        }),
        [
            records,
            active,
            busy,
            notice,
            clearNotice,
            workspace,
            statusFor,
            agentRunning,
            chatOutsideWorkspace,
            previewKey,
            lastPrUrl,
            prDraft,
            prDrafting,
            select,
            refresh,
            pull,
            updateFromUpstream,
            apply,
            restoreOriginal,
            deleteRemix,
            resolveConflicts,
            listChanges,
            fileDiff,
            submitPr,
            draftPrDescription,
            clearPrDraft,
            returnToWorkspace,
        ],
    );
};
