import React, { useEffect, useState } from 'react';
import {
    DEFAULT_ALLOWED_COMMANDS,
    formatAllowedCommandsText,
    parseAllowedCommandsText,
} from '../lib/commandAllowlist';
import { useUpdateCheck } from '../lib/useUpdateCheck';
import { dbLastBackup, openExternal } from '../lib/desktop';
import { getWebUrl, type CloudAccountStatus } from '../lib/cloud';
import { loadProviders, saveProviders, newProvider, isPrivateHostUrl, type CustomProvider } from '../lib/apiKeys';
import { loadOllamaCloudKey, saveOllamaCloudKey } from '../lib/ollamaCloud';
import { launchServerStatus, installChatossCli, type LaunchServerStatus } from '../lib/launchServer';
import { clearDebugErrors, listDebugErrors, type StoredDebugError } from '../lib/errorCapture';
import {
    listTerminalSessions as listTerminalSessionsBridge,
    terminalSessionStats,
    type TerminalSessionMeta,
    type TerminalSessionStats,
} from '../lib/pty';
import { ABORTED, raceTimeout, TIMED_OUT } from '../lib/launchSubmit';
import { buildFingerprintLine } from '../lib/buildFingerprint';
import type { CodeMode } from '../code/useChat';
import { MODE_OPTIONS } from '../code/pane/ModeSelector';
import ModeVisibilityField from './ModeVisibilityField';
import PrReviewRulesField from './PrReviewRulesField';
import PrReviewDefaultsField from './PrReviewDefaultsField';
import type { PrReviewDefaultReviewer } from '../code/prReviewBatch';
import { visibleModes } from '../lib/modeVisibility';
import { LAUNCH_CLI_OPTIONS, launchCliFlavor, type LaunchCliOption } from '../lib/launchTools';
import type { ThinkLevel } from '../lib/ollama';

export interface AppSettings {
    systemPrompt: string;
    ollamaHost: string;
    defaultReasoning: boolean;
    // Default reasoning effort level sent to thinking-capable models (low /
    // medium / high / max). Used as the fallback when a conversation hasn't set
    // its own effort. Per-conversation choices override this; Code's effort
    // selector and the other apps' effort selectors both fall back to it.
    defaultEffort: ThinkLevel;
    // Which Code mode (Agent / Auto / Plan / Ask / PR Review / Orchestrate / Launch)
    // new Code chats start in.
    defaultCodeMode: CodeMode;
    // The modes the user UNCHECKED in Settings → Agents, hidden from the mode selector
    // and the `/` palette. Stored as the HIDDEN list so "all checked" is the empty
    // default and a mode added later shows up on its own (lib/modeVisibility.ts —
    // never contains the default mode, never every mode).
    hiddenCodeModes: CodeMode[];
    // The user's OWN PR Review rules (one per line), appended to the built-in
    // constitution in the PR Review prompt. They add to it and can never loosen it
    // (lib/prReviewConstitution.ts).
    prReviewExtraRules: string;
    // Settings → PR Review: the reviewers a new parallel review starts with — how many (the
    // array's length, 1–3) and each one's model + effort. null = not set: the setup offers
    // the last lineup that ran (see components/PrReviewDefaultsField.tsx).
    prReviewDefaultReviewers: PrReviewDefaultReviewer[] | null;
    // Orchestrate mode: when ON, sub-agents always use the orchestrator chat's own
    // model + effort without asking. When OFF (default), spawning a sub-agent pops a
    // card letting you pick its model + effort (with the orchestrator's pre-selected).
    orchestratorAlwaysDefaultModel: boolean;
    // Orchestrate mode: when ON, the orchestrator auto-selects each sub-agent's
    // model from the three complexity levels mapped below, skipping the per-spawn
    // picker card. When OFF (or when a complexity level has no model mapped), the
    // picker card still appears (graceful fallback).
    orchestratorAutoSelectModels: boolean;
    // Orchestrate mode: when ON, EVERY sub-agent runs on `subagentFixedModel`
    // below — one model for all of them, whatever the task looks like and
    // whichever model this chat orchestrates with. This is the "big orchestrator,
    // cheap workers" (or the reverse) setup: the orchestrator's own model is NOT
    // what the sub-agents get. OFF (default) → the other two selection modes
    // apply. The three modes are mutually exclusive in the UI.
    orchestratorFixedSubagentModel: boolean;
    // The model id every sub-agent runs on while orchestratorFixedSubagentModel
    // is ON. Null = unset → the picker card still asks (graceful fallback, the
    // same rule the complexity tiers follow), never a silent orchestrator model.
    subagentFixedModel: string | null;
    // The model id mapped to each sub-agent complexity level (null = unset → the
    // picker card falls back for that level). Set via the Agents settings tab.
    subagentModelLow: string | null;
    subagentModelMedium: string | null;
    subagentModelHigh: string | null;
    // The reasoning-effort level the user mapped to each sub-agent complexity
    // tier (a ThinkLevel 'low'|'medium'|'high'|'max', or null = unset → use the
    // model's default, then the global default effort). Set via the Orchestrator tab.
    subagentEffortLow: string | null;
    subagentEffortMedium: string | null;
    subagentEffortHigh: string | null;
    // ── 🚀 Launch mode (terminal agents) ─────────────────────────────────────
    // Deliberately a SEPARATE set of keys from the orchestrator ones above rather
    // than a shared "delegation" bundle: the two modes delegate to different
    // things (in-app sub-agents vs real CLIs), a user routinely wants a big local
    // model for in-app sub-agents and a fast cloud one for CLIs, and folding them
    // together would make one tab silently rewrite the other's behavior. The Launch
    // and Orchestrator tabs render from the SAME component (DelegationModelFields)
    // so they can't drift in shape — only in which keys they write.
    //
    // Which ChatOSS model `chatoss launch <cli> --model …` pins each terminal agent
    // to. ON = always the Launch chat's own model, no asking.
    launchAlwaysDefaultModel: boolean;
    // ON = pick each terminal agent's model from the complexity mapping below.
    launchAutoSelectModels: boolean;
    // The model id mapped to each terminal-agent complexity level (null = unset →
    // fall back to asking). Each tier's EFFORT is the launch*Effort keys below.
    launchModelLow: string | null;
    launchModelMedium: string | null;
    launchModelHigh: string | null;
    // Reasoning effort per tier for terminal agents. Carried per-launch by the
    // engine (`chatoss launch --effort`, card 11) and applied by the LOCAL
    // LAUNCH SERVER at the request seam (see apply_reasoning_effort +
    // launch-launches.json in launch.rs); the exported model→effort map
    // (buildLaunchEffortMap) stays the fallback for launches that did not pick
    // one. Null = the Settings → Agents default effort (defaultEffort above).
    launchEffortLow: string | null;
    launchEffortMedium: string | null;
    launchEffortHigh: string | null;
    // The CLI new terminal agents use when the orchestrator doesn't name one.
    // 'ask' = pop the picker every spawn (and the orchestrator naming one does
    // NOT override that — the user asked to be asked).
    launchDefaultCli: LaunchCliOption | 'ask';
    // Auto-answer the folder-trust gate a coding CLI shows the first time it runs
    // in a directory. Every agent gets a fresh worktree, so every spawn hits it.
    launchAlwaysTrustWorkspace: boolean;
    launchAutoApproveAll: boolean;
    // Shell command patterns the Code agent may run without approval (one per line;
    // trailing * = prefix match). See lib/commandAllowlist.ts.
    allowedCommands: string[];
}

export type ThemePref = 'auto' | 'light' | 'dark';

// The left-nav sections. General holds every existing app setting; Agents holds the
// cross-cutting agent defaults (effort, default Code mode); Orchestrator and Launch
// each hold ONE delegating mode's settings (in-app sub-agents / terminal CLIs) —
// they were split out of Agents because that tab had become a pile of orchestrator
// knobs with no home of their own, and Launch needed the same knobs beside its own
// CLI setup. Local servers / API keys / Usage are unchanged.
type SettingsSection =
    | 'general'
    | 'agents'
    | 'orchestrator'
    | 'launch'
    | 'prreview'
    | 'localservers'
    | 'usage'
    | 'apikeys'
    | 'diagnostics';

interface SettingsModalProps {
    open: boolean;
    settings: AppSettings;
    defaults: AppSettings;
    theme: ThemePref;
    onThemeChange: (theme: ThemePref) => void;
    onClose: () => void;
    onSave: (next: AppSettings) => void;
    // Cloud account, surfaced in the sidebar + Usage/API Keys panels. `cloudConfigured`
    // is false in builds without Supabase creds (sign-in is then unavailable). When
    // signed in, `cloudStatus` carries the email/plan/usage; onSignIn opens the
    // dedicated login sheet, onSignOut clears the session.
    cloudConfigured: boolean;
    cloudStatus: CloudAccountStatus | null;
    onSignIn: () => void;
    onSignOut: () => void;
    // The model lists the complexity dropdowns in the Agents tab pick from:
    // local Ollama models + saved cloud models. Both optional so the modal
    // still renders (with empty dropdowns) before models are loaded.
    models?: { id: string; label: string }[];
    cloudModels?: { id: string; label: string }[];
}

const THEME_OPTIONS: { value: ThemePref; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
];

// The composer's modes, in the SAME order — DERIVED from MODE_OPTIONS, never
// hand-listed (this was a hand-written copy, and a mode missing from it can't be
// made the default; the composer's slash palette and typed-command check already
// derive from the one list for the same reason).
const CODE_MODE_OPTIONS: { value: CodeMode; label: string }[] = MODE_OPTIONS.map((option) => ({
    value: option.value,
    label: option.name,
}));
// Every mode value, in order — what the user's "hidden modes" choice is applied to.
const ALL_CODE_MODE_VALUES: CodeMode[] = CODE_MODE_OPTIONS.map((option) => option.value);
// "Agent, Auto, …, or Launch" — the hint under the setting, from the same list.
const CODE_MODE_NAMES_PHRASE = `${CODE_MODE_OPTIONS.slice(0, -1)
    .map((option) => option.label)
    .join(', ')}, or ${CODE_MODE_OPTIONS[CODE_MODE_OPTIONS.length - 1].label}`;

