import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ChatPanel, { type ChatMessage } from './components/ChatPanel';
import SettingsModal, { type AppSettings } from './components/SettingsModal';
import CloudLoginSheet from './components/CloudLoginSheet';
import { DEFAULT_ALLOWED_COMMANDS } from './lib/commandAllowlist';
import ConfirmDialog from './components/ConfirmDialog';
import ApprovalModal from './components/ApprovalModal';
import ConversationMenu from './components/ConversationMenu';
import ConversationStatusDot, { type ConversationStatus } from './components/ConversationStatusDot';
import {
    useRunStatusBroadcast,
    useRemoteRunStatus,
    installRunStatusUnloadClear,
    type RunMetrics,
} from './lib/runStatusSync';
import AppDock from './components/AppDock';
import { type AppSection } from './components/SectionSwitcher';
import { useUpdateCheck } from './lib/useUpdateCheck';
import CodeSection, { type CodeChatProps } from './code/CodeSection';
import { useLaunchTerminals } from './code/useLaunchTerminals';
import { useCodeSession } from './code/useCodeSession';
import { useChat } from './code/useChat';
import { useRemixWorkspace } from './code/useRemixWorkspace';
import RemixDrawer from './code/RemixDrawer';
import CreatePreview from './apps/CreatePreview';
import { coerceRemixMode, isPrReviewMode, isReadOnlyMode } from './code/codeEngineTypes';
import { joinPath as joinRemixPath } from './lib/remix';
import type { CodeView } from './code/codeEngineTypes';
import { registerHostApis } from './lib/hostApiHandlers';
import { createEngineHostApi, type EngineHostPort } from './lib/engineHostApi';
import { ENGINE_SERVICE_ID } from './lib/engineService';
import { buildCodeSystemContent, serializeProject } from './code/projectContext';
// 🔴 Card 6: the Chat section runs on the shared engine — see the block where
// `chatEngine` is mounted for why it lives early in this file.
import { INERT_CODE_SESSION } from './code/inertCodeSession';
import type { EngineChatProps } from './code/codeEngineTypes';
import type { SurfacePrompt } from './lib/chatSurfaces';
import { buildChatSystemContent, openChatTurn } from './chat/chatSurface';
import { chatStorage } from './chat/chatStorage';
import { globalDataPublish } from './lib/globalDataStore';
import type { CodeMode } from './code/codeEngineTypes';
import KanbanSection, { type KanbanChatProps } from './kanban/KanbanSection';
import ModelsSection from './models/ModelsSection';
import ConnectSection from './connect/ConnectSection';
import DriveSection from './drive/DriveSection';
import ApiExplorerSection from './apiexplorer/ApiExplorerSection';
import AppsSection from './apps/AppsSection';
import DocsSection, { DEFAULT_DOCS_TOPIC, type DocsTopic } from './docs/DocsSection';
import { makeCodeStorage } from './code/storage';
import { normalizeLaunchCliSetting } from './lib/launchTools';
import { MODE_OPTIONS } from './code/pane/ModeSelector';
import { normalizeHiddenModes } from './lib/modeVisibility';
import { sanitizeExtraRules } from './lib/prReviewConstitution';
import { normalizePrReviewDefaults } from './code/prReviewBatch';
import { DOMAIN_CREATE_CHATS, DOMAIN_REMIX_CHATS } from './lib/db';
import AppRuntimeView from './components/AppRuntimeView';
import PreviewOverlay from './components/PreviewOverlay';
import TaskChips from './components/TaskChips';
import { registerTaskStartHandler } from './lib/taskChipsStore';
import { useInstalledApps } from './lib/appRegistry';
import { appFolderFor, initExternalApps, useExternalApps } from './lib/externalApps';
import { useKanbanStore } from './kanban/useKanbanStore';
import { useKanbanEngine } from './kanban/useKanbanEngine';
import { useModelsEngine } from './models/useModelsEngine';
import { useConnectEngine } from './connect/useConnectEngine';
import { useBackgroundTasks } from './lib/useBackgroundTasks';
import { useChatProps, useChatPropsBase } from './lib/useChatProps';
import { useWebSearchPrefs } from './lib/useWebSearchPrefs';
import { CODE_VIEW_REQUEST_KEY, loadSection, SECTION_KEY } from './lib/sectionState';
import { initMcpRuntime } from './lib/mcpRuntime';
import OllamaSetup, { type SetupStatus } from './components/OllamaSetup';
import {
    decideOllamaStatus,
    isLocalOllamaHost,
    isOllamaSetupStatus,
    shouldRecheckOllama,
    type OllamaStatus,
} from './lib/ollamaDetection';
import { RECOMMENDED_LOCAL_MODEL } from './lib/recommendedModel';
import {
    INITIAL_PLAN_HISTORY,
    SHORTLIST_SEED_FLAG_KEY,
    observePlan,
    shortlistSeedModels,
    type PlanHistory,
} from './lib/cloudShortlistSeed';
import {
    deleteModelIncludingCloud,
    enrichModels,
    fetchOllamaUser,
    fetchCloudModels as fetchOllamaCloudCatalog,
    isCloudModelName,
    isMlxModel,
    listModels,
    normalizeHost,
    probeOllamaVersion,
    pullModel,
    setOllamaHost,
    type OllamaModel,
    type OllamaUser,
    type PullState,
    type ThinkLevel,
} from './lib/ollama';
import {
    buildLaunchEffortMap,
    exportLaunchDefaultModel,
    exportLaunchEffortMap,
    exportLaunchModelCatalog,
    exportLaunchOllamaHost,
} from './lib/launchServer';
import { buildLaunchCatalog } from './lib/launchCatalog';
import { setWebSearchAvailable } from './lib/webTools';
import { usePersistedDraft, clearPersistedDraft } from './lib/usePersistedDraft';
import {
    
    COMPACT_SOFT_FRACTION,
    
    
    
    
    type ConversationCompaction,
} from './lib/compaction';
import { modelSupportsCapability } from './lib/modelCapabilities';
import {
    isCloudConfigured,
    isCloudModel,
    loadSession,
    getCachedSession,
    clearSession,
    getAccountStatus,
    isPaidPlan,
    isPaidCloudUser,
    pollAccountStatusUntilPaid,
    exchangePkceCode,
    exchangeDesktopCode,
    
    
    cloudDefaultModel,
    fetchCloudModels,
    fetchBrowsableCloudModels,
    openCloudAccountPage,
    setCloudModelGate,
    onSessionChanged,
    type CloudAccountStatus,
    type CloudModel,
    type CloudSession,
} from './lib/cloud';
import { customModelRows, loadProviders, onProvidersChanged, isCustomModelName } from './lib/apiKeys';
import { listOllamaCloudModels, loadOllamaCloudKey, getOllamaCloudKeySync } from './lib/ollamaCloud';
import { trackAppUsed } from './lib/analytics';
import { ORDER_HOLD_MS, compareByRecency, useFrozenOrderWhileRunning } from './lib/conversationRecency';
import { useFlipReorder } from './lib/useFlipReorder';
import { earlierCount } from './lib/tailPreview';
import { buildMentionPreamble, type AttachedBoard } from './lib/mentions';
import { buildFilePreamble, type AttachedFile } from './lib/files';
import {
    dbSearch,
    detectOllamaInstalled,
    detectOllamaPorts,
    exportData,
    hasDesktopBridge,
    importData,
    notifyQuitFlushDone,
    openExternal,
    startOllama,
} from './lib/desktop';
import { fileToAttachment, isImageFile, type Attachment } from './lib/images';
import { useDbPersist } from './lib/useDbPersist';
import { useDomainSync } from './lib/useDomainSync';
import { loadModelRecents } from './lib/modelRecents';
import { visibleSavedModels, saveModel, unsaveModel, savedCloudModels, savedModelFromCloud, type SavedModel } from './lib/savedModels';
import { hideCloudModel, unhideCloudModel, loadHiddenCloudModels } from './lib/hiddenCloudModels';
import { flushAllPendingSaves } from './lib/throttleSave';
import { runQuitHandlers } from './lib/quitHandlers';
import { isLeaderWindow, windowLabel } from './lib/windowRole';
import { useDriveAutoBackup } from './lib/useDriveAutoBackup';
import { useZoom } from './lib/useZoom';
import {
    consumeRestoredSection,
    isLeaderWindowAsync,
    openWindowInSection,
    readLiveWindowContext,
    restoreWindowsIfNeeded,
    setWindowContext,
    setWindowRuns,
    takeWebviewRestart,
} from './lib/windowState';
import { collectWindowRuns, describeWebviewRestart, publishWebviewRestart } from './lib/webviewRestart';
import { broadcastSetting, onSettingChanged, type SyncedSetting } from './lib/settingsSync';
import {
    DOMAIN_CHAT,
    DOMAIN_CHAT_FOLDERS,
    flushDbWrites,
    getPreloadedContent,
    
} from './lib/db';
import { applyImportBundle, buildExportBundle, parseExportBundle, summarizeBundle } from './lib/exportBundle';
import { ShowAll } from './components/ShowAll';

interface Conversation {
    id: string;
    title: string;
    messages: ChatMessage[];
    createdAt: number;
    updatedAt: number;
    pinned?: boolean;
    folderId?: string | null;
    // Per-conversation model + reasoning, so each chat keeps its own selection
    // independent of every other chat. Absent on older/blank chats → fall back to
    // the app's last-used default.
    model?: string;
    think?: boolean;
    // Per-conversation reasoning effort level (absent → model default, then the
    // app-wide default effort setting).
    thinkLevel?: ThinkLevel;
    // Set when a background turn finished while the user wasn't looking at this
    // chat; drives the green "done" sidebar dot. Cleared when the chat is opened.
    unread?: boolean;
    // Sidebar recency while running — stamped ONCE at turn start alongside
    // updatedAt, never per tool call (leapfrog churn under parallel agents) or
    // stream chunk (per-token flicker). recencyKey() prefers it for running chats.
    lastToolRunAt?: number;
    // Stamps the last time the USER clicked this conversation in the sidebar —
    // the ONLY input to Recent sorting (never bumped by agent activity). When the
    // user clicks a chat in the sidebar, this is set to Date.now(); recencyKey()
    // sorts by it, falling back to updatedAt for never-clicked/legacy chats.
    lastClickedAt?: number;
    // Lazy-loading runtime flags (never persisted — Rust strips them): false marks
    // a sidebar stub whose messages live in SQLite until the chat is opened;
    // messageCount is the stub's real message count from the row's meta.
    messagesLoaded?: boolean;
    messageCount?: number;
    // Durable summary of older messages (lib/compaction.ts): requests replace the
    // messages it covers with the summary block so long chats never overflow the
    // context window. The stored transcript itself is never mutated. Resolved by
    // anchor-message id at request build — an edit/rewind that discards the anchor
    // makes it inert until a background pass rebuilds it.
    compaction?: ConversationCompaction;
}

interface Folder {
    id: string;
    name: string;
    createdAt: number;
}

type ThemePref = 'auto' | 'light' | 'dark';

// Match the native macOS window appearance to the preference. In 'auto' we pass
// null so the window follows the OS — forcing a value would lock the webview's
// prefers-color-scheme and break 'auto' afterwards.
const applyWindowTheme = async (pref: ThemePref) => {
    if (typeof window === 'undefined' || !(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
        return;
    }
    try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setTheme(pref === 'auto' ? null : pref);
    } catch {
        // window theme API unavailable — Overlay title bar already matches content
    }
};

// A stable empty transcript: ChatPanel's stick-to-bottom effect is keyed on the messages array
// IDENTITY, so a fresh `[]` per render would re-run it (and snap to the bottom) every render.
const EMPTY_CHAT_MESSAGES: ChatMessage[] = [];
const FOLDERS_KEY = 'chatoss.folders.v1';
const COLLAPSED_FOLDERS_KEY = 'chatoss.collapsedFolders.v1';
const SIDEBAR_COLLAPSED_KEY = 'chatoss.sidebarCollapsed.v1';
const MODEL_KEY = 'chatoss.model.v1';
const THEME_KEY = 'chatoss.theme.v1';
const SETTINGS_KEY = 'chatoss.settings.v1';
// Web search is a PER-SECTION choice (Chat, Kanban, Code, … each keep their own
// toggle) — the state, the storage keys and the per-section handlers all live in
// lib/useWebSearchPrefs.ts.

// A fresh install's default model is the one the no-models screen recommends
// (lib/recommendedModel.ts), so the welcome screen's one-click download and the
// picker's "Default model · not installed · Pull" row always agree. Anyone who
// has picked a model has it persisted under MODEL_KEY, so this only applies to
// a first run (or after deleting the last installed model).
const DEFAULT_MODEL = RECOMMENDED_LOCAL_MODEL;

// Cheap "is Ollama up?" for the onboarding auto-advance watch: an HTTP
// /api/version probe of the configured host and the default port. Unlike
// findReachableHost it spawns nothing (no lsof/netstat port scan), so it's fine
// to run every few seconds while an Ollama setup screen is showing.
const isOllamaReachableQuick = async (configured: string): Promise<boolean> => {
    const hosts = Array.from(
        new Set([normalizeHost(configured), 'http://localhost:11434', 'http://127.0.0.1:11434']),
    );
    for (const host of hosts) {
        if (await probeOllamaVersion(host, 1200)) return true;
    }
    return false;
};

// Tool names that route to the Kanban board executor (vs ask_question). Used by the
// Chat turn loop to dispatch a tool call when a board is "@"-attached to the chat.

// The backend-only suffix appended to the user's system prompt on every send.
// See lib/systemPrompt.ts — it's NOT shown in the Settings textarea; the
// Settings input is for the editable prefix only. This formatting instruction
// is appended at EVERY usage site (all six chat surfaces: Chat here in App.tsx,
// Code + Create via buildCodeSystemContent, Kanban, Models, and Connect).

const DEFAULT_SETTINGS: AppSettings = {
    systemPrompt: `You are a helpful assistant named "ChatOSS".`,
    ollamaHost: 'http://localhost:11434',
    defaultReasoning: true,
    defaultEffort: 'high',
    defaultCodeMode: 'agent',
    hiddenCodeModes: [],
    prReviewExtraRules: '',
    // Settings → PR Review: null = not set (a new review offers the last lineup that ran).
    prReviewDefaultReviewers: null,
    orchestratorAlwaysDefaultModel: false,
    orchestratorAutoSelectModels: false,
    // The third selection mode: one fixed model for EVERY sub-agent, so a chat can
    // orchestrate with one model and delegate to another. Off by default, like the
    // other two; with all three off a spawn asks via the picker card.
    orchestratorFixedSubagentModel: false,
    subagentFixedModel: null,
    subagentModelLow: null,
    subagentModelMedium: null,
    subagentModelHigh: null,
    subagentEffortLow: null,
    subagentEffortMedium: null,
    subagentEffortHigh: null,
    // 🚀 Launch mode. Both selection switches default OFF, so out of the box a
    // spawn asks — the same conservative default the orchestrator keys use. The
    // CLI defaults to 'ask' for the same reason: which coding CLI to run is a
    // choice with real consequences (different auth, different quota), so the
    // app should not pick one silently on a user's first Launch session.
    launchAlwaysDefaultModel: false,
    launchAutoSelectModels: false,
    launchModelLow: null,
    launchModelMedium: null,
    launchModelHigh: null,
    launchEffortLow: null,
    launchEffortMedium: null,
    launchEffortHigh: null,
    launchDefaultCli: 'ask',
    launchAlwaysTrustWorkspace: true,
    launchAutoApproveAll: false,
    allowedCommands: [...DEFAULT_ALLOWED_COMMANDS],
};

// Pre-short-default system prompts. Users who never customized theirs are
// auto-upgraded to the current DEFAULT_SETTINGS.systemPrompt on load (see
// loadSettings). Keep every prior default here so the upgrade keeps working
// as the default changes — a customized prompt is always left untouched.
const LEGACY_DEFAULT_SYSTEM_PROMPTS = [
    // The very first default (pre-"ChatOSS"-named).
    `You are a helpful, concise assistant running locally through Ollama.

Answer directly and practically. Use Markdown for formatting and fenced code blocks for code.`,
    // The "ChatOSS"-named default (with the markdown instruction inline).
    `You are a helpful, concise assistant running locally through Ollama named "ChatOSS".

Answer directly and practically. Use Markdown for formatting and fenced code blocks for code.`,
    // The "running locally through Ollama" default.
    `You are a helpful assistant named "ChatOSS" running locally through Ollama.`,
];

const createId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;



const loadFolders = (): Folder[] => {
    const preloadedFolders = getPreloadedContent(DOMAIN_CHAT_FOLDERS) as Folder[] | null;
    if (preloadedFolders) return preloadedFolders;
    try {
        const stored = localStorage.getItem(FOLDERS_KEY);
        if (!stored) return [];
        const parsed = JSON.parse(stored) as Folder[];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const loadCollapsedFolders = (): string[] => {
    try {
        const stored = localStorage.getItem(COLLAPSED_FOLDERS_KEY);
        const parsed = stored ? (JSON.parse(stored) as string[]) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const loadSidebarCollapsed = () => {
    try {
        return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
    } catch {
        return false;
    }
};

const loadModelName = () => {
    try {
        return localStorage.getItem(MODEL_KEY) || DEFAULT_MODEL;
    } catch {
        return DEFAULT_MODEL;
    }
};

const loadTheme = (): ThemePref => {
    try {
        const stored = localStorage.getItem(THEME_KEY);
        // House rule: UIs default to LIGHT mode — 'dark' here predated the rule.
        // Only affects a fresh install (no persisted choice); saved prefs win.
        return stored === 'light' || stored === 'dark' || stored === 'auto' ? stored : 'light';
    } catch {
        return 'dark';
    }
};

const prefersDark = () => {
    try {
        return window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
        return false;
    }
};

const loadSettings = (): AppSettings => {
    try {
        const stored = localStorage.getItem(SETTINGS_KEY);
        if (!stored) return DEFAULT_SETTINGS;
        const merged = { ...DEFAULT_SETTINGS, ...(JSON.parse(stored) as Partial<AppSettings>) };
        // Upgrade an unmodified legacy default prompt to the current short one;
        // a customized prompt is left untouched. The markdown instruction that
        // used to be inline in the default is now appended on the backend
        // (SYSTEM_PROMPT_SUFFIX), so it's stripped from the stored value here too
        // (a legacy default ends with it; a customized prompt keeps whatever the
        // user wrote).
        const trimmed = merged.systemPrompt.trim();
        if (LEGACY_DEFAULT_SYSTEM_PROMPTS.some((p) => p.trim() === trimmed)) {
            merged.systemPrompt = DEFAULT_SETTINGS.systemPrompt;
        }
        // Normalize the sub-agent complexity model mappings: an empty string
        // (e.g. a legacy or hand-edited value) is treated as "unset" → null, so
        // the spawn auto-select logic falls back to the picker card cleanly.
        if (!merged.subagentFixedModel) merged.subagentFixedModel = null;
        if (!merged.subagentModelLow) merged.subagentModelLow = null;
        if (!merged.subagentModelMedium) merged.subagentModelMedium = null;
        if (!merged.subagentModelHigh) merged.subagentModelHigh = null;
        if (!merged.subagentEffortLow) merged.subagentEffortLow = null;
        if (!merged.subagentEffortMedium) merged.subagentEffortMedium = null;
        if (!merged.subagentEffortHigh) merged.subagentEffortHigh = null;
        // Card 14: launch CLI ids were renamed to match their binaries, so the
        // Claude Code id changed 'claude-code' → 'claude'. A preference saved
        // under the OLD id must keep meaning the same CLI — resolve it through
        // the alias map rather than dropping the user's choice. Unknown values
        // fall back to 'ask' (the picker), never a guess.
        merged.launchDefaultCli = normalizeLaunchCliSetting(merged.launchDefaultCli);
        // Mode visibility: only known modes, never the default mode, never every mode
        // (a hand-edited or older value must not strand new chats in a hidden mode).
        merged.hiddenCodeModes = normalizeHiddenModes(
            merged.hiddenCodeModes,
            MODE_OPTIONS.map((option) => option.value),
            merged.defaultCodeMode,
        );
        merged.prReviewExtraRules = sanitizeExtraRules(merged.prReviewExtraRules);
        // 1–3 well-formed slots, or null — a hand-edited value never reaches the setup raw.
        merged.prReviewDefaultReviewers = normalizePrReviewDefaults(merged.prReviewDefaultReviewers);
        return merged;
    } catch {
        return DEFAULT_SETTINGS;
    }
};

const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ComposeIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V7.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M11 1.9 14.1 5l-5.1 5.1H6V7L11 1.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

const SearchIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const FolderIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.6c0-.74.6-1.35 1.35-1.35h2.2c.36 0 .7.14.96.4l.84.83h4.85c.74 0 1.35.6 1.35 1.35v5.4c0 .74-.6 1.35-1.35 1.35H3.1c-.75 0-1.35-.6-1.35-1.35V4.6Z"
            stroke="currentColor"
            strokeWidth="1.2"
        />
    </svg>
);

const FolderPlusIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.6c0-.74.6-1.35 1.35-1.35h2.2c.36 0 .7.14.96.4l.84.83h4.85c.74 0 1.35.6 1.35 1.35v5.4c0 .74-.6 1.35-1.35 1.35H3.1c-.75 0-1.35-.6-1.35-1.35V4.6Z"
            stroke="currentColor"
            strokeWidth="1.2"
        />
        <path d="M8 7v3.2M6.4 8.6h3.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
);

const PinIcon: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M9.9 1.3 14.7 6.1a.9.9 0 0 1-.5 1.5l-2.5.5-2.4 2.4-.2 2.6a.7.7 0 0 1-1.2.45L4.9 10.9l-3.3 3.3a.6.6 0 0 1-.85-.85l3.3-3.3-2.6-2.6a.7.7 0 0 1 .45-1.2l2.6-.2 2.4-2.4.5-2.5a.9.9 0 0 1 1.5-.5Z" />
    </svg>
);

const formatRelativeTime = (timestamp: number) => {
    const diff = Math.max(0, Date.now() - timestamp);
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return 'now';
    if (minutes < 60) return `${minutes}m`;

    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;

    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d`;

    return `${Math.floor(days / 7)}w`;
};

const App: React.FC = () => {
    const [section, setSection] = useState<AppSection>(loadSection);
    // 🔴 App-wide zoom (⌘+/⌘-/⌘0 + View → Zoom In/Out/Actual Size) — see
    // lib/useZoom.ts. This hook is the ONLY thing that listens for the native
    // menu's zoom-in/zoom-out/zoom-reset events, so if this call is dropped
    // (a merge did exactly that) every zoom control in the app goes dead
    // silently — nothing throws, the menu items just do nothing.
    // src/lib/useZoom.test.ts asserts App.tsx still mounts it.
    const zoomApi = useZoom();
    // Automatic Drive → cloud backup. Leader-window gated inside the hook, so N
    // open windows cannot each drain the same queue and upload every file N times.
    useDriveAutoBackup();
    // The open .aip-installed app, rendered by AppRuntimeView OVER the section
    // content (sections stay mounted so running turns survive). Clicking any
    // built-in pill / utility app / menu item closes it.
    // The FOREGROUND external app (null = a built-in section is in front).
    const [externalAppId, setExternalAppId] = useState<string | null>(null);
    // Apps stay MOUNTED (running) once opened — ChatOSS is an OS — so their state
    // (e.g. a browser's tabs) persists when you switch away. Only externalAppId is
    // visible; the rest are hidden but alive. Closing (×) or uninstalling removes
    // an app here, which unmounts + disposes it. See AppRuntimeView `visible`.
    const [openApps, setOpenApps] = useState<string[]>([]);
    const externalAppRecords = useExternalApps();
    // Resolve folders for every mounted app (memoized — AppRuntimeView reads the
    // folder once at mount; this avoids re-decoding files on every render).
    // 🔴 `installedAt` is threaded through so the render key can change when an
    // app is UPDATED in place (installExternalApp stamps a new installedAt +
    // calls notify()). Without it, the key stays the app id (which never
    // changes on update) → React reuses the same AppRuntimeView → its
    // launch-once effect never re-runs → the running iframe keeps the OLD
    // content and the user had to uninstall + reinstall to see the change.
    const openAppFolders = useMemo(() => {
        const out: Array<{ id: string; icon?: string; installedAt: number; folder: ReturnType<typeof appFolderFor> }> = [];
        for (const id of openApps) {
            const record = externalAppRecords.find((r) => r.id === id);
            if (record) out.push({ id, icon: record.iconDataUrl, installedAt: record.installedAt, folder: appFolderFor(record) });
        }
        return out;
    }, [openApps, externalAppRecords]);
    const openExternalApp = useCallback((id: string) => {
        setOpenApps((prev) => (prev.includes(id) ? prev : [...prev, id]));
        setExternalAppId(id);
    }, []);
    const closeExternalApp = useCallback((id: string) => {
        setOpenApps((prev) => prev.filter((x) => x !== id));
        setExternalAppId((cur) => (cur === id ? null : cur));
    }, []);
    // "Open in New Window" (dock right-click on an app icon): open a fresh
    // ChatOSS shell window pre-switched to a built-in section, or to an
    // installed .aip app. No-op off-desktop (the browser preview has no
    // multi-window). For an external app, pass the current section as the
    // backdrop it opens on top of.
    const openInNewWindow = useCallback(
        (target: { section: AppSection } | { externalAppId: string }) => {
            if ('externalAppId' in target) {
                void openWindowInSection(section, target.externalAppId);
            } else {
                void openWindowInSection(target.section, null);
            }
        },
        [section],
    );
    // If a mounted app gets uninstalled (its record vanished), unmount + hide it.
    useEffect(() => {
        setOpenApps((prev) => prev.filter((id) => externalAppRecords.some((r) => r.id === id)));
        setExternalAppId((cur) => (cur && !externalAppRecords.some((r) => r.id === cur) ? null : cur));
    }, [externalAppRecords]);
    // Navigating to any built-in section BACKGROUNDS the active app: it stays
    // mounted + running (state preserved); only the visible overlay changes.
    useEffect(() => {
        setExternalAppId(null);
    }, [section]);
    // The Docs app's active topic. Owned here (not in DocsSection) so the Apps
    // app's "How to publish apps" button can deep-link: it sets the topic,
    // switches the section to 'docs', and DocsSection renders that topic.
    const [docsTopic, setDocsTopic] = useState<DocsTopic>(DEFAULT_DOCS_TOPIC);
    // The Chat composer draft persists across section switches and conversation
    // switches — without this, anything typed but not sent is lost when switching
    // to Kanban/Code and back. Keyed per-conversation so each chat keeps its draft.
    const [models, setModels] = useState<OllamaModel[]>([]);
    // The Ollama account signed in to the local daemon (null = signed out or an
    // older Ollama). Gates cloud models in the picker and the web-search toggle.
    const [ollamaUser, setOllamaUser] = useState<OllamaUser | null>(null);
    // Whether the model may search the web during turns (the composer's globe
    // toggle). Only effective while an account is signed in — and PER SECTION:
    // each composer holds its own independent choice. `webSearch.toggle[section]`
    // handlers are mount-stable, which the chat-props bundles rely on.
    const webSearch = useWebSearchPrefs();
    const webSearchBySection = webSearch.enabled;
    const [modelName, setModelName] = useState(loadModelName);
    // The default model is a shared USER SETTING (MODEL_KEY). Every user-driven
    // model change funnels through here so it persists AND tells the other windows
    // to re-read it (cross-window settings sync). The localStorage write happens
    // synchronously before the broadcast so a receiver re-reads the fresh value;
    // the modelName effect below re-persists the same value harmlessly. Receivers
    // apply via the raw setModelName (never this wrapper), so a remote apply can't
    // echo back.
    const changeModel = useCallback((model: string) => {
        setModelName(model);
        try {
            localStorage.setItem(MODEL_KEY, model);
        } catch {
            // persistence effect will retry; broadcast still lets peers re-read
        }
        broadcastSetting('model');
    }, []);
    const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus>('checking');
    // The sidebar has two regimes. At normal widths it follows the user's saved
    // preference (`sidebarPref`). When the window is too narrow to hold the
    // sidebar beside the chat, it auto-hides and the toggle opens it on demand
    // (`narrowSidebarOpen`), without touching the saved preference — so widening
    // the window restores whatever the user had.
    const [sidebarPref, setSidebarPref] = useState(loadSidebarCollapsed);
    const [isNarrow, setIsNarrow] = useState(() => {
        try {
            return window.matchMedia('(max-width: 760px)').matches;
        } catch {
            return false;
        }
    });
    const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
    const [conversationQuery, setConversationQuery] = useState('');
    const [folders, setFolders] = useState<Folder[]>(loadFolders);
    const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set(loadCollapsedFolders()));
    const [searchOpen, setSearchOpen] = useState(false);
    const [conversationMenu, setConversationMenu] = useState<{ id: string; rect: DOMRect } | null>(null);
    const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
    const [folderNameDraft, setFolderNameDraft] = useState('');
    const [editingConversationId, setEditingConversationId] = useState<string | null>(null);
    const [conversationNameDraft, setConversationNameDraft] = useState('');
    const [draggingId, setDraggingId] = useState<string | null>(null);
    const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
    const [pulls, setPulls] = useState<Record<string, PullState>>({});
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    // Kanban boards attached to the Chat composer via @project mentions. Snapshots
    // (see AttachedBoard) so the token gauge and the sent context stay in sync.
    const [attachedBoards, setAttachedBoards] = useState<AttachedBoard[]>([]);
    // Files attached to the Chat composer via @mentions. Read off disk at attach
    // time (see AttachedFile) so the gauge and sent context stay in sync.
    const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
    const [settings, setSettings] = useState<AppSettings>(loadSettings);
    // The app-wide default reasoning effort — re-seeded when Settings changes.
    const [defaultEffort, setDefaultEffort] = useState<ThinkLevel>(() => loadSettings().defaultEffort);
    // Ref to the shell viewport (kept for layout snapshots; the two-finger swipe
    // transition was removed but the ref is still referenced by the viewport div).
    const appShellRef = useRef<HTMLDivElement | null>(null);
    // ── Cloud (ChatOSS web app) auth + tier/usage state ───────────────────────
    // The signed-in cloud session (Supabase tokens) and the latest tier/usage
    // snapshot from /api/me/status. Null when signed out or not yet loaded.
    // Local Ollama models are always available regardless of this state.
    const [cloudSession, setCloudSession] = useState<CloudSession | null>(null);
    const [cloudStatus, setCloudStatus] = useState<CloudAccountStatus | null>(null);
    // The live cloud (OpenRouter) model catalog, fetched from /api/models after
    // sign-in. Empty until fetched; falls back to a curated list on error (see
    // fetchCloudModels). Passed to every ModelSelector so cloud models render.
    // This is the TIER-GATED list (the server slices it by the caller's gate).
    const [cloudModels, setCloudModels] = useState<CloudModel[]>([]);
    // The FULL public browse catalog (/api/models?browse=1), fetched once when
    // cloud is configured. Used to classify WHY a saved model is blocked for a
    // tier (closed-frontier vs. above the Starter low-usage allowance) so the
    // picker can show the specific, tier-aware upgrade message instead of a
    // generic nudge. Empty until fetched; the picker degrades to a generic
    // upgrade message when it's unavailable.
    const [cloudBrowseCatalog, setCloudBrowseCatalog] = useState<CloudModel[]>([]);
    // The cloud login sheet (email/password + OAuth). Opened from the ModelSelector
    // "Sign in" affordance or a cloud-account chip in the header.
    const [cloudLoginOpen, setCloudLoginOpen] = useState(false);
    // True once the boot session-restore has finished (with or without a
    // session) — only then does "no session" mean "signed out" rather than "not
    // loaded yet". Read by the cloud-shortlist seeding below.
    const [cloudBootDone, setCloudBootDone] = useState(false);

    // Refresh the cloud model catalog from /api/models using the current session
    // token. No-op when cloud isn't configured or there's no session. Called after
    // sign-in, on the status poll, and whenever the session changes. On failure
    // fetchCloudModels returns its curated fallback so the picker is never empty.
    const refreshCloudModels = useCallback(async () => {
        if (!isCloudConfigured()) {
            setCloudModels([]);
            return;
        }
        const session = await loadSession();
        if (!session) {
            setCloudModels([]);
            return;
        }
        const models = await fetchCloudModels(session.accessToken);
        setCloudModels(models);
    }, []);

    // Fetch the FULL public browse catalog once when cloud is configured. It's
    // public (no auth), so it doesn't depend on the session, and it changes
    // slowly. Used by the picker to classify blocked saved models (closed-
    // frontier vs. above the Starter low-usage allowance) for tier-aware
    // upgrade messages. Kept module-cached by fetchBrowsableCloudModels, so a
    // refetch is cheap; we only do it once per mount anyway.
    useEffect(() => {
        if (!isCloudConfigured()) return;
        let cancelled = false;
        void fetchBrowsableCloudModels().then((list) => {
            if (!cancelled && list.length) setCloudBrowseCatalog(list);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Refresh the cloud tier/usage snapshot from /api/me/status. No-op when cloud
    // isn't configured or there's no session. On a 401 (expired) the session is
    // cleared and the user is effectively signed out. Declared early (before the
    // mount/poll effects that use it) so its declaration precedes its uses.
    const refreshCloudStatus = useCallback(async () => {
        if (!isCloudConfigured()) {
            setCloudStatus(null);
            setCloudSession(null);
            return;
        }
        const result = await getAccountStatus();
        if (result.status) {
            setCloudStatus(result.status);
            setCloudSession(await loadSession());
        } else if (result.reason === 'transient') {
            // Network/5xx blip — keep the last-known-good cloud state instead of
            // signing the user out (and disabling cloud rows) on a hiccup. A real
            // expiry ('expired') or absent session ('no-session') still clears.
        } else {
            // 'no-session' (never signed in) or 'expired' (refresh failed).
            setCloudStatus(null);
            setCloudSession(null);
        }
    }, []);

    // Holds the cancel flag of the in-flight post-handoff status poll so a newer
    // trigger (a second handoff, or an app-focus re-check) supersedes the old
    // loop instead of running two at once.
    const handoffPollRef = useRef<{ cancelled: boolean } | null>(null);

    // Re-poll /api/me/status until the plan turns paid, then refresh the cloud
    // model catalog. Used right after the web→desktop handoff (a just-purchased
    // plan mirrors into the web app's DB asynchronously, so one refresh sees the
    // stale `free`) and as an app-focus backstop. Cancels any prior poll first.
    // For an already-paid user this settles in a single immediate check; for a
    // signed-out session it clears the cloud state like refreshCloudStatus does.
    const pollStatusAfterHandoff = useCallback(async () => {
        if (!isCloudConfigured()) return;
        if (handoffPollRef.current) handoffPollRef.current.cancelled = true;
        const token = { cancelled: false };
        handoffPollRef.current = token;
        const outcome = await pollAccountStatusUntilPaid(
            (status) => {
                if (token.cancelled) return;
                // 🔴 Never downgrade an already-paid gate on an intermediate `free`
                // snapshot. This poll exists to catch an UPGRADE mirroring through,
                // so a non-paid sample mid-poll means "not there yet", not a real
                // downgrade — applying it would flip cloudGate to 'none' and make
                // the picker's cloud rows unclickable for the rest of the session.
                // EXCEPTION: a sample with byok.overLimit is an authoritative
                // per-device verdict (the server recomputes device registration
                // on every /api/me/status call — no mirroring lag involved), so a
                // registered device whose slot was freed up for another machine
                // locks on the next refresh instead of riding a stale paid status
                // until restart.
                setCloudStatus((prev) =>
                    prev && isPaidPlan(prev) && !isPaidPlan(status) && status.byok?.overLimit !== true
                        ? prev
                        : status,
                );
                setCloudSession(getCachedSession());
            },
            { isCancelled: () => token.cancelled },
        );
        if (token.cancelled) return;
        if (outcome === 'signed-out') {
            // Genuine sign-out only (no recoverable session): a transient status
            // failure now retries inside the poll instead of ending here, so this
            // no longer fires on a network blip.
            setCloudStatus(null);
            setCloudSession(null);
            return;
        }
        // 'paid' or 'timeout': keep the cloud catalog in sync (a newly-unlocked
        // plan needs its gated models; a timeout leaves the free/empty set).
        await refreshCloudModels();
    }, [refreshCloudModels]);

    // The cloud model list + gate, derived from the status snapshot. Passed to
    // every ModelSelector so cloud models render tier-gated. cloudModelsForGate
    // returns only the models the user's gate allows; the picker also shows
    // higher-tier models greyed-out (with an Upgrade affordance) using the full
    // catalog, so we pass the full list + the gate and let the picker decide.
    const cloudGate = cloudStatus?.tier.cloudModelGate ?? 'none';
    const cloudSignedIn = !!cloudSession && !!cloudStatus;
    // Mirror the paid-plan gate into the non-React cloud module so streamChat can
    // enforce it CLIENT-side for native Ollama Cloud requests (the local daemon has
    // no proxy to reject a free user — see lib/cloud.ts getCloudModelGate).
    useEffect(() => {
        setCloudModelGate(cloudGate);
    }, [cloudGate]);
    // Mirror web-search availability into the non-React webTools module so the
    // .aip app bridge (lib/appBridge.ts) can gate the webSearch capability for
    // external apps. Available when an Ollama account is signed in (the daemon
    // proxies web_search/web_fetch) OR the user is on a paid ChatOSS plan.
    useEffect(() => {
        setWebSearchAvailable(!!ollamaUser || (cloudSignedIn && cloudGate !== 'none'));
    }, [ollamaUser, cloudSignedIn, cloudGate]);
    // The full cloud catalog (for the picker). The ModelSelector gates it by
    // the user's `cloudGate` itself — allowed models are clickable, higher-tier
    // models render greyed-out with an Upgrade affordance.
    const cloudFullCatalog = useMemo(() => cloudModels, [cloudModels]);

    // Models the user SAVED to their picker shortlist from the Models app. The
    // picker shows installed locals (always) ∪ these saved cloud models — not the
    // full catalog. Small localStorage state (lib/savedModels.ts). Banned models
    // (e.g. xAI) are stripped here so they never appear in the picker even if one
    // was saved before the ban.
    const [savedModels, setSavedModels] = useState<SavedModel[]>(visibleSavedModels);
    // saveModel/unsaveModel persist to localStorage synchronously and return the
    // new list; broadcasting right after lets other windows re-read the shared
    // shortlist (cross-window settings sync). Receivers reload via
    // setSavedModels(loadSavedModels()) — not these handlers — so no echo.
    const handleSaveModel = useCallback((entry: SavedModel) => {
        setSavedModels(saveModel(entry));
        broadcastSetting('savedModels');
    }, []);
    const handleUnsaveModel = useCallback((id: string) => {
        setSavedModels(unsaveModel(id));
        broadcastSetting('savedModels');
    }, []);
    // Save a cloud model id the user typed directly in a picker's search box (an
    // OpenRouter "vendor/model" id) — adds it to the saved shortlist so it appears
    // in every picker and routes through the /api/chat proxy. Ollama ":cloud" tags
    // are NOT saved this way (they're daemon-pullable + served natively); the
    // picker's Pull row handles those. The display name is the id minus the vendor
    // prefix, matching cloudModelLabel in the selector.
    const handleSaveCloudModel = useCallback((id: string) => {
        const trimmed = id.trim();
        if (!trimmed) return;
        const slash = trimmed.lastIndexOf('/');
        const name = slash === -1 ? trimmed : trimmed.slice(slash + 1);
        setSavedModels(saveModel({ id: trimmed, kind: 'cloud', name }));
        broadcastSetting('savedModels');
    }, []);
    const openModelsApp = useCallback(() => setSection('models'), []);
    // The saved CLOUD models as CloudModel[] — what the picker renders for cloud
    // rows now (intermixed with locals), instead of the live catalog.
    const savedCloudModelList = useMemo(() => savedCloudModels(savedModels), [savedModels]);
    // Capability lookup is broader than picker visibility: a conversation can
    // retain a cloud model after the user removes it from the saved shortlist.
    const cloudCapabilityModels = useMemo(() => {
        const byId = new Map<string, CloudModel>();
        for (const model of [...savedCloudModelList, ...cloudFullCatalog]) {
            const previous = byId.get(model.id);
            byId.set(model.id, {
                ...previous,
                ...model,
                capabilities: model.capabilities ?? previous?.capabilities,
            });
        }
        return [...byId.values()];
    }, [savedCloudModelList, cloudFullCatalog]);
    // API-key models are loaded from the secure provider store. This state holds
    // only their secret-free picker rows so the .aip model-discovery snapshot can
    // update when Settings changes without ever exposing provider credentials.
    const [appCustomModels, setAppCustomModels] = useState(() => customModelRows());
    useEffect(() => {
        void loadProviders().then(() => setAppCustomModels(customModelRows()));
        return onProvidersChanged(() => setAppCustomModels(customModelRows()));
    }, []);

    const [themePref, setThemePref] = useState<ThemePref>(loadTheme);
    const [systemDark, setSystemDark] = useState(prefersDark);
    const resolvedTheme: 'light' | 'dark' = themePref === 'auto' ? (systemDark ? 'dark' : 'light') : themePref;
    // The theme is a shared USER SETTING (THEME_KEY). The user-facing control goes
    // through here so a change persists AND tells the other windows to re-read it
    // live (the repro: light mode in one window must reach the rest). Write
    // localStorage synchronously before the broadcast so receivers re-read the
    // fresh value; the theme effect below re-persists it + applies data-theme.
    // Receivers apply via the raw setThemePref (never this wrapper) → no echo.
    const handleThemeChange = useCallback((pref: ThemePref) => {
        setThemePref(pref);
        try {
            localStorage.setItem(THEME_KEY, pref);
        } catch {
            // persistence effect will retry; broadcast still lets peers re-read
        }
        broadcastSetting('theme');
    }, []);
    const [settingsOpen, setSettingsOpen] = useState(false);
    // 🔴 Stable openers, not inline `() => setSettingsOpen(true)` arrows. These go
    // into the chat-props bundles, which memoize on their CONTENTS — a fresh arrow
    // identity per render would rebuild all six bundles on every render and, since
    // the panes re-render per streamed token, show up as composer input lag.
    const openSettings = useCallback(() => setSettingsOpen(true), []);
    const openCloudLogin = useCallback(() => setCloudLoginOpen(true), []);
    // App-wide update check (shared singleton hook). `checkNow` is used by the
    // native "Check for Updates…" menu item to force a re-check and open Settings.
    const { checkNow: checkForUpdatesNow } = useUpdateCheck();
    const [ollamaBusy, setOllamaBusy] = useState(false);
    const [confirmDialog, setConfirmDialog] = useState<{
        title: string;
        message: string;
        confirmLabel: string;
        danger?: boolean;
        hideCancel?: boolean;
        onConfirm: () => void;
    } | null>(null);
    const [confirmBusy, setConfirmBusy] = useState(false);

    // 🔴 Mid-turn queued messages are the ENGINE'S (code/midTurnSend.ts): a send
    // while this chat's turn is live is queued, rendered in the pane's strip, and
    // drained into ONE follow-up turn by that turn's finally — never dropped.
    const pullControllers = useRef<Record<string, AbortController>>({});
    const searchInputRef = useRef<HTMLInputElement>(null);
    // Latest section + active id, read when a background turn finishes to decide
    // whether to flag it unread (don't if the user is looking at that chat).
    const sectionRef = useRef<AppSection>(section);
    // True once this window's window-state restore has RESOLVED (section + focused
    // item applied, or a no-restore launch). Gates the [section] → shared
    // SECTION_KEY persist write: the window boots with section set to the STALE
    // shared-key value (the last window's section), and would immediately write it
    // back, stomping the shared key before the async restore resolves and
    // contaminating every other window's restore. Suppress the write until the
    // restore effect sets this true. See the restore effects + lib/windowState.ts.
    const restoredRef = useRef(false);
    useEffect(() => {
        sectionRef.current = section;
    }, [section]);

    // Restore this window to the screen + position + section + focused item it was
    // on before the last quit/update (Phase 4 window-state restore).
    //
    // ONE effect that resolves the window's real label ASYNCHRONOUSLY, then
    // branches — deliberately NOT two effects gated on the sync isLeaderWindow().
    // That sync check reads a metadata global that isn't populated yet in a
    // freshly-created window, so every reopened extra reported itself as the
    // leader: the extras ran the leader's reopen path, skipped their own section
    // restore, and kept the stale shared section key (that's how 3 windows on
    // Kanban/Code/Chat came back as Kanban + Chat + Chat).
    //
    // Leader → drives the reopen of all the other windows and applies its own
    // saved section/focus. Extra → reads its OWN record from the durable file.
    // restoredRef gates the shared SECTION_KEY write-back until this resolves,
    // so a booting window can't stomp the key. Runs once on mount.
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            // Was this boot the product of the web view restarting? Rust hands the record
            // over exactly ONCE per boot, so ask FIRST and publish the answer: the chat
            // engines wait for it (lib/webviewRestart.ts `whenWebviewRestartKnown`) to
            // decide whether a parked orchestrator whose sub-agents died is continued
            // automatically (the window reloaded under the user) or only OFFERED (a quit
            // and relaunch). Published even when this effect run is later cancelled — the
            // record is consumed either way, and a lost answer would read as "not a restart".
            const restartRecord = takeWebviewRestart().then(
                (record) => {
                    publishWebviewRestart(record);
                    return record;
                },
                () => {
                    publishWebviewRestart(null);
                    return null;
                },
            );
            try {
                const leader = await isLeaderWindowAsync();
                // 🔴 A RELOAD IS NOT A RELAUNCH, so ask for this window's LIVE context
                // first. On macOS the OS can kill a window's web content process and
                // Tauri then silently reloads the page: every running turn dies, and
                // the page boots again — but the durable window-state file below was
                // cleared long ago (it is written at quit and read once at launch), so
                // without this a reload booted like a brand-new launch: the section from
                // the one localStorage key EVERY window shares (another window's last
                // value — Code turned into Kanban) and the newest chat across ALL
                // projects (a sub-agent's, in another repo — "it switched me to a new
                // project"). Rust still holds what this window last pushed
                // (setWindowContext, below), and it is fresher than any file by
                // construction. On a first launch it is empty, so the old paths run
                // unchanged. See src-tauri/src/webview_restart.rs.
                const live = await readLiveWindowContext();
                const restored = live ?? (leader ? await restoreWindowsIfNeeded() : await consumeRestoredSection());
                if (cancelled) return;
                if (restored) {
                    setSection(restored.section as AppSection);
                    applyFocusedItem(
                        restored.section as AppSection,
                        restored.focusId,
                        restored.projectRoot,
                    );
                    // A window saved (or primed) with an external .aip app in
                    // front: open that app on top of the restored section.
                    if (restored.externalAppId) {
                        openExternalApp(restored.externalAppId);
                    }
                    // Restore this window's Code|Create|Remix view. Set BEFORE the
                    // section-driven re-render mounts <CodeSection>, so its
                    // useState initializer reads the per-window value (these
                    // state updates batch into one render). Mirror the ref + live
                    // state too so the first setWindowContext push carries the
                    // restored view. The string viewMode wins; the legacy boolean
                    // createMode is the fallback for pre-Remix snapshots.
                    const restoredView: CodeView | null =
                        restored.viewMode === 'code' || restored.viewMode === 'create' || restored.viewMode === 'remix'
                            ? restored.viewMode
                            : restored.createMode === true
                              ? 'create'
                              : restored.createMode === false
                                ? 'code'
                                : null;
                    if (restoredView !== null) {
                        codeViewRef.current = restoredView;
                        setInitialCodeView(restoredView);
                        setCodeView(restoredView);
                    }
                }
            } finally {
                if (!cancelled) {
                    restoredRef.current = true;
                    // Unblock the Code|Create view's persistence now that this
                    // window's own value is known (or known to be absent). Must run
                    // on BOTH paths — a launch with no snapshot never resolves a
                    // record, and leaving this false would freeze the toggle's
                    // persistence for the whole session.
                    setCodeViewRestoreSettled(true);
                }
            }
            // Say so — and say what it interrupted — instead of leaving the user to wonder
            // why their agents stopped. (null on a normal launch, a relaunch, or a plain
            // reload.)
            if (cancelled) return;
            try {
                const restart = await restartRecord;
                if (restart && !cancelled) {
                    const { title, message } = describeWebviewRestart(restart);
                    setConfirmDialog({
                        title,
                        message,
                        confirmLabel: 'OK',
                        hideCancel: true,
                        onConfirm: () => setConfirmDialog(null),
                    });
                }
            } catch {
                // The notice is best-effort; the window is already restored.
            }
        })();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);



    // The Kanban board store + chat engine live HERE, at the app root, rather than
    // inside <KanbanSection>. App never unmounts, so a Kanban chat keeps streaming
    // in the background even when the user switches to the Chat section (the section
    // component unmounts; the engine does not). They're threaded back down as props.
    const kanban = useKanbanStore();
    // The Code section's workspace state (open project, open file, terminal id)
    // also lives here so a live terminal survives a section switch.
    const code = useCodeSession();
    // Latest Kanban store, read inside an in-flight Chat turn that acts on an
    // "@"-attached board (the board tools mutate the live store). A ref so the turn
    // loop doesn't have to be re-created when the store object identity changes.
    const kanbanRef = useRef(kanban);
    useEffect(() => {
        kanbanRef.current = kanban;
    }, [kanban]);

    // Effective collapsed state: narrow width hides the sidebar unless the user
    // has explicitly opened it; otherwise the saved preference wins.
    const isSidebarCollapsed = isNarrow ? !narrowSidebarOpen : sidebarPref;
    const toggleSidebar = () => {
        if (isNarrow) setNarrowSidebarOpen((open) => !open);
        else setSidebarPref((collapsed) => !collapsed);
    };
    // The dock is always shown now — it no longer rides with the left sidebar, so
    // the apps stay reachable even when the sidebar is collapsed.
    const dockOpen = true;
    // Latest toggle, for the native-menu event listener (subscribed once) so it
    // always acts on the current narrow/pref state.
    const toggleSidebarRef = useRef(toggleSidebar);
    toggleSidebarRef.current = toggleSidebar;
    // Section-aware "new chat" (⌘N / native menu). Assigned below once the Kanban +
    // Code engines exist; held in a ref so the early keydown + menu listeners can call
    // the latest version (in Code it creates the chat in the currently-open project).
    const newChatRef = useRef<() => void>(() => {});

    const ollamaState: 'checking' | 'online' | 'offline' =
        ollamaStatus === 'online' ? 'online' : ollamaStatus === 'checking' ? 'checking' : 'offline';

    // ── 🔴 THE CHAT SECTION, ON THE SHARED ENGINE (Card 6, surface 4 of 4) ──
    //
    // This section used to carry its own ~790-line turn loop right here in
    // App.tsx. It now runs `useChat`, the same engine behind Code, Create,
    // Kanban, Models and Connect — so an engine improvement reaches the general
    // assistant automatically instead of being re-implemented.
    //
    // 🔴 WHY THE ENGINE IS MOUNTED *HERE* AND NOT WITH THE OTHERS (~line 3800).
    // The other sections' engines sit beside `chatPropsBase`, the full composer
    // bundle. This one cannot: the sidebar's recency/position machinery below
    // reads `conversations` and `runStatusById`, and its ordering encodes two
    // already-fixed bugs (the "reported flash" and the cross-window churn
    // absorber). Moving that below the bundle to reach the engine would be a
    // reshuffle of exactly the code least safe to reshuffle. Instead the ENGINE'S
    // dependency was narrowed to what it actually reads (`EngineChatProps` —
    // twelve fields, all available by this line), so it can be mounted early and
    // nothing below has to move. The Chat pane never used `chatPropsBase` anyway.
    //
    // Rollback is deleting this block and restoring the inline loop from git;
    // unlike the other three surfaces there is no old hook left standing, because
    // the loop it replaces lived in this file.
    const chatEngineProps: EngineChatProps = useMemo(
        () => ({
            models,
            modelName,
            // Updates the APP-WIDE default only — the engine stamps the
            // conversation's own model itself.
            onModelChange: changeModel,
            ollamaState,
            systemPrompt: settings.systemPrompt,
            defaultEffort: settings.defaultEffort,
            webSearchAvailable: !!ollamaUser,
            webSearchEnabled: webSearchBySection.chat,
            cloudModels: savedCloudModelList,
            cloudCapabilityModels,
            cloudGate,
            cloudSignedIn,
        }),
        [
            models,
            modelName,
            changeModel,
            ollamaState,
            settings.systemPrompt,
            settings.defaultEffort,
            ollamaUser,
            webSearchBySection.chat,
            savedCloudModelList,
            cloudCapabilityModels,
            cloudGate,
            cloudSignedIn,
        ],
    );

    // "@"-attached boards and files, serialized into one preamble — folded into
    // every turn's system message and counted toward the gauge. Boards are
    // re-serialized from the live kanban.boards each time, so an "@"-attached
    // board stays in sync with edits made to it elsewhere.
    const contextPreamble = useMemo(
        () =>
            [buildMentionPreamble(attachedBoards, kanban.boards), buildFilePreamble(attachedFiles)]
                .filter(Boolean)
                .join('\n\n'),
        [attachedBoards, attachedFiles, kanban.boards],
    );

    // 🔴 The board THIS section's turns act on: the first "@"-attachment that
    // still exists. Chat is not the projects app and never acts on "whatever
    // board happens to be active" — golden rule #6. `null` is a real answer
    // ("no board"), which is why it is passed rather than left undefined.
    const chatBoardId = useMemo(
        () => attachedBoards.map((board) => board.id).find((id) => kanban.boards.some((b) => b.id === id)) ?? null,
        [attachedBoards, kanban.boards],
    );

    const chatSurfacePrompt: SurfacePrompt = useMemo(
        () => ({
            // Chat has no live context block of its own — its board arrives inside
            // the mention preamble, and only when the user attaches one.
            context: '',
            contextKey: 'chatContext',
            contextLabel: 'Context',
            extraPreamble: contextPreamble,
            // As the inline loop did: a link the user pastes gets read.
            fetchMessageUrls: true,
            build: (input) =>
                buildChatSystemContent({
                    systemPrompt: input.systemPrompt,
                    toolsEnabled: input.toolsEnabled,
                    boardAttached: chatBoardId !== null,
                    contextPreamble: input.contextPreamble,
                    webSearch: input.webSearch,
                    webBackground: input.webBackground,
                }),
        }),
        [contextPreamble, chatBoardId],
    );

    const chatEngine = useChat({
        chat: chatEngineProps,
        code: INERT_CODE_SESSION,
        kanban,
        section,
        viewingSection: 'chat',
        surface: 'chat',
        storage: chatStorage,
        // No surfaceTools: Chat's board verbs are the engine's own.
        surfaceTurn: openChatTurn,
        surfacePrompt: chatSurfacePrompt,
        surfaceBoardId: chatBoardId,
    });

    const conversations = chatEngine.conversations;
    const activeConversationId = chatEngine.activeConversationId;
    const setActiveConversationId = chatEngine.setActiveConversationId;
    const runStatusById = chatEngine.runStatusById;
    const activeConversation = chatEngine.activeConversation ?? conversations[0];
    // 🔴 A lazy stub's messages are still on disk. While they load, ChatPanel PAINTS the engine's
    // display-only tail (or nothing) — never the empty welcome. It is for the EYES only:
    // `activeConversation.messages` stays empty until the full read lands, so the gauge, Copy
    // chat, every send and edit still see the real history (see CodeChatEngine.activeTailPreview).
    const chatHistoryPending =
        !!activeConversation && activeConversation.messagesLoaded === false && (activeConversation.messageCount ?? 1) > 0;
    const chatTailPreview = chatHistoryPending ? chatEngine.activeTailPreview : null;

    // 🔴 The Chat section must always have a conversation to show. Its old state
    // seeded one in the useState initializer (`?? createConversation().id`); the
    // engine legitimately starts with none (every other surface tolerates an empty
    // sidebar). Seed one here instead — guarded by a ref so a delete-the-last-chat
    // cannot loop with the effect that re-creates it.
    const seededFirstChatRef = useRef(false);
    useEffect(() => {
        if (conversations.length > 0) {
            seededFirstChatRef.current = false;
            return;
        }
        if (seededFirstChatRef.current) return;
        seededFirstChatRef.current = true;
        chatEngine.newChat(null);
    }, [conversations.length, chatEngine]);

    const [input, setInput] = usePersistedDraft(`chat:${activeConversationId ?? 'none'}`);
    const activeIdRef = useRef(activeConversationId);
    useEffect(() => {
        activeIdRef.current = activeConversationId;
    }, [activeConversationId]);

    // Status of the chat on screen. The composer/transcript care about this one only
    // (show Stop, disable Send, render the typing indicator); the sidebar dots read
    // the full runStatusById map.
    const activeRunStatus = activeConversation ? runStatusById[activeConversation.id] : undefined;
    const isActiveStreaming = activeRunStatus === 'running';
    const isActiveAwaiting = activeRunStatus === 'awaiting';

    // Read THIS window's mirror of other windows' live runs. Declared up here (not
    // down with the rest of the cross-window wiring) because the sidebar's
    // `isWorking` — and therefore the position gate — has to see a remote run too;
    // a run in another window churns this window's list through content sync just
    // as much as a local one.
    const remoteRun = useRemoteRunStatus();

    // Deliver a reply to a turn paused on a clarifying question (the quick-reply
    // chips; the composer's Send routes through the engine's own awaiting branch).
    // The engine's `answerActive` resolves a LOCAL run's promise directly and
    // forwards a REMOTE one (started in another window) over the `question-answered`
    // bus to its owner — which is what makes the question card's buttons work in a
    // window that didn't start the conversation.
    const answerActiveQuestion = chatEngine.answerActive;

    // Per-conversation model + reasoning effort. Each chat keeps its own; new/unset
    // chats fall back to the app-wide last-used default (modelName) and the app-wide
    // default effort. Reasoning is always ON for thinking-capable models — the
    // effort selector picks the level (low/medium/high/max), never a Fast/Thinking
    // toggle.
    const activeModel = activeConversation?.model ?? modelName;
    const activeEffort = activeConversation?.thinkLevel ?? defaultEffort;

    // Open a chat: select it, clear its unread (green) flag, and stamp
    // lastClickedAt — the ONLY input to Recent sorting, so the clicked chat moves
    // to the top of the list and agent activity never does. All three are what the
    // engine's own selection does (`selectConversation`), so this is the engine's
    // setter under this section's name rather than a second implementation.
    const openConversation = chatEngine.setActiveConversationId as (conversationId: string) => void;

    // ── Lazy loading ─────────────────────────────────────────────────────────
    // Latest conversations, readable synchronously inside ensureLoaded.
    const conversationsRef = useRef(conversations);
    useEffect(() => {
        conversationsRef.current = conversations;
    }, [conversations]);

    // 🔴 Opening a conversation (tail first, then the whole transcript) is the ENGINE's job —
    // `openConversation` in useChat, an effect on its active id. There used to be a second effect
    // HERE that called the engine's `ensureConversationLoaded` for the same id: a leftover from
    // before the engine unification that read every opened Chat conversation TWICE at once, and
    // that — now that the engine reads the tail first — would put a full read on the db's one
    // lock ahead of the tail and make the "instant" paint wait for it. Do not add it back.

    // Sidebar search over message CONTENT for unloaded conversations: their
    // messages aren't in memory, so ask SQLite (db_search LIKE scan) and fold the
    // hit ids into the filter below. Debounced per keystroke; browser preview
    // still searches in memory (everything is loaded there).
    const [contentHitIds, setContentHitIds] = useState<Set<string>>(() => new Set());
    useEffect(() => {
        const query = conversationQuery.trim();
        if (!query || !hasDesktopBridge()) {
            setContentHitIds((prev) => (prev.size === 0 ? prev : new Set()));
            return;
        }
        let cancelled = false;
        const timer = window.setTimeout(() => {
            dbSearch(DOMAIN_CHAT, query)
                .then((ids) => {
                    if (!cancelled) setContentHitIds(new Set(ids));
                })
                .catch(() => {});
        }, 150);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [conversationQuery]);

    // Keep empty chats (e.g. a brand-new chat) out of the list until they've
    // started — they only show once they have at least one message. A lazy
    // stub's real count comes from its meta (messageCount).
    const startedConversations = useMemo(
        () =>
            conversations.filter((conversation) =>
                conversation.messagesLoaded === false
                    ? (conversation.messageCount ?? 0) > 0
                    : conversation.messages.length > 0,
            ),
        [conversations],
    );

    // True while any agent that owns one of THESE chats is working — locally
    // (runStatusById) or in ANOTHER WINDOW (the cross-window overlay). Folding
    // the remote overlay in matters because a run in a second window churns this
    // window's conversation array through content sync (`reconcileDomainChange`
    // prepends remotely-saved rows) while this window's own runStatusById is
    // empty — so without it the position gate stayed open through exactly the
    // churn it exists to absorb.
    const isWorking = useMemo(
        () =>
            Object.values(runStatusById).some((status) => status === 'running' || status === 'awaiting') ||
            startedConversations.some((conversation) => {
                const status = remoteRun.get(conversation.id)?.status;
                return status === 'running' || status === 'awaiting';
            }),
        [runStatusById, remoteRun, startedConversations],
    );

    // Recency order. ALWAYS a real comparator — the old `if (isWorking) return 0`
    // shortcut here did NOT mean "hold the order", it meant "fall back to the raw
    // `conversations` array order", which content sync and every engine re-create
    // churn constantly. That fallback was the reported flash. Stability comes from
    // the position gate below, never from the comparator.
    const conversationsByRecency = useMemo(
        () => [...startedConversations].sort((a, b) => compareByRecency(a, b, false, false)),
        [startedConversations],
    );

    // 🔴 THE POSITION GATE (owner-dictated): a chat may only change position once
    // no agent has been running for 3 minutes. Status dots, titles, unread badges
    // and message content all stay LIVE — the gate replays the frozen order onto
    // the CURRENT conversation objects, it does not freeze their contents.
    const orderedConversations = useFrozenOrderWhileRunning(
        conversationsByRecency,
        isWorking,
        (conversation) => conversation.id,
        ORDER_HOLD_MS,
        { prependNew: true },
    );

    // Search runs AFTER the gate, so a query changes the visible SET without ever
    // being a "position change": filter preserves order, so the rows that survive
    // stay in their gated sequence and nothing is ever dropped by the gate itself.
    const filteredConversations = useMemo(() => {
        const query = conversationQuery.trim().toLowerCase();
        if (!query) return orderedConversations;

        return orderedConversations.filter((conversation) => {
            const titleMatches = conversation.title.toLowerCase().includes(query);
            const messageMatches =
                conversation.messagesLoaded === false
                    ? contentHitIds.has(conversation.id)
                    : conversation.messages.some((message) => message.content.toLowerCase().includes(query));
            return titleMatches || messageMatches;
        });
    }, [conversationQuery, orderedConversations, contentHitIds]);

    useFlipReorder(filteredConversations);

    const folderIds = useMemo(() => new Set(folders.map((folder) => folder.id)), [folders]);

    // Three exclusive sidebar sections — a chat shows under Pinned if pinned,
    // else under its Folder, else under Chats. Each is a plain `filter` of the
    // gated list, so all three inherit the gated order for free.
    const pinnedConversations = useMemo(
        () => filteredConversations.filter((conversation) => conversation.pinned),
        [filteredConversations],
    );

    // A folder shows all its chats; pinned ones sit at the top here AND also
    // appear in the Pinned section. `sort` is stable (ES2019), so partitioning by
    // pinned-ness preserves the gated order inside each half.
    const conversationsByFolder = useCallback(
        (folderId: string) =>
            filteredConversations
                .filter((conversation) => conversation.folderId === folderId)
                .sort((a, b) => (!!a.pinned === !!b.pinned ? 0 : a.pinned ? -1 : 1)),
        [filteredConversations],
    );

    // Unpinned chats not in an existing folder (incl. chats whose folder was deleted).
    const ungroupedConversations = useMemo(
        () =>
            filteredConversations.filter(
                (conversation) =>
                    !conversation.pinned && (!conversation.folderId || !folderIds.has(conversation.folderId)),
            ),
        [filteredConversations, folderIds],
    );

    const sortedFolders = useMemo(() => [...folders].sort((a, b) => a.createdAt - b.createdAt), [folders]);

    // Per-list "Show all" expansion state in the sidebar (Pinned, each folder, Chats).
    const [expandedLists, setExpandedLists] = useState<Set<string>>(() => new Set());
    const toggleExpandedList = useCallback((key: string) => {
        setExpandedLists((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    const capConversations = useCallback(
        (key: string, list: Conversation[]) => {
            const expanded = expandedLists.has(key);
            if (list.length <= 7) return { visible: list, hidden: 0 };
            if (expanded) return { visible: list, hidden: list.length - 7 };
            return { visible: list.slice(0, 7), hidden: list.length - 7 };
        },
        [expandedLists],
    );

    const hasVisibleConversations = filteredConversations.length > 0;

    const activeModelInfo = useMemo(() => models.find((model) => model.name === activeModel), [models, activeModel]);
    const thinkingSupported = (activeModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);
    // Effort levels the active thinking model accepts (empty for non-thinking
    // models, so the composer hides the effort selector).
    const effortLevels = useMemo<ThinkLevel[]>(
        () => (thinkingSupported ? (activeModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max']) : []),
        [thinkingSupported, activeModelInfo],
    );
    // Whether the active model can call tools. When it can AND a board is attached,
    // the Chat agent gets the full Kanban CRUD toolset on that board (see runTurn).
    // Cloud (OpenRouter) models aren't in the local list, so treat them as tool-capable.
    const activeIsMlx = isMlxModel(activeModelInfo);
    const claimsVision = modelSupportsCapability(activeModel, 'vision', models, cloudCapabilityModels);
    // MLX models may not process images in Ollama (a reported Ollama bug), but we
    // still allow image attach and send the pixels anyway — Ollama may fix this in
    // the future. The composer shows a warning note (see MLX_IMAGE_WARNING) instead
    // of gating vision off, so the image stays in the message.
    const visionSupported = claimsVision;
    // Flag the misleading case: an MLX model that *says* it does vision but may not.
    const mlxVisionBlocked = activeIsMlx && claimsVision;

    // 🔴 The active model's context window is resolved by the ENGINE now (it needs
    // it to size the request), and its `tokenUsage.limit` is what the composer
    // shows. This section used to resolve it a second time into its own state.

    // Live MCP tool definitions (the Connect app) — advertised in every app's
    // toolset, and repriced into the gauge when servers connect/drop.

    // Context-window usage for the chat on screen — the engine's own gauge, which
    // prices exactly what its runTurn builds (the aged replayTurns exchanges, the
    // tool_calls JSON and the advertised tool schemas), never the short display
    // transcript. This section used to compute its own, which is precisely the
    // duplication Card 6 removes: two estimators for one request drift, and the
    // one that drifts is the one nobody is looking at.
    const tokenUsage = chatEngine.tokenUsage;

    // 🔴 Persistence and cross-window sync for DOMAIN_CHAT are the ENGINE'S now
    // (useDbPersist + useDomainSync inside useChat, scoped to the storage it
    // was given). Keeping a second pair here would mean two writers on one domain,
    // each with its own dirty-diff baseline — the failure mode is not a crash, it
    // is one writer's baseline going stale and silently re-upserting rows the
    // other already changed.

    useEffect(() => {
        // Don't write the shared SECTION_KEY back until this window's restore has
        // resolved — booting shows the STALE shared-key value first, and writing it
        // back here would stomp the key (and every other window's restore) before
        // the async restore applies the real section. See restoredRef.
        if (!restoredRef.current) return;
        try {
            localStorage.setItem(SECTION_KEY, section);
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [section]);

    // Keep at most one empty chat — the active one. A blank chat the user opened
    // and then navigated away from is dropped so it never lingers in the list.
    // Lazy sidebar STUBS are exempt: their messages array is empty because it
    // lives in SQLite, not because the chat is blank — pruning them would
    // mass-delete every unopened conversation.
    //
    // Goes through the engine's deleteConversation rather than a bulk setState,
    // because the engine owns this domain's state and its delete is the only path
    // that also clears the row's persistence baseline.
    useEffect(() => {
        for (const conversation of conversationsRef.current) {
            if (conversation.id === activeConversationId) continue;
            if (conversation.messagesLoaded === false) continue;
            if (conversation.messages.length > 0) continue;
            void chatEngine.deleteConversation(conversation.id);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeConversationId]);

    useDbPersist(DOMAIN_CHAT_FOLDERS, folders, false, (value) => {
        try {
            localStorage.setItem(FOLDERS_KEY, JSON.stringify(value));
        } catch {
            // browser preview over quota — best-effort there; desktop uses SQLite
        }
    });
    // Receive cross-window folder writes (Phase 4 ②).
    useDomainSync<Folder>(DOMAIN_CHAT_FOLDERS, setFolders);

    useEffect(() => {
        try {
            localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsedFolders]));
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [collapsedFolders]);

    useEffect(() => {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(sidebarPref));
    }, [sidebarPref]);

    // Track whether the window is too narrow to hold the sidebar beside the chat.
    useEffect(() => {
        const media = window.matchMedia('(max-width: 760px)');
        const handler = (event: MediaQueryListEvent) => setIsNarrow(event.matches);
        media.addEventListener('change', handler);
        return () => media.removeEventListener('change', handler);
    }, []);

    // Leaving the narrow regime drops the on-demand overlay so the saved
    // preference takes over again.
    useEffect(() => {
        if (!isNarrow) setNarrowSidebarOpen(false);
    }, [isNarrow]);

    useEffect(() => {
        localStorage.setItem(MODEL_KEY, modelName);
    }, [modelName]);

    useEffect(() => {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    }, [settings]);

    useEffect(() => {
        document.documentElement.setAttribute('data-theme', resolvedTheme);
        localStorage.setItem(THEME_KEY, themePref);
        void applyWindowTheme(themePref);
    }, [resolvedTheme, themePref]);

    // Track the system color scheme so 'auto' updates live.
    useEffect(() => {
        const media = window.matchMedia('(prefers-color-scheme: dark)');
        const handler = (event: MediaQueryListEvent) => setSystemDark(event.matches);
        media.addEventListener('change', handler);
        return () => media.removeEventListener('change', handler);
    }, []);

    // Returning to 'auto' releases the forced native window theme; re-read the OS
    // scheme shortly after, in case the media-query change event doesn't fire.
    useEffect(() => {
        if (themePref !== 'auto') return;
        const id = window.setTimeout(() => setSystemDark(prefersDark()), 200);
        return () => window.clearTimeout(id);
    }, [themePref]);

    useEffect(() => {
        if (!activeConversation && conversations[0]) {
            setActiveConversationId(conversations[0].id);
        }
    }, [activeConversation, conversations]);

    // Load the model list and overlay accurate per-model capabilities + context
    // windows from /api/show (the /api/tags capabilities are unreliable). Throws if
    // Ollama's /api/tags is unreachable so callers can fall through to a status
    // check. The list is shown immediately, then re-set once enrichment resolves.
    const loadModels = useCallback(async (): Promise<OllamaModel[]> => {
        const list = await listModels();
        // OpenRouter cloud models come from the ChatOSS web app (via the /api/chat
        // proxy) and are merged elsewhere. Here we merge OLLAMA Cloud (`:cloud`)
        // models so they show in the picker again — gated on a paid ChatOSS plan by
        // ModelSelector. Two sources, de-duped against the local/pulled models:
        //   • signed into the Ollama desktop app → the daemon's recommendations catalog
        //   • a manual Ollama API key → the account's cloud models from ollama.com
        const user = await fetchOllamaUser();
        setOllamaUser(user);
        const local = list.map((model) => (isCloudModelName(model.name) ? { ...model, isCloud: true } : model));
        await loadOllamaCloudKey();
        const [daemonCloud, keyCloud] = await Promise.all([
            user ? fetchOllamaCloudCatalog().catch(() => [] as OllamaModel[]) : Promise.resolve([] as OllamaModel[]),
            getOllamaCloudKeySync()
                ? listOllamaCloudModels().catch(() => [] as OllamaModel[])
                : Promise.resolve([] as OllamaModel[]),
        ]);
        const seen = new Set(local.map((model) => model.name));
        const hiddenCloud = loadHiddenCloudModels();
        const cloudExtra: OllamaModel[] = [];
        for (const model of [...daemonCloud, ...keyCloud]) {
            if (!model.name || seen.has(model.name) || hiddenCloud.has(model.name)) continue;
            seen.add(model.name);
            cloudExtra.push(model);
        }
        const combined = [...local, ...cloudExtra];
        setModels(combined);
        setOllamaStatus('online');
        const enriched = await enrichModels(combined);
        setModels(enriched);
        return enriched;
    }, []);

    // Safe wrapper for the picker's refresh-on-open and post-pull/delete reloads.
    const refreshModels = useCallback(async () => {
        try {
            return await loadModels();
        } catch {
            return [] as OllamaModel[];
        }
    }, [loadModels]);

    // Find a reachable Ollama server, preferring the configured URL but falling
    // back to the default port and any port the running Ollama process is on.
    // Each candidate must answer /api/version with Ollama's version payload —
    // a 2xx from anything else does not count as a running Ollama.
    const findReachableHost = useCallback(
        async (configured: string): Promise<{ host: string; version: string } | null> => {
            const candidates: string[] = [];
            const add = (value: string) => {
                const normalized = normalizeHost(value);
                if (!candidates.includes(normalized)) candidates.push(normalized);
            };
            add(configured);
            add('http://localhost:11434');
            add('http://127.0.0.1:11434');
            for (const port of await detectOllamaPorts()) add(`http://localhost:${port}`);

            for (const host of candidates) {
                const version = await probeOllamaVersion(host);
                if (version) return { host, version };
            }
            return null;
        },
        [],
    );

    // Full status check: reachable (on any sensible host)? installed? Used on
    // launch, on recheck, and after starting Ollama. The final status comes from
    // the PURE decideOllamaStatus helper (lib/ollamaDetection.ts) fed with LIVE
    // probe results only — no persisted "ollama active" flag is consulted, so a
    // stale install (or a leftover daemon from an uninstall) can never show
    // "Ollama is running but has no models yet".
    //
    // lastOllamaReachableRef remembers whether the latest check (or onboarding
    // watch tick, below) found Ollama reachable — the watch re-runs this full
    // check only when that answer CHANGES (shouldRecheckOllama).
    const lastOllamaReachableRef = useRef(false);
    const checkOllama = useCallback(
        async (preferredHost: string) => {
            setOllamaStatus('checking');

            const working = await findReachableHost(preferredHost);
            lastOllamaReachableRef.current = !!working;
            let versionProbe: 'ok' | 'failed' | 'not-ollama' = 'failed';
            let tagsProbe: 'ok' | 'failed' | 'skipped' = 'skipped';
            let modelCount = 0;

            if (working) {
                setOllamaHost(working.host);
                // Auto-correct the saved server URL if we connected on a different one.
                if (normalizeHost(preferredHost) !== working.host) {
                    setSettings((prev) => ({ ...prev, ollamaHost: working.host }));
                }
                // findReachableHost already verified /api/version is Ollama's;
                // the version string is the proof for the decision below.
                versionProbe = 'ok';
                try {
                    const list = await loadModels();
                    modelCount = list.length;
                    tagsProbe = 'ok';
                } catch {
                    // reachable but tags failed — fall through to the binary check
                    tagsProbe = 'failed';
                }
            }

            const bridge = hasDesktopBridge();
            const binaryFound = bridge ? await detectOllamaInstalled() : false;
            setOllamaStatus(
                decideOllamaStatus({
                    versionProbe,
                    tagsProbe,
                    modelCount,
                    binaryFound,
                    hostIsLocal: isLocalOllamaHost(working?.host ?? preferredHost),
                    hasDesktopBridge: bridge,
                }),
            );
        },
        [findReachableHost, loadModels],
    );

    useEffect(() => {
        setOllamaHost(settings.ollamaHost);
        void checkOllama(settings.ollamaHost);
        // Runs once on mount with the persisted host.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ── Onboarding auto-advance ──────────────────────────────────────────────
    // While an Ollama setup screen can be showing (not installed / not running
    // / unreachable — and not a paid cloud user, whom those screens never gate),
    // quietly watch for Ollama so onboarding moves on by itself: the user
    // installs or starts Ollama and ChatOSS continues to the download-your-first-
    // model step without a Recheck click. Every 3s a CHEAP probe runs (HTTP
    // /api/version on the configured host + default port; no process spawns),
    // and window focus adds an ollama-binary check on 'not-installed' so
    // "installed but not opened yet" advances to "Start Ollama". The full
    // checkOllama (UI → 'checking', port/binary probes) runs only when the
    // answer changed — see shouldRecheckOllama in lib/ollamaDetection.ts. Paused
    // while a manual Start/Recheck is in flight (ollamaBusy) and while the
    // window is hidden.
    const ollamaSetupWatch = isOllamaSetupStatus(ollamaStatus) && !isPaidCloudUser(cloudSignedIn, cloudGate);
    useEffect(() => {
        if (!ollamaSetupWatch || ollamaBusy) return;
        let cancelled = false;
        let inFlight = false;
        let lastFocusTick = 0;
        const tick = async (probeBinary: boolean) => {
            if (cancelled || inFlight || document.visibilityState === 'hidden') return;
            inFlight = true;
            try {
                const reachable = await isOllamaReachableQuick(settings.ollamaHost);
                const binaryFound =
                    probeBinary && ollamaStatus === 'not-installed' && hasDesktopBridge()
                        ? await detectOllamaInstalled()
                        : null;
                if (cancelled) return;
                if (
                    shouldRecheckOllama({
                        status: ollamaStatus,
                        reachable,
                        wasReachable: lastOllamaReachableRef.current,
                        binaryFound,
                    })
                ) {
                    await checkOllama(settings.ollamaHost);
                } else {
                    lastOllamaReachableRef.current = reachable;
                }
            } catch {
                // A failed probe just means "not yet" — the next tick retries.
            } finally {
                inFlight = false;
            }
        };
        const id = window.setInterval(() => void tick(false), 3000);
        const onFocus = () => {
            const now = Date.now();
            if (now - lastFocusTick < 5000) return;
            lastFocusTick = now;
            void tick(true);
        };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onFocus);
        return () => {
            cancelled = true;
            window.clearInterval(id);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onFocus);
        };
    }, [ollamaSetupWatch, ollamaBusy, ollamaStatus, settings.ollamaHost, checkOllama]);

    // ── `chatoss launch` server exports ──────────────────────────────────────
    // The local model-redirect server (src-tauri/src/launch.rs) runs inside the
    // desktop app and re-reads two tiny app-data files on every request so
    // `chatoss launch opencode|claude|codex` always uses the CURRENT
    // picker default + Ollama server URL. Rust can't read localStorage (that's
    // where these settings live), so the frontend exports them. No-ops off-
    // desktop (browser preview / tests); every modelName change covers all
    // write paths (changeModel, the cloud autosave, remote-apply).
    useEffect(() => {
        void exportLaunchDefaultModel(modelName);
    }, [modelName]);
    useEffect(() => {
        void exportLaunchOllamaHost(settings.ollamaHost);
    }, [settings.ollamaHost]);
    // 🚀 The per-model reasoning effort the launch server applies to terminal
    // agents. Re-exported whenever the Launch tier mapping changes, so a Settings
    // edit takes effect on the next request with no restart (the server re-reads
    // its config files per request).
    useEffect(() => {
        void exportLaunchEffortMap(
            buildLaunchEffortMap(
                {
                    low: { model: settings.launchModelLow, effort: settings.launchEffortLow },
                    medium: { model: settings.launchModelMedium, effort: settings.launchEffortMedium },
                    high: { model: settings.launchModelHigh, effort: settings.launchEffortHigh },
                },
                // Settings → Agents default: the server's fallback for a request
                // with no per-launch effort and no tier entry for its model.
                settings.defaultEffort,
            ),
        );
    }, [
        settings.launchModelLow,
        settings.launchModelMedium,
        settings.launchModelHigh,
        settings.launchEffortLow,
        settings.launchEffortMedium,
        settings.launchEffortHigh,
        settings.defaultEffort,
    ]);
    // The `chatoss launch` model picker's list: the SAME models this app's
    // selector shows (local/Ollama-cloud tags + saved ChatOSS cloud models +
    // Settings → API keys models), recent-first with the active model on top.
    // Built once per source change and used BOTH for the launch-models.json
    // export below AND for the Launch runtime's fail-fast pin validation (a
    // spawn pin outside this set can only 404 locally).
    const launchCatalog = useMemo(
        () =>
            buildLaunchCatalog({
                local: models.map((model) => ({ name: model.name, isCloud: model.isCloud })),
                cloud: savedCloudModelList.map((model) => ({ id: model.id, name: model.name })),
                custom: appCustomModels.map((row) => ({
                    id: row.id,
                    model: row.model,
                    providerLabel: row.providerLabel,
                })),
                recents: loadModelRecents(),
                activeModel: modelName,
            }),
        [models, savedCloudModelList, appCustomModels, modelName],
    );
    // Re-exported whenever any source changes, so a model pulled, saved, or
    // used since the last launch is already in the CLI's picker.
    useEffect(() => {
        void exportLaunchModelCatalog(launchCatalog);
    }, [launchCatalog]);

    // ── Cross-window SETTINGS sync (receiver half) ───────────────────────────
    // Another window changed a shared user setting. Re-read the key from its
    // shared localStorage backing and apply it through the PLAIN state setters /
    // store reloads — NEVER through the broadcast wrappers (changeModel /
    // handleThemeChange / handleSaveSettings / the savedModels handlers) — so a
    // remote apply can't echo back out (loop-proof without flags). A new window
    // already reads localStorage at boot, so this only carries LIVE changes.
    // Held in a ref so the once-registered listener always runs the latest
    // closures (checkOllama/refreshModels) without re-subscribing.
    const applyRemoteSettingRef = useRef<(key: SyncedSetting) => void>(() => {});
    applyRemoteSettingRef.current = (key) => {
        switch (key) {
            case 'theme':
                // setThemePref → the theme effect applies data-theme + re-persists.
                setThemePref(loadTheme());
                break;
            case 'model':
                setModelName(loadModelName());
                break;
            case 'settings': {
                // Mirror handleSaveSettings' downstream effects (minus closing the
                // modal) so anything keyed off settings recomputes — the module
                // ollamaHost streamChat uses, the reasoning-effort default, and the
                // Ollama status/model list if the host changed.
                const next = loadSettings();
                setSettings(next);
                setOllamaHost(next.ollamaHost);
                setDefaultEffort(next.defaultEffort);
                void checkOllama(next.ollamaHost);
                break;
            }
            case 'savedModels':
                setSavedModels(visibleSavedModels());
                break;
            case 'hiddenCloudModels':
                // The hidden set is read inside loadModels; refresh to re-filter.
                void refreshModels();
                break;
            default:
                // 'sectionOrder' is owned by <SectionSwitcher> (its own state).
                break;
        }
    };
    useEffect(() => {
        const keys: SyncedSetting[] = ['theme', 'settings', 'model', 'savedModels', 'hiddenCloudModels'];
        const offs = keys.map((key) => onSettingChanged(key, () => applyRemoteSettingRef.current(key)));
        return () => offs.forEach((off) => off());
    }, []);

    // ── Cloud: load any saved session and start the status poll. Runs once on
    // mount. The Supabase URL + anon key are baked into the build (env vars), so
    // there's no runtime config to push here. ────────────────────────────────
    useEffect(() => {
        if (!isCloudConfigured()) return;
        // Restore a saved session (if any) and fetch the current tier/usage +
        // the live cloud model catalog.
        void (async () => {
            try {
                const session = await loadSession();
                if (session) {
                    setCloudSession(session);
                    await refreshCloudStatus();
                    await refreshCloudModels();
                }
            } finally {
                setCloudBootDone(true);
            }
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ── Seed the cloud shortlist after a LIVE upgrade (lib/cloudShortlistSeed.ts) ──
    // The picker greys cloud models out (curated flagships) for a user who can't
    // run them; once they pay, a paid picker lists only SAVED cloud models, so the
    // models they just paid for would vanish. When this session watches the user
    // go from definitively not-paid (signed out, or gate 'none') to paid — and
    // their shortlist was empty then — save that same curated set, once per
    // install, limited to what the new plan allows. Observation happens in every
    // window; the save happens in the leader (the one that ran the handoff) and
    // reaches the others via broadcastSetting('savedModels').
    const planHistoryRef = useRef<PlanHistory>(INITIAL_PLAN_HISTORY);
    const [shortlistSeedPending, setShortlistSeedPending] = useState(false);
    useEffect(() => {
        const observation =
            cloudSession && cloudStatus
                ? cloudGate !== 'none'
                    ? 'paid'
                    : 'unpaid'
                : cloudBootDone && !cloudSession && !cloudStatus
                  ? 'unpaid'
                  : null;
        if (!observation) return; // mid-handoff / not loaded yet — nothing definitive
        const { history, upgraded } = observePlan(planHistoryRef.current, observation);
        planHistoryRef.current = history;
        if (!upgraded || savedCloudModelList.length > 0) return;
        let alreadySeeded = false;
        try {
            alreadySeeded = localStorage.getItem(SHORTLIST_SEED_FLAG_KEY) === '1';
        } catch {
            // storage unavailable — treat as not seeded
        }
        if (!alreadySeeded) setShortlistSeedPending(true);
    }, [cloudSession, cloudStatus, cloudGate, cloudBootDone, savedCloudModelList]);
    useEffect(() => {
        if (!shortlistSeedPending || !isLeaderWindow()) return;
        // `cloudModels` is the TIER-GATED catalog; it only carries the curated
        // models once /api/models answers for the paid plan (a free user holds
        // the fallback list) — until then there's nothing to save, so wait for
        // the refresh that follows the upgrade.
        const seed = shortlistSeedModels(cloudModels, new Set(savedCloudModelList.map((model) => model.id)));
        if (seed.length === 0) return;
        let next = savedModels;
        for (const model of seed) next = saveModel(savedModelFromCloud(model));
        setSavedModels(next);
        broadcastSetting('savedModels');
        try {
            localStorage.setItem(SHORTLIST_SEED_FLAG_KEY, '1');
        } catch {
            // best effort — the session-scoped pending flag below still stops a repeat
        }
        setShortlistSeedPending(false);
    }, [shortlistSeedPending, cloudModels, savedCloudModelList, savedModels]);

    // ── Cross-window session sync. The cloud session file is shared across all
    // windows, but the auth flow (deep-link handoff + PKCE) is leader-only — the
    // one-time code can only be exchanged once — and a token refresh runs in
    // whichever window needs it. When the leader (or any window) saves/clears
    // the session, it broadcasts 'cloud-session-changed'; here every OTHER window
    // re-reads the shared file and refreshes its cloud status so its UI flips to
    // signed-in (or signed-out) instead of staying stale. Without this, a
    // secondary window that restored before the leader completed sign-in stayed
    // "signed out" and clicking log in there no-op'd (its deep-link handler is
    // leader-only), so cloud was unusable from that window. See lib/cloud.ts.
    useEffect(() => {
        return onSessionChanged(async () => {
            const session = await loadSession();
            setCloudSession(session);
            if (session) {
                await refreshCloudStatus();
                await refreshCloudModels();
            } else {
                setCloudStatus(null);
            }
        });
    }, [refreshCloudStatus, refreshCloudModels]);

    // Poll /api/me/status every 5 min while signed in, so tier/usage stays fresh
    // and a mid-session plan change or cap hit is reflected without a reload.
    // Also refresh the cloud model catalog so a new model added on the web app
    // side shows up here.
    useEffect(() => {
        // Automatic poll: leader-only (Phase 4 increment ①) so N open windows don't
        // each hit /api/me/status. Manual refresh paths are NOT gated. See windowRole.ts.
        if (!isLeaderWindow()) return;
        if (!cloudSession) return;
        const id = window.setInterval(() => {
            void refreshCloudStatus();
            void refreshCloudModels();
        }, 5 * 60 * 1000);
        return () => window.clearInterval(id);
    }, [cloudSession, refreshCloudStatus, refreshCloudModels]);

    // Backstop for a snappy post-upgrade refresh: when the app regains focus,
    // re-check the plan (throttled). This catches the case where the user
    // upgraded in the browser and returned to the app WITHOUT the automatic
    // deep-link handoff firing (e.g. they navigated back manually). We reuse the
    // handoff poll: for an already-paid user it settles in one immediate check,
    // so the cost is ~one /api/me/status call per focus; while still free it
    // polls until the just-purchased plan mirrors through.
    useEffect(() => {
        // Automatic focus/visibility recheck: leader-only (Phase 4 increment ①);
        // a manual refresh is never gated. See windowRole.ts.
        if (!isLeaderWindow()) return;
        if (!isCloudConfigured()) return;
        let lastRun = 0;
        const recheck = () => {
            if (document.visibilityState === 'hidden') return;
            if (!getCachedSession()) return; // signed out — nothing to refresh
            const now = Date.now();
            if (now - lastRun < 20_000) return; // throttle rapid focus churn
            lastRun = now;
            void pollStatusAfterHandoff();
        };
        window.addEventListener('focus', recheck);
        document.addEventListener('visibilitychange', recheck);
        return () => {
            window.removeEventListener('focus', recheck);
            document.removeEventListener('visibilitychange', recheck);
        };
    }, [pollStatusAfterHandoff]);

    // ── Non-leader usage refresh on focus ──────────────────────────────────────
    // Both the 5-min background poll (above) and the upgrade-backstop focus
    // recheck (above) are leader-only (windowRole.ts), and the leader's refreshed
    // cloudStatus is NOT broadcast to other windows — so a secondary
    // ('main-2', 'main-3', …) window never refreshes its tier/usage after mount
    // and its gauge freezes (e.g. stuck at 0% from hours ago). Fix: let every
    // NON-leader window refresh its own usage when it regains focus/visibility
    // with a single /api/me/status call (throttled, same 20s cadence as the
    // leader recheck). The leader is skipped here — it already refreshes via the
    // leader-gated effects above, so this adds ~one call per focus per extra
    // window, not N windows polling every 5 min. See windowRole.ts.
    useEffect(() => {
        if (isLeaderWindow()) return;
        if (!isCloudConfigured()) return;
        let lastRun = 0;
        const recheck = () => {
            if (document.visibilityState === 'hidden') return;
            if (!getCachedSession()) return; // signed out — nothing to refresh
            const now = Date.now();
            if (now - lastRun < 20_000) return; // throttle rapid focus churn
            lastRun = now;
            void refreshCloudStatus();
        };
        window.addEventListener('focus', recheck);
        document.addEventListener('visibilitychange', recheck);
        return () => {
            window.removeEventListener('focus', recheck);
            document.removeEventListener('visibilitychange', recheck);
        };
    }, [refreshCloudStatus]);

    // ── Deep-link handler: chatoss://auth?code=<bootstrap> and
    // chatoss://auth/callback?code=<PKCE/OAuth>. The Tauri deep-link plugin
    // emits `deep-link://new-url` with the full URL; we parse it and complete
    // the appropriate flow. (The chatoss:// scheme is registered in
    // tauri.conf.json via the deep-link plugin.) ──────────────────────────────
    useEffect(() => {
        // Complete the auth flow for ONE chatoss:// URL. Parsing is guarded so a
        // malformed entry can't throw out of the whole handler.
        const processAuthUrl = async (rawUrl: string) => {
            let parsed: URL;
            try {
                parsed = new URL(rawUrl);
            } catch {
                return; // not a parseable URL — ignore
            }
            const code = parsed.searchParams.get('code');
            if (!code) return;
            // chatoss://auth/callback?code=… → Supabase PKCE/OAuth completion.
            if (parsed.pathname === '/callback' || parsed.host.includes('callback')) {
                const session = await exchangePkceCode(code);
                if (session) {
                    setCloudSession(session);
                    // Same re-poll as the handoff path: an OAuth sign-in can also
                    // follow a just-completed upgrade whose plan hasn't mirrored yet.
                    await pollStatusAfterHandoff();
                }
                return;
            }
            // chatoss://auth?code=… → web→desktop session handoff (the primary
            // sign-in path). Exchange the one-time code for a REAL session
            // (access + refresh tokens minted by the web app), save it, then
            // refresh the plan/usage snapshot and the cloud model catalog. If the
            // user just chose a plan on the web, this is what signs them in AND
            // unlocks cloud models automatically.
            const session = await exchangeDesktopCode(code);
            if (session) {
                setCloudSession(session);
                // The plan the user just bought mirrors into the web app's DB
                // asynchronously, so re-poll /api/me/status until it turns paid
                // rather than waiting for the 5-minute interval. See
                // pollStatusAfterHandoff / pollAccountStatusUntilPaid.
                await pollStatusAfterHandoff();
            }
        };

        // 🔴 The Tauri v2 deep-link plugin emits `deep-link://new-url` with a
        // payload that is an ARRAY of URL strings (it emits `vec![url]` and, on
        // macOS, `RunEvent::Opened { urls }`) — NOT a bare string and NOT a
        // { url } object. The old handler read `event.payload?.url`, which is
        // undefined for an array, so every OAuth callback was silently dropped and
        // the sign-in appeared to freeze. Normalize defensively (array | string |
        // { url }) to string[] and process each entry.
        const handleDeepLink = (payload: unknown) => {
            const urls: string[] = Array.isArray(payload)
                ? payload.filter((u): u is string => typeof u === 'string')
                : typeof payload === 'string'
                  ? [payload]
                  : payload && typeof payload === 'object' && typeof (payload as { url?: unknown }).url === 'string'
                    ? [(payload as { url: string }).url]
                    : [];
            for (const url of urls) void processAuthUrl(url);
        };

        // Tauri 2 deep-link plugin events arrive via @tauri-apps/api/event.listen.
        // 🔴 The unsubscribe must handle the dispose-race: if this effect's
        // cleanup runs BEFORE the async `listen` resolves, the listener would
        // otherwise register with nobody left to unregister it (a leak on every
        // pollStatusAfterHandoff change) — and a double-unlisten throws inside
        // Tauri's unregisterListener (see onEmbeddedEvent for the reported
        // instance). Capture-then-null makes every path call it exactly once.
        let unlisten: (() => void) | undefined;
        let disposed = false;
        const once = () => {
            const stop = unlisten;
            unlisten = undefined;
            stop?.();
        };
        (async () => {
            try {
                const { listen } = await import('@tauri-apps/api/event');
                const stop = await listen('deep-link://new-url', (event) => {
                    // One-time auth code; the leader owns the cloud session (cross-window
                    // session sync is a later increment). See lib/windowRole.ts.
                    if (!isLeaderWindow()) return;
                    handleDeepLink((event as { payload: unknown }).payload);
                });
                if (disposed) {
                    stop();
                    return;
                }
                unlisten = stop;
            } catch {
                // Not in the Tauri runtime (browser preview) — deep links don't apply.
            }
        })();
        return () => {
            disposed = true;
            once();
        };
    }, [pollStatusAfterHandoff]);

    // 🔴 `updateConversation` / `patchMessage` / `compactConversation` /
    // `markUnread` are GONE — every one of them wrote to this section's own copy
    // of conversation state, and that state is the engine's now. Their remaining
    // callers below go through the engine's equivalents: setModelName /
    // setThinkLevel stamp the conversation, deleteConversation / renameConversation
    // / togglePin / markUnread are exported, and compaction happens inside the turn
    // loop. Compaction in particular must NOT be re-implemented here: the engine
    // guards it per conversation so the background trigger and the pre-send path
    // cannot race for one chat, and a second implementation would not share that
    // guard.

    // Pick a model for the chat on screen: stamp it (so this chat is independent of
    // others) and update the app-wide default (persisted) so new chats inherit it.
    // The engine's setter does both halves: it stamps the ACTIVE conversation's own
    // model and calls back `onModelChange` (changeModel) for the app-wide default.
    const handleSelectModel = chatEngine.setModelName;

    // The Models app's cloud "Use" action (picker rows use their pane's normal
    // onSelect callback so Code/Kanban can update their own conversation).
    const handleCloudModelSelect = chatEngine.setModelName;

    // Open the web app's Billing tab (the plan picker: cloud plans + BYOK) in the
    // browser — every "Upgrade" / "Choose a plan" action in the app lands here.
    const handleCloudUpgrade = useCallback(() => {
        void openCloudAccountPage();
    }, []);

    // Set the reasoning effort for the chat on screen (same independence + default
    // rule as model selection). Reasoning is always on; this only changes the level.
    // Two halves again: the engine stamps the conversation's own level; the
    // app-wide default is this section's setting and stays here.
    const handleSetEffort = useCallback(
        (level: ThinkLevel) => {
            chatEngine.setThinkLevel(level);
            setDefaultEffort(level);
        },
        [chatEngine],
    );

    const handleNewChat = useCallback(() => {
        // Already on an empty chat — reuse it instead of stacking up blank chats.
        // (A lazy stub is NOT empty — its messages just aren't loaded yet.)
        if (activeConversation && activeConversation.messagesLoaded !== false && activeConversation.messages.length === 0) {
            setConversationQuery('');
            return;
        }
        // Start the new chat inside the active conversation's folder, so a chat
        // created from within a folder (via the button or ⌘/Ctrl+N) lands there.
        const folderId =
            activeConversation?.folderId && folderIds.has(activeConversation.folderId)
                ? activeConversation.folderId
                : null;
        // 🔴 The folder is SEEDED at creation, not patched afterwards: newChat sets
        // the active id through setState, so there is no id to patch until the next
        // render and the chat would be unfiled in between.
        chatEngine.newChat(null, { folderId });
        setConversationQuery('');
        setInput('');
        setAttachedBoards([]);
        setAttachedFiles([]);
        // Reveal the folder so the new chat is visible once it has a message.
        if (folderId) {
            setCollapsedFolders((prev) => {
                if (!prev.has(folderId)) return prev;
                const next = new Set(prev);
                next.delete(folderId);
                return next;
            });
        }
    }, [activeConversation, folderIds, chatEngine, setInput]);

    // The folder row's "+" — starts a new chat bound to THIS folder (mirrors the
    // Code sidebar's per-project "+", which replaced a conversation-count badge).
    const handleNewChatInFolder = useCallback(
        (folderId: string) => {
            chatEngine.newChat(null, { folderId });
            setConversationQuery('');
            setInput('');
            setAttachedBoards([]);
            setAttachedFiles([]);
            setCollapsedFolders((prev) => {
                if (!prev.has(folderId)) return prev;
                const next = new Set(prev);
                next.delete(folderId);
                return next;
            });
        },
        [chatEngine, setInput],
    );

    // ⌘N / Ctrl+N starts a new chat in the SECTION on screen (in Code, in the open
    // project); ⌘B / Ctrl+B toggles the sidebar. Both keydowns are BROWSER-ONLY: in
    // the packaged app the native menu (below) owns the ⌘-accelerators, because
    // WKWebView doesn't reliably deliver them to a JS keydown listener.
    useEffect(() => {
        if (hasDesktopBridge()) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
            const key = event.key.toLowerCase();
            if (key === 'n') {
                event.preventDefault();
                newChatRef.current();
            } else if (key === 'b' && section === 'chat') {
                event.preventDefault();
                toggleSidebar();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [section, toggleSidebar]);

    // Native menu events (desktop only): "View → Toggle Sidebar (⌘B)" toggles the Chat
    // sidebar when Chat is on screen (KanbanSection/CodeSection handle it for their own);
    // "File → New Chat (⌘N)" starts a new chat in whichever section is on screen.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        const unlisteners: Array<() => void> = [];
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            // Menu commands carry the focused shell window's label as `target`
            // (Phase 4 increment ①); route to that window only (see main.rs
            // emit_menu_command). In single-window mode target is always 'main',
            // so every handler below runs exactly as before.
            void listen<{ target: string }>('toggle-sidebar', (event) => {
                if (event.payload.target !== windowLabel()) return;
                if (sectionRef.current === 'chat') toggleSidebarRef.current();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            void listen<{ target: string }>('new-chat', (event) => {
                if (event.payload.target !== windowLabel()) return;
                newChatRef.current();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            // App-menu "Check for Updates…": re-run the update check immediately
            // and open Settings so the user sees the result on the Updates row
            // at the top of the modal. checkForUpdatesNow is stable (useCallback
            // in useUpdateCheck) and setSettingsOpen is a useState setter.
            void listen<{ target: string }>('check-for-updates', (event) => {
                if (event.payload.target !== windowLabel()) return;
                checkForUpdatesNow();
                setSettingsOpen(true);
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            // App-menu "Settings…": open the Settings modal. Mirrors the sidebar
            // gear button (and the Kanban/Code onOpenSettings callbacks).
            void listen<{ target: string }>('open-settings', (event) => {
                if (event.payload.target !== windowLabel()) return;
                setSettingsOpen(true);
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            // Native "Apps" menu → switch section (Chat / Kanban / Code).
            void listen<{ target: string; value: string }>('switch-section', (event) => {
                if (event.payload.target !== windowLabel()) return;
                const next = event.payload.value;
                if (
                    next === 'chat' ||
                    next === 'kanban' ||
                    next === 'code' ||
                    next === 'models' ||
                    next === 'connect' ||
                    next === 'files' ||
                    next === 'apis' ||
                    next === 'apps' ||
                    next === 'docs'
                ) {
                    // Explicit clear: the [section] effect misses a re-select of
                    // the CURRENT section while a .aip app is in front.
                    setExternalAppId(null);
                    setSection(next);
                }
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            // Quit flush handshake. Rust intercepts BOTH quit paths — window close
            // (CloseRequested) and ⌘Q / app quit (ExitRequested) — emits
            // "app-will-quit", and holds the teardown until we ack with
            // quit_flush_done (or its ~1.5s timeout). flushAllPendingSaves()
            // synchronously fires every throttled saver (handing even a mid-stream
            // turn to the domain savers), then flushDbWrites() resolves only when
            // the SQLite upserts have actually settled — THEN we ack.
            void listen('app-will-quit', () => {
                // Geometry is captured by RUST in flush_before_quit (after the acks
                // resolve) — it reads each window's WebviewWindow handle directly,
                // no IPC. The window's section+focus context was pushed
                // continuously by setWindowContext, so it's already current. This
                // handler only needs to flush conversation data + ack.
                // RC-4: cancel in-flight runs FIRST (and mark them interrupted),
                // so no agent keeps streaming into the flush and the persisted
                // status is honest.
                void runQuitHandlers().then(() => {
                    flushAllPendingSaves();
                    void flushDbWrites()
                        .catch(() => undefined)
                        .finally(() => void notifyQuitFlushDone().catch(() => undefined));
                });
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            // Window close (red button / ⌘W — ANY shell window, including the
            // last one: window close never quits the app anymore, so persistent
            // terminal sessions keep running): Rust broadcasts "window-will-close"
            // with the closing window's label as the payload (a default listen()
            // has target 'Any', so a Tauri emit_to can't scope delivery — the
            // label check does). ONLY the window being closed flushes + acks; its
            // ack (quit_flush_done carries this window's label Rust-side) lets
            // Rust destroy just this window while the process — and every PTY
            // session — keeps running. Same flush as app-will-quit. See main.rs
            // flush_before_window_close.
            void listen<string>('window-will-close', (event) => {
                if (event.payload !== windowLabel()) return;
                flushAllPendingSaves();
                void flushDbWrites()
                    .catch(() => undefined)
                    .finally(() => void notifyQuitFlushDone().catch(() => undefined));
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
        });
        return () => {
            cancelled = true;
            unlisteners.forEach((un) => un());
        };
    }, []);

    // File → Export / Import ChatOSS Data (native menu, desktop only). Export gathers
    // every chat/board/code session into one JSON bundle via a native save dialog; Import
    // reads such a bundle (native open dialog), MERGES it into localStorage (additive — no
    // overwrite, duplicates skipped), and reloads so every store re-hydrates. Messages and
    // the import confirmation reuse the in-app ConfirmDialog (hideCancel = info-only).
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let cancelled = false;
        const unlisteners: Array<() => void> = [];

        const showInfo = (title: string, message: string) =>
            setConfirmDialog({
                title,
                message,
                confirmLabel: 'OK',
                hideCancel: true,
                onConfirm: () => setConfirmDialog(null),
            });

        const runExport = async () => {
            try {
                // Async: the full rows come from SQLite (in-memory state holds
                // lazy stubs, so it is deliberately NOT the export source).
                const bundle = await buildExportBundle();
                if (Object.keys(bundle.domains).length === 0) {
                    showInfo('Nothing to export', "You don't have any chats, boards, or code sessions to export yet.");
                    return;
                }
                const { save } = await import('@tauri-apps/plugin-dialog');
                const stamp = new Date().toISOString().slice(0, 10);
                const path = await save({
                    title: 'Export ChatOSS data',
                    defaultPath: `chatoss-backup-${stamp}.json`,
                    filters: [{ name: 'JSON', extensions: ['json'] }],
                });
                if (!path) return;
                await exportData(path, JSON.stringify(bundle, null, 2));
                const c = summarizeBundle(bundle);
                showInfo(
                    'Export complete',
                    `Saved ${c.chats} chats, ${c.boards} Kanban boards, ${c.kanbanChats} Kanban chats, and ${c.codeChats} code sessions to:\n\n${path}`,
                );
            } catch (err) {
                showInfo('Export failed', err instanceof Error ? err.message : String(err));
            }
        };

        const runImport = async () => {
            try {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const picked = await open({
                    title: 'Import ChatOSS data',
                    multiple: false,
                    filters: [{ name: 'JSON', extensions: ['json'] }],
                });
                const path = typeof picked === 'string' ? picked : null;
                if (!path) return;
                const bundle = parseExportBundle(await importData(path));
                if (!bundle) {
                    showInfo(
                        "Couldn't import",
                        "That file isn't a ChatOSS export. Pick a JSON file created by File → Export ChatOSS Data.",
                    );
                    return;
                }
                const c = summarizeBundle(bundle);
                if (c.total === 0) {
                    showInfo('Nothing to import', "That export doesn't contain any chats, boards, or code sessions.");
                    return;
                }
                setConfirmDialog({
                    title: 'Import ChatOSS data?',
                    message: `This adds ${c.chats} chats, ${c.boards} Kanban boards, ${c.kanbanChats} Kanban chats, and ${c.codeChats} code sessions to this copy of ChatOSS. Your existing data is kept and anything already here is skipped. ChatOSS will reload to finish.`,
                    confirmLabel: 'Import',
                    onConfirm: () => {
                        void (async () => {
                            // Awaited SQLite writes (additive by id), THEN reload so every
                            // store re-hydrates from the merged content. Unlike the old
                            // localStorage flow, the write is durable before the page goes
                            // away — the "import vanished after reload" WKWebView bug
                            // (2026-07-02) can't recur.
                            await applyImportBundle(bundle);
                            window.location.reload();
                        })();
                    },
                });
            } catch (err) {
                showInfo('Import failed', err instanceof Error ? err.message : String(err));
            }
        };

        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            // Menu commands carry the focused shell window's label as `target`
            // (Phase 4 increment ①); export/import only in that window. Single
            // window ⇒ target is always 'main', so this runs as before.
            void listen<{ target: string }>('export-data', (event) => {
                if (event.payload.target !== windowLabel()) return;
                void runExport();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            void listen<{ target: string }>('import-data', (event) => {
                if (event.payload.target !== windowLabel()) return;
                void runImport();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
        });

        return () => {
            cancelled = true;
            unlisteners.forEach((un) => un());
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleDeleteConversation = useCallback(
        (conversationId: string) => {
            // Deleting the LAST chat leaves the section with none; the seeding
            // effect beside the engine creates a fresh one, so this does not have to
            // (and must not — creating one here would race that effect and leave two).
            void chatEngine.deleteConversation(conversationId);
        },
        [chatEngine],
    );

    const handleRevealSearch = useCallback(() => {
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
    }, []);

    const handleCloseSearch = useCallback(() => {
        setSearchOpen(false);
        setConversationQuery('');
    }, []);

    const handleStartRenameConversation = useCallback((conversationId: string, title: string) => {
        setEditingConversationId(conversationId);
        setConversationNameDraft(title);
    }, []);

    const handleRenameConversation = useCallback(
        (conversationId: string, name: string) => {
            // The engine's rename keeps the chat's place in the recency sort — a
            // rename must not bump it — and no-ops on an empty name.
            chatEngine.renameConversation(conversationId, name);
            setEditingConversationId(null);
            setConversationNameDraft('');
        },
        [chatEngine],
    );

    // Pin order is independent of recency, so this must not bump updatedAt — the
    // engine's togglePin doesn't.
    const handleTogglePin = chatEngine.togglePin;

    const handleMoveToFolder = useCallback(
        (conversationId: string, folderId: string | null) => {
            // `folderId` is a surface-owned grouping field (code/types.ts), so this
            // goes through the engine's narrow patch rather than reaching into its
            // state. No `touch`: re-filing a Chat conversation has never bumped its
            // recency, unlike moving a Kanban chat between projects.
            chatEngine.patchConversation(conversationId, { folderId });
        },
        [chatEngine],
    );

    const handleCreateFolder = useCallback(() => {
        const folder: Folder = { id: createId(), name: 'New folder', createdAt: Date.now() };
        setFolders((prev) => [...prev, folder]);
        setEditingFolderId(folder.id);
        setFolderNameDraft('New folder');
        return folder.id;
    }, []);

    // From a conversation's "New folder…" menu item: make a folder and drop the
    // chat straight into it, then start renaming it.
    const handleCreateFolderForConversation = useCallback(
        (conversationId: string) => {
            const folder: Folder = { id: createId(), name: 'New folder', createdAt: Date.now() };
            setFolders((prev) => [...prev, folder]);
            chatEngine.patchConversation(conversationId, { folderId: folder.id });
            setEditingFolderId(folder.id);
            setFolderNameDraft('New folder');
        },
        [chatEngine],
    );

    const handleRenameFolder = useCallback((folderId: string, name: string) => {
        const trimmed = name.trim();
        setFolders((prev) =>
            prev.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed || folder.name } : folder)),
        );
        setEditingFolderId(null);
        setFolderNameDraft('');
    }, []);

    // Deleting a folder keeps its chats — they fall back to the ungrouped list.
    const handleDeleteFolder = useCallback((folderId: string) => {
        // Unfile every chat in it FIRST, one patch each: the engine owns this
        // domain's state, and a chat left pointing at a folder that no longer
        // exists would vanish from the sidebar entirely (the ungrouped list filters
        // on `!folderIds.has(...)`, so it would only reappear by accident).
        for (const conversation of conversationsRef.current) {
            if (conversation.folderId === folderId) chatEngine.patchConversation(conversation.id, { folderId: null });
        }
        setFolders((prev) => prev.filter((folder) => folder.id !== folderId));
        setCollapsedFolders((prev) => {
            const next = new Set(prev);
            next.delete(folderId);
            return next;
        });
        setEditingFolderId((current) => (current === folderId ? null : current));
    }, [chatEngine]);

    const handleToggleFolder = useCallback((folderId: string) => {
        setCollapsedFolders((prev) => {
            const next = new Set(prev);
            if (next.has(folderId)) next.delete(folderId);
            else next.add(folderId);
            return next;
        });
    }, []);

    const handlePullModel = useCallback(
        async (rawName: string) => {
            const name = rawName.trim();
            if (!name || pullControllers.current[name]) return;
            // An OpenRouter cloud id isn't an Ollama model — never route it to the
            // daemon's pull. It fails "manifest: file does not exist" and would sit
            // stuck; OpenRouter models run via the proxy and are never pulled. Ollama
            // ":cloud" tags DO pull via the daemon (that's how you download them), so
            // guard on isCloudModel (OpenRouter only), NOT isCloudModelName (which
            // also matches ":cloud" and was blocking their download).
            if (isCloudModel(name)) return;

            const controller = new AbortController();
            pullControllers.current[name] = controller;
            setPulls((prev) => ({ ...prev, [name]: { status: 'starting', percent: null } }));

            try {
                for await (const progress of pullModel(name, controller.signal)) {
                    setPulls((prev) => ({ ...prev, [name]: progress }));
                    if (progress.error) {
                        // Pull reported an error — stop without cleaning up state.
                        // The catch block or success path must handle cleanup.
                        throw new Error(progress.error);
                    }
                }

                unhideCloudModel(name);
                broadcastSetting('hiddenCloudModels');
                await refreshModels();
                changeModel(name);
                setPulls((prev) => {
                    const next = { ...prev };
                    delete next[name];
                    return next;
                });
            } catch (err) {
                const error = err as Error;
                if (error.name === 'AbortError') {
                    setPulls((prev) => {
                        const next = { ...prev };
                        delete next[name];
                        return next;
                    });
                } else {
                    setPulls((prev) => ({ ...prev, [name]: { status: error.message, percent: null, error: error.message } }));
                }
            } finally {
                delete pullControllers.current[name];
            }
        },
        [refreshModels, changeModel],
    );

    const handleCancelPull = useCallback((name: string) => {
        // Abort a live pull, and also drop the entry outright so this doubles as
        // "dismiss" for an errored/stuck pull whose controller was already torn down
        // in handlePullModel's finally (there, abort() would be a no-op) — otherwise
        // a failed pull (e.g. a bad name → "manifest: file does not exist") lingers
        // forever with no way to clear it.
        pullControllers.current[name]?.abort();
        setPulls((prev) => {
            if (!(name in prev)) return prev;
            const next = { ...prev };
            delete next[name];
            return next;
        });
    }, []);

    const handleDeleteModel = useCallback(
        (name: string) => {
            const cloud = isCloudModelName(name);
            setConfirmDialog({
                title: 'Delete model',
                message: cloud
                    ? `Delete “${name}”? This removes it from Ollama and it will no longer appear in your model lists.`
                    : `Delete “${name}”? This removes the downloaded weights from disk and can't be undone.`,
                confirmLabel: 'Delete',
                danger: true,
                onConfirm: async () => {
                    setConfirmBusy(true);
                    try {
                        await deleteModelIncludingCloud(name);
                        if (cloud) {
                            hideCloudModel(name);
                            broadcastSetting('hiddenCloudModels');
                        }
                        const list = await refreshModels();
                        if (name === modelName) {
                            changeModel(list[0]?.name ?? DEFAULT_MODEL);
                        }
                        setConfirmDialog(null);
                    } catch (err) {
                        setConfirmDialog({
                            title: 'Could not delete model',
                            message: (err as Error).message,
                            confirmLabel: 'OK',
                            hideCancel: true,
                            onConfirm: () => setConfirmDialog(null),
                        });
                    } finally {
                        setConfirmBusy(false);
                    }
                },
            });
        },
        [modelName, refreshModels, changeModel],
    );

    // Refresh the cloud tier/usage snapshot from /api/me/status. No-op when cloud
    // isn't configured or there's no session. Sets cloudStatusLoading so the UI
    // can show a spinner. On a 401 (expired) the session is cleared and the user
    // is effectively signed out.
    const handleCloudSignOut = useCallback(async () => {
        await clearSession();
        setCloudSession(null);
        setCloudStatus(null);
        setCloudModels([]);
    }, []);

    const handleSaveSettings = useCallback(
        (next: AppSettings) => {
            setSettings(next);
            setOllamaHost(next.ollamaHost);
            setDefaultEffort(next.defaultEffort);
            setSettingsOpen(false);
            void checkOllama(next.ollamaHost);
            // Persist synchronously (the settings effect also writes it, but that
            // runs after commit) so the broadcast's receivers re-read the fresh
            // object. Cross-window settings sync — see lib/settingsSync.ts.
            try {
                localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
            } catch {
                // over quota in browser preview — effect will retry
            }
            broadcastSetting('settings');
        },
        [checkOllama],
    );

    const handleDownloadOllama = useCallback(() => {
        void openExternal('https://ollama.com/download');
    }, []);

    const handleRecheck = useCallback(async () => {
        setOllamaBusy(true);
        await checkOllama(settings.ollamaHost);
        setOllamaBusy(false);
    }, [checkOllama, settings.ollamaHost]);

    const handleStartOllama = useCallback(async () => {
        setOllamaBusy(true);
        try {
            const started = await startOllama();
            if (!started) {
                // Nothing to start — Ollama isn't installed. Skip the 12s poll
                // and go straight to the status check (→ "Install Ollama").
                await checkOllama(settings.ollamaHost);
                setOllamaBusy(false);
                return;
            }
            // Poll until it binds — discovering the real port even if the saved URL is wrong.
            for (let attempt = 0; attempt < 12; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                const working = await findReachableHost(settings.ollamaHost);
                if (working) {
                    setOllamaHost(working.host);
                    if (normalizeHost(settings.ollamaHost) !== working.host) {
                        setSettings((prev) => ({ ...prev, ollamaHost: working.host }));
                    }
                    try {
                        await loadModels();
                        setOllamaBusy(false);
                        return;
                    } catch {
                        // keep waiting
                    }
                }
            }
            await checkOllama(settings.ollamaHost);
        } catch {
            await checkOllama(settings.ollamaHost);
        }
        setOllamaBusy(false);
    }, [checkOllama, findReachableHost, loadModels, settings.ollamaHost]);

    const handleAddImages = useCallback(async (files: File[]) => {
        for (const file of files) {
            if (!isImageFile(file)) continue;
            try {
                const attachment = await fileToAttachment(file);
                setAttachments((prev) => [...prev, attachment]);
            } catch {
                // skip files we can't decode
            }
        }
    }, []);

    const handleRemoveAttachment = useCallback((id: string) => {
        setAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    }, []);

    // Attach a board's snapshot to the chat context (deduped); removing a chip
    // drops it. They persist across turns so follow-ups keep the board in context.
    const handleAttachBoard = useCallback((board: AttachedBoard) => {
        setAttachedBoards((prev) => (prev.some((entry) => entry.id === board.id) ? prev : [board]));
    }, []);

    const handleRemoveBoard = useCallback((id: string) => {
        setAttachedBoards((prev) => prev.filter((board) => board.id !== id));
    }, []);

    // Attach a file's contents to the chat context (deduped by name + content);
    // removing a chip drops it. Like boards, they persist across turns.
    const handleAttachFile = useCallback((file: AttachedFile) => {
        setAttachedFiles((prev) =>
            prev.some((entry) => entry.name === file.name && entry.content === file.content)
                ? prev
                : [...prev, file],
        );
    }, []);

    const handleRemoveFile = useCallback((id: string) => {
        setAttachedFiles((prev) => prev.filter((file) => file.id !== id));
    }, []);

    // Drop any pending images if the active model can't see them.
    useEffect(() => {
        if (!visionSupported && attachments.length > 0) setAttachments([]);
    }, [visionSupported, attachments.length]);

    // 🔴 THE INLINE TURN LOOP IS GONE (Card 6). ~790 lines lived here: a full
    // streaming agent loop with its own tool dispatch, retry ladder, compaction,
    // self-verification pass and mid-turn queue drain — a fork of the loop Code,
    // Create, Kanban, Models and Connect also ran. It is now `useChat`,
    // mounted as `chatEngine` near the top of this component. Sending, editing,
    // stopping and queueing below are that engine's, and the Chat section gains
    // every future engine fix automatically instead of needing this copy updated.

    const sendMessage = useCallback(async () => {
        const trimmedInput = input.trim();
        const sentAttachments = attachments;
        if ((!trimmedInput && sentAttachments.length === 0) || !activeConversation) return;

        // 🔴 The awaiting-a-question and mid-turn-QUEUE branches now live inside the
        // engine's `send` — including the anti-drop rule (a message submitted while
        // this chat is streaming is queued, rendered in the pane's strip, and drained
        // into ONE follow-up turn; the old bare `return` here silently swallowed it,
        // the 2026-08-31 "message sent mid-turn is silently lost" incident class).
        // What is left here is the COMPOSER's job — clearing the box and the draft —
        // plus the one pre-send guard the engine has no business knowing about.

        const conversationId = activeConversation.id;
        setInput('');
        clearPersistedDraft(`chat:${conversationId}`);
        setAttachments([]);
        // Product analytics: first user action of the day (once/day, silent).
        trackAppUsed('chat_message_sent');
        await chatEngine.send(
            trimmedInput,
            sentAttachments.length ? sentAttachments.map((attachment) => attachment.dataUrl) : undefined,
        );
    }, [activeConversation, attachments, chatEngine, input, setInput]);

    // Edit a previous user message: drop it and everything after, then resend the
    // edited text + images to branch the conversation there.
    const handleEditMessage = useCallback(
        async (
            messageId: string,
            newContent: string,
            images: string[],
            options?: { model: string; think?: ThinkLevel },
        ) => {
            const trimmed = newContent.trim();
            if (!trimmed && images.length === 0) return;
            // `think` here is an EFFORT LEVEL, and the engine's per-turn field for
            // that is `thinkLevel` — its `think` is a legacy boolean it ignores.
            // Passing it under the old name would silently re-run the edit at the
            // chat's stored effort instead of the one picked on the edit form.
            await chatEngine.editMessage(
                messageId,
                trimmed,
                options
                    ? {
                          ...(options.model ? { model: options.model } : {}),
                          ...(options.think ? { thinkLevel: options.think } : {}),
                      }
                    : undefined,
                images.length ? images : undefined,
            );
        },
        [chatEngine],
    );

    // Stop one conversation's turn (defaults to the chat on screen). The engine's
    // own `stop` already tolerates being wired directly as an onClick handler (its
    // argument may be an event, not an id) and defaults to the active chat.
    const stopStreaming = chatEngine.stop;

    // Remove a single queued message (the × on a queued chip), and jump a queued
    // message to the front (abort the live response, clear that conversation's
    // whole queue — closing the third-turn race — and send this one now). Both are
    // the engine's; this section used to carry its own copy of each.
    const cancelQueued = chatEngine.cancelQueued;
    const sendQueuedNow = chatEngine.sendQueuedNow;

    const connectionLabel =
        ollamaStatus === 'online' ? 'Connected' : ollamaStatus === 'checking' ? 'Connecting' : 'Not connected';

    // The shared Ollama/cloud wiring EVERY section's chat needs: the model list +
    // picker handlers, pull/delete, the connection label, the prompt/reasoning
    // defaults, and the cloud account state. Assembled once here so each engine can
    // be created at the app root, then combined with each section's own four fields
    // by useChatProps (lib/useChatProps.ts).
    //
    // 🔴 This object has no dependency array on purpose. It used to be copied six
    // times with a hand-written ~24-entry array each, and
    // `settings.orchestratorAlwaysDefaultModel` was read into all six and listed in
    // none of them — so flipping that setting rebuilt nothing and every engine kept
    // the launch-time value. useChatPropsBase memoizes on the object's CONTENTS
    // instead, so a field added below is tracked automatically. The one rule: every
    // value here must be render-stable (state / useMemo / useCallback / a
    // primitive) — an inline arrow would be a new identity every render.
    const chatPropsBase = useChatPropsBase({
        models,
        modelName,
        // The Code/Create engines own their per-conversation model and call this
        // only to update the app-wide default for future chats.
        onModelChange: changeModel,
        onRefreshModels: refreshModels,
        onPullModel: handlePullModel,
        onCancelPull: handleCancelPull,
        onDeleteModel: handleDeleteModel,
        onUnsaveModel: handleUnsaveModel,
        onSaveCloudModel: handleSaveCloudModel,
        pulls,
        ollamaState,
        systemPrompt: settings.systemPrompt,
        defaultEffort: settings.defaultEffort,
        orchestratorAlwaysDefaultModel: settings.orchestratorAlwaysDefaultModel,
        orchestratorAutoSelectModels: settings.orchestratorAutoSelectModels,
        orchestratorFixedSubagentModel: settings.orchestratorFixedSubagentModel === true,
        subagentFixedModel: settings.subagentFixedModel ?? null,
        subagentModelLow: settings.subagentModelLow ?? null,
        subagentModelMedium: settings.subagentModelMedium ?? null,
        subagentModelHigh: settings.subagentModelHigh ?? null,
        subagentEffortLow: settings.subagentEffortLow ?? null,
        subagentEffortMedium: settings.subagentEffortMedium ?? null,
        subagentEffortHigh: settings.subagentEffortHigh ?? null,
        launchAlwaysDefaultModel: settings.launchAlwaysDefaultModel,
        launchAutoSelectModels: settings.launchAutoSelectModels,
        launchModelLow: settings.launchModelLow ?? null,
        launchModelMedium: settings.launchModelMedium ?? null,
        launchModelHigh: settings.launchModelHigh ?? null,
        // Card 11: the tier efforts, so the Launch engine can pass them per
        // agent (--effort) — the model→effort map stays the server's fallback.
        launchEffortLow: settings.launchEffortLow ?? null,
        launchEffortMedium: settings.launchEffortMedium ?? null,
        launchEffortHigh: settings.launchEffortHigh ?? null,
        launchDefaultCli: settings.launchDefaultCli,
        launchAutoApproveAll: settings.launchAutoApproveAll === true,
        // Which modes the composer's selector and `/` palette offer (Settings → Agents), and the
        // user's own PR Review rules. Both read from the settings object — array identity is
        // stable until the settings change, which is what useChatPropsBase compares.
        hiddenCodeModes: settings.hiddenCodeModes,
        prReviewExtraRules: settings.prReviewExtraRules,
        // Settings → PR Review's default lineup (stable identity until the settings change).
        prReviewDefaultReviewers: settings.prReviewDefaultReviewers,
        onOpenSettings: openSettings,
        connectionLabel,
        webSearchAvailable: !!ollamaUser,
        cloudModels: savedCloudModelList,
        cloudCapabilityModels,
        cloudGate,
        cloudSignedIn,
        onCloudSignIn: openCloudLogin,
        onUpgrade: handleCloudUpgrade,
        cloudStatus,
    });
    // Each section gets its OWN bundle — independent of the others — so toggling
    // web search in one never mutates another. Only the differing fields appear
    // below; everything else comes from chatPropsBase.
    const kanbanChatProps: KanbanChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.kanban,
        onToggleWebSearch: webSearch.toggle.kanban,
        cloudFullCatalog: cloudBrowseCatalog,
        onOpenModelsApp: openModelsApp,
    });
    const codeChatProps: CodeChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.code,
        onToggleWebSearch: webSearch.toggle.code,
        cloudFullCatalog: cloudBrowseCatalog,
        onOpenModelsApp: openModelsApp,
    });
    // 🔴 Card 6: Kanban runs on the SHARED engine behind a thin boundary adapter
    // (kanban/useKanbanEngine.ts). Rollback is this ONE line back to
    // `useKanbanChat({ chat: kanbanChatProps, kanban, section })`, which is why
    // that engine is deliberately still in the repo.
    const kanbanEngine = useKanbanEngine({ chat: kanbanChatProps, kanban, section });


    // The Create (Apps > Create) tab now reuses the CODE agent engine — the same
    // engine the Code section uses — so it inherits everything that makes Code
    // work: the SQLite-backed conversation store with per-turn fileChanges
    // (message rewind), run_command + the real terminal + git, the "Working…"
    // status gauge, the honesty invariants, and publish_app. Create gets its OWN
    // useCodeSession + useChat instance scoped to a separate persistence
    // domain (create_chats) and its own localStorage keys, so Create
    // conversations stay separate from Code conversations. A live preview pane
    // (CreatePreview) replaces Code's file-tree drawer — the only real UI
    // difference. The composer bundle is shared, with its own web-search toggle.
    const createSession = useCodeSession({
        recentKey: 'chatoss.create.recentProjects.v1',
        openProjectKey: 'chatoss.create.openProject.v1',
        fullScreenKey: 'chatoss.create.isFullScreen.v1',
    });
    const createChatProps: KanbanChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.create,
        onToggleWebSearch: webSearch.toggle.create,
        cloudFullCatalog: cloudBrowseCatalog,
        onOpenModelsApp: openModelsApp,
    });
    const createStorage = useMemo(
        () => makeCodeStorage(DOMAIN_CREATE_CHATS, 'chatoss.create.chats.v1'),
        [],
    );
    const createEngine = useChat({
        chat: createChatProps,
        code: createSession,
        kanban,
        section: 'apps',
        storage: createStorage,
        viewingSection: 'apps',
        isCreate: true,
        // Mirror the Code engine: new Create chats start in the user's configured
        // "Default Code mode" (Settings → Default Code mode) instead of always
        // defaulting to Agent. createConversation leaves `mode` unset, so the
        // engine's defaultModeRef is the fallback at send time (see useChat).
        defaultMode: settings.defaultCodeMode,
    });
    // ── The Remix bundle (the third tab in the Code section + the per-app
    // remix drawer) ────────────────────────────────────────────────────────────
    // Same reuse pattern as Create: its own useCodeSession (its own open
    // project / recent list / terminal plumbing), its own persistence domain
    // (remix_chats), and its own composer bundle — with isRemix: true so the
    // engine swaps in the remix agent instruction and gets search_docs +
    // preview_check. The remix WORKSPACE state (which app, git actions) lives in
    // useRemixWorkspace below, shared by both remix surfaces.
    const remixSession = useCodeSession({
        recentKey: 'chatoss.remix.recentProjects.v1',
        openProjectKey: 'chatoss.remix.openProject.v1',
        fullScreenKey: 'chatoss.remix.isFullScreen.v1',
    });
    const remixChatProps: CodeChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.code,
        onToggleWebSearch: webSearch.toggle.code,
        cloudFullCatalog: cloudBrowseCatalog,
        onOpenModelsApp: openModelsApp,
    });
    const remixStorage = useMemo(
        () => makeCodeStorage(DOMAIN_REMIX_CHATS, 'chatoss.remix.chats.v1'),
        [],
    );
    const remixEngine = useChat({
        chat: remixChatProps,
        code: remixSession,
        kanban,
        section: 'code',
        storage: remixStorage,
        // Remix chats are viewed in the Code section (the drawer overlays it), so
        // the unread-dot check treats 'code' as the viewing section.
        viewingSection: 'code',
        isRemix: true,
        // Remix offers no Orchestrate/Launch (the remix engine has neither
        // runtime) — a delegating default Code mode starts remix chats in Agent.
        defaultMode: coerceRemixMode(settings.defaultCodeMode),
    });
    // The ONE remix workspace controller behind both surfaces (the Code tab's
    // panel and the per-app drawer). Owned here (app root) like the engines, so
    // a running remix turn and the active workspace survive section switches.
    const remixWorkspace = useRemixWorkspace({ engine: remixEngine, session: remixSession });
    // The per-app remix drawer: WHICH app it is open for (null = closed). It is
    // shown only while that app is the foreground overlay — switching to another
    // app or to a section hides it, and closing the app closes it. (The old
    // drawer was a bare boolean that only its own × reset, so it floated over
    // Kanban and sat on top of the Code tab's Remix panel.)
    const [remixDrawerAppId, setRemixDrawerAppId] = useState<string | null>(null);
    // "Live preview": the app area left of the drawer shows the remix WORKSPACE
    // rendered live instead of the installed app. Remembered across sessions.
    const [remixLivePreview, setRemixLivePreview] = useState<boolean>(() => {
        try {
            return localStorage.getItem('chatoss.remix.livePreview.v1') !== '0';
        } catch {
            return true;
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem('chatoss.remix.livePreview.v1', remixLivePreview ? '1' : '0');
        } catch {
            // non-essential UI state — ignore.
        }
    }, [remixLivePreview]);
    const toggleRemixLivePreview = useCallback(() => setRemixLivePreview((value) => !value), []);
    // Remix button in an app's titlebar: open the drawer AT ONCE (it shows the
    // setup progress — a clone can take a while — and any failure in place),
    // then select/create the workspace. A click while the drawer is open for
    // that app closes it. select() joins an in-flight setup, so a double-click
    // can't clone twice.
    const handleOpenRemix = useCallback(
        (appId: string) => {
            if (remixDrawerAppId === appId) {
                setRemixDrawerAppId(null);
                return;
            }
            setRemixDrawerAppId(appId);
            void remixWorkspace.select(appId);
        },
        [remixDrawerAppId, remixWorkspace],
    );
    // The titlebar Update for an app whose dock runs its remix: merge upstream
    // (the offered release tag, else the branch) and reinstall — inside the
    // drawer, so progress, the result, and any conflicts (handed to the agent)
    // are visible instead of a notice that vanished with the app's reload.
    const handleRemixUpdate = useCallback(
        (appId: string, tag: string | null) => {
            setRemixDrawerAppId(appId);
            void remixWorkspace.updateFromUpstream(appId, tag);
        },
        [remixWorkspace],
    );
    // Apps app → ⋯ → Remix…: open the Code section on its Remix tab with that
    // app's workspace (created when missing).
    const handleRemixFromApps = useCallback(
        (appId: string) => {
            try {
                localStorage.setItem(CODE_VIEW_REQUEST_KEY, 'remix');
            } catch {
                // non-essential — the Remix tab is one click away regardless.
            }
            setExternalAppId(null);
            setSection('code');
            void remixWorkspace.select(appId);
        },
        [remixWorkspace],
    );
    // Closing the app (its dock pill's ×, or an uninstall) closes its drawer.
    useEffect(() => {
        if (remixDrawerAppId && !openApps.includes(remixDrawerAppId)) setRemixDrawerAppId(null);
    }, [remixDrawerAppId, openApps]);
    // The drawer's composer "Open folder…" — same native picker the Code section
    // uses, but rooted at the remix session so the remix engine follows.
    const handleRemixOpenFolder = useCallback(async () => {
        if (!hasDesktopBridge()) {
            const picked = window.prompt('Project folder path');
            if (picked && picked.trim()) {
                remixSession.openProject(picked.trim());
                remixEngine.newChat(picked.trim());
            }
            return;
        }
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const picked = await open({ directory: true, multiple: false, title: 'Open project folder' });
            if (typeof picked === 'string') {
                remixSession.openProject(picked);
                remixEngine.newChat(picked);
            }
        } catch (err) {
            console.error('Folder picker unavailable', err);
        }
    }, [remixSession, remixEngine]);
    // The Models section's "Model scout" chat: its own composer bundle (so its
    // web-search toggle is independent, like Kanban's vs Code's) + the executor
    // inputs it needs to read/CRUD the picker. Mounted here at the app root —
    // like the Kanban/Code engines — so a running turn survives section switches.
    // No onOpenModelsApp — this IS the Models app; the picker's "Browse & save"
    // jump would be a no-op link back to the section the user is already in.
    const modelsChatProps: KanbanChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.models,
        onToggleWebSearch: webSearch.toggle.models,
        cloudFullCatalog: cloudBrowseCatalog,
    });
    const modelsAgentData = useMemo(
        () => ({
            savedModels,
            canRunCloud: cloudSignedIn && cloudGate !== 'none',
            onSaveModel: handleSaveModel,
            onUnsaveModel: handleUnsaveModel,
            onSelectModel: handleSelectModel,
            onCloudSelect: handleCloudModelSelect,
        }),
        [savedModels, cloudSignedIn, cloudGate, handleSaveModel, handleUnsaveModel, handleSelectModel, handleCloudModelSelect],
    );
    // 🔴 Card 6: Models runs on the SHARED engine behind a thin boundary adapter
    // (models/useModelsEngine.ts). Rollback is this ONE line back to
    // `useModelsChat({ chat: modelsChatProps, data: modelsAgentData, section })`,
    // which is why that engine is deliberately still in the repo.
    const modelsEngine = useModelsEngine({ chat: modelsChatProps, data: modelsAgentData, kanban, section });
    // The MCP runtime (the Connect app's OS-level service): load saved server
    // connections once at startup and connect the enabled ones — their tools
    // flow into the Global Tools Store and become available to EVERY app's
    // agent (see lib/mcpRuntime.ts → lib/globalToolsStore.ts).
    useEffect(() => {
        void initMcpRuntime();
        // Initialize the OS global stores (data + tools) from SQLite.
        void import('./lib/globalDataStore').then(({ initGlobalDataStore }) => initGlobalDataStore());
        void import('./lib/globalToolsStore').then(({ initGlobalToolsStore }) => initGlobalToolsStore());
        // Load installed .aip apps (dock pills + the Apps manager read these).
        void initExternalApps();
    }, []);
    // Keep the .aip Chat API's default + picker snapshot in sync with the shell.
    // Only opaque model ids and display metadata cross into an app — never keys,
    // tokens, email/account details, or unsaved cloud catalog entries.
    useEffect(() => {
        void import('./lib/chatApi').then(({ setDefaultChatModel, setAppChatModels }) => {
            setDefaultChatModel(modelName);
            const local = models.map((model) => {
                // Ollama `:cloud` tags run on the user's own Ollama account and are
                // free in ChatOSS, so they're always available to an app.
                const isCloud = !!model.isCloud || /[:-]cloud$/i.test(model.name);
                const available = true;
                // Surface the reasoning/effort levels this model accepts, so an
                // app picker can show an effort selector only for thinking models
                // and offer exactly the levels the model supports. Local models
                // carry the authoritative set from /api/show (thinkLevels); when
                // that's absent but the model advertises the 'thinking' capability,
                // fall back to the full ladder. Mirrors the Code app's own
                // ModelSelector (activeModelInfo?.thinkLevels ?? ['low','medium','high','max']).
                const localEffort =
                    model.thinkLevels ??
                    (model.capabilities?.includes('thinking') ? (['low', 'medium', 'high', 'max'] as ThinkLevel[]) : undefined);
                return {
                    id: model.name,
                    name: model.basename?.trim() || model.name,
                    source: isCloud ? ('cloud' as const) : ('local' as const),
                    capabilities: [...(model.capabilities ?? [])],
                    contextLength: model.contextLength ?? null,
                    available,
                    ...(localEffort ? { effort: localEffort } : {}),
                };
            });
            const localIds = new Set(local.map((model) => model.id));
            const cloud = savedCloudModelList
                .filter((model) => !localIds.has(model.id))
                .map((model) => {
                    const available = cloudSignedIn && cloudGate !== 'none';
                    // Cloud (OpenRouter) models: surface effort support when the
                    // catalog tags the model with the 'thinking' capability. We
                    // don't know the exact levels each provider accepts, so expose
                    // `true` (effort is supported) rather than a fabricated ladder.
                    const cloudEffort = model.capabilities?.includes('thinking') ? true : undefined;
                    return {
                        id: model.id,
                        name: model.name || model.id,
                        source: 'cloud' as const,
                        capabilities: [...(model.capabilities ?? [])],
                        contextLength: model.contextLength ?? null,
                        available,
                        ...(available ? {} : { unavailableReason: 'Cloud models need a paid ChatOSS plan.' }),
                        ...(cloudEffort ? { effort: cloudEffort } : {}),
                    };
                });
            const custom = appCustomModels.map((model) => ({
                id: model.id,
                name: model.model,
                source: 'custom' as const,
                // BYOK providers expose an OpenAI-compatible chat-completions
                // endpoint (Kimi/Moonshot, OpenAI, …), so — like cloud (OpenRouter)
                // models — they support function calling and (for flagship models)
                // reasoning. The chat engines gate tool/thinking advertising on
                // `modelInfo.capabilities.includes('tools'|'thinking') || isCloud`;
                // cloud models bypass that gate via `isCloud`, but a custom
                // (userkey::) id is NOT a cloud id, so `isCloud` is false for it.
                // With empty capabilities every engine computed toolsEnabled=false
                // → NO tools were ever advertised to a BYOK model → it could only
                // narrate ("I'll list the files…") and stop, and the tool-call
                // protocol fixes in customChat.ts/cloudStreamReducer.ts were dead
                // code for the BYOK path. Advertising these capabilities here makes
                // every engine's existing gate treat BYOK models the same as cloud.
                capabilities: ['tools', 'thinking'],
                contextLength: null,
                available: true,
                // BYOK endpoints expose no capability API, so — mirroring the
                // capability assumption above — offer effort control and let the
                // runtime tolerate a model that doesn't actually support it.
                effort: true,
            }));
            setAppChatModels([...local, ...cloud, ...custom]);
        });
    }, [modelName, models, savedCloudModelList, appCustomModels, cloudSignedIn, cloudGate]);
    // The Connect app's chat: its own composer bundle (independent web-search
    // toggle) + the connections context. Mounted at the app root like the other
    // engines so a running turn survives section switches.
    // Connect omits onOpenModelsApp (no browse-and-save jump from here) but gets
    // the public catalog like every other picker, so its model selector shows
    // the same greyed-out "Cloud models" group (and tier-aware upgrade
    // messages) for a user who can't run cloud models yet.
    const connectChatProps: KanbanChatProps = useChatProps(chatPropsBase, {
        webSearchEnabled: webSearchBySection.connect,
        onToggleWebSearch: webSearch.toggle.connect,
        cloudFullCatalog: cloudBrowseCatalog,
    });
    // 🔴 Card 6: Connect runs on the SHARED engine (useChat) behind a thin
    // boundary adapter — see connect/useConnectEngine.ts. Rolling back is
    // swapping this ONE line for `useConnectChat({ chat: connectChatProps,
    // section })`; that engine is deliberately still present, exactly as
    // engine.js was kept through Phase 2, because a rollback path only works
    // while the thing you roll back to exists.
    const connectEngine = useConnectEngine({ chat: connectChatProps, kanban, section });
    const addAllowedCommand = useCallback((pattern: string) => {
        const trimmed = pattern.trim();
        if (!trimmed) return;
        setSettings((prev) => {
            if (prev.allowedCommands.some((entry) => entry.trim().toLowerCase() === trimmed.toLowerCase())) {
                return prev;
            }
            return { ...prev, allowedCommands: [...prev.allowedCommands, trimmed] };
        });
        // The command allowlist is part of the shared Settings object; let other
        // windows re-read it. The settings effect persists before this event
        // round-trips (a no-op duplicate just reloads the same value on peers).
        broadcastSetting('settings');
    }, []);
    // 🚀 The Launch-mode terminal-agent runtime. At the app root for the SAME
    // reason as `code` and the engines: a section switch unmounts <CodeSection>,
    // and a coding CLI must not die because the user glanced at another app. Only
    // the CODE engine gets it — Create has no Launch mode, so its engine never
    // advertises the terminal tools.
    const launchTerminals = useLaunchTerminals({
        alwaysTrustWorkspace: settings.launchAlwaysTrustWorkspace !== false,
        autoApproveAll: settings.launchAutoApproveAll === true,
        // Fail-fast pin validation: a wrapped spawn's model pin must be one the
        // launch server can actually serve, or the spawn refuses up front
        // instead of booting a CLI that 404s locally in a loop.
        catalogModelIds: launchCatalog.map((row) => row.id),
    });
    // The Code agent engine, also mounted at the app root so a coding turn keeps
    // running in the background across a section switch (like the Kanban engine).
    const codeEngine = useChat({
        chat: codeChatProps,
        code,
        kanban,
        section,
        allowedCommands: settings.allowedCommands,
        onAddAllowedCommand: addAllowedCommand,
        defaultMode: settings.defaultCodeMode,
        launch: launchTerminals,
    });

    // .aip-app-proposed task chips (window.chatoss.proposeTask.propose): the
    // Start handler spins the task off into a fresh Code chat via the engine's
    // own proposeTask (navigate: true — the user clicked Start, so jump there).
    useEffect(() => {
        registerTaskStartHandler((chip) => {
            codeEngine.proposeTask(
                chip.title,
                chip.description,
                chip.projectRoot ?? null,
                chip.boardId ?? null,
                chip.worktree,
                true,
            );
        });
    }, [codeEngine]);

    // Live refs to each section's FOCUSED item, so the quit-flush capture can read
    // them synchronously (the app-will-quit handler isn't reactive). Restoring a
    // window to the right SECTION isn't enough — it must land on the exact
    // conversation/project it was focused on, not the most-recent one another
    // window touched. Chat already has activeIdRef; Code + Kanban need their own.
    const codeProjectRef = useRef(code.projectRoot);
    useEffect(() => {
        codeProjectRef.current = code.projectRoot;
    }, [code.projectRoot]);
    const kanbanActiveIdRef = useRef(kanbanEngine.activeConversationId);
    useEffect(() => {
        kanbanActiveIdRef.current = kanbanEngine.activeConversationId;
    }, [kanbanEngine.activeConversationId]);
    // The Code section's active CONVERSATION (distinct from its open project) —
    // restoring a Code window means returning to the conversation the user was in,
    // even if they started a newer one in another window afterwards.
    const codeActiveIdRef = useRef(codeEngine.activeConversationId);
    useEffect(() => {
        codeActiveIdRef.current = codeEngine.activeConversationId;
    }, [codeEngine.activeConversationId]);

    // ── 🔴 com.chatoss.engine, SERVED BY THIS ENGINE ────────────────────────
    //
    // The Agent Engine service that .aip apps call used to be a sandboxed
    // offscreen iframe running lib/engineService/engine.js — a plain-JS
    // REIMPLEMENTATION of this engine, 59 tools against its 79, with no Launch
    // mode, no PTY and no sub-agent management. Registering the host handlers
    // here points that same public API at the REAL engine, so .aip callers keep
    // their exact contract and transparently gain everything (see
    // lib/hostApiHandlers.ts and lib/engineHostApi.ts).
    //
    // 🔴 EVERY ENGINE READ GOES THROUGH A REF, never through the closure.
    // This registration must survive for the life of the app, so its effect has
    // to be mount-only — and a mount-only closure freezes its captured props at
    // their INITIAL values (AGENTS.md defect class #1, the one that produced
    // this engine's recurring bug class). `codeEngine.runStatusById` captured
    // here would be the empty object from first render forever, so every
    // runTurn would conclude the run had already finished and return instantly.
    const engineHostRef = useRef(codeEngine);
    engineHostRef.current = codeEngine;
    const codeSessionRef = useRef(code);
    codeSessionRef.current = code;
    // The shared chat wiring (system prompt, the user's PR Review rules) read live by the mount-only
    // engine-host port below: reading `chatPropsBase` straight from that closure froze it at its
    // first-render value, so an edited system prompt or PR Review rule never reached an installed
    // app's `buildSystemPrompt` until the next launch.
    const chatPropsBaseRef = useRef(chatPropsBase);
    chatPropsBaseRef.current = chatPropsBase;

    useEffect(() => {
        const port: EngineHostPort = {
            startRun: (opts) =>
                engineHostRef.current.startAutomationRun({
                    projectRoot: opts.projectRoot,
                    instructions: opts.instructions,
                    title: opts.title,
                    ...(opts.model ? { model: opts.model } : {}),
                    ...(opts.mode ? { mode: opts.mode as CodeMode } : {}),
                }),
            continueRun: (id, content, opts) => {
                void engineHostRef.current.continueDetachedRun(id, content, {
                    ...(opts?.model ? { model: opts.model } : {}),
                    ...(opts?.mode ? { mode: opts.mode as CodeMode } : {}),
                });
            },
            runStatus: (id) => engineHostRef.current.runStatusById[id],
            stop: (id) => engineHostRef.current.stop(id),
            // `fromApp`: an installed .aip may answer a question, but never PR Review's approval card.
            answer: (id, value) => engineHostRef.current.answerConversation(id, value, { fromApp: true }),
            messages: async (id) => {
                const loaded = await engineHostRef.current.ensureConversationLoaded(id);
                return loaded.map((m) => ({ role: m.role, content: m.content }));
            },
            buildSystemPrompt: (args) => {
                const mode = (typeof args.mode === 'string' ? args.mode : 'agent') as CodeMode;
                const root = typeof args.projectRoot === 'string' ? args.projectRoot : null;
                const projectContext = serializeProject(root, null, [], {
                    gitBranch: typeof args.gitBranch === 'string' ? args.gitBranch : null,
                    readOnly: isReadOnlyMode(mode),
                    reviewOnly: isPrReviewMode(mode),
                    rightSidebarOpen: Boolean(args.rightSidebarOpen),
                });
                return buildCodeSystemContent(chatPropsBaseRef.current.systemPrompt, projectContext, true, '', {
                    mode,
                    subagent: Boolean(args.headless),
                    prReviewRules: chatPropsBaseRef.current.prReviewExtraRules,
                });
            },
            // The engine's own threshold, so a caller decides to compact at the
            // same point the engine would.
            shouldCompact: (args) => {
                const messages = Array.isArray(args.messages) ? args.messages : [];
                const used = messages.reduce(
                    (total: number, m: unknown) =>
                        total + String((m as { content?: unknown })?.content ?? '').length / 4,
                    0,
                );
                const limit = engineHostRef.current.tokenUsage.limit || 1;
                return used / limit >= COMPACT_SOFT_FRACTION;
            },
            // 🔴 Not implemented as a separate summarizer. The engine compacts
            // its OWN conversations automatically (isCompacting), so an .aip
            // caller on a real hidden conversation already gets compaction —
            // there is nothing for it to drive by hand, and a second summarizer
            // here would be exactly the duplicate code path this migration
            // deletes. Returning null is the contract's documented
            // "nothing to compact" answer.
            compact: async () => null,
        };

        const api = createEngineHostApi({
            port,
            publish: (event) => {
                // The service's progress channel. Best-effort: a failed publish
                // must never break a run.
                try {
                    globalDataPublish('engine.progress', event, ENGINE_SERVICE_ID);
                } catch {
                    // ignore — a caller that missed an event still gets the result
                }
            },
        });

        return registerHostApis(ENGINE_SERVICE_ID, {
            runTurn: (args, ctx) => api.runTurn(args, ctx),
            status: (args, ctx) => api.status(args, ctx),
            cancel: (args, ctx) => api.cancel(args, ctx),
            answer: (args, ctx) => api.answer(args, ctx),
            buildSystemPrompt: (args) => api.buildSystemPrompt(args),
            shouldCompact: (args) => api.shouldCompact(args),
            compact: (args) => api.compact(args),
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // The Code|Create|Remix VIEW, tracked PER-WINDOW (not the single shared
    // localStorage key) so two Code-section windows — one in Code, one in Create
    // — each remember their own view on quit/reopen. CodeSection owns the live
    // state; it reports every change here via onCodeViewChange so this stays
    // current for the proactive setWindowContext push (below), exactly like
    // codeProjectRef/codeActiveIdRef. `initialCodeView` is the value restored
    // from this window's saved record (set before CodeSection mounts so its
    // useState initializer reads the per-window value, not the shared key).
    const codeViewRef = useRef<CodeView | null>(null);
    const [initialCodeView, setInitialCodeView] = useState<CodeView | null>(null);
    // Flipped true once this window's restore has resolved (record applied, or none
    // to apply). Gates CodeSection's persistence of the Code|Create|Remix view so a
    // pre-restore guess (read from the SHARED localStorage key, i.e. the last
    // window's view) can never be written back as this window's own value — the
    // "both windows reopen in Create" bug. See CodeSection's codeViewRestoreSettled.
    const [codeViewRestoreSettled, setCodeViewRestoreSettled] = useState(false);
    // Live mirror of CodeSection's view, so the setWindowContext push effect
    // re-fires (and re-pushes to Rust) whenever the view toggles — a ref alone
    // wouldn't trigger the effect.
    const [codeView, setCodeView] = useState<CodeView | null>(null);
    const handleCodeViewChange = useCallback((view: CodeView) => {
        codeViewRef.current = view;
        setCodeView(view);
    }, []);

    // The focused item for a given section, read synchronously at capture time:
    // Chat → active conversation id, Code → active CODE conversation id,
    // Kanban → active chat id. Null for sections with no focusable item
    // (Models/Connect/Apps/Docs). Passed into captureWindowState's focusId.
    const focusedItemForSection = useCallback(
        (sec: AppSection): string | null => {
            if (sec === 'chat') return activeIdRef.current;
            if (sec === 'code') return codeActiveIdRef.current;
            if (sec === 'kanban') return kanbanActiveIdRef.current;
            return null;
        },
        [],
    );

    // Apply a restored focused item to the right engine during window-state
    // restore: Chat → set the active conversation; Code → reopen the project AND
    // select the saved conversation; Kanban → set the active chat. Only touches
    // the engine the restored section uses. The section engines apply ids
    // defensively (an unknown/deleted id falls back to their own most-recent
    // item), so a stale focusId can't crash anything.
    const applyFocusedItem = useCallback(
        (sec: AppSection, focusId: string | null, projectRoot: string | null): void => {
            if (sec === 'chat') {
                if (focusId) setActiveConversationId(focusId);
            } else if (sec === 'code') {
                // Open the project FIRST so the conversation lands in the right
                // workspace, then select the exact conversation the window was on.
                if (projectRoot) code.openProject(projectRoot);
                if (focusId) codeEngine.setActiveConversationId(focusId);
            } else if (sec === 'kanban') {
                if (focusId) kanbanEngine.setActiveConversationId(focusId);
            }
        },
        [code, codeEngine, kanbanEngine],
    );

    // Proactively push this window's section + focused item to Rust on every
    // change. Rust keeps it in a process-wide buffer keyed by label; when a quit
    // lands, Rust reads each window's geometry directly and merges it with this
    // pushed context. This replaces the quit-time capture that raced the 1.5s
    // deadline (3 windows × 6 async IPCs couldn't finish in time → only 1 record
    // survived). Fire-and-forget; best-effort. The foreground external .aip app
    // is pushed too, so a window restores the app it had in front.
    useEffect(() => {
        // 🔴 Not before this window's restore has resolved. Rust may still hold the
        // state a RELOAD has to come back to (readLiveWindowContext, read by the
        // restore effect above), and a boot-time push of defaults — the stale shared
        // section key, no focused chat — would overwrite it before it is read.
        if (!codeViewRestoreSettled) return;
        const pushContext = () =>
            void setWindowContext(
                section,
                focusedItemForSection(section),
                codeProjectRef.current,
                externalAppId,
                // Legacy boolean + the string view: the string carries 'remix'
                // (which the boolean cannot), the boolean keeps pre-Remix builds
                // and older snapshots readable.
                codeViewRef.current === 'create',
                codeViewRef.current,
            );
        pushContext();
        // Re-push after refs settle: on first mount the ref-populating effects
        // haven't run yet when this fires, so the focus is null. A 500ms re-push
        // catches the loaded state (conversations/projects fetched, refs current).
        const timer = setTimeout(pushContext, 500);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
        section,
        activeConversationId,
        code.projectRoot,
        codeEngine.activeConversationId,
        kanbanEngine.activeConversationId,
        externalAppId,
        codeView,
        codeViewRestoreSettled,
    ]);

    // The background-task scheduler (the `background` capability): fires installed
    // apps' declared backgroundTasks headless while ChatOSS is open, even when their
    // window is closed (Phase 3, scope 3a). Mounted ONCE here for its scheduling
    // side-effect; the returned store drives the Apps app's Activity view + Run-now.
    // 🔴 Never call useBackgroundTasks() again elsewhere — a second instance would
    // mount a second scheduler and double-fire every task.
    const backgroundStore = useBackgroundTasks();

    // ── Cross-window run-status sync (Feature 1) ─────────────────────────────
    // Broadcast THIS window's live agent runs (per section) so other windows can
    // mirror the sidebar/history dots + the Code "Working…" footer; and read the
    // remote overlay for our OWN display surfaces (the Chat sidebar derivation
    // below, and each engine's sidebar/pane via useRemoteRunStatus). Display-only
    // for Stop (remote runs never expose an abort control), BUT an ask_question
    // pause IS answerable from any window — `answerActiveQuestion` below emits a
    // `question-answered` event for remote runs, and a listener resolves the
    // local Promise here. The green "unread" dot is left to the persisted
    // content-sync. All no-ops in the single-window preview.
    // (`remoteRun` itself is read further up, next to `remoteRunRef` — the
    // sidebar's position gate needs it before this point in the component.)
    useEffect(() => {
        installRunStatusUnloadClear();
    }, []);
    // 🔴 The remote-overlay ref mirror and the incoming-answer listener for the
    // Chat engine are the ENGINE'S now — it holds its own runsRef, so only it can
    // resolve a paused turn's promise, and registering a second listener here would
    // hand `question-answered` events to a map that no longer exists.
    // Only Code/Create render a "Working…" footer, so only they broadcast the live
    // tool/token counts (off the in-flight turn's message.turnLive) for footer parity.
    const codeMetrics = useCallback(
        (id: string): RunMetrics | undefined => {
            const convo = codeEngine.conversations.find((c) => c.id === id);
            const live = convo?.messages?.find((m) => m.turnLive)?.turnLive;
            return live ? { toolCount: live.tools, tokenEstimate: live.tokens } : undefined;
        },
        [codeEngine.conversations],
    );
    const createMetrics = useCallback(
        (id: string): RunMetrics | undefined => {
            const convo = createEngine.conversations.find((c) => c.id === id);
            const live = convo?.messages?.find((m) => m.turnLive)?.turnLive;
            return live ? { toolCount: live.tools, tokenEstimate: live.tokens } : undefined;
        },
        [createEngine.conversations],
    );
    const remixMetrics = useCallback(
        (id: string): RunMetrics | undefined => {
            const convo = remixEngine.conversations.find((c) => c.id === id);
            const live = convo?.messages?.find((m) => m.turnLive)?.turnLive;
            return live ? { toolCount: live.tools, tokenEstimate: live.tokens } : undefined;
        },
        [remixEngine.conversations],
    );
    useRunStatusBroadcast('chat', runStatusById);
    useRunStatusBroadcast('kanban', kanbanEngine.runStatusById);
    useRunStatusBroadcast('code', codeEngine.runStatusById, codeMetrics);
    useRunStatusBroadcast('apps', createEngine.runStatusById, createMetrics);
    // Remix chats live inside the Code section (its Remix tab + the per-app
    // drawer), but broadcast on their OWN wire section — see RunSection's note.
    useRunStatusBroadcast('remix', remixEngine.runStatusById, remixMetrics);
    useRunStatusBroadcast('models', modelsEngine.runStatusById);
    useRunStatusBroadcast('connect', connectEngine.runStatusById);

    // Tell Rust which chats this window has running or parked, so that if the web view
    // is killed and reloaded (macOS memory pressure / a crash — src-tauri/src/
    // webview_restart.rs) the notice can say exactly what was interrupted. Keyed on the
    // run maps only; titles are read through a ref so a streaming token (which re-renders
    // `conversations` constantly) never re-runs this. Only sent when the set changes.
    const runTitleRef = useRef<(section: string, id: string) => string | undefined>(() => undefined);
    runTitleRef.current = (section, id) => {
        const list =
            section === 'chat'
                ? conversations
                : section === 'kanban'
                  ? kanbanEngine.conversations
                  : section === 'code'
                    ? codeEngine.conversations
                    : section === 'apps'
                      ? createEngine.conversations
                      : section === 'remix'
                        ? remixEngine.conversations
                        : section === 'models'
                          ? modelsEngine.conversations
                          : connectEngine.conversations;
        const convo = (list as Array<{ id: string; title?: string; orchestratorTask?: string | null }>).find((c) => c.id === id);
        // A sub-agent's own title is the generic seeded one; the task the orchestrator
        // gave it is what the user recognises.
        return convo?.orchestratorTask || convo?.title;
    };
    const lastRunsReportRef = useRef('');
    useEffect(() => {
        const runs = collectWindowRuns(
            (
                [
                    ['chat', runStatusById],
                    ['kanban', kanbanEngine.runStatusById],
                    ['code', codeEngine.runStatusById],
                    ['apps', createEngine.runStatusById],
                    ['remix', remixEngine.runStatusById],
                    ['models', modelsEngine.runStatusById],
                    ['connect', connectEngine.runStatusById],
                ] as const
            ).map(([section, status]) => ({ section, status, titleOf: (id: string) => runTitleRef.current(section, id) })),
        );
        const key = JSON.stringify(runs);
        if (key === lastRunsReportRef.current) return;
        lastRunsReportRef.current = key;
        void setWindowRuns(runs);
    }, [
        runStatusById,
        kanbanEngine.runStatusById,
        codeEngine.runStatusById,
        createEngine.runStatusById,
        remixEngine.runStatusById,
        modelsEngine.runStatusById,
        connectEngine.runStatusById,
    ]);

    // ── Real-time cloud usage refresh: re-poll /api/me/status when a turn ENDS. ─
    // 🔴 Restored after a merge dropped it (2026-08-21). The cloud usage
    // percentage (shown in the conversation gauge popover AND in Settings →
    // Usage) is derived from `cloudStatus.usageSpendUsd`, which the 5-minute
    // poll + window-focus backstop keep fresh. But while the user is ACTIVELY
    // coding in a focused window, no focus event fires, so the percentage froze
    // at a stale value for up to 5 minutes — the "says 97% but should say 93%,
    // only corrects a day later" bug. Cloud tokens are consumed while a turn
    // RUNS, so the moment to re-fetch is when the turn COMPLETES: a conversation
    // transitions out of running/awaiting (its runStatusById entry disappears).
    // This watches every engine's runStatusById for that transition and fires a
    // throttled refreshCloudStatus() — a tight burst of completions
    // (orchestrator sub-agents finishing together) coalesces into one fetch, and
    // leader-only avoids N open windows each hitting the endpoint.
    const prevRunActiveRef = useRef<Set<string>>(new Set());
    // Throttle: coalesce a burst of near-simultaneous completions (orchestrator
    // sub-agents finishing together, rapid back-to-back turns) into one status
    // fetch. 8s is well under the 5-min poll, but long enough that a flurry of
    // completions in the same second fires a single /api/me/status call.
    const lastUsageRefreshRef = useRef(0);
    useEffect(() => {
        if (!isCloudConfigured()) return;
        if (!isLeaderWindow()) return;
        // Merge every engine's active-run ids into one live set. A turn "ends"
        // when an id that was active last time is gone this time.
        const active = new Set<string>();
        for (const id of Object.keys(runStatusById)) active.add('chat:' + id);
        for (const id of Object.keys(kanbanEngine.runStatusById)) active.add('kanban:' + id);
        for (const id of Object.keys(codeEngine.runStatusById)) active.add('code:' + id);
        for (const id of Object.keys(createEngine.runStatusById)) active.add('apps:' + id);
        for (const id of Object.keys(remixEngine.runStatusById)) active.add('remix:' + id);
        for (const id of Object.keys(modelsEngine.runStatusById)) active.add('models:' + id);
        for (const id of Object.keys(connectEngine.runStatusById)) active.add('connect:' + id);
        const prev = prevRunActiveRef.current;
        // Did any active run finish since the last sample? (present then, absent now)
        let anyFinished = false;
        for (const key of prev) {
            if (!active.has(key)) {
                anyFinished = true;
                break;
            }
        }
        prevRunActiveRef.current = active;
        if (!anyFinished) return;
        // Only refresh when signed in — a turn can run on a fully local model
        // (no cloud spend), but the status call is cheap and a no-session case
        // is already handled by refreshCloudStatus; the guard skips pointless
        // network for the signed-out / cloud-not-configured path.
        if (!getCachedSession()) return;
        const now = Date.now();
        if (now - lastUsageRefreshRef.current < 8_000) return;
        lastUsageRefreshRef.current = now;
        void refreshCloudStatus();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
        runStatusById,
        kanbanEngine.runStatusById,
        codeEngine.runStatusById,
        createEngine.runStatusById,
        remixEngine.runStatusById,
        modelsEngine.runStatusById,
        connectEngine.runStatusById,
        refreshCloudStatus,
    ]);

    // The OS registry: if the app the user is looking at gets uninstalled (from
    // the Apps manager), fall back to the Apps app rather than a dead section.
    // Hidden-from-dock apps stay reachable (Apps menu / Open button) — only an
    // UNINSTALL forces navigation.
    const installedAppsList = useInstalledApps();
    useEffect(() => {
        if (!installedAppsList.some((app) => app.module === section)) {
            setSection('apps');
        }
    }, [installedAppsList, section]);

    // ⌘N / "New Chat" routes to the section on screen: Code → a new chat in the open
    // project, Kanban → a new chat in the active project, Models/Connect → a new
    // chat in that app (each engine owns its own conversations), else the Chat section.
    // Stored in newChatRef so the keydown + native-menu listeners (set up above) call it.
    newChatRef.current = () => {
        if (sectionRef.current === 'code') codeEngine.newChat(code.projectRoot ?? undefined);
        else if (sectionRef.current === 'kanban') kanbanEngine.newChat();
        else if (sectionRef.current === 'models') modelsEngine.newChat();
        else if (sectionRef.current === 'connect') connectEngine.newChat();
        else handleNewChat();
    };

    const setupStatus: SetupStatus | null =
        ollamaStatus === 'not-installed'
            ? 'not-installed'
            : ollamaStatus === 'not-running'
              ? 'not-running'
              : ollamaStatus === 'offline'
                ? 'offline'
                : null;

    // Connected but nothing to chat with yet — offer the default model.
    const noModels = ollamaStatus === 'online' && models.length === 0;

    // Paid cloud users (signed in + non-'none' gate) chat through cloud models,
    // so the Ollama setup / no-models gates never apply to them.
    const paidCloudUser = isPaidCloudUser(cloudSignedIn, cloudGate);

    // The Code app's own onboarding gate — the same Ollama setup screen Chat
    // shows, but keyed to the Code chat being empty (fresh install). Paid cloud
    // users and BYOK-model users chat without the local daemon, so the gate
    // never applies to them (mirrors ChatPanel's needsNoOllama).
    // 🔴 A lazy STUB's `messages` is [] because its messages are still on disk, not because the
    // chat is blank (boot no longer hydrates each section's newest chat before first render):
    // reading it as empty flashed the Ollama setup screen over a chat that was opening.
    const codeChatEmpty =
        codeEngine.activeConversation?.messagesLoaded === false
            ? (codeEngine.activeConversation.messageCount ?? 1) === 0
            : (codeEngine.activeConversation?.messages.length ?? 0) === 0;
    const showCodeSetup =
        setupStatus !== null && codeChatEmpty && !paidCloudUser && !isCustomModelName(codeEngine.modelName);

    // 🔴 Cloud-only users get a cloud model as their default — DEFAULT_MODEL is a
    // local tag that can't exist without a pull, and a cloud-only user has no
    // daemon to pull it. Only applies when there are NO local models (an Ollama
    // user with models installed is untouched) and only if the current default
    // is a local Ollama tag — a conversation's OWN saved model choice or a prior
    // explicit pick is never overridden. A brand-new cloud user has saved
    // nothing, so the pick falls back to the live tier-gated catalog AND is
    // saved to the picker shortlist (the picker is saved-cloud-only) so the row
    // is visible + re-selectable. The pick is persisted so a restart keeps the
    // cloud default instead of flipping back to DEFAULT_MODEL. The decision itself
    // is the pure, tested cloudDefaultModel in lib/cloud.ts.
    const autoSavedCloudRef = useRef(false);
    useEffect(() => {
        if (!paidCloudUser) return;
        if (autoSavedCloudRef.current) return;
        // 🔴 Wait for the Ollama check to settle: until then `models` is simply
        // not loaded yet, so `models.length > 0` would wrongly read "no local
        // models" — and when the cloud status + catalog won the race at launch,
        // a paid user WITH local models had their active model switched to a
        // cloud one. Once the status is definitive, an empty list really means
        // cloud-only (Ollama missing/stopped, or running with nothing pulled).
        if (ollamaStatus === 'checking') return;
        const candidate = cloudDefaultModel(modelName, savedCloudModelList, cloudModels, models.length > 0);
        if (!candidate || candidate === modelName) return;
        // Save the chosen cloud model (if not already saved) so the picker
        // renders it — a brand-new user's candidate usually comes from the live
        // catalog, which the picker doesn't otherwise show.
        const snapshotModel =
            savedCloudModelList.find((model) => model.id === candidate) ??
            cloudModels.find((model) => model.id === candidate);
        if (snapshotModel && !savedCloudModelList.some((model) => model.id === candidate)) {
            setSavedModels(saveModel(savedModelFromCloud(snapshotModel)));
            broadcastSetting('savedModels');
        }
        setModelName(candidate);
        autoSavedCloudRef.current = true;
        try {
            localStorage.setItem(MODEL_KEY, candidate);
        } catch {
            // persistence effect will retry
        }
        broadcastSetting('model');
    }, [paidCloudUser, ollamaStatus, models.length, modelName, savedCloudModelList, cloudModels, setModelName, setSavedModels]);

    const menuConversation = conversationMenu
        ? conversations.find((conversation) => conversation.id === conversationMenu.id) ?? null
        : null;

    // Show the Folders section (with its New-folder button) whenever browsing; while
    // searching, only if some folder has a match.
    const isSearching = conversationQuery.trim().length > 0;
    const showFoldersSection = !isSearching || sortedFolders.some((folder) => conversationsByFolder(folder.id).length > 0);

    const renderConversationRow = (conversation: Conversation) => {
        const editing = editingConversationId === conversation.id;
        // Live LOCAL run status wins; then a run in another window; otherwise green
        // if it finished unread, else idle.
        const status: ConversationStatus =
            runStatusById[conversation.id] ??
            remoteRun.get(conversation.id)?.status ??
            (conversation.unread ? 'done' : 'idle');
        return (
            <div
                key={conversation.id}
                data-conversation-id={conversation.id}
                className={`conversation-row ${conversation.id === activeConversation?.id ? 'active' : ''} ${
                    conversationMenu?.id === conversation.id ? 'menu-open' : ''
                } ${draggingId === conversation.id ? 'dragging' : ''} ${editing ? 'editing' : ''}`}
                draggable={!editing}
                onDragStart={(event) => {
                    event.dataTransfer.setData('text/chatoss-conversation', conversation.id);
                    event.dataTransfer.effectAllowed = 'move';
                    setDraggingId(conversation.id);
                }}
                onDragEnd={() => {
                    setDraggingId(null);
                    setDragOverFolderId(null);
                }}
            >
                {editing ? (
                    <input
                        className="conversation-rename-input"
                        autoFocus
                        value={conversationNameDraft}
                        onChange={(event) => setConversationNameDraft(event.target.value)}
                        onBlur={() => handleRenameConversation(conversation.id, conversationNameDraft)}
                        onKeyDown={(event) => {
                            // Prevent arrow keys from inserting control characters at boundaries
                            const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                            if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                    event.preventDefault();
                                    return;
                                }
                                if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                    event.preventDefault();
                                    return;
                                }
                            }
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                handleRenameConversation(conversation.id, conversationNameDraft);
                            } else if (event.key === 'Escape') {
                                event.preventDefault();
                                setEditingConversationId(null);
                                setConversationNameDraft('');
                            }
                        }}
                    />
                ) : (
                    <>
                        <button
                            className="conversation-open"
                            onClick={() => openConversation(conversation.id)}
                            onDoubleClick={() => handleStartRenameConversation(conversation.id, conversation.title)}
                            onContextMenu={(event) => {
                                event.preventDefault();
                                const rect = event.currentTarget.getBoundingClientRect();
                                setConversationMenu({ id: conversation.id, rect });
                            }}
                        >
                            <ConversationStatusDot status={status} />
                            {conversation.pinned && (
                                <span
                                    className="conversation-pin"
                                    aria-hidden="true"
                                    title="Unpin"
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        event.preventDefault();
                                        handleTogglePin(conversation.id);
                                    }}
                                >
                                    <PinIcon />
                                </span>
                            )}
                            <span className="conversation-title">{conversation.title}</span>
                            <span className="conversation-time">{formatRelativeTime(conversation.updatedAt)}</span>
                        </button>
                        <button
                            className="conversation-more"
                            type="button"
                            aria-label="Conversation options"
                            title="Options"
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                const rect = event.currentTarget.getBoundingClientRect();
                                setConversationMenu((current) =>
                                    current?.id === conversation.id ? null : { id: conversation.id, rect },
                                );
                            }}
                        >
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                <circle cx="3.2" cy="8" r="1.35" />
                                <circle cx="8" cy="8" r="1.35" />
                                <circle cx="12.8" cy="8" r="1.35" />
                            </svg>
                        </button>
                    </>
                )}
            </div>
        );
    };

    const renderFolder = (folder: Folder) => {
        const items = conversationsByFolder(folder.id);
        if (conversationQuery.trim() && items.length === 0) return null;
        const collapsed = collapsedFolders.has(folder.id);
        const editing = editingFolderId === folder.id;

        return (
            <div
                className={`folder ${dragOverFolderId === folder.id ? 'drag-over' : ''}`}
                key={folder.id}
                onDragOver={(event) => {
                    if (!draggingId) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    if (dragOverFolderId !== folder.id) setDragOverFolderId(folder.id);
                }}
                onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                        setDragOverFolderId((current) => (current === folder.id ? null : current));
                    }
                }}
                onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const id = event.dataTransfer.getData('text/chatoss-conversation');
                    if (id) {
                        handleMoveToFolder(id, folder.id);
                        // Reveal the folder so the dropped chat is visible.
                        setCollapsedFolders((prev) => {
                            const next = new Set(prev);
                            next.delete(folder.id);
                            return next;
                        });
                    }
                    setDraggingId(null);
                    setDragOverFolderId(null);
                }}
            >
                <div className={`folder-head ${editing ? 'editing' : ''}`}>
                    {editing ? (
                        <input
                            className="folder-name-input"
                            autoFocus
                            value={folderNameDraft}
                            onChange={(event) => setFolderNameDraft(event.target.value)}
                            onBlur={() => handleRenameFolder(folder.id, folderNameDraft)}
                            onKeyDown={(event) => {
                                // Prevent arrow keys from inserting control characters at boundaries
                                const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                    if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                        event.preventDefault();
                                        return;
                                    }
                                    if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                        event.preventDefault();
                                        return;
                                    }
                                }
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    handleRenameFolder(folder.id, folderNameDraft);
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setEditingFolderId(null);
                                    setFolderNameDraft('');
                                }
                            }}
                        />
                    ) : (
                        <button className="folder-toggle" type="button" onClick={() => handleToggleFolder(folder.id)}>
                            <span className={`folder-caret ${collapsed ? '' : 'open'}`} aria-hidden="true">
                                ›
                            </span>
                            <FolderIcon />
                            <span className="folder-name">{folder.name}</span>
                        </button>
                    )}
                    {/* Rename/delete (hover-revealed) sit IN-FLOW to the LEFT of the
                        always-visible "+", which stays flush right like the Code
                        sidebar — no overlap, no reserved-margin tricks. */}
                    {!editing && (
                        <div className="folder-actions">
                            <button
                                className="folder-action"
                                type="button"
                                title="Rename folder"
                                aria-label="Rename folder"
                                onClick={() => {
                                    setEditingFolderId(folder.id);
                                    setFolderNameDraft(folder.name);
                                }}
                            >
                                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M11.5 2.5 13.5 4.5 6 12l-2.6.6.6-2.6 7.5-7.5Z"
                                        stroke="currentColor"
                                        strokeWidth="1.3"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </button>
                            <button
                                className="folder-action"
                                type="button"
                                title="Delete folder"
                                aria-label="Delete folder"
                                onClick={() =>
                                    setConfirmDialog({
                                        title: 'Delete folder',
                                        message: `Delete folder “${folder.name}”? Its chats will be kept (moved out of the folder). This can't be undone.`,
                                        confirmLabel: 'Delete',
                                        danger: true,
                                        onConfirm: () => {
                                            handleDeleteFolder(folder.id);
                                            setConfirmDialog(null);
                                        },
                                    })
                                }
                            >
                                ×
                            </button>
                        </div>
                    )}
                    {!editing && (
                        <button
                            type="button"
                            className="folder-add"
                            aria-label={`New chat in ${folder.name}`}
                            title="New chat in this folder"
                            onClick={() => handleNewChatInFolder(folder.id)}
                        >
                            +
                        </button>
                    )}
                </div>
                {!collapsed && (
                    <div className="folder-body">
                        {(() => {
                            const { visible, hidden } = capConversations(`folder:${folder.id}`, items);
                            return (
                                <>
                                    {visible.map(renderConversationRow)}
                                    <ShowAll
                                        hidden={hidden}
                                        expanded={expandedLists.has(`folder:${folder.id}`)}
                                        onToggle={() => toggleExpandedList(`folder:${folder.id}`)}
                                    />
                                    {items.length === 0 && <div className="folder-empty">Empty — move chats here</div>}
                                </>
                            );
                        })()}
                    </div>
                )}
            </div>
        );
    };

    // Render a built-in section's content by id. The caller applies the .app-shell
    // grid wrapper.
    const renderSection = (s: AppSection): React.ReactNode => (
        <>
            {s === 'chat' && (
                <>
                    <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={isSidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
                    title={isSidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
                    onClick={toggleSidebar}
                >
                    <SidebarIcon />
                </button>
                {isSidebarCollapsed && (
                    <button className="win-btn" type="button" aria-label="New chat" title="New chat" onClick={handleNewChat}>
                        <ComposeIcon />
                    </button>
                )}
            </div>

            <aside className="conversation-sidebar" aria-hidden={isSidebarCollapsed} data-tauri-drag-region>
                <div className="sidebar-menu">
                    <button className="sidebar-menu-row" type="button" onClick={handleNewChat}>
                        <span className="sidebar-menu-icon">
                            <ComposeIcon />
                        </span>
                        <span>New chat</span>
                    </button>
                    <button className="sidebar-menu-row" type="button" onClick={handleRevealSearch}>
                        <span className="sidebar-menu-icon">
                            <SearchIcon />
                        </span>
                        <span>Search</span>
                    </button>
                </div>

                {searchOpen && (
                    <label className="conversation-search">
                        <span className="search-mark" aria-hidden="true" />
                        <input
                            ref={searchInputRef}
                            type="search"
                            placeholder="Search chats"
                            value={conversationQuery}
                            onChange={(event) => setConversationQuery(event.target.value)}
                            onKeyDown={(event) => {
                                // Prevent arrow keys from inserting control characters at boundaries
                                const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                    if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                        event.preventDefault();
                                        return;
                                    }
                                    if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                        event.preventDefault();
                                        return;
                                    }
                                }
                                if (event.key === 'Escape') {
                                    event.preventDefault();
                                    handleCloseSearch();
                                }
                            }}
                        />
                        <button
                            type="button"
                            className="search-close"
                            aria-label="Close search"
                            title="Close search"
                            onClick={handleCloseSearch}
                        >
                            ×
                        </button>
                    </label>
                )}

                <nav
                    className={`conversation-list ${draggingId ? 'dnd-active' : ''}`}
                    aria-label="Conversations"
                    onDragOver={(event) => {
                        if (draggingId) event.preventDefault();
                    }}
                    onDrop={(event) => {
                        event.preventDefault();
                        const id = event.dataTransfer.getData('text/chatoss-conversation');
                        if (id) handleMoveToFolder(id, null);
                        setDraggingId(null);
                        setDragOverFolderId(null);
                    }}
                >
                    {pinnedConversations.length > 0 && (
                        <div className="list-section">
                            <div className="list-section-head">
                                <span className="conversation-list-title">Pinned</span>
                            </div>
                            {(() => {
                                const { visible, hidden } = capConversations('pinned', pinnedConversations);
                                return (
                                    <>
                                        {visible.map(renderConversationRow)}
                                        <ShowAll
                                            hidden={hidden}
                                            expanded={expandedLists.has('pinned')}
                                            onToggle={() => toggleExpandedList('pinned')}
                                        />
                                    </>
                                );
                            })()}
                        </div>
                    )}

                    {showFoldersSection && (
                        <div className="list-section">
                            <div className="list-section-head">
                                <span className="conversation-list-title">Folders</span>
                                {!isSearching && (
                                    <button
                                        className="new-folder-btn"
                                        type="button"
                                        title="Create a folder"
                                        onClick={handleCreateFolder}
                                    >
                                        <FolderPlusIcon />
                                        <span>New folder</span>
                                    </button>
                                )}
                            </div>
                            {sortedFolders.map(renderFolder)}
                        </div>
                    )}

                    {ungroupedConversations.length > 0 && (
                        <div className="list-section">
                            <div className="list-section-head">
                                <span className="conversation-list-title">Chats</span>
                            </div>
                            {(() => {
                                const { visible, hidden } = capConversations('chats', ungroupedConversations);
                                return (
                                    <>
                                        {visible.map(renderConversationRow)}
                                        <ShowAll
                                            hidden={hidden}
                                            expanded={expandedLists.has('chats')}
                                            onToggle={() => toggleExpandedList('chats')}
                                        />
                                    </>
                                );
                            })()}
                        </div>
                    )}

                    {isSearching && !hasVisibleConversations && (
                        <div className="empty-conversations">No matching chats</div>
                    )}
                </nav>
            </aside>

            <ChatPanel
                activeConversationTitle={activeConversation?.title ?? 'New chat'}
                input={input}
                isStreaming={isActiveStreaming}
                isAwaiting={isActiveAwaiting}
                messages={chatHistoryPending ? (chatTailPreview?.messages ?? EMPTY_CHAT_MESSAGES) : (activeConversation?.messages ?? [])}
                conversationId={activeConversation?.id ?? null}
                historyPending={chatHistoryPending}
                earlierLoading={chatTailPreview !== null && earlierCount(chatTailPreview) > 0}
                tokenUsage={tokenUsage}
                isCompacting={chatEngine.isCompacting}
                modelName={activeModel}
                models={models}
                pulls={pulls}
                ollamaState={ollamaState}
                setupStatus={setupStatus}
                noModels={noModels}
                paidCloudUser={paidCloudUser}
                ollamaHost={settings.ollamaHost}
                isDesktop={hasDesktopBridge()}
                ollamaBusy={ollamaBusy}
                isSidebarCollapsed={isSidebarCollapsed}
                effort={activeEffort}
                effortLevels={effortLevels}
                thinkingSupported={thinkingSupported}
                visionSupported={visionSupported}
                webSearchAvailable={!!ollamaUser}
                webSearchEnabled={webSearchBySection.chat}
                onToggleWebSearch={webSearch.toggle.chat}
                cloudModels={savedCloudModelList}
                cloudCapabilityModels={cloudCapabilityModels}
                cloudFullCatalog={cloudBrowseCatalog}
                cloudGate={cloudGate}
                cloudSignedIn={cloudSignedIn}
                onCloudSignIn={openCloudLogin}
                onUpgrade={handleCloudUpgrade}
                customModelIds={appCustomModels.map((model) => model.id)}
                onSelectCustomModel={handleSelectModel}
                cloudStatus={cloudStatus}
                onOpenModelsApp={openModelsApp}
                mlxActive={activeIsMlx}
                mlxVisionBlocked={mlxVisionBlocked}
                onRefreshModels={refreshModels}
                attachments={attachments}
                onAddImages={handleAddImages}
                onRemoveAttachment={handleRemoveAttachment}
                mentionBoards={attachedBoards}
                onAttachBoard={handleAttachBoard}
                onRemoveBoard={handleRemoveBoard}
                boards={kanban.boards}
                mentionFiles={attachedFiles}
                onAttachFile={handleAttachFile}
                onRemoveFile={handleRemoveFile}
                onInputChange={setInput}
                onModelChange={handleSelectModel}
                onPullModel={handlePullModel}
                onCancelPull={handleCancelPull}
                onDeleteModel={handleDeleteModel}
                onUnsaveModel={handleUnsaveModel}
                onSaveCloudModel={handleSaveCloudModel}
                onEffortChange={handleSetEffort}
                onSend={sendMessage}
                onEditMessage={handleEditMessage}
                onStop={stopStreaming}
                queuedMessages={chatEngine.queuedMessages}
                onCancelQueued={cancelQueued}
                onSendQueuedNow={sendQueuedNow}
                onAnswerQuestion={answerActiveQuestion}
                onDownloadOllama={handleDownloadOllama}
                onStartOllama={handleStartOllama}
                onRecheckOllama={handleRecheck}
            />
                </>
            )}

            {s === 'kanban' && (
                <KanbanSection
                    chat={kanbanChatProps}
                    kanban={kanban}
                    engine={kanbanEngine}
                    recentProjects={code.recentProjects}
                />
            )}

            {s === 'code' && (
                <div className="code-section-host">
                    <CodeSection
                        chat={codeChatProps}
                        code={code}
                        engine={codeEngine}
                        kanban={kanban}
                        // The "no model installed" empty state (mirrors Chat): the pane
                        // shows "Download a model to get started" when Ollama is running
                        // with no models — gated so paying cloud users never see it.
                        noModels={noModels}
                        paidCloudUser={paidCloudUser}
                        // The Create engine/session bundle — owned at the app root (same
                        // instances the old Apps > Create tab used) so a running Create
                        // turn survives a section switch. Wired in so the Code|Create
                        // toggle can swap into Create mode (create_chats domain + live
                        // .aip preview + Publish).
                        createChat={createChatProps}
                        createSession={createSession}
                        createEngine={createEngine}
                        // The Remix bundle (the third tab + the per-app remix drawer).
                        // Same pattern as Create; the workspace controller is shared
                        // with the drawer rendered below.
                        remixChat={remixChatProps}
                        remixSession={remixSession}
                        remixEngine={remixEngine}
                        remixWorkspace={remixWorkspace}
                        // The Remix picker's empty state links to the Store.
                        onOpenApps={() => setSection('apps')}
                        // Per-window Code|Create|Remix view restore: the value this
                        // window was showing before quit (null when there's no
                        // restore, so CodeSection falls back to its shared
                        // localStorage keys — the Apps "Create an app" flow still
                        // sets the legacy create key first).
                        initialCodeView={initialCodeView}
                        onCodeViewChange={handleCodeViewChange}
                        codeViewRestoreSettled={codeViewRestoreSettled}
                        // 🚀 The same runtime instance the Code engine's tools drive,
                        // so the terminals the agent spawns are the terminals the
                        // Launch layout renders.
                        launch={launchTerminals}
                    />
                    {/* Onboarding: on a fresh install (Code chat empty, Ollama not
                        ready, not a paid-cloud/BYOK user) the Ollama setup screen
                        covers the Code app — the same gate ChatPanel applies to Chat. */}
                    {showCodeSetup && setupStatus && (
                        <div className="code-setup-overlay">
                            {/* Window-drag strip: the overlay covers the Code section's
                                titlebar drag regions (.code-chat-titlebar etc.), so
                                without this the fresh-install screen has no window-drag
                                handle. Transparent, 38px — same as the titlebar it
                                replaces; the setup card's buttons sit below it. */}
                            <div className="code-setup-drag" data-tauri-drag-region aria-hidden="true" />
                            <OllamaSetup
                                status={setupStatus}
                                host={settings.ollamaHost}
                                isDesktop={hasDesktopBridge()}
                                busy={ollamaBusy}
                                cloudSignedIn={cloudSignedIn}
                                customModelIds={appCustomModels.map((model) => model.id)}
                                onSelectCustomModel={handleSelectModel}
                                onDownload={handleDownloadOllama}
                                onStart={handleStartOllama}
                                onRecheck={handleRecheck}
                            />
                        </div>
                    )}
                </div>
            )}

            {s === 'models' && (
                <ModelsSection
                    models={models}
                    pulls={pulls}
                    ollamaState={ollamaState}
                    activeModel={modelName}
                    savedModels={savedModels}
                    gatedCatalog={cloudFullCatalog}
                    onSaveModel={handleSaveModel}
                    onUnsaveModel={handleUnsaveModel}
                    onSelectModel={handleSelectModel}
                    onCloudSelect={handleCloudModelSelect}
                    onPullModel={handlePullModel}
                    onCancelPull={handleCancelPull}
                    onUninstallModel={handleDeleteModel}
                    onRefreshModels={refreshModels}
                    cloudSignedIn={cloudSignedIn}
                    cloudGate={cloudGate}
                    onCloudSignIn={openCloudLogin}
                    onUpgrade={handleCloudUpgrade}
                    chatProps={modelsChatProps}
                    engine={modelsEngine}
                />
            )}

            {s === 'connect' && (
                <ConnectSection
                    chatProps={connectChatProps}
                    engine={connectEngine}
                />
            )}

            {s === 'files' && <DriveSection />}
            {s === 'apis' && <ApiExplorerSection />}

            {s === 'apps' && (
                <AppsSection
                    onOpenApp={setSection}
                    onOpenExternal={openExternalApp}
                    onRemixApp={handleRemixFromApps}
                    onOpenDocs={(topic) => {
                        setDocsTopic(topic);
                        setSection('docs');
                    }}
                    backgroundStore={backgroundStore}
                />
            )}

            {s === 'docs' && (
                <DocsSection topic={docsTopic} onTopicChange={setDocsTopic} onOpenExternal={openExternalApp} />
            )}
        </>
    );


    return (
        <div className="app-root">
            {/* Zoom percentage indicator (⌘+/⌘-/⌘0). Floats in the bottom-right
                corner, non-blocking (pointer-events: none), and fades out shortly
                after the last zoom press. It's a sibling of the viewport so the
                native webview zoom scales it along with everything else — the
                indicator always reads the TRUE on-screen zoom. */}
            <div
                className={`zoom-indicator ${zoomApi.indicatorVisible ? 'zoom-indicator--visible' : ''}`}
                aria-live="polite"
                aria-atomic="true"
            >
                {zoomApi.percent}%
            </div>
        <div ref={appShellRef} className="app-shell-viewport">
                <div
                    className={`app-shell ${section === 'chat' ? 'app-shell--chat' : ''} ${
                        section === 'kanban' ? 'app-shell--kanban' : ''
                    } ${section === 'code' ? 'app-shell--code' : ''} ${
                        section === 'models' ? 'app-shell--models' : ''
                    } ${section === 'connect' ? 'app-shell--connect' : ''} ${
                        section === 'files' ? 'app-shell--files' : ''
                    } ${section === 'apis' ? 'app-shell--apis' : ''} ${
                        section === 'apps' ? 'app-shell--apps' : ''
                    } ${
                        section === 'docs' ? 'app-shell--docs' : ''
                    } ${
                        isSidebarCollapsed && section === 'chat' ? 'sidebar-collapsed' : ''
                    }`}
                >
                    {renderSection(section)}

                    {/* An open .aip app renders OVER the section content (sections
                        stay mounted underneath so running turns survive). */}
                    {/* Every OPEN app stays mounted (running); only the active one
                        is visible. Backgrounded apps keep their state and their
                        embedded native views are parked offscreen (AppRuntimeView
                        `visible`). */}
                    {openAppFolders.map(({ id, icon, installedAt, folder }) => {
                        // 🔧 While this app's remix drawer is open the app area is
                        // pushed left of it (never covered), and with Live preview on
                        // the remix WORKSPACE renders there live — the installed app
                        // keeps running underneath (its native views parked) and is
                        // back the moment the drawer closes.
                        const remixOpen = remixDrawerAppId === id && externalAppId === id;
                        const remixActive = remixWorkspace.active?.appId === id ? remixWorkspace.active : null;
                        const liveLayer = remixOpen && remixLivePreview && !!remixActive;
                        return (
                            <div
                                key={`${id}:${installedAt}`}
                                className={`app-external-overlay ${id === externalAppId ? '' : 'app-external-overlay--hidden'}${
                                    remixOpen ? ' app-external-overlay--remix-open' : ''
                                }`}
                            >
                                <AppRuntimeView
                                    manifest={folder.manifest}
                                    folder={folder}
                                    icon={icon}
                                    visible={id === externalAppId && !liveLayer}
                                    onClose={() => closeExternalApp(id)}
                                    // 🔧 Remix: open the right-side remix agent for this app
                                    // (a second click closes it).
                                    onRemix={() => handleOpenRemix(id)}
                                    remixUi={{
                                        drawerOpen: remixOpen,
                                        preparing: remixWorkspace.busy?.kind === 'select' && remixWorkspace.busy.appId === id,
                                        updating: remixWorkspace.busy?.kind === 'update' && remixWorkspace.busy.appId === id,
                                    }}
                                    onRemixUpdate={(tag) => handleRemixUpdate(id, tag)}
                                />
                                {liveLayer && remixActive && (
                                    <div className="remix-live-layer">
                                        <CreatePreview
                                            folderPath={joinRemixPath(remixActive.folder, remixActive.subdir || '.')}
                                            reloadKey={remixWorkspace.previewKey}
                                            badge="Live preview of your remix — not installed until you Apply"
                                        />
                                    </div>
                                )}
                            </div>
                        );
                    })}
                    {/* The host-owned live-preview overlay for .aip apps with the
                        `preview` capability (window.chatoss.preview.launch). Renders
                        ABOVE the app overlays; the previewStore singleton drives it. */}
                    <PreviewOverlay />
                    {/* 🔧 The Remix drawer — the right-side remix agent opened by an
                        .aip app's titlebar Remix button. Rendered ONLY while its app
                        is the foreground overlay (another app or a section hides it),
                        below the app's titlebar, beside the app area it pushes aside.
                        UNMOUNTED otherwise: the remix engine lives at the app root, so
                        closing the drawer never stops a turn, and an unmounted pane can
                        never fight the Code section's pane for the same engine. */}
                    {remixDrawerAppId && externalAppId === remixDrawerAppId && (
                        <RemixDrawer
                            appId={remixDrawerAppId}
                            appName={externalAppRecords.find((record) => record.id === remixDrawerAppId)?.manifest.name ?? 'this app'}
                            onClose={() => setRemixDrawerAppId(null)}
                            controller={remixWorkspace}
                            chat={remixChatProps}
                            engine={remixEngine}
                            session={remixSession}
                            onOpenFolder={handleRemixOpenFolder}
                            livePreview={remixLivePreview}
                            onToggleLivePreview={toggleRemixLivePreview}
                            noModels={noModels}
                            paidCloudUser={paidCloudUser}
                        />
                    )}
                    {/* Start chips proposed by .aip apps (proposeTask capability).
                        Hidden in the Code section while the right drawer is open —
                        the same rule as the Code section's own chips (the drawer owns
                        that corner; `code` is the session whose rightSidebarOpen
                        tracks the drawer). */}
                    {!(section === 'code' && code.rightSidebarOpen) && <TaskChips />}
                </div>
            </div>
            {/* Bottom dock: section switcher + settings/sign-in + update nudge. */}
            <AppDock
                open={dockOpen}
                section={section}
                activeExternal={externalAppId}
                openApps={openApps}
                onChangeSection={(next) => {
                    setExternalAppId(null);
                    setSection(next);
                }}
                onOpenExternal={openExternalApp}
                onOpenInNewWindow={openInNewWindow}
                cloudConfigured={isCloudConfigured()}
                signedIn={cloudSignedIn}
                onSignIn={openCloudLogin}
                onOpenSettings={openSettings}
            />

            <SettingsModal
                open={settingsOpen}
                settings={settings}
                defaults={DEFAULT_SETTINGS}
                theme={themePref}
                onThemeChange={handleThemeChange}
                onClose={() => setSettingsOpen(false)}
                onSave={handleSaveSettings}
                cloudConfigured={isCloudConfigured()}
                cloudStatus={cloudStatus}
                onSignIn={openCloudLogin}
                onSignOut={handleCloudSignOut}
                models={models.map((m) => ({ id: m.name, label: m.basename ?? m.name }))}
                cloudModels={savedCloudModelList.map((m) => ({ id: m.id, label: m.name }))}
            />

            <CloudLoginSheet
                open={cloudLoginOpen}
                loading={false}
                status={cloudStatus}
                onClose={() => setCloudLoginOpen(false)}
                onSignOut={handleCloudSignOut}
                onOpenSettings={() => {
                    setCloudLoginOpen(false);
                    setSettingsOpen(true);
                }}
            />

            <ConfirmDialog
                open={confirmDialog !== null}
                title={confirmDialog?.title ?? ''}
                message={confirmDialog?.message ?? ''}
                confirmLabel={confirmDialog?.confirmLabel ?? 'Confirm'}
                danger={confirmDialog?.danger}
                hideCancel={confirmDialog?.hideCancel}
                busy={confirmBusy}
                onConfirm={() => confirmDialog?.onConfirm()}
                onCancel={() => setConfirmDialog(null)}
            />

            <ApprovalModal />

            {conversationMenu && menuConversation && (
                <ConversationMenu
                    anchor={conversationMenu.rect}
                    pinned={!!menuConversation.pinned}
                    unread={!!menuConversation.unread}
                    currentFolderId={
                        menuConversation.folderId && folderIds.has(menuConversation.folderId)
                            ? menuConversation.folderId
                            : null
                    }
                    folders={sortedFolders}
                    onRename={() => {
                        handleStartRenameConversation(menuConversation.id, menuConversation.title);
                        setConversationMenu(null);
                    }}
                    onPin={() => {
                        handleTogglePin(menuConversation.id);
                        setConversationMenu(null);
                    }}
                    onMarkUnread={() => {
                        chatEngine.markUnread(menuConversation.id);
                        setConversationMenu(null);
                    }}
                    onMove={(folderId) => {
                        handleMoveToFolder(menuConversation.id, folderId);
                        setConversationMenu(null);
                    }}
                    onNewFolder={() => {
                        handleCreateFolderForConversation(menuConversation.id);
                        setConversationMenu(null);
                    }}
                    onDelete={() => {
                        const conv = menuConversation;
                        setConversationMenu(null);
                        setConfirmDialog({
                            title: 'Delete chat',
                            message: `Delete “${conv.title}”? This can't be undone.`,
                            confirmLabel: 'Delete',
                            danger: true,
                            onConfirm: () => {
                                handleDeleteConversation(conv.id);
                                setConfirmDialog(null);
                            },
                        });
                    }}
                    onClose={() => setConversationMenu(null)}
                />
            )}
        </div>
    );
};

export default App;