const NAV_ITEMS: { id: SettingsSection; label: string; glyph: React.ReactNode }[] = [
    {
        id: 'general',
        label: 'General',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="2.25" stroke="currentColor" strokeWidth="1.3" />
                <path
                    d="M8 1.5v1.6M8 12.9v1.6M14.5 8h-1.6M3.1 8H1.5M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1M12.6 12.6l-1.1-1.1M4.5 4.5 3.4 3.4"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                />
            </svg>
        ),
    },
    {
        id: 'agents',
        label: 'Agents',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="3" y="6.5" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                <path d="M8 6.5V4.2M6 3.2a2 2 0 0 1 4 0a2 2 0 0 1-4 0Z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <circle cx="6" cy="10" r="0.7" fill="currentColor" />
                <circle cx="10" cy="10" r="0.7" fill="currentColor" />
                <path d="M1.5 9.5v2.5M14.5 9.5v2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
        ),
    },
    {
        id: 'orchestrator',
        label: 'Orchestrator',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                {/* A conductor's spine: one parent node with three children below. */}
                <circle cx="8" cy="3" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <path d="M8 4.6v2.6M3.4 9.9V8.4h9.2v1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <circle cx="3.4" cy="12" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="8" cy="12" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="12.6" cy="12" r="1.6" stroke="currentColor" strokeWidth="1.3" />
            </svg>
        ),
    },
    {
        id: 'launch',
        label: 'Launch',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                    d="M8 1.7c2.1 1.2 3.2 3.4 3.2 5.9 0 1.2-.2 2.3-.6 3.3H5.4c-.4-1-.6-2.1-.6-3.3 0-2.5 1.1-4.7 3.2-5.9Z"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinejoin="round"
                />
                <circle cx="8" cy="6.5" r="1.2" stroke="currentColor" strokeWidth="1.3" />
                <path
                    d="M5.4 10.9 3.9 12.7M10.6 10.9l1.5 1.8M8 11.3v2.4"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                />
            </svg>
        ),
    },
    {
        id: 'prreview',
        label: 'PR Review',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                {/* A pull request: a branch line, and a change flowing back into it. */}
                <circle cx="4" cy="3.4" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="4" cy="12.6" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="12" cy="12.6" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                <path d="M4 5v6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <path d="M12 11V6.4a2 2 0 0 0-2-2H7.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <path d="M9.1 2.9 7.6 4.4l1.5 1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        ),
    },
    {
        id: 'localservers',
        label: 'Local servers',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2.5" width="12" height="4.6" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
                <rect x="2" y="8.9" width="12" height="4.6" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="4.6" cy="4.8" r="0.7" fill="currentColor" />
                <circle cx="4.6" cy="11.2" r="0.7" fill="currentColor" />
                <path d="M11.5 4.8h1M11.5 11.2h1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
        ),
    },
    {
        id: 'apikeys',
        label: 'API keys',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="5" cy="5" r="2.75" stroke="currentColor" strokeWidth="1.3" />
                <path
                    d="M6.9 6.9 13 13M11 11l1.4-1.4M12.4 12.4 14 10.8"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            </svg>
        ),
    },
    {
        id: 'usage',
        label: 'Usage',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M2 13.5h12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <rect x="3" y="8" width="2.4" height="4" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="6.8" y="5" width="2.4" height="7" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="10.6" y="2.5" width="2.4" height="9.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
            </svg>
        ),
    },
    {
        id: 'diagnostics',
        label: 'Diagnostics',
        glyph: (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <circle cx="8" cy="8" r="2.6" stroke="currentColor" strokeWidth="1.3" />
                <path d="M9.9 9.9 13 13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
        ),
    },
];

// ── API Keys: one provider card ───────────────────────────────────────────────
// A single OpenAI-compatible provider: a label, base URL, secret key, and a list
// of model_names. Field edits are held in the parent's list (lifted state) and
// persisted on blur; adding/removing a provider or model persists immediately.
interface ProviderCardProps {
    provider: CustomProvider;
    /** 'local' renders the Local Servers copy: optional key, localhost placeholders. */
    variant?: 'apikey' | 'local';
    /** Validation error shown under the Base URL (Local Servers: non-private host). */
    urlError?: string | null;
    onChangeField: (id: string, field: 'label' | 'baseUrl' | 'apiKey', value: string) => void;
    /** Raw text from the context-window input; the parent parses digits → number|null. */
    onChangeContextLength: (id: string, raw: string) => void;
    onCommit: () => void;
    onRemove: (id: string) => void;
    onAddModel: (id: string, model: string) => void;
    onRemoveModel: (id: string, model: string) => void;
}

const ProviderCard: React.FC<ProviderCardProps> = ({
    provider,
    variant = 'apikey',
    urlError,
    onChangeField,
    onChangeContextLength,
    onCommit,
    onRemove,
    onAddModel,
    onRemoveModel,
}) => {
    const isLocal = variant === 'local';
    const [modelDraft, setModelDraft] = useState('');
    const [revealKey, setRevealKey] = useState(false);

    const addModel = () => {
        const trimmed = modelDraft.trim();
        if (!trimmed) return;
        onAddModel(provider.id, trimmed);
        setModelDraft('');
    };

    return (
        <div className="apikey-card">
            <div className="apikey-card-head">
                <input
                    className="field-input apikey-label-input"
                    type="text"
                    placeholder={isLocal ? 'Server name (e.g. KoboldCPP, LM Studio)' : 'Provider name (e.g. OpenAI, Anthropic)'}
                    value={provider.label}
                    onChange={(event) => onChangeField(provider.id, 'label', event.target.value)}
                    onBlur={onCommit}
                />
                <button
                    type="button"
                    className="apikey-remove"
                    aria-label={isLocal ? 'Remove this server' : 'Remove this API key'}
                    title={isLocal ? 'Remove this server' : 'Remove this API key'}
                    onClick={() => onRemove(provider.id)}
                >
                    Remove
                </button>
            </div>

            <label className="field apikey-field">
                <span className="field-label">Base URL</span>
                <input
                    className="field-input field-textarea-mono"
                    type="text"
                    spellCheck={false}
                    placeholder={isLocal ? 'http://localhost:5001/v1' : 'https://api.openai.com/v1'}
                    value={provider.baseUrl}
                    onChange={(event) => onChangeField(provider.id, 'baseUrl', event.target.value)}
                    onBlur={onCommit}
                />
                <span className="field-hint">
                    {isLocal ? (
                        <>
                            KoboldCPP: <code>http://localhost:5001/v1</code> · LM Studio:{' '}
                            <code>http://localhost:1234/v1</code> · llama.cpp: <code>http://localhost:8080/v1</code>.
                            ChatOSS appends <code>/chat/completions</code>. Localhost / private-network addresses only.
                        </>
                    ) : (
                        <>
                            Include the full path — for most providers that ends in <code>/v1</code> (e.g.{' '}
                            <code>https://ollama.com/v1</code>, <code>https://api.openai.com/v1</code>).
                            ChatOSS appends <code>/chat/completions</code>.
                        </>
                    )}
                </span>
                {urlError && <span className="field-hint field-error">{urlError}</span>}
            </label>

            <label className="field apikey-field">
                <span className="field-label">{isLocal ? 'API key (optional)' : 'API key'}</span>
                <div className="apikey-secret-row">
                    <input
                        className="field-input field-textarea-mono"
                        type={revealKey ? 'text' : 'password'}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder={isLocal ? 'Usually empty for local servers' : 'sk-…'}
                        value={provider.apiKey}
                        onChange={(event) => onChangeField(provider.id, 'apiKey', event.target.value)}
                        onBlur={onCommit}
                    />
                    <button
                        type="button"
                        className="modal-reset apikey-reveal"
                        onClick={() => setRevealKey((v) => !v)}
                    >
                        {revealKey ? 'Hide' : 'Show'}
                    </button>
                </div>
            </label>

            <div className="field apikey-field">
                <span className="field-label">Models</span>
                <span className="field-hint">
                    The model_name(s) this key serves. Each appears in the model picker on every screen.
                </span>
                {provider.models.length > 0 && (
                    <div className="apikey-models">
                        {provider.models.map((model) => (
                            <span key={model} className="apikey-model-chip">
                                {model}
                                <button
                                    type="button"
                                    className="apikey-model-remove"
                                    aria-label={`Remove ${model}`}
                                    onClick={() => onRemoveModel(provider.id, model)}
                                >
                                    ×
                                </button>
                            </span>
                        ))}
                    </div>
                )}
                <div className="apikey-model-add">
                    <input
                        className="field-input field-textarea-mono"
                        type="text"
                        spellCheck={false}
                        placeholder="e.g. gpt-4o"
                        value={modelDraft}
                        onChange={(event) => setModelDraft(event.target.value)}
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
                                addModel();
                            }
                        }}
                    />
                    <button type="button" className="modal-reset" onClick={addModel} disabled={!modelDraft.trim()}>
                        Add model
                    </button>
                </div>
            </div>

            <label className="field apikey-field">
                <span className="field-label">Context window (tokens)</span>
                <input
                    className="field-input field-textarea-mono apikey-context-input"
                    type="text"
                    inputMode="numeric"
                    spellCheck={false}
                    placeholder="131072"
                    value={provider.contextLength ?? ''}
                    onChange={(event) => onChangeContextLength(provider.id, event.target.value)}
                    onBlur={onCommit}
                />
                <span className="field-hint">
                    Sizes the token gauge and history trimming for this key’s models — providers don’t
                    expose it over the API. Leave blank for the 128k default; set it if your models’
                    window is smaller or larger.
                </span>
            </label>
        </div>
    );
};

// ── Diagnostics pane helpers (postmortem cards 1 + 5) ────────────────────────

/** The 8 most recently active NON-live sessions, newest first — the "why did
 *  my card die?" list. A killed session is by definition not live, so without
 *  this list kill attribution never had anywhere to show up. Pure, and shared
 *  between the loader (which sessions to fetch stats for) and the render
 *  (which to display), so the two can never drift apart. */
const recentDeadSessions = (sessions: TerminalSessionMeta[]): TerminalSessionMeta[] =>
    sessions
        .filter((s) => !s.live)
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
        .slice(0, 8);

/** Exit-code label for a non-live session: -1 is an interrupt (the reaper /
 *  a kill), null means nothing was ever recorded (e.g. a previous run's
 *  teardown), anything else is the process's real exit code. */
const deadSessionExitLabel = (session: TerminalSessionMeta): string => {
    if (session.exitCode === null) return 'unknown';
    if (session.exitCode === -1) return 'interrupted';
    return `exit code ${session.exitCode}`;
};

const SettingsModal: React.FC<SettingsModalProps> = ({
    open,
    settings,
    defaults,
    theme,
    onThemeChange,
    onClose,
    onSave,
    cloudConfigured,
    cloudStatus,
    onSignIn,
    onSignOut,
    models,
    cloudModels,
}) => {
    const [draft, setDraft] = useState<AppSettings>(settings);
    const [allowedCommandsText, setAllowedCommandsText] = useState(() =>
        formatAllowedCommandsText(settings.allowedCommands),
    );
    const [activeSection, setActiveSection] = useState<SettingsSection>('general');
    // The user's own API providers, edited as a local draft and persisted live
    // (see the mutation helpers below) — independent of the footer Save, which
    // governs AppSettings. Deep-cloned from the store so edits don't mutate its cache.
    const [providers, setProviders] = useState<CustomProvider[]>([]);
    // The manual Ollama Cloud API key (native `:cloud` models), persisted on its own
    // (lib/ollamaCloud.ts) separately from the OpenAI-compatible providers above.
    // revealOllamaKey toggles the password field like each provider card's key input.
    const [ollamaCloudKey, setOllamaCloudKey] = useState('');
    const [revealOllamaKey, setRevealOllamaKey] = useState(false);
    // RC-5: the newest automatic backup's timestamp (null = none yet), shown in
    // the General panel so a 7-week-stale backup can never go unnoticed again.
    const [lastBackupAt, setLastBackupAt] = useState<number | null>(null);
    // Update check is app-wide (shared singleton); reading it here just surfaces
    // the current status + a manual re-check in Settings, alongside the dock's
    // Update button.
    const { state: update, checkNow, startUpdate } = useUpdateCheck();

    // Reset the draft to the live settings each time the modal opens.
    useEffect(() => {
        if (open) {
            setDraft(settings);
            setAllowedCommandsText(formatAllowedCommandsText(settings.allowedCommands));
        }
    }, [open, settings]);

    // RC-5: read the last-backup timestamp when the modal opens.
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        void dbLastBackup()
            .then((ts) => {
                if (!cancelled) setLastBackupAt(ts);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [open]);

    // Load the API providers (async, from the app-data store) when the modal opens.
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        void loadProviders().then((list) => {
            if (!cancelled) setProviders(list.map((p) => ({ ...p, models: [...p.models] })));
        });
        return () => {
            cancelled = true;
        };
    }, [open]);

    // Load the manual Ollama Cloud API key (async, from the app-data store) when the modal opens.
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        void loadOllamaCloudKey().then((key) => {
            if (!cancelled) setOllamaCloudKey(key);
        });
        return () => {
            cancelled = true;
        };
    }, [open]);

    // ── `chatoss launch` (local model server) ────────────────────────────────
    // Probed when the modal opens: shows the server's port + active model, and
    // surfaces the PATH installer for the `chatoss` command. Off-desktop this
    // stubs to a "not running" status (launchServer.ts handles the no-op).
    const [launchStatus, setLaunchStatus] = useState<LaunchServerStatus | null>(null);
    const [launchInstallMessage, setLaunchInstallMessage] = useState<string | null>(null);
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        void launchServerStatus().then((status) => {
            if (!cancelled) setLaunchStatus(status);
        });
        return () => {
            cancelled = true;
        };
    }, [open]);
    const installChatoss = () => {
        void installChatossCli()
            .then((message) => setLaunchInstallMessage(message))
            .catch((error: unknown) => setLaunchInstallMessage(String(error)));
    };

    // ── Diagnostics (postmortem cards 1 + 5) ─────────────────────────────────
    // The captured webview error log (newest first) + per-terminal-session
    // stats. Loaded when the pane opens; the Refresh button re-reads both.
    const [debugErrors, setDebugErrors] = useState<StoredDebugError[]>([]);
    const [terminalSessions, setTerminalSessions] = useState<TerminalSessionMeta[]>([]);
    const [sessionStats, setSessionStats] = useState<Record<string, TerminalSessionStats>>({});
    const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
    const [diagnosticsNotice, setDiagnosticsNotice] = useState<string | null>(null);

    // 🔴 Bounded (scripts/check-unraced-invokes.mjs guards this): this pane
    // exists to diagnose a wedged terminal bridge, so ITS OWN reads of that
    // bridge must never be the thing that hangs — a wedged
    // listTerminalSessions/terminalSessionStats must surface as "the bridge
    // isn't answering", not as a "Loading…" button that never comes back.
    const DIAGNOSTICS_TIMEOUT_MS = 10_000;
    const wedgedBridgeNotice = `The terminal bridge did not answer within ${Math.round(DIAGNOSTICS_TIMEOUT_MS / 1000)}s — it may be wedged. The error log above is still current.`;

    const loadDiagnostics = () => {
        if (!open) return;
        setDiagnosticsLoading(true);
        setDiagnosticsNotice(null);

        // The error log and the session list are fetched INDEPENDENTLY (not
        // Promise.all): a wedged terminal bridge must never keep the error
        // log — the one surface that still works when the bridge itself is
        // what's broken — from ever rendering.
        let pending = 2;
        const oneFlowDone = () => {
            pending -= 1;
            if (pending === 0) setDiagnosticsLoading(false);
        };

        void listDebugErrors(200)
            .then((errors) => setDebugErrors(errors))
            .catch((error: unknown) => setDiagnosticsNotice(`Could not load the error log: ${String(error)}`))
            .finally(oneFlowDone);

        void (async () => {
            try {
                const sessions = await raceTimeout(listTerminalSessionsBridge(), DIAGNOSTICS_TIMEOUT_MS);
                if (sessions === ABORTED || sessions === TIMED_OUT) {
                    setDiagnosticsNotice(wedgedBridgeNotice);
                    return;
                }
                setTerminalSessions(sessions);

                // Stats for the live sessions (what's happening right now) and
                // the 8 most recent dead ones (why did my card die?) — same
                // raced read either way, and one timeout stops the whole sweep
                // rather than hammering an already-wedged bridge session by
                // session.
                const toFetch = [...sessions.filter((s) => s.live), ...recentDeadSessions(sessions)];
                const stats: Record<string, TerminalSessionStats> = {};
                for (const session of toFetch) {
                    try {
                        const stat = await raceTimeout(terminalSessionStats(session.id), DIAGNOSTICS_TIMEOUT_MS);
                        if (stat === ABORTED || stat === TIMED_OUT) {
                            setDiagnosticsNotice(wedgedBridgeNotice);
                            break; // stop fetching further stats — the bridge isn't answering
                        }
                        stats[session.id] = stat;
                    } catch {
                        /* a session that exited mid-read just has no stats row */
                    }
                }
                setSessionStats(stats);
            } catch (error) {
                setDiagnosticsNotice(`Could not load terminal sessions: ${String(error)}`);
            } finally {
                oneFlowDone();
            }
        })();
    };
    useEffect(() => {
        if (open) loadDiagnostics();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);
    const clearErrors = () => {
        // The error log is the evidence the rest of this pane relies on —
        // confirm before destroying it (FileTree.tsx uses window.confirm the
        // same way for a delete).
        if (!window.confirm('Clear the captured error log? This removes the evidence the diagnostics rely on.')) return;
        void clearDebugErrors()
            .then(() => listDebugErrors(200))
            .then((remaining) => {
                setDebugErrors(remaining);
                // clearDebugErrors swallows its own failures (best-effort), so
                // the only honest way to know it worked is to re-read.
                setDiagnosticsNotice(remaining.length === 0 ? 'Error log cleared.' : 'Could not clear the error log.');
            });
    };

    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open, onClose]);

    if (!open) return null;

    const isPaid = !!cloudStatus && cloudStatus.tier.id !== 'free';
    // BYOK lifetime device-limit state (from /api/me/status): a lifetime-unlock
    // owner whose device is beyond the unlock's device limit is soft-locked as
    // Free. The panels below branch on this to EXPLAIN the lock (the user did
    // pay) instead of showing the bare Free view / an upgrade prompt.
    const byokOverLimit = cloudStatus?.byok?.overLimit === true;
    const byokDeviceLimit = cloudStatus?.byok?.deviceLimit ?? 3;
    const byokDeviceCount = cloudStatus?.byok?.deviceCount ?? byokDeviceLimit;
    const openAccount = () => void openExternal(`${getWebUrl()}/account`);
    // Device management for a BYOK lifetime unlock (freeing a slot) lives on
    // the web account page's Billing tab.
    const openBilling = () => void openExternal(`${getWebUrl()}/account?tab=billing`);

    // ── API-key mutations (persist live) ──────────────────────────────────────
    const persistProviders = (next: CustomProvider[]) => {
        setProviders(next);
        void saveProviders(next);
    };
    const changeField = (id: string, field: 'label' | 'baseUrl' | 'apiKey', value: string) =>
        setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, [field]: value } : p)));
    // Digits only → positive int, else null (= "use the 128k default"). Kept as a
    // number|null in state so the saved JSON matches what apiKeys.ts normalizes.
    const changeContextLength = (id: string, raw: string) => {
        const digits = raw.replace(/[^\d]/g, '');
        const parsed = digits ? parseInt(digits, 10) : NaN;
        const value = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, contextLength: value } : p)));
    };
    const commitProviders = () => void saveProviders(providers);
    const addProvider = () => persistProviders([...providers, newProvider()]);
    const addLocalServer = () => persistProviders([...providers, newProvider(true)]);
    const removeProvider = (id: string) => persistProviders(providers.filter((p) => p.id !== id));
    const addModel = (id: string, model: string) =>
        persistProviders(
            providers.map((p) =>
                p.id === id && !p.models.includes(model) ? { ...p, models: [...p.models, model] } : p,
            ),
        );
    const removeModel = (id: string, model: string) =>
        persistProviders(providers.map((p) => (p.id === id ? { ...p, models: p.models.filter((m) => m !== model) } : p)));

    // ── Sidebar account block (bottom of the nav) ─────────────────────────────
    const renderAccount = () => {
        if (!cloudConfigured) {
            return (
                <div className="settings-nav-account">
                    <span className="settings-account-name">Account</span>
                    <span className="field-hint">Cloud sign-in isn’t available in this build.</span>
                </div>
            );
        }
        if (cloudStatus) {
            return (
                <div className="settings-nav-account">
                    <span className="settings-account-name" title={cloudStatus.email ?? undefined}>
                        {cloudStatus.email ?? 'Signed in'}
                    </span>
                    <span className="field-hint">
                        {/* An over-limit lifetime device reports plan 'free' — label
                            the real situation instead of a misleading "Free plan". */}
                        {byokOverLimit ? 'BYOK lifetime — device limit reached' : `${cloudStatus.tier.name} plan`}
                    </span>
                    <button type="button" className="modal-cancel settings-account-btn" onClick={onSignOut}>
                        Sign out
                    </button>
                </div>
            );
        }
        return (
            <div className="settings-nav-account">
                <span className="settings-account-name">Not signed in</span>
                <span className="field-hint">Local Ollama stays free.</span>
                <button type="button" className="modal-save settings-account-btn" onClick={onSignIn}>
                    Sign in
                </button>
            </div>
        );
    };

    // ── Panel: Launch (run claude code / opencode / codex on ChatOSS models) ───
    const renderLaunch = () => (
        <div className="settings-panel-inner">
            <h2 className="settings-panel-title">Launch</h2>
            <div className="field">
                <span className="field-label">Local model server</span>
                <span className="field-hint">
                    {launchStatus?.running
                        ? `Running on 127.0.0.1:${launchStatus.port} while ChatOSS is open — model: ${
                              launchStatus.model ?? 'none selected yet'
                          }${launchStatus.modelOverride ? ` (pinned: ${launchStatus.modelOverride})` : ''}.`
                        : 'Starts with the app — the server runs whenever ChatOSS is open.'}
                </span>
                {/* 🔴 A real primary BUTTON. This used to reuse `.modal-reset` — the
                    ghost style the destructive "Reset to defaults" control uses — so
                    the one action on this panel that a user MUST click (Launch mode
                    cannot start any CLI without the chatoss command) read as a
                    tertiary link and was routinely missed. */}
                <div className="field-row-actions" style={{ marginTop: '0.5rem' }}>
                    <button type="button" className="modal-save settings-install-btn" onClick={installChatoss}>
                        Install chatoss command
                    </button>
                </div>
                {launchInstallMessage && (
                    <span className="field-hint" style={{ display: 'block', marginTop: '0.25rem' }}>
                        {launchInstallMessage}
                    </span>
                )}
            </div>

            <div className="field">
                <span className="field-label">How it works</span>
                <span className="field-hint">
                    Optionally add <code>--model {'<name>'}</code> to a launch command to start with a specific
                    ChatOSS model, or leave it out and pick one from your models when the CLI launches.
                </span>
            </div>

            <div className="field">
                <span className="field-label">
                    <code>chatoss launch claude</code>
                </span>
                <span className="field-hint">
                    Runs Anthropic’s Claude Code with <code>ANTHROPIC_BASE_URL</code> pointed at the local server.
                    Requires the <code>claude</code> CLI (<code>npm install -g @anthropic-ai/claude-code</code>).
                    <code>chatoss launch claude-code</code> still works — it is an alias for <code>claude</code>.
                </span>
            </div>

            <div className="field">
                <span className="field-label">
                    <code>chatoss launch opencode</code>
                </span>
                <span className="field-hint">
                    Runs OpenCode with a ChatOSS provider wired into its config. Requires the <code>opencode</code>{' '}
                    CLI (install from opencode.ai).
                </span>
            </div>

            <div className="field">
                <span className="field-label">
                    <code>chatoss launch codex</code>
                </span>
                <span className="field-hint">
                    Runs OpenAI’s Codex with its model provider pointed at the local server. Requires the{' '}
                    <code>codex</code> CLI (<code>npm install -g @openai/codex</code>).
                </span>
            </div>

            {/* ── Launch mode (the terminal orchestrator) ──────────────────────
                Everything above describes the `chatoss launch` command a user can
                type themselves. Everything below is how LAUNCH MODE in the Code app
                drives those same CLIs on the user's behalf — which one it reaches
                for, and which model it pins each one to. Same shape as the
                Orchestrator tab (one shared component), so the two read alike. */}
            <h3 className="settings-panel-subtitle">Launch mode</h3>
            <p className="field-hint" style={{ marginBottom: '0.75rem' }}>
                Launch mode in the Code app delegates to these CLIs: it starts each one in its own terminal and its
                own git worktree, watches all of them, and merges the finished work. These settings decide which CLI
                it reaches for and which model each one runs on.
            </p>

            <label className="field">
                <span className="field-label">Default coding CLI</span>
                <span className="field-hint">
                    Which CLI a new terminal agent uses when the Launch agent doesn&rsquo;t name one. &ldquo;Ask every
                    time&rdquo; pops a picker at each spawn — pick a default once you know which one you prefer.
                </span>
                <select
                    className="field-input"
                    value={draft.launchDefaultCli}
                    onChange={(event) => {
                        const next = event.target.value as LaunchCliOption | 'ask';
                        const direct = next !== 'ask' && launchCliFlavor(next).direct;
                        setDraft({
                            ...draft,
                            launchDefaultCli: next,
                            // 🔴 A direct CLI owns its models (its own sign-in and
                            // picker), so the ChatOSS model switches below cannot
                            // apply — force them OFF so a stale ON can't survive a
                            // save while the UI shows them unavailable.
                            ...(direct ? { launchAlwaysDefaultModel: false, launchAutoSelectModels: false } : {}),
                        });
                    }}
                >
                    <option value="ask">Ask every time</option>
                    {/* 🔴 ChatOSS-wrapped flavors FIRST, direct flavors LAST —
                        the owner's explicit ordering. Direct runs the CLI's own
                        sign-in and models (e.g. a Claude membership) with no
                        ChatOSS model redirect. */}
                    <optgroup label="ChatOSS models">
                        {LAUNCH_CLI_OPTIONS.filter((cli) => !cli.directOf).map((cli) => (
                            <option key={cli.id} value={cli.id}>
                                {cli.label}
                            </option>
                        ))}
                    </optgroup>
                    <optgroup label="Direct (own sign-in & models)">
                        {LAUNCH_CLI_OPTIONS.filter((cli) => cli.directOf).map((cli) => (
                            <option key={cli.id} value={cli.id}>
                                {cli.label}
                            </option>
                        ))}
                    </optgroup>
                </select>
            </label>

            <div className="field">
                <span className="field-label">Direct CLI launches</span>
                <span className="field-hint">
                    The <em>(direct)</em> choices run <code>opencode</code>, <code>claude</code> or <code>codex</code>{' '}
                    themselves — no <code>chatoss launch</code> wrapper, no model redirect. The CLI uses its own account
                    and models: a Claude membership, a ChatGPT plan, or whatever the CLI is signed into. ChatOSS cannot
                    pin their model — the CLI&rsquo;s own picker decides. It does pass the reasoning effort, for that
                    session only: Claude Code gets <code>--effort</code> and Codex gets{' '}
                    <code>model_reasoning_effort</code> (Max becomes Codex&rsquo;s <code>xhigh</code>). OpenCode has no
                    effort switch, so its own model variant decides.
                </span>
            </div>

            <label className="field field-row">
                <span>
                    <span className="field-label">Always trust the agent&rsquo;s worktree</span>
                    <span className="field-hint">
                        Coding CLIs ask &ldquo;do you trust this folder?&rdquo; the first time they run somewhere new.
                        Every agent gets its own fresh git worktree, so every single spawn hits that dialog. Leave this
                        on and Launch answers it — the worktree is a copy of the project you already opened and asked
                        the agent to work in. Turn it off and the agent waits for you to answer it in its terminal.
                    </span>
                </span>
                <input
                    type="checkbox"
                    checked={draft.launchAlwaysTrustWorkspace}
                    onChange={(event) => setDraft({ ...draft, launchAlwaysTrustWorkspace: event.target.checked })}
                />
            </label>

            <label className="field field-row">
                <span>
                    <span className="field-label">Auto-approve everything terminal agents ask</span>
                    <span className="field-hint">
                        Terminal agents always run in <strong>auto mode</strong>: they approve their own file edits, so
                        they never stall on &ldquo;do you want to make this edit?&rdquo; with nobody watching. They
                        still <strong>ask before running commands</strong>, and when one does, it appears in this
                        chat for you to approve or decline &mdash; the Launch agent then answers the terminal for you.
                        Turn this on and each agent approves its own commands too, so it never stops for anything.
                        Every agent works in its own throwaway git worktree on its own branch, which is what makes
                        that defensible &mdash; but it does mean an agent can run any command it decides to.
                    </span>
                </span>
                <input
                    type="checkbox"
                    checked={draft.launchAutoApproveAll}
                    onChange={(event) => setDraft({ ...draft, launchAutoApproveAll: event.target.checked })}
                />
            </label>

            {renderDelegationModelFields({
                noun: 'terminal agents',
                singular: 'terminal agent',
                alwaysKey: 'launchAlwaysDefaultModel',
                autoKey: 'launchAutoSelectModels',
                lowKey: 'launchModelLow',
                mediumKey: 'launchModelMedium',
                highKey: 'launchModelHigh',
                effortKeys: { low: 'launchEffortLow', medium: 'launchEffortMedium', high: 'launchEffortHigh' },
                // 🔴 Say where it is applied. A coding CLI has its own reasoning
                // settings, so a user could reasonably assume this fights with them
                // — it does not: the effort travels with each launch (chatoss
                // launch --effort) and rides on the request the LOCAL SERVER
                // makes to the model. Two tiers on the SAME model keep their own
                // depths — the map is only the fallback for hand-typed launches.
                effortHint:
                    'Reasoning effort for this tier, carried by each launched agent (chatoss launch --effort) and applied by the local launch server to its requests. Blank = the default effort level (Settings → Agents). Takes effect for ChatOSS cloud and Ollama models (local and :cloud); a model that cannot reason simply runs without it.',
                effortBlankLabel: '(use default effort)',
                // 🔴 A DIRECT default CLI owns its models — the CLI's own sign-in
                // and picker decide, and ChatOSS cannot enumerate or pin them —
                // so both model switches are forced OFF and dimmed. The owner's
                // rule: never offer a ChatOSS model choice that cannot apply.
                disabled: draft.launchDefaultCli !== 'ask' && launchCliFlavor(draft.launchDefaultCli).direct,
                disabledHint:
                    'Not available for a direct CLI — it runs with its own sign-in and models, so ChatOSS cannot choose its model. Pick a ChatOSS-wrapped CLI above to use this.',
            })}
        </div>
    );

    // ── Panel: General (every existing app setting) ───────────────────────────
    const renderGeneral = () => (
        <div className="settings-panel-inner">
            {(() => {
                const busy =
                    update.status === 'downloading' ||
                    update.status === 'installing' ||
                    update.status === 'ready';
                const pct =
                    update.downloadProgress != null ? `${Math.round(update.downloadProgress)}%` : '';
                return (
                    <div className="field field-row">
                        <span>
                            <span className="field-label">Updates</span>
                            <span className="field-hint">
                                {update.currentVersion
                                    ? `Current version ${update.currentVersion}.`
                                    : 'Version check runs in the packaged app.'}{' '}
                                {update.status === 'available' &&
                                    update.latestVersion &&
                                    `ChatOSS ${update.latestVersion} is available.`}
                                {update.status === 'upToDate' && 'You’re up to date.'}
                                {update.status === 'checking' && 'Checking…'}
                                {update.status === 'downloading' &&
                                    `Downloading ChatOSS ${update.latestVersion ?? ''} ${pct}…`}
                                {update.status === 'installing' && 'Installing…'}
                                {update.status === 'ready' && 'Restarting into the new version…'}
                                {update.status === 'error' && (update.error || 'Check failed.')}
                            </span>
                        </span>
                        <div className="field-row-actions">
                            <button
                                type="button"
                                className="modal-reset"
                                onClick={checkNow}
                                disabled={update.status === 'checking' || busy}
                            >
                                {update.status === 'checking' ? 'Checking…' : 'Check now'}
                            </button>
                            {(update.status === 'available' ||
                                (update.status === 'error' && !!update.latestVersion)) && (
                                <button type="button" className="modal-save" onClick={() => startUpdate()}>
                                    {update.status === 'error' ? 'Retry update' : 'Download & install'}
                                </button>
                            )}
                            {busy && (
                                <button type="button" className="modal-save" disabled>
                                    {update.status === 'downloading'
                                        ? `Downloading ${pct}`
                                        : update.status === 'installing'
                                          ? 'Installing…'
                                          : 'Restarting…'}
                                </button>
                            )}
                        </div>
                    </div>
                );
            })()}

            <div className="field">
                <span className="field-label">Build</span>
                <span className="field-hint">
                    {buildFingerprintLine()}. This is the build fingerprint — the first thing to
                    report for any bug: dev and the packaged app are different programs (see the
                    opencode-terminal-freeze postmortem).
                </span>
            </div>

            <div className="field">
                <span className="field-label">Backups</span>
                <span className="field-hint">
                    {lastBackupAt === null
                        ? 'No automatic backup yet — the first one runs within a day of launch.'
                        : `Last automatic backup ${new Date(lastBackupAt).toLocaleString()}.`}{' '}
                    Backups are one self-contained file (VACUUM INTO), rotated to the newest 14.
                </span>
            </div>

            <div className="field">
                <span className="field-label">Appearance</span>
                <span className="field-hint">Auto follows your system setting.</span>
                <div className="segmented" role="radiogroup" aria-label="Appearance">
                    {THEME_OPTIONS.map((option) => (
                        <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={theme === option.value}
                            className={`seg ${theme === option.value ? 'active' : ''}`}
                            onClick={() => onThemeChange(option.value)}
                        >
                            {option.label}
                        </button>
                    ))}
                </div>
            </div>

            <label className="field">
                <span className="field-label">System prompt</span>
                <span className="field-hint">Sent at the start of every conversation.</span>
                <textarea
                    className="field-textarea field-textarea--sm"
                    rows={2}
                    value={draft.systemPrompt}
                    onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })}
                />
            </label>

            <label className="field">
                <span className="field-label">Always-allowed shell commands (Code agent)</span>
                <span className="field-hint">
                    One pattern per line. Trailing * matches any command starting with that prefix (e.g.{' '}
                    <code>git status*</code>, <code>gh *</code>). Matching commands run without the Approve/Deny
                    prompt.
                </span>
                <textarea
                    className="field-textarea field-textarea-mono"
                    rows={8}
                    spellCheck={false}
                    value={allowedCommandsText}
                    onChange={(event) => setAllowedCommandsText(event.target.value)}
                />
                <button
                    type="button"
                    className="modal-reset"
                    style={{ marginTop: '0.5rem' }}
                    onClick={() => setAllowedCommandsText(formatAllowedCommandsText(DEFAULT_ALLOWED_COMMANDS))}
                >
                    Restore git/gh defaults
                </button>
            </label>

        </div>
    );

    // ── The delegation model-selection fields, shared by Orchestrator + Launch ──
    //
    // 🔴 ONE component, two tabs. These fields were about to be copy-pasted into
    // the Launch tab, which is the exact bug class AGENTS.md records for the
    // chat-props bundles ("it WAS six copies … one mistake, six identical bugs"):
    // a later fix to the mutual-exclusion logic would have landed in one copy and
    // not the other, and the two tabs would silently disagree about what "auto-
    // select" means. The two modes differ only in WHICH KEYS they write and
    // how a per-tier EFFORT is applied and described (in-app sub-agents run it
    // on the ChatOSS engine; terminal agents carry it per launch and the local
    // launch server applies it), so both are parameters rather than forks.
    const renderDelegationModelFields = (opts: {
        /** What the delegated workers are called, PLURAL ("sub-agents"). */
        noun: string;
        /** The same noun, SINGULAR ("sub-agent"). Passed explicitly rather than
         *  derived by stripping an "s": "auto-select terminal agents models" is
         *  what derivation produced, and a grammar rule that happens to work for
         *  two words is a rule waiting to be wrong for the third. */
        singular: string;
        /** Setting keys this tab writes. */
        alwaysKey: 'orchestratorAlwaysDefaultModel' | 'launchAlwaysDefaultModel';
        autoKey: 'orchestratorAutoSelectModels' | 'launchAutoSelectModels';
        lowKey: 'subagentModelLow' | 'launchModelLow';
        mediumKey: 'subagentModelMedium' | 'launchModelMedium';
        highKey: 'subagentModelHigh' | 'launchModelHigh';
        /** Effort keys for the three tiers. Both tabs have them now — Launch's are
         *  applied server-side by the local launch server rather than by the CLI. */
        effortKeys?: {
            low: 'subagentEffortLow' | 'launchEffortLow';
            medium: 'subagentEffortMedium' | 'launchEffortMedium';
            high: 'subagentEffortHigh' | 'launchEffortHigh';
        };
        /** Extra note under each effort dropdown, when the mechanism needs saying. */
        effortHint?: string;
        /** What the blank effort option is called — the two modes fall back
         *  differently (Launch: the Settings default effort). */
        effortBlankLabel?: string;
        /** When true, the two selection switches are forced OFF and dimmed: the
         *  delegated workers own their models (a direct CLI's own sign-in and
         *  picker), so no ChatOSS model choice can apply. The tier dropdowns
         *  hide too — they only exist to feed the auto-select switch. */
        disabled?: boolean;
        /** The hint shown in place of the normal one while disabled. */
        disabledHint?: string;
        /** The "one model for all of them" mode's switch + model keys. Passed by
         *  the Orchestrator tab only — Launch omits both and the two fields do not
         *  render (a terminal agent's model is the CLI's own concern). */
        fixedSwitchKey?: 'orchestratorFixedSubagentModel';
        fixedModelKey?: 'subagentFixedModel';
    }) => {
        // Destructured into consts so the narrowing survives into the onClick
        // closures below (a narrowed property of a mutable parameter object is
        // widened again inside a callback).
        const { fixedSwitchKey, fixedModelKey } = opts;
        // The model options the complexity dropdowns pick from: local Ollama
        // models + saved cloud models (cloud ids never collide with local tags).
        // Empty when no models are loaded yet.
        const modelOptions = [...(models ?? []), ...(cloudModels ?? [])];
        // The three selection modes are MUTUALLY EXCLUSIVE: turning one ON clears
        // the others; turning one OFF leaves the others alone (so all three OFF =
        // always ask with the picker card). One helper rather than three hand-
        // written spreads — a copy that forgets to clear the third mode is exactly
        // how two modes end up "on" at once and the engine silently picks one.
        const setMode = (mode: 'always' | 'auto' | 'fixed', next: boolean) => {
            setDraft((d) => {
                const updated: AppSettings = { ...d };
                if (next) {
                    if (mode !== 'always') updated[opts.alwaysKey] = false;
                    if (mode !== 'auto') updated[opts.autoKey] = false;
                    if (mode !== 'fixed' && fixedSwitchKey) updated[fixedSwitchKey] = false;
                }
                if (mode === 'always') updated[opts.alwaysKey] = next;
                else if (mode === 'auto') updated[opts.autoKey] = next;
                else if (fixedSwitchKey) updated[fixedSwitchKey] = next;
                return updated;
            });
        };
        const TIERS = [
            {
                label: 'Low',
                modelKey: opts.lowKey,
                effortKey: opts.effortKeys?.low,
                hint: 'One-file tweaks, small bug fixes, tiny refactors, simple tests.',
            },
            {
                label: 'Medium',
                modelKey: opts.mediumKey,
                effortKey: opts.effortKeys?.medium,
                hint: 'Multi-file features, new screens, moderate refactors.',
            },
            {
                label: 'High',
                modelKey: opts.highKey,
                effortKey: opts.effortKeys?.high,
                hint: 'Architectural changes, complex algorithms, cross-cutting refactors.',
            },
        ] as const;
        return (
            <>
                <label className={`field ${opts.disabled ? 'field--unavailable' : ''}`}>
                    <div className="field-row">
                        <span className="field-label">Always use this chat&rsquo;s model for {opts.noun}</span>
                    </div>
                    <span className="field-hint">
                        {opts.disabled
                            ? opts.disabledHint
                            : `When ON, every ${opts.singular} uses the chat&rsquo;s own model without asking.
                        When OFF, each spawn pops a card letting you pick (the chat&rsquo;s model pre-selected).`}
                    </span>
                    <button
                        type="button"
                        role="switch"
                        aria-checked={opts.disabled ? false : draft[opts.alwaysKey]}
                        className={`switch ${!opts.disabled && draft[opts.alwaysKey] ? 'on' : ''}`}
                        disabled={opts.disabled}
                        onClick={() => setMode('always', !draft[opts.alwaysKey])}
                    >
                        <span className="switch-knob" />
                    </button>
                </label>

                {fixedSwitchKey && fixedModelKey && (
                    <>
                        <label className={`field ${opts.disabled ? 'field--unavailable' : ''}`}>
                            <div className="field-row">
                                <span className="field-label">Always use a specific model for {opts.noun}</span>
                            </div>
                            <span className="field-hint">
                                {opts.disabled
                                    ? opts.disabledHint
                                    : `When ON, every ${opts.singular} runs on the model you pick below — no matter how complex
                                the task looks, and even when this chat orchestrates with a different model. That is the point:
                                a big model can orchestrate while every worker runs on a cheaper (or simply different) one.
                                The picker card is skipped.`}
                            </span>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={opts.disabled ? false : draft[fixedSwitchKey]}
                                className={`switch ${!opts.disabled && draft[fixedSwitchKey] ? 'on' : ''}`}
                                disabled={opts.disabled}
                                onClick={() => setMode('fixed', !draft[fixedSwitchKey])}
                            >
                                <span className="switch-knob" />
                            </button>
                        </label>

                        {draft[fixedSwitchKey] && !opts.disabled && (
                            <label className="field">
                                <span className="field-label">{opts.singular[0].toUpperCase() + opts.singular.slice(1)} model</span>
                                <span className="field-hint">
                                    The model every {opts.singular} runs on. Blank = use the picker card. Effort follows
                                    the model&rsquo;s own default, then the default effort level (Settings &rarr; Agents).
                                </span>
                                <select
                                    className="field-input"
                                    value={draft[fixedModelKey] ?? ''}
                                    onChange={(event) =>
                                        setDraft({ ...draft, [fixedModelKey]: event.target.value || null })
                                    }
                                >
                                    <option value="">(use picker card)</option>
                                    {modelOptions.map((m) => (
                                        <option key={m.id} value={m.id}>
                                            {m.label}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                    </>
                )}

                <label className={`field ${opts.disabled ? 'field--unavailable' : ''}`}>
                    <div className="field-row">
                        <span className="field-label">Auto-select {opts.singular} models by complexity</span>
                    </div>
                    <span className="field-hint">
                        {opts.disabled
                            ? opts.disabledHint
                            : `When ON, the model for each ${opts.singular} is picked automatically from how
                        complex the task looks, using the mapping below. When OFF (or when a level has no model set),
                        the picker card appears instead.`}
                    </span>
                    <button
                        type="button"
                        role="switch"
                        aria-checked={opts.disabled ? false : draft[opts.autoKey]}
                        className={`switch ${!opts.disabled && draft[opts.autoKey] ? 'on' : ''}`}
                        disabled={opts.disabled}
                        onClick={() => setMode('auto', !draft[opts.autoKey])}
                    >
                        <span className="switch-knob" />
                    </button>
                </label>

                {draft[opts.autoKey] &&
                    !opts.disabled &&
                    TIERS.map((tier) => (
                        <React.Fragment key={tier.label}>
                            <label className="field">
                                <span className="field-label">{tier.label} complexity model</span>
                                <span className="field-hint">{tier.hint} Blank = use the picker card.</span>
                                <select
                                    className="field-input"
                                    value={draft[tier.modelKey] ?? ''}
                                    onChange={(event) =>
                                        setDraft({ ...draft, [tier.modelKey]: event.target.value || null })
                                    }
                                >
                                    <option value="">(use picker card)</option>
                                    {modelOptions.map((m) => (
                                        <option key={m.id} value={m.id}>
                                            {m.label}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {tier.effortKey && (
                                <label className="field">
                                    <span className="field-label">{tier.label} complexity effort</span>
                                    <span className="field-hint">
                                        {opts.effortHint ??
                                            'Reasoning effort for this tier. Blank = the model’s default, then the global default effort.'}
                                    </span>
                                    <select
                                        className="field-input"
                                        value={draft[tier.effortKey] ?? ''}
                                        onChange={(event) =>
                                            setDraft({ ...draft, [tier.effortKey!]: event.target.value || null })
                                        }
                                    >
                                        <option value="">{opts.effortBlankLabel ?? '(use model default)'}</option>
                                        <option value="low">Low</option>
                                        <option value="medium">Medium</option>
                                        <option value="high">High</option>
                                        <option value="max">Max</option>
                                    </select>
                                </label>
                            )}
                        </React.Fragment>
                    ))}
            </>
        );
    };

    // ── Panel: Orchestrator (Orchestrate mode's in-app sub-agents) ───────────
    const renderOrchestrator = () => (
        <div className="settings-panel-inner">
            <h2 className="settings-panel-title">Orchestrator</h2>
            <p className="field-hint" style={{ marginBottom: '0.75rem' }}>
                Orchestrate mode delegates to sub-agents inside ChatOSS — each one a fresh Code conversation running
                in its own git worktree. These settings decide which model each sub-agent runs on. For the terminal
                CLIs Launch mode drives instead, see the Launch tab.
            </p>
            {renderDelegationModelFields({
                noun: 'sub-agents',
                singular: 'sub-agent',
                alwaysKey: 'orchestratorAlwaysDefaultModel',
                autoKey: 'orchestratorAutoSelectModels',
                // The third mode: one fixed model for every sub-agent, whatever the
                // orchestrator itself runs on. Orchestrator-only — Launch omits it.
                fixedSwitchKey: 'orchestratorFixedSubagentModel',
                fixedModelKey: 'subagentFixedModel',
                lowKey: 'subagentModelLow',
                mediumKey: 'subagentModelMedium',
                highKey: 'subagentModelHigh',
                effortKeys: { low: 'subagentEffortLow', medium: 'subagentEffortMedium', high: 'subagentEffortHigh' },
            })}
        </div>
    );

    // ── Panel: Agents (the CROSS-CUTTING agent defaults) ─────────────────────
    // Per-mode delegation settings live in their own tabs (Orchestrator, Launch)
    // — this tab is only for things that apply to every Code chat.
    const renderAgents = () => {
        return (
            <div className="settings-panel-inner">
                <h2 className="settings-panel-title">Agents</h2>

                <div className="field">
                    <span className="field-label">Default effort level</span>
                    <span className="field-hint">
                        Reasoning effort used by thinking models when a chat hasn&rsquo;t set its own — including
                        Orchestrate sub-agents and Launch terminal agents that no tier or setup card gave another.
                        Default: High.
                    </span>
                    <div className="segmented" role="radiogroup" aria-label="Default effort level">
                        {(['low', 'medium', 'high', 'max'] as ThinkLevel[]).map((level) => (
                            <button
                                key={level}
                                type="button"
                                role="radio"
                                aria-checked={draft.defaultEffort === level}
                                className={`seg ${draft.defaultEffort === level ? 'active' : ''}`}
                                onClick={() => setDraft({ ...draft, defaultEffort: level })}
                            >
                                {level[0].toUpperCase() + level.slice(1)}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="field">
                    <span className="field-label">Default Code mode</span>
                    <span className="field-hint">The mode new Code chats start in ({CODE_MODE_NAMES_PHRASE}).</span>
                    <div className="segmented" role="radiogroup" aria-label="Default Code mode">
                        {/* Only the modes still in the selector can be the default (the default can never be
                            hidden: ModeVisibilityField locks its checkbox). */}
                        {CODE_MODE_OPTIONS.filter((option) =>
                            visibleModes(ALL_CODE_MODE_VALUES, draft.hiddenCodeModes, { keep: draft.defaultCodeMode }).includes(option.value),
                        ).map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={draft.defaultCodeMode === option.value}
                                className={`seg ${draft.defaultCodeMode === option.value ? 'active' : ''}`}
                                onClick={() => setDraft({ ...draft, defaultCodeMode: option.value })}
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                </div>

                <ModeVisibilityField
                    hidden={draft.hiddenCodeModes ?? []}
                    defaultMode={draft.defaultCodeMode}
                    onChange={(hiddenCodeModes) => setDraft({ ...draft, hiddenCodeModes })}
                />
            </div>
        );
    };

    // ── Panel: PR Review (the parallel review's default lineup + the user's own rules) ──
    // The rules field moved here from Agents in v1.36.0: everything PR Review has one home.
    const renderPrReview = () => (
        <div className="settings-panel-inner">
            <h2 className="settings-panel-title">PR Review</h2>
            <p className="field-hint" style={{ marginBottom: '0.75rem' }}>
                PR Review runs up to three models on the same pull request, each in its own conversation, and
                compares what they find. These settings choose the reviewers a new review starts with, and add your
                own rules to every review.
            </p>
            <PrReviewDefaultsField
                value={draft.prReviewDefaultReviewers ?? null}
                models={[...(models ?? []), ...(cloudModels ?? [])]}
                onChange={(prReviewDefaultReviewers) => setDraft((d) => ({ ...d, prReviewDefaultReviewers }))}
            />
            <PrReviewRulesField
                extraRules={draft.prReviewExtraRules ?? ''}
                onChange={(prReviewExtraRules) => setDraft({ ...draft, prReviewExtraRules })}
            />
        </div>
    );

    // ── Panel: Usage (cloud plan + spend, from /api/me/status) ────────────────
    const renderUsage = () => {
        if (!cloudConfigured) {
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">Usage</h2>
                    <p className="field-hint">Cloud isn’t available in this build, so there’s no usage to show.</p>
                </div>
            );
        }
        if (!cloudStatus) {
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">Usage</h2>
                    <p className="field-hint">Sign in to see your plan and monthly usage.</p>
                    <div>
                        <button type="button" className="modal-save" onClick={onSignIn}>
                            Sign in
                        </button>
                    </div>
                </div>
            );
        }
        const { tier, usageSpendUsd, usageCapUsd, currentPeriodEnd, cancelAtPeriodEnd } = cloudStatus;
        // BYOK has no cloud usage at all (usageCapUsd is null and cloud models
        // are locked) — show BYOK-specific copy instead of the usage bar.
        const isByok = tier.id === 'byok';
        // A lifetime-BYOK device beyond the unlock's device limit is soft-locked
        // as Free — explain the lock instead of a bare "Free / No cloud usage"
        // card (the user DID pay; the unlock's device slots are just full).
        if (byokOverLimit) {
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">Usage</h2>
                    <div className="settings-usage-card">
                        <div className="settings-usage-row">
                            <span className="field-label">Plan</span>
                            <span className="settings-usage-value">BYOK Lifetime — device limit reached</span>
                        </div>
                        <div className="settings-usage-row">
                            <span className="field-label">Devices</span>
                            <span className="settings-usage-value settings-usage-dim">
                                {byokDeviceCount} of {byokDeviceLimit} registered — this one isn’t
                            </span>
                        </div>
                    </div>
                    <p className="field-hint">
                        This device isn’t registered for BYOK — your lifetime unlock covers up to {byokDeviceLimit}{' '}
                        devices. Remove one at chatoss.ai/account → Billing to free a slot.
                    </p>
                    <div>
                        <button type="button" className="modal-reset" onClick={openBilling}>
                            Manage devices
                        </button>
                    </div>
                </div>
            );
        }
        const pct = usageCapUsd && usageCapUsd > 0 ? Math.min(100, (usageSpendUsd / usageCapUsd) * 100) : 0;
        // Display-only: usage is shown as a percentage of the plan, never a dollar amount.
        const pctLabel = usageSpendUsd > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
        const near = pct >= 80;
        const periodLabel = currentPeriodEnd
            ? new Date(currentPeriodEnd).toLocaleDateString(undefined, {
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
              })
            : null;
        return (
            <div className="settings-panel-inner">
                <h2 className="settings-panel-title">Usage</h2>

                <div className="settings-usage-card">
                    <div className="settings-usage-row">
                        <span className="field-label">Plan</span>
                        <span className="settings-usage-value">{tier.name}</span>
                    </div>
                    {isByok ? (
                        <div className="settings-usage-row">
                            <span className="field-label">This month</span>
                            <span className="settings-usage-value settings-usage-dim">
                                BYOK plan — no cloud usage
                            </span>
                        </div>
                    ) : usageCapUsd != null ? (
                        <>
                            <div className="settings-usage-row">
                                <span className="field-label">This month</span>
                                <span className="settings-usage-value">
                                    {pctLabel} <span className="settings-usage-dim">used</span>
                                </span>
                            </div>
                            <div
                                className="settings-usage-bar"
                                role="progressbar"
                                aria-valuenow={Math.round(pct)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                            >
                                <span
                                    className={`settings-usage-bar-fill ${near ? 'near' : ''}`}
                                    style={{ width: `${pct}%` }}
                                />
                            </div>
                        </>
                    ) : (
                        <div className="settings-usage-row">
                            <span className="field-label">This month</span>
                            <span className="settings-usage-value settings-usage-dim">No cloud usage</span>
                        </div>
                    )}
                    {periodLabel && (
                        <span className="field-hint">
                            {cancelAtPeriodEnd ? 'Plan ends' : 'Renews'} {periodLabel}.
                        </span>
                    )}
                </div>

                <p className="field-hint">
                    {isByok
                        ? 'Your BYOK plan runs on your own API keys — no cloud usage. Local models are always free.'
                        : 'Only cloud models draw on your plan. Local models are always free.'}
                </p>
                <div>
                    <button type="button" className="modal-reset" onClick={openAccount}>
                        Manage plan
                    </button>
                </div>
            </div>
        );
    };

    // ── Panel: Diagnostics (postmortem cards 1 + 5) ──────────────────────────
    // The captured webview error log (newest first, with a Clear button) and
    // per-terminal-session stats — the two queryable surfaces the two-day
    // freeze hunt lacked. Read-only; nothing here mutates app state.
    const renderDiagnostics = () => {
        const liveSessions = terminalSessions.filter((s) => s.live);
        const recentDead = recentDeadSessions(terminalSessions);
        return (
            <div className="settings-panel-inner">
                <h2 className="settings-panel-title">Diagnostics</h2>
                <p className="field-hint">
                    Captured webview errors and live terminal-session stats — the same data the{' '}
                    <code>diagnose_terminal</code> tool and <code>chatoss debug errors</code> read.
                </p>

                <div className="settings-diagnostics-actions">
                    <button type="button" className="modal-reset" onClick={loadDiagnostics} disabled={diagnosticsLoading}>
                        {diagnosticsLoading ? 'Loading…' : 'Refresh'}
                    </button>
                    <button type="button" className="modal-reset" onClick={clearErrors} disabled={debugErrors.length === 0}>
                        Clear error log
                    </button>
                </div>
                {diagnosticsNotice && <p className="field-hint">{diagnosticsNotice}</p>}

                <h3 className="settings-diagnostics-heading">
                    Webview errors ({debugErrors.length})
                </h3>
                {debugErrors.length === 0 ? (
                    <p className="field-hint">No captured errors. A healthy webview logs nothing here.</p>
                ) : (
                    <div className="settings-diagnostics-errors">
                        {debugErrors.map((error) => (
                            <details key={error.id} className="settings-diagnostics-error">
                                <summary>
                                    <span className="settings-diagnostics-error-message">{error.message}</span>
                                    <span className="settings-diagnostics-error-meta">
                                        {error.source ?? 'unknown'} ·{' '}
                                        {new Date(error.createdAt).toLocaleString()}
                                        {error.appVersion ? ` · v${error.appVersion}` : ''}
                                    </span>
                                </summary>
                                {error.stack && (
                                    <pre className="settings-diagnostics-stack">{error.stack}</pre>
                                )}
                            </details>
                        ))}
                    </div>
                )}

                <h3 className="settings-diagnostics-heading">
                    Terminal sessions ({liveSessions.length} live)
                </h3>
                {liveSessions.length === 0 ? (
                    <p className="field-hint">No live terminal sessions right now.</p>
                ) : (
                    <div className="settings-diagnostics-sessions">
                        {liveSessions.map((session) => {
                            const stats = sessionStats[session.id];
                            return (
                                <div key={session.id} className="settings-diagnostics-session">
                                    <div className="settings-diagnostics-session-head">
                                        <span className="settings-diagnostics-session-command" title={session.id}>
                                            {session.command}
                                        </span>
                                        <span className="settings-diagnostics-session-kind">{session.kind}</span>
                                    </div>
                                    {stats ? (
                                        <div className="settings-diagnostics-session-stats">
                                            <span>
                                                {stats.chunksReceived} chunks · {stats.totalBytes} bytes
                                            </span>
                                            <span>
                                                last chunk{' '}
                                                {stats.lastChunkAgeMs === null
                                                    ? '—'
                                                    : `${Math.round(stats.lastChunkAgeMs / 1000)}s ago`}
                                            </span>
                                            <span className={stats.writeAcksPending > 0 ? 'settings-diagnostics-warn' : ''}>
                                                {stats.writeAcksPending} write-ack{stats.writeAcksPending === 1 ? '' : 's'} pending
                                            </span>
                                            <span
                                                className={
                                                    stats.paintedRows >= 0 &&
                                                    stats.bufferRows >= 0 &&
                                                    stats.paintedRows !== stats.bufferRows
                                                        ? 'settings-diagnostics-warn'
                                                        : ''
                                                }
                                            >
                                                painted {stats.paintedRows} / buffer {stats.bufferRows}
                                            </span>
                                            <span>
                                                DEC modes:{' '}
                                                {stats.activeDecModes.length ? stats.activeDecModes.join(', ') : 'none'}
                                            </span>
                                            {stats.kill && (
                                                <span className="settings-diagnostics-warn">
                                                    killed: {stats.kill.reason}
                                                    {stats.kill.caller ? ` (${stats.kill.caller})` : ''}
                                                </span>
                                            )}
                                        </div>
                                    ) : (
                                        <p className="field-hint">Stats unavailable for this session.</p>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}

                {/* A killed session is by definition not live, so kill attribution
                    (above) never had anywhere to show up — this is the "why did my
                    card die?" list: the 8 most recently active exited sessions. */}
                <h3 className="settings-diagnostics-heading">
                    Recently exited sessions ({recentDead.length})
                </h3>
                {recentDead.length === 0 ? (
                    <p className="field-hint">No exited sessions recorded yet.</p>
                ) : (
                    <div className="settings-diagnostics-sessions">
                        {recentDead.map((session) => {
                            const stats = sessionStats[session.id];
                            return (
                                <div key={session.id} className="settings-diagnostics-session">
                                    <div className="settings-diagnostics-session-head">
                                        <span className="settings-diagnostics-session-command" title={session.id}>
                                            {session.command}
                                        </span>
                                        <span className="settings-diagnostics-session-kind">
                                            {session.kind} · {deadSessionExitLabel(session)}
                                        </span>
                                    </div>
                                    {stats?.kill && (
                                        <div className="settings-diagnostics-session-stats">
                                            <span className="settings-diagnostics-warn">
                                                killed: {stats.kill.reason}
                                                {stats.kill.caller ? ` (${stats.kill.caller})` : ''}
                                            </span>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        );
    };

    // ── Panel: API Keys (bring your own OpenAI-compatible provider) ───────────
    // ── Panel: Local Servers — FREE, no sign-in, no plan. The Ollama daemon URL
    // plus any OpenAI-compatible server on this machine / private network
    // (KoboldCPP, LM Studio, llama.cpp, vLLM, …). Same provider store and
    // streaming path as API Keys, restricted to private hosts (validated here
    // and re-checked at request time in streamCustomChat).
    const renderLocalServers = () => {
        const localProviders = providers.filter((p) => p.local);
        return (
            <div className="settings-panel-inner">
                <h2 className="settings-panel-title">Local Servers</h2>

                <label className="field">
                    <span className="field-label">Ollama server URL</span>
                    <span className="field-hint">Where the local Ollama daemon is listening.</span>
                    <input
                        className="field-input"
                        type="text"
                        spellCheck={false}
                        placeholder="http://localhost:11434"
                        value={draft.ollamaHost}
                        onChange={(event) => setDraft({ ...draft, ollamaHost: event.target.value })}
                    />
                    <span className="field-hint">
                        Don’t have Ollama?{' '}
                        <button
                            type="button"
                            className="settings-inline-link"
                            onClick={() => void openExternal('https://ollama.com/download')}
                        >
                            Download it here ↗
                        </button>
                    </span>
                </label>

                <div className="settings-section-divider" aria-hidden="true" />

                <span className="field-label">Local OpenAI-compatible servers</span>
                <p className="field-hint">
                    Connect other model servers running on your machine or private network — KoboldCPP, LM Studio,
                    llama.cpp, vLLM, and anything else that speaks the OpenAI API. Free for everyone, no account
                    needed. Each server’s models appear in the model picker on every screen, and chat goes straight
                    to your server. Localhost / private-network addresses only (cloud providers live in API Keys).
                    Changes save automatically.
                </p>

                {localProviders.length === 0 && (
                    <p className="field-hint settings-apikeys-empty">
                        No local servers yet. Add one — e.g. KoboldCPP at <code>http://localhost:5001/v1</code>.
                    </p>
                )}

                {localProviders.map((provider) => (
                    <ProviderCard
                        key={provider.id}
                        provider={provider}
                        variant="local"
                        urlError={
                            provider.baseUrl.trim() && !isPrivateHostUrl(provider.baseUrl)
                                ? 'This address isn’t local. Use localhost / 127.0.0.1 / a private-network IP (10.x, 192.168.x, 172.16–31.x). Cloud providers belong in API Keys.'
                                : null
                        }
                        onChangeField={changeField}
                        onChangeContextLength={changeContextLength}
                        onCommit={commitProviders}
                        onRemove={removeProvider}
                        onAddModel={addModel}
                        onRemoveModel={removeModel}
                    />
                ))}

                <div>
                    <button type="button" className="modal-save" onClick={addLocalServer}>
                        Add local server
                    </button>
                </div>
            </div>
        );
    };

    const renderApiKeys = () => {
        if (!cloudConfigured) {
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">API Keys</h2>
                    <p className="field-hint">Cloud isn’t available in this build, so API keys can’t be used here.</p>
                </div>
            );
        }
        if (!cloudStatus) {
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">API Keys</h2>
                    <div className="settings-locked">
                        <p>Bring your own API keys with a paid plan.</p>
                        <p className="field-hint">
                            Sign in to add your own OpenAI-compatible providers.
                        </p>
                        <button type="button" className="modal-save" onClick={onSignIn}>
                            Sign in
                        </button>
                    </div>
                </div>
            );
        }
        if (!isPaid) {
            // A lifetime-BYOK owner whose device is beyond the unlock's device
            // limit hits this same Free gate — explain WHY instead of upselling
            // them (they already paid). Device management lives on the web
            // account page's Billing tab.
            if (byokOverLimit) {
                return (
                    <div className="settings-panel-inner">
                        <h2 className="settings-panel-title">API Keys</h2>
                        <div className="settings-locked">
                            <p>This device isn’t registered for BYOK.</p>
                            <p className="field-hint">
                                Your lifetime unlock covers up to {byokDeviceLimit} devices — {byokDeviceCount} are
                                registered. Remove one at chatoss.ai/account → Billing to free a slot.
                            </p>
                            <button type="button" className="modal-save" onClick={openBilling}>
                                Manage devices
                            </button>
                        </div>
                    </div>
                );
            }
            return (
                <div className="settings-panel-inner">
                    <h2 className="settings-panel-title">API Keys</h2>
                    <div className="settings-locked">
                        <p>Your own API keys are a paid feature.</p>
                        <p className="field-hint">
                            Upgrade to connect your own cloud providers (OpenAI, Anthropic, OpenRouter, …). Servers on
                            your own machine — KoboldCPP, LM Studio, llama.cpp — are free in the Local Servers tab.
                        </p>
                        <button type="button" className="modal-save" onClick={openAccount}>
                            Upgrade
                        </button>
                    </div>
                </div>
            );
        }
        return (
            <div className="settings-panel-inner">
                <h2 className="settings-panel-title">API Keys</h2>

                {/* ── Ollama Cloud: native `:cloud` models (auto via the desktop app, or a manual key) ── */}
                <span className="field-label">Ollama Cloud</span>
                <span className="field-hint">
                    With a paid plan, your Ollama Cloud models work automatically when you’re signed into the Ollama
                    app. Or paste an Ollama API key to use them without it.
                </span>
                <label className="field apikey-field">
                    <span className="field-label" style={{ fontWeight: 400 }}>Ollama API key</span>
                    <div className="apikey-secret-row">
                        <input
                            className="field-input field-textarea-mono"
                            type={revealOllamaKey ? 'text' : 'password'}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder="Paste your Ollama API key"
                            value={ollamaCloudKey}
                            onChange={(event) => setOllamaCloudKey(event.target.value)}
                            onBlur={() => void saveOllamaCloudKey(ollamaCloudKey)}
                        />
                        <button
                            type="button"
                            className="modal-reset apikey-reveal"
                            onClick={() => setRevealOllamaKey((v) => !v)}
                        >
                            {revealOllamaKey ? 'Hide' : 'Show'}
                        </button>
                    </div>
                </label>

                <div className="settings-section-divider" aria-hidden="true" />

                {/* ── OpenAI-Compatible API Keys: the user's BYO providers (unchanged behavior) ── */}
                <span className="field-label">OpenAI-Compatible API Keys</span>
                <p className="field-hint">
                    Connect your own OpenAI-SDK-compatible providers. Each key’s models appear in the model picker on
                    every screen, marked as your own, and chat with them goes straight to your provider — not through
                    ChatOSS. Changes save automatically.
                </p>

                {providers.filter((p) => !p.local).length === 0 && (
                    <p className="field-hint settings-apikeys-empty">No API keys yet. Add one to get started.</p>
                )}

                {providers
                    .filter((p) => !p.local)
                    .map((provider) => (
                        <ProviderCard
                            key={provider.id}
                            provider={provider}
                            onChangeField={changeField}
                            onChangeContextLength={changeContextLength}
                            onCommit={commitProviders}
                            onRemove={removeProvider}
                            onAddModel={addModel}
                            onRemoveModel={removeModel}
                        />
                    ))}

                <div>
                    <button type="button" className="modal-save" onClick={addProvider}>
                        Add API key
                    </button>
                </div>
            </div>
        );
    };

    return (
        <div className="modal-overlay settings-overlay" onMouseDown={onClose}>
            <div
                className="modal settings-modal"
                role="dialog"
                aria-modal="true"
                aria-label="Settings"
                onMouseDown={(event) => event.stopPropagation()}
            >
                <header className="modal-header">
                    <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
                        ×
                    </button>
                </header>

                <div className="modal-body">
                    <div className="settings-layout">
                        <aside className="settings-nav">
                            <h1 className="settings-page-title">Settings</h1>
                            <nav className="settings-nav-list" aria-label="Settings sections">
                                {NAV_ITEMS.map((item) => (
                                    <button
                                        key={item.id}
                                        type="button"
                                        className={`settings-nav-item ${activeSection === item.id ? 'active' : ''}`}
                                        aria-current={activeSection === item.id ? 'page' : undefined}
                                        onClick={() => setActiveSection(item.id)}
                                    >
                                        <span className="settings-nav-glyph">{item.glyph}</span>
                                        <span>{item.label}</span>
                                    </button>
                                ))}
                            </nav>
                            {renderAccount()}
                        </aside>

                        <section className="settings-panel">
                            {activeSection === 'general' && renderGeneral()}
                            {activeSection === 'agents' && renderAgents()}
                            {activeSection === 'orchestrator' && renderOrchestrator()}
                            {activeSection === 'launch' && renderLaunch()}
                            {activeSection === 'prreview' && renderPrReview()}
                            {activeSection === 'localservers' && renderLocalServers()}
                            {activeSection === 'apikeys' && renderApiKeys()}
                            {activeSection === 'usage' && renderUsage()}
                            {activeSection === 'diagnostics' && renderDiagnostics()}
                        </section>
                    </div>
                </div>

                <footer className="modal-footer">
                    <div className="settings-bar-inner">
                        <button
                            type="button"
                            className="modal-reset"
                            onClick={() => {
                                setDraft(defaults);
                                setAllowedCommandsText(formatAllowedCommandsText(defaults.allowedCommands));
                            }}
                        >
                            Reset to defaults
                        </button>
                        <div className="modal-footer-right">
                            <button type="button" className="modal-cancel" onClick={onClose}>
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="modal-save"
                                onClick={() => {
                                    // 🔴 Same normalization as the CLI select: a direct
                                    // default CLI owns its models, so the ChatOSS model
                                    // switches must never be saved ON — even if the draft
                                    // was loaded with stale values from before this rule.
                                    const direct =
                                        draft.launchDefaultCli !== 'ask' && launchCliFlavor(draft.launchDefaultCli).direct;
                                    onSave({
                                        ...draft,
                                        allowedCommands: parseAllowedCommandsText(allowedCommandsText),
                                        ...(direct
                                            ? { launchAlwaysDefaultModel: false, launchAutoSelectModels: false }
                                            : {}),
                                    });
                                }}
                            >
                                Save
                            </button>
                        </div>
                    </div>
                </footer>
            </div>
        </div>
    );
};

export default SettingsModal;
