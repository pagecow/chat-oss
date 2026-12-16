import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, isCloudModelName, isMlxModel, type OllamaModel, type PullState } from '../lib/ollama';
import { EditComposerPopoverPortal } from './EditComposerPopoverPortal';
import { isOllamaCloudModel } from '../lib/ollamaCloud';
import { loadModelRecents, noteModelUsed } from '../lib/modelRecents';
import {
    isCloudConfigured,
    isCloudModel,
    cloudModelUpgradeMessage,
    openCloudAccountPage,
    startCloudLogin,
    startCloudSignup,
    type CloudModel,
    type CloudModelGate,
} from '../lib/cloud';
import { lockedCloudPreview } from '../lib/lockedCloudPreview';
import { formatContextLength } from '../lib/formatContext';
import {
    customModelRows,
    onProvidersChanged,
    loadProviders,
    isCustomModelName,
    parseCustomModelId,
    type CustomModelRow,
} from '../lib/apiKeys';
import { usageDrawFromPricing, benchmarksFor, USAGE_DRAW_LABEL, type UsageDraw } from '../lib/modelMeta';

interface ModelSelectorProps {
    models: OllamaModel[];
    activeModel: string;
    ollamaState: 'checking' | 'online' | 'offline';
    pulls: Record<string, PullState>;
    // ── Web-app cloud models (via the proxy) ─────────────────────────────────
    // The user's SAVED cloud models (from the Models app), intermixed with local
    // models below for a user who can run cloud models. NOT a live catalog —
    // browsing + saving happens in the Models app. For a user who CAN'T run cloud
    // models yet (signed out / free / BYOK plan) they move into the greyed-out
    // "Cloud models" group with the "Create account" / "Choose a plan" push; a
    // paid user's saved model beyond their gate shows "Upgrade".
    cloudModels?: CloudModel[];
    // The FULL public browse catalog — used to classify WHY a saved model is
    // blocked for the user's tier (closed-frontier vs. above the Starter
    // low-usage allowance) so the row shows the specific upgrade message, and to
    // fill the greyed-out "Cloud models" group (lib/lockedCloudPreview.ts). When
    // absent, blocked rows fall back to a generic upgrade nudge and the locked
    // group shows only saved models + the push.
    cloudFullCatalog?: CloudModel[];
    cloudGate?: CloudModelGate;
    cloudSignedIn?: boolean;
    onCloudSignIn?: () => void;
    onUpgrade?: () => void;
    // Jump to the Models app — the picker shows this as a "Browse & save models"
    // row so discovery lives there, not in the picker.
    onOpenModelsApp?: () => void;
    onSelect: (name: string) => void;
    onOpen?: () => void;
    onPull: (name: string) => void;
    onCancelPull: (name: string) => void;
    onDelete: (name: string) => void;
    // Unsave a saved cloud (OpenRouter) model — removes it from the picker's saved
    // shortlist (NOT an Ollama uninstall like onDelete). Wired only for saved-cloud rows.
    onUnsave?: (id: string) => void;
    // Save a cloud model id the user typed directly in the picker's search box —
    // an OpenRouter id ("anthropic/claude-fable-5", a "/" with no ":") or an
    // Ollama ":cloud" tag. Saves it to the picker shortlist so it can be selected
    // without a trip to the Models app. Resolves to the typed id.
    onSaveCloudModel?: (id: string) => void;
}

// Picker preferences, shared by every picker instance app-wide.
const SORT_KEY = 'chatoss.modelSort.v1';
/** The picker grows to fit its longest model name up to this width, then wraps the name (v1.36.0: a long
 *  cloud name like `deepseek-v4.1-flash:cloud · cloud · 1M` used to overflow a fixed 360px and scroll the
 *  list sideways; that row needs 424px on one line). The same number is the CSS cap in App.css (.model-popover). */
const MODEL_POPOVER_MAX_WIDTH = 440;
const CLOUD_KEY = 'chatoss.cloudModels.v1';
type SortMode = 'az' | 'recent';

// One row in the picker list. Local Ollama models and web cloud models are
// intermixed in a single sorted list. `id` is the full identifier (Ollama name
// or full cloud model id) used for selection + recency; `label` is what's shown
// and sorted A–Z (for cloud that's the provider-stripped name).
type PickerRow =
    | { kind: 'local'; id: string; label: string; local: OllamaModel }
    | { kind: 'cloud'; id: string; label: string; cloud: CloudModel }
    | { kind: 'custom'; id: string; label: string; custom: CustomModelRow };

// Show capability badges in a stable order regardless of how Ollama returns them.
const CAPABILITY_ORDER = ['thinking', 'tools', 'vision'];
const capabilityRank = (capability: string) => {
    const index = CAPABILITY_ORDER.indexOf(capability);
    return index === -1 ? CAPABILITY_ORDER.length : index;
};

const CapabilityBadges: React.FC<{ capabilities?: string[]; isMlx?: boolean }> = ({ capabilities, isMlx }) => {
    // Hide the "vision" badge on MLX models — Ollama's MLX runner may not process
    // images, so advertising vision there could be misleading.
    const shown = (capabilities ?? [])
        .filter((capability) => capability !== 'completion' && !(isMlx && capability === 'vision'))
        .sort((a, b) => capabilityRank(a) - capabilityRank(b));
    if (shown.length === 0) return null;

    return (
        <span className="cap-badges">
            {shown.map((capability) => (
                <span key={capability} className="cap-badge">
                    {capability}
                </span>
            ))}
        </span>
    );
};

// Compact 5-segment usage-draw meter for cloud model rows — the ONLY cost signal
// in the app (never a dollar amount; see lib/modelMeta.ts). A smaller, quieter
// version of the Models app's UsageMeter, kept subtle so it reads as info, not a
// prominent label. Levels, not prices.
const UsageLevel: Record<UsageDraw, number> = {
    'very-low': 1,
    low: 2,
    medium: 3,
    high: 4,
    'very-high': 5,
};
const ModelUsageMeter: React.FC<{ draw: UsageDraw }> = ({ draw }) => {
    const level = UsageLevel[draw];
    return (
        <span
            className={`model-usage usage-meter--${draw}`}
            title={`${USAGE_DRAW_LABEL[draw]} usage draw — how quickly this model consumes your plan's monthly usage. Levels, not prices.`}
        >
            <span className="model-usage-bars" aria-hidden="true">
                {[1, 2, 3, 4, 5].map((step) => (
                    <i key={step} className={step <= level ? 'on' : ''} />
                ))}
            </span>
            <span className="model-usage-label">{USAGE_DRAW_LABEL[draw].toLowerCase()}</span>
        </span>
    );
};

// A subtle "top for coding" badge for the strongest coding models (those with a
// reported SWE-bench / Terminal-Bench score). Non-annoying: a single small pill,
// not a reorganized section.
const ModelCodeBadge: React.FC<{ id: string }> = ({ id }) => {
    const bench = benchmarksFor(id);
    if (!bench) return null;
    return (
        <span
            className="model-code-badge"
            title={
                bench.swe
                    ? `Top for coding — SWE-bench ${bench.swe}%`
                    : bench.terminal
                      ? `Top for coding — Terminal-Bench ${bench.terminal}%`
                      : 'Top for coding'
            }
        >
            ⭐ code
        </span>
    );
};

// Format cloud model pricing as tokens per million (input / output) — gives
// users concrete numbers to compare models without showing dollar amounts.
// Returns null if pricing is absent or invalid.
const formatModelPricing = (pricing?: { prompt?: string; completion?: string }): string | null => {
    if (!pricing) return null;
    const prompt = Number.parseFloat(pricing.prompt ?? '');
    const completion = Number.parseFloat(pricing.completion ?? '');
    if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
    // Convert from per-token to per-million tokens
    const promptPerM = (Number.isFinite(prompt) ? prompt : 0) * 1_000_000;
    const completionPerM = (Number.isFinite(completion) ? completion : 0) * 1_000_000;
    if (promptPerM < 0 || completionPerM < 0) return null; // variable-pricing sentinel
    // Format as "X/M in · Y/M out" — concise, comparable, no dollar signs
    const promptStr = promptPerM < 10 ? promptPerM.toFixed(2) : promptPerM.toFixed(0);
    const completionStr = completionPerM < 10 ? completionPerM.toFixed(2) : completionPerM.toFixed(0);
    return `${promptStr}/M in · ${completionStr}/M out`;
};

// An Ollama model name is "family:tag", e.g. "gemma4:12b-mlx" → family "gemma4",
// tag "12b-mlx". The tag is the part the param sub-selector switches between.
const familyOf = (name: string) => name.split(':')[0];
const tagOf = (name: string) => {
    const index = name.indexOf(':');
    return index === -1 ? '' : name.slice(index + 1);
};

// Display label for a cloud model: the model name WITHOUT the provider prefix,
// e.g. "anthropic/claude-fable-5" → "claude-fable-5", "z-ai/glm-5.2" → "glm-5.2".
// The full id is still used for selection, routing, and recency.
const cloudModelLabel = (id: string) => {
    const slash = id.lastIndexOf('/');
    return slash === -1 ? id : id.slice(slash + 1);
};

// An Ollama Cloud tag (":cloud"/"-cloud"; App.tsx flags them isCloud). Runs in
// Ollama's cloud on a paid ChatOSS plan, so it's gated like an OpenRouter row.
const isOllamaCloudRow = (model: OllamaModel): boolean => !!model.isCloud || isOllamaCloudModel(model.name);

// Family label for the trigger: the family name with a capital first letter,
// Family label for the trigger. Prefers the model's GGUF basename (general.basename
// from /api/show) when available — it carries the model's original casing, so
// "glm-5.2" shows as "GLM-5.2" instead of the capitalize-first-letter fallback's
// "Glm-5.2" (which is right for most models but wrong for acronyms). Falls back
// to capitalizing the family name otherwise.
const shortModelLabel = (name: string, basename?: string) => {
    if (!name) return 'Select model';
    // Cloud (OpenRouter) ids are "vendor/model" — drop the provider prefix and
    // capitalize the first letter, e.g. "z-ai/glm-5.2" → "Glm-5.2". (There's no
    // GGUF basename for these; Ollama tags never contain "/".)
    if (name.includes('/')) {
        const label = cloudModelLabel(name);
        return label.charAt(0).toUpperCase() + label.slice(1);
    }
    if (basename && basename.trim()) return basename.trim();
    const base = familyOf(name);
    return base.charAt(0).toUpperCase() + base.slice(1);
};

const ChevronIcon: React.FC = () => (
    <svg className="model-caret" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// Small outline cloud, shown on cloud-model rows until hover reveals Delete.
const CloudIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M4.5 12.5a3 3 0 0 1-.4-5.97 4 4 0 0 1 7.8-.03 2.75 2.75 0 0 1-.4 6H4.5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

import ollamaFavicon from '../../public/ollama-favicon.png';

// Ollama favicon shown just left of the name on Ollama rows (local + :cloud),
// marking their source in place of the old "Ollama" pill.
const OllamaLogo: React.FC = () => (
    <img src={ollamaFavicon} alt="Ollama" width="18" height="18" aria-hidden="true" />
);

// A key glyph on the user's own API-key model rows — distinguishes them from
// cloud (OpenRouter) rows: "this runs on YOUR key, not through ChatOSS".
const KeyIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="5.5" cy="5.5" r="3" stroke="currentColor" strokeWidth="1.3" />
        <path
            d="M7.7 7.7 13 13M11.3 11.3l1.3-1.3M12.6 12.6 14 11.2"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

// Arrow-out-of-box glyph — signals a link that leaves the picker for another
// screen (the Models app). Matches the inline-SVG style of CloudIcon/KeyIcon.
const ExternalLinkIcon: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8.5 3H4A1.5 1.5 0 0 0 2.5 4.5V12A1.5 1.5 0 0 0 4 13.5h7.5A1.5 1.5 0 0 0 13 12V7.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
        <path
            d="M10.5 2.5h3v3M13.5 2.5 8 8"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const ModelSelector: React.FC<ModelSelectorProps> = ({
    models,
    activeModel,
    ollamaState,
    pulls,
    cloudModels = [],
    cloudFullCatalog = [],
    cloudGate = 'none',
    cloudSignedIn = false,
    onCloudSignIn,
    onUpgrade,
    onOpenModelsApp,
    onSelect,
    onOpen,
    onPull,
    onCancelPull,
    onDelete,
    onUnsave,
    onSaveCloudModel,
}) => {
    // Only one panel is open at a time: the full picker ('model') or the compact
    // param-version sub-picker ('param').
    const [panel, setPanel] = useState<'model' | 'param' | null>(null);
    // The popover opens DOWNWARD by default (the natural direction, and it
    // never bleeds up over the top of the screen when the trigger is near the
    // top — e.g. the edit composer above a message). The layout effect below
    // flips it UP only when there isn't room below AND there IS room above
    // (i.e. the trigger is near the bottom of the screen).
    const [dropUp, setDropUp] = useState(false);
    // When the right-anchored popover would spill off the left edge (e.g. the
    // Kanban chat pane pinned to the window edge with the sidebar collapsed),
    // pin its left edge into view instead. Offset-parent-relative px, or null.
    const [shiftLeft, setShiftLeft] = useState<number | null>(null);
    // The width the open popover sized itself to (see the layout effect below); null while closed.
    const [frozenWidth, setFrozenWidth] = useState<number | null>(null);
    const [query, setQuery] = useState('');
    const rootRef = useRef<HTMLDivElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const open = panel !== null;

    useEffect(() => {
        if (!open) return;

        const handlePointer = (event: MouseEvent) => {
            const target = event.target as Node;
            const inside =
                rootRef.current?.contains(target) || popoverRef.current?.contains(target) || false;
            if (!inside) setPanel(null);
        };
        const handleKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setPanel(null);
        };

        document.addEventListener('mousedown', handlePointer);
        document.addEventListener('keydown', handleKey);
        return () => {
            document.removeEventListener('mousedown', handlePointer);
            document.removeEventListener('keydown', handleKey);
        };
    }, [open]);

    useEffect(() => {
        if (panel === 'model') {
            setQuery('');
            // Focus the search field once the popover is on screen.
            requestAnimationFrame(() => inputRef.current?.focus());
        }
    }, [panel]);

    // Picker filters: sort by recent use (default) or A–Z, and show/hide cloud
    // models. Both persist app-wide so every composer's picker agrees.
    const [sortMode, setSortMode] = useState<SortMode>(() =>
        localStorage.getItem(SORT_KEY) === 'az' ? 'az' : 'recent',
    );
    const [cloudEnabled, setCloudEnabled] = useState<boolean>(() => localStorage.getItem(CLOUD_KEY) !== 'false');
    const [recents, setRecents] = useState<string[]>([]);
    // The user's own API-key models (Settings → API Keys). Self-read from the store
    // — no prop threading through the shared panes — and refreshed on the store's
    // change event so a key added in Settings shows up here immediately.
    const [customRows, setCustomRows] = useState<CustomModelRow[]>(() => customModelRows());

    const pickSort = (mode: SortMode) => {
        localStorage.setItem(SORT_KEY, mode);
        setSortMode(mode);
    };
    const toggleCloud = () => {
        setCloudEnabled((prev) => {
            localStorage.setItem(CLOUD_KEY, String(!prev));
            return !prev;
        });
    };

    // Re-read the recents list each time the picker opens, so use in another
    // section (each engine notes the model at turn start) is reflected here.
    useEffect(() => {
        if (panel === 'model') {
            setRecents(loadModelRecents());
            setCustomRows(customModelRows());
        }
    }, [panel]);

    // Load API-key models once (async, from the app-data store) and re-read on every
    // add/edit/remove in Settings (the store's change event).
    useEffect(() => {
        void loadProviders().then(() => setCustomRows(customModelRows()));
        return onProvidersChanged(() => setCustomRows(customModelRows()));
    }, []);

    // Alphabetical (case-insensitive, numeric-aware so "12b" sorts before "31b"
    // and same-family variants stay together) — cloud and local intermixed, never
    // grouped. "Recent" ranks by last use, unused models keeping the A–Z order
    // after the ranked ones (Array.sort is stable).
    const sortedModels = useMemo(() => {
        // Ollama Cloud models (":cloud"/"-cloud" tags, flagged isCloud) appear only
        // when the Cloud filter is on — mirroring OpenRouter cloud rows. Whether they
        // can be SELECTED is gated separately on a paid plan (canRunCloud + the
        // cloud-row branch in the list below).
        const visible = cloudEnabled ? models : models.filter((model) => !model.isCloud);
        const az = [...visible].sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
        );
        if (sortMode !== 'recent') return az;
        const rank = new Map(recents.map((name, index) => [name, index]));
        return az.sort((a, b) => (rank.get(a.name) ?? Infinity) - (rank.get(b.name) ?? Infinity));
    }, [models, cloudEnabled, sortMode, recents]);

    const installedNames = useMemo(() => new Set(models.map((model) => model.name)), [models]);

    const filteredModels = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return sortedModels;
        return sortedModels.filter((model) => model.name.toLowerCase().includes(needle));
    }, [sortedModels, query]);

    // ── Saved cloud models ────────────────────────────────────────────────────
    // `cloudModels` is now the user's SAVED cloud models (from the Models app), not
    // a live catalog — so there's no fallback list to show (an empty saved list =
    // no cloud rows, just the "Browse & save" pointer). Intermixed with locals via
    // unifiedRows below. A saved model beyond the user's gate shows "Upgrade".
    const visibleCloudModels = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return cloudModels;
        return cloudModels.filter(
            (model) => model.name.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle),
        );
    }, [cloudModels, query]);

    const visibleCustomRows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return customRows;
        return customRows.filter(
            (row) => row.model.toLowerCase().includes(needle) || row.providerLabel.toLowerCase().includes(needle),
        );
    }, [customRows, query]);

    // Can the user run cloud models right now? Cloud access is signed-in + a paid
    // plan (gate ≠ 'none') — NOT the per-model tier. Saved cloud models carry a
    // placeholder tier ('max', since /api/models has no per-model tier), so
    // gating on it wrongly blocked plus/pro users from selecting their own saved
    // models. Matches the Models app's canRunCloud rule.
    const canRunCloud = cloudSignedIn && cloudGate !== 'none';

    // 🔒 A user who CAN'T run cloud models yet (signed out, a free account, or a
    // BYOK plan) sees cloud models GREYED OUT in a trailing "Cloud models" group
    // with the push to unlock them — "Create account" (→ chatoss.ai/signup, which
    // lands the new account on the Billing tab) when signed out, "Choose a plan"
    // (→ the Billing tab) when signed in. Those rows leave the runnable list so
    // the models the user can actually use stay on top; the group shows only
    // while the Cloud filter is on. (Paid users: unchanged — saved cloud rows
    // intermixed with locals, never grouped.)
    const showLockedCloud = cloudEnabled && !canRunCloud && isCloudConfigured();

    // Local + cloud models INTERMIXED into one sorted list (no separate section),
    // so the user scans them together A–Z or by recency. Cloud rows are merged in
    // only when the user can run them (otherwise they're in the locked group
    // below). Sorting and recency key off the same identifier both
    // handleSelect/handleCloudSelect record via noteModelUsed (the Ollama name, or
    // the cloud model id).
    const unifiedRows = useMemo<PickerRow[]>(() => {
        const local: PickerRow[] = filteredModels
            .filter((model) => !(showLockedCloud && isOllamaCloudRow(model)))
            .map((model) => ({
                kind: 'local',
                id: model.name,
                label: model.name,
                local: model,
            }));
        const cloud: PickerRow[] =
            cloudEnabled && canRunCloud
                ? visibleCloudModels.map((model) => ({
                      kind: 'cloud',
                      id: model.id,
                      label: cloudModelLabel(model.id),
                      cloud: model,
                  }))
                : [];
        // The user's OWN API-key models are intermixed with locals + cloud into
        // the same sorted list (no separate "Your API keys" group/header). A key
        // icon renders to the LEFT of the name so they're never confused with
        // cloud (OpenRouter) models. Selecting one routes chat to the user's
        // provider — see the branch in streamChat.
        const custom: PickerRow[] = visibleCustomRows.map((row) => ({
            kind: 'custom',
            id: row.id,
            label: row.model,
            custom: row,
        }));
        const merged = [...local, ...cloud, ...custom].sort((a, b) =>
            a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }),
        );
        if (sortMode !== 'recent') return merged;
        const rank = new Map(recents.map((name, index) => [name, index]));
        return merged.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    }, [filteredModels, visibleCloudModels, visibleCustomRows, cloudEnabled, canRunCloud, showLockedCloud, sortMode, recents]);

    // The locked group's rows: saved cloud models + curated flagships from the
    // live catalog (lib/lockedCloudPreview.ts), then any Ollama Cloud tags —
    // all filtered by the search box. While searching, a group with no matching
    // rows is hidden (noise); with an empty query the push always shows, even
    // before the catalog has loaded.
    const lockedCloudModels = useMemo(() => {
        if (!showLockedCloud) return [];
        const rows = lockedCloudPreview(cloudModels, cloudFullCatalog);
        const needle = query.trim().toLowerCase();
        if (!needle) return rows;
        return rows.filter(
            (model) => model.name.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle),
        );
    }, [showLockedCloud, cloudModels, cloudFullCatalog, query]);
    const lockedOllamaCloud = useMemo(
        () => (showLockedCloud ? filteredModels.filter(isOllamaCloudRow) : []),
        [showLockedCloud, filteredModels],
    );
    const showLockedGroup =
        showLockedCloud &&
        (query.trim().length === 0 || lockedCloudModels.length + lockedOllamaCloud.length > 0);
    const lockedRowTitle = (label: string) =>
        cloudSignedIn
            ? `Choose a paid plan to use ${label}`
            : `Create a ChatOSS account and choose a paid plan to use ${label}`;

    // The push actions. Each closes the picker first — the browser takes over.
    const unlockCreateAccount = () => {
        setPanel(null);
        void startCloudSignup();
    };
    const unlockSignIn = () => {
        setPanel(null);
        if (onCloudSignIn) onCloudSignIn();
        else void startCloudLogin();
    };
    const unlockChoosePlan = () => {
        setPanel(null);
        if (onUpgrade) onUpgrade();
        else void openCloudAccountPage();
    };

    // The param sub-selector: every installed variant sharing the active model's
    // family (e.g. all "gemma4:*"). Shown only when the active model is installed
    // and its family offers more than one param size to switch between. Cloud models
    // are excluded — this sub-picker is ungated, and cloud selection is gated in the
    // main list (see canRunCloud + the cloud-row branch there).
    const activeFamily = activeModel ? familyOf(activeModel).toLowerCase() : '';
    const activeTag = tagOf(activeModel);
    const familyVariants = useMemo(
        () =>
            activeFamily
                ? sortedModels.filter((model) => !model.isCloud && familyOf(model.name).toLowerCase() === activeFamily)
                : [],
        [sortedModels, activeFamily],
    );
    const showParam = activeTag.length > 0 && installedNames.has(activeModel) && familyVariants.length > 1;

    const pullEntries = useMemo(() => Object.entries(pulls), [pulls]);

    const trimmedQuery = query.trim();
    const showPullAction =
        trimmedQuery.length > 0 &&
        !installedNames.has(trimmedQuery) &&
        !pulls[trimmedQuery] &&
        // An OpenRouter cloud id or a userkey:: custom id is NOT an Ollama model —
        // never offer to "pull" it (that hits the daemon and fails "file does not
        // exist"). Ollama ":cloud" tags ARE pullable via the daemon (see
        // deleteModelIncludingCloud's pull path), so use isCloudModel (OpenRouter
        // only), NOT isCloudModelName (which also matches ":cloud").
        !isCloudModel(trimmedQuery) &&
        !isCustomModelName(trimmedQuery);

    // Custom (userkey::) and cloud (OpenRouter) models never live in the local
    // models list and aren't Ollama-pullable, so exclude them from the "not
    // installed / Pull" treatment (else a selected cloud model shows a bogus
    // "Default model · not installed" card + a Pull button that would fail).
    const activeMissing =
        activeModel.length > 0 &&
        !installedNames.has(activeModel) &&
        !pulls[activeModel] &&
        !isCloudModelName(activeModel) &&
        !isCustomModelName(activeModel);

    // A typed query that is a cloud model id (OpenRouter "vendor/model" with no
    // ":", OR an Ollama ":cloud"/"-cloud" tag) but isn't yet saved to the picker
    // shortlist → offer a "Save" action right where "Pull" appears for locals, so
    // cloud models can be added from the picker instead of a trip to the Models
    // app. The convention: a trailing ":cloud"/"-cloud" means Ollama cloud;
    // otherwise a "/" (with no ":") is an OpenRouter id.
    const savedCloudIds = useMemo(() => new Set(cloudModels.map((model) => model.id)), [cloudModels]);
    const showSaveCloudAction =
        trimmedQuery.length > 0 &&
        isCloudModelName(trimmedQuery) &&
        !savedCloudIds.has(trimmedQuery) &&
        // Don't shadow the Ollama-":cloud" Pull action — those ARE pullable via the
        // daemon, so the existing Pull row is the better affordance there. The Save
        // row is for ids that aren't local-pullable (OpenRouter) — i.e. NOT ":cloud".
        !isOllamaCloudModel(trimmedQuery);

    // The active model's GGUF basename (original casing, e.g. "GLM-5.2") for the
    // trigger label. Looked up from the enriched models list.
    const activeBasename = useMemo(
        () => models.find((model) => model.name === activeModel)?.basename,
        [models, activeModel],
    );

    // Trigger label — a custom (userkey::) model shows its bare model_name, not the
    // internal namespaced id.
    const triggerLabel = isCustomModelName(activeModel)
        ? parseCustomModelId(activeModel)?.model ?? activeModel
        : shortModelLabel(activeModel, activeBasename);

    const handleSelect = (name: string) => {
        noteModelUsed(name);
        onSelect(name);
        setPanel(null);
    };

    // Cloud models use the SAME callback as local/custom models. The parent owns
    // per-conversation state; bypassing onSelect here changed only the app-wide
    // default in Code/Kanban, so the conversation's stored model immediately won.
    const handleCloudSelect = (id: string) => {
        noteModelUsed(id);
        onSelect(id);
        setPanel(null);
    };

    const handlePull = (name: string) => {
        onPull(name);
        setQuery('');
    };

    // Reset positioning to the defaults before a panel mounts; the layout effect
    // below re-measures and flips/clamps as needed before paint.
    const togglePanel = (next: 'model' | 'param') => {
        if (panel === next) {
            setPanel(null);
            return;
        }
        // Re-fetch installed models each time the full picker opens so freshly
        // pulled (or deleted) models show up without a restart.
        if (next === 'model') onOpen?.();
        setDropUp(false);
        setShiftLeft(null);
        setFrozenWidth(null);
        setPanel(next);
    };

    // After the popover mounts, keep it on screen. The default is to drop DOWN.
    // We only flip it UP when there isn't room below the trigger AND there IS
    // room above it (i.e. the trigger is near the bottom of the screen) — so a
    // trigger near the top of the screen never bleeds up over the top edge.
    // Also pin the left edge in if right-anchoring spills it off the left.
    // Runs before paint (same render pass), so there's no visible jump.
    useLayoutEffect(() => {
        if (!open) return;
        const trigger = rootRef.current;
        const popover = popoverRef.current;
        if (!trigger || !popover) return;
        const margin = 8;
        const triggerRect = trigger.getBoundingClientRect();
        const popoverRect = popover.getBoundingClientRect();
        const spaceBelow = window.innerHeight - (triggerRect.bottom + margin);
        const spaceAbove = triggerRect.top - margin;
        // Only flip up when there's not enough room below AND there is enough
        // room above to fit the popover. Otherwise keep the default (down).
        if (spaceBelow < popoverRect.height && spaceAbove >= popoverRect.height) {
            setDropUp(true);
        }
        if (popoverRect.left < margin) {
            const parent = rootRef.current?.getBoundingClientRect();
            if (parent) setShiftLeft(margin - parent.left);
        }
    }, [open, panel]);

    // The popover sizes itself to its longest row (CSS width: max-content, 360–400px, the name wrapping past
    // that). While it is open its width only GROWS: typing a filter never makes it jump narrower, but a list that
    // arrives after opening (the picker re-fetches installed models on open; the first open can beat the first
    // fetch) still gets its room. The natural width is read with the held width dropped for one synchronous
    // measurement, before paint — so nothing flickers. Never while a filter is typed: a long "Pull “…”" row
    // must not widen the picker under the user's fingers (it wraps instead).
    const filtering = query.trim() !== '';
    useLayoutEffect(() => {
        if (!open || filtering) return;
        const popover = popoverRef.current;
        if (!popover) return;
        const held = popover.style.width;
        popover.style.width = '';
        const natural = Math.ceil(popover.getBoundingClientRect().width);
        popover.style.width = held;
        setFrozenWidth((current) => (current !== null && current >= natural ? current : natural));
    }, [open, panel, filtering, filteredModels, visibleCloudModels, visibleCustomRows, lockedCloudModels, lockedOllamaCloud, pullEntries]);

    const popoverStyle: React.CSSProperties | undefined =
        shiftLeft !== null || frozenWidth !== null
            ? {
                  ...(shiftLeft !== null ? { left: shiftLeft, right: 'auto' as const } : {}),
                  ...(frozenWidth !== null ? { width: frozenWidth } : {}),
              }
            : undefined;

    return (
        <div className="model-selector" ref={rootRef}>
            <div className="model-trigger">
                <button
                    type="button"
                    className={`model-name-btn ${activeMissing ? 'warn' : ''}`}
                    onClick={() => togglePanel('model')}
                    title={activeMissing ? `${activeModel} is not installed` : activeModel || 'Choose a model'}
                    aria-haspopup="dialog"
                    aria-expanded={panel === 'model'}
                >
                    <span className="model-name-text">{triggerLabel}</span>
                    <ChevronIcon />
                </button>

                {showParam && (
                    <button
                        type="button"
                        className="model-param-btn"
                        onClick={() => togglePanel('param')}
                        title={`Parameter size — ${activeTag}`}
                        aria-haspopup="menu"
                        aria-expanded={panel === 'param'}
                    >
                        <span className="model-param-text">{activeTag}</span>
                        <ChevronIcon />
                    </button>
                )}
            </div>

            {panel === 'model' && (
                <EditComposerPopoverPortal
                    rootRef={rootRef}
                    align="right"
                    open={open}
                    estimatedHeight={520}
                    maxWidthCap={MODEL_POPOVER_MAX_WIDTH}
                >
                    <div
                        ref={popoverRef}
                        className={`model-popover ${dropUp ? '' : 'drop-down'}`}
                        style={popoverStyle}
                        role="dialog"
                        aria-label="Model picker"
                    >
                        <div className="model-search">
                        <input
                            ref={inputRef}
                            type="text"
                            placeholder="Search models or pull new Ollama model…"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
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
                                if (event.key === 'Enter' && showPullAction) {
                                    event.preventDefault();
                                    handlePull(trimmedQuery);
                                } else if (event.key === 'Enter' && showSaveCloudAction && onSaveCloudModel) {
                                    event.preventDefault();
                                    onSaveCloudModel(trimmedQuery);
                                    handleSelect(trimmedQuery);
                                    setQuery('');
                                    setPanel(null);
                                }
                            }}
                        />
                    </div>

                    <div className="model-filter-row">
                        <div className="model-filter-left">
                            <label className="model-cloud-filter">
                                <span>Cloud</span>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={cloudEnabled}
                                    aria-label="Show cloud models"
                                    className={`switch small ${cloudEnabled ? 'on' : ''}`}
                                    onClick={toggleCloud}
                                >
                                    <span className="switch-knob" />
                                </button>
                            </label>
                            {onOpenModelsApp && (
                                <button
                                    type="button"
                                    className="model-browse-link"
                                    title="Browse &amp; save models in the Models app"
                                    onClick={() => {
                                        setPanel(null);
                                        onOpenModelsApp();
                                    }}
                                >
                                    Models
                                    <ExternalLinkIcon />
                                </button>
                            )}
                        </div>
                        <div className="model-sort-toggle" role="group" aria-label="Sort models">
                            <button
                                type="button"
                                className={sortMode === 'recent' ? 'active' : ''}
                                aria-pressed={sortMode === 'recent'}
                                onClick={() => pickSort('recent')}
                            >
                                Recent
                            </button>
                            <button
                                type="button"
                                className={sortMode === 'az' ? 'active' : ''}
                                aria-pressed={sortMode === 'az'}
                                onClick={() => pickSort('az')}
                            >
                                A–Z
                            </button>
                        </div>
                    </div>

                    <div className="model-list">
                        {ollamaState === 'offline' && (
                            <div className="model-empty">
                                Ollama is offline. Start it with <code>ollama serve</code>.
                            </div>
                        )}

                        {/* The user's OWN API-key models are now intermixed with
                            locals + cloud in the unified list below (no separate
                            "Your API keys" group/header). A key icon renders to the
                            LEFT of the name so they're never confused with cloud
                            (OpenRouter) models — see the custom-row branch in
                            unifiedRows.map. */}

                        {/* Web cloud models the user can run are merged into the
                            unified list below, intermixed with local Ollama models and
                            sorted together (see unifiedRows) — no separate section.
                            Cloud models the user CAN'T run yet sit greyed out in the
                            trailing "Cloud models" group (showLockedGroup). */}

                        {pullEntries.map(([name, state]) => (
                            <div key={`pull-${name}`} className="model-row pulling">
                                <div className="model-row-main">
                                    <span className="model-row-name">{name}</span>
                                    <span className="model-row-sub">
                                        {state.error ? state.error : state.status}
                                        {state.percent !== null && !state.error ? ` · ${state.percent}%` : ''}
                                    </span>
                                    <div className="pull-track" aria-hidden="true">
                                        <div
                                            className={`pull-fill ${state.percent === null ? 'indeterminate' : ''}`}
                                            style={state.percent !== null ? { width: `${state.percent}%` } : undefined}
                                        />
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="row-action"
                                    title="Cancel download"
                                    onClick={() => onCancelPull(name)}
                                >
                                    Cancel
                                </button>
                            </div>
                        ))}

                        {activeMissing && (
                            <div className="model-row missing">
                                <div className="model-row-main">
                                    <span className="model-row-name">{activeModel}</span>
                                    <span className="model-row-sub">Default model · not installed</span>
                                </div>
                                <button type="button" className="row-action pull" onClick={() => handlePull(activeModel)}>
                                    Pull
                                </button>
                            </div>
                        )}

                        {unifiedRows.map((row) => {
                            const isActive = row.id === activeModel;

                            // Cloud model row — styled exactly like a local row
                            // (provider-stripped name, context, capability badges), plus
                            // a persistent cloud glyph on the right (like the Ollama app).
                            // A locked model swaps in an Upgrade action on hover.
                            if (row.kind === 'cloud') {
                                const model = row.cloud;
                                // A saved cloud model is runnable when the user can run cloud
                                // models at all (signed-in + paid) AND their tier's gate permits
                                // THIS model. With per-tier gating a paid user can still be
                                // blocked from a saved closed-frontier model (Plus) or a saved
                                // higher-draw model (Starter). cloudModelUpgradeMessage returns
                                // null when the model is allowed, or the specific tier-aware
                                // reason it isn't. It needs the FULL browse catalog to classify
                                // the model; without it we fall back to a generic block.
                                const blockedReason = canRunCloud
                                    ? cloudModelUpgradeMessage(cloudGate, model.id, cloudFullCatalog)
                                    : 'Cloud models need a paid ChatOSS plan. Upgrade to use them.';
                                const allowed = !blockedReason;
                                const ctx = formatContextLength(model.contextLength);
                                const draw = usageDrawFromPricing(model.pricing);
                                const pricing = formatModelPricing(model.pricing);
                                return (
                                    <button
                                        key={`cloud:${model.id}`}
                                        type="button"
                                        className={`model-row selectable cloud-row ${isActive ? 'active' : ''} ${allowed ? '' : 'disabled'}`}
                                        onClick={() => (allowed ? handleCloudSelect(model.id) : undefined)}
                                        title={allowed ? model.id : blockedReason ?? 'Upgrade your plan to run cloud models'}
                                    >
                                        <span className="model-check" aria-hidden="true">
                                            {isActive ? '✓' : ''}
                                        </span>
                                        <div className="model-row-main">
                                            <span className="model-row-head">
                                                <span className="model-row-name">{row.label}</span>
                                                {ctx && (
                                                    <>
                                                        <span className="model-row-dot" aria-hidden="true">·</span>
                                                        <span
                                                            className="model-row-dim"
                                                            title={`Max context: ${model.contextLength?.toLocaleString()} tokens`}
                                                        >
                                                            {ctx}
                                                        </span>
                                                    </>
                                                )}
                                                {pricing && (
                                                    <>
                                                        <span className="model-row-dot" aria-hidden="true">·</span>
                                                        <span
                                                            className="model-row-dim"
                                                            title={`Pricing: ${pricing} — usage draw shows how quickly this consumes your plan`}
                                                        >
                                                            {pricing}
                                                        </span>
                                                    </>
                                                )}
                                            </span>
                                            <CapabilityBadges capabilities={model.capabilities} />
                                            {(draw || benchmarksFor(model.id)) && (
                                                <span className="model-row-meta">
                                                    {draw && <ModelUsageMeter draw={draw} />}
                                                    <ModelCodeBadge id={model.id} />
                                                </span>
                                            )}
                                            {!allowed && blockedReason && (
                                                <button
                                                    type="button"
                                                    className="model-row-gate-msg"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        onUpgrade?.();
                                                    }}
                                                >
                                                    {blockedReason}
                                                </button>
                                            )}
                                        </div>
                                        <span className="model-row-actions">
                                            {/* Runnable saved-cloud rows get a hover "Delete" that UNSAVES the
                                                model (removes it from the picker shortlist) — mirrors the
                                                Ollama-cloud row's Delete, but calls onUnsave, not onDelete.
                                                Locked rows keep the Upgrade CTA in the shared action slot. */}
                                            {allowed ? (
                                                <span
                                                    className="row-action danger"
                                                    role="button"
                                                    tabIndex={0}
                                                    title={`Remove ${row.label} from your saved models`}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        onUnsave?.(model.id);
                                                    }}
                                                    onKeyDown={(event) => {
                                                        if (event.key === 'Enter' || event.key === ' ') {
                                                            event.preventDefault();
                                                            event.stopPropagation();
                                                            onUnsave?.(model.id);
                                                        }
                                                    }}
                                                >
                                                    Delete
                                                </span>
                                            ) : (
                                                <span
                                                    className="row-action"
                                                    role="button"
                                                    tabIndex={0}
                                                    title={blockedReason ?? undefined}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        onUpgrade?.();
                                                    }}
                                                >
                                                    Upgrade
                                                </span>
                                            )}
                                            <span className="row-cloud" title="Runs in the cloud" aria-hidden="true">
                                                <CloudIcon />
                                            </span>
                                        </span>
                                    </button>
                                );
                            }

                            // The user's OWN API-key model (Settings → API Keys).
                            // Styled like the other rows but with a KEY ICON to the
                            // LEFT of the name so they're never confused with cloud
                            // (OpenRouter) models — no separate header/group, just
                            // intermixed in the unified sorted list. The provider
                            // label rides after a dim dot.
                            if (row.kind === 'custom') {
                                const cr = row.custom;
                                const ctx = formatContextLength(cr.contextLength);
                                return (
                                    <button
                                        key={`custom:${cr.id}`}
                                        type="button"
                                        className={`model-row selectable custom-row ${isActive ? 'active' : ''}`}
                                        onClick={() => handleSelect(cr.id)}
                                        title={`${cr.model} · your ${cr.providerLabel} key`}
                                    >
                                        <span className="model-check" aria-hidden="true">
                                            {isActive ? '✓' : ''}
                                        </span>
                                        <div className="model-row-main">
                                            <span className="model-row-head">
                                                <span
                                                    className="model-row-key"
                                                    title={`Uses your ${cr.providerLabel} API key`}
                                                    aria-hidden="true"
                                                >
                                                    <KeyIcon />
                                                </span>
                                                <span className="model-row-name">{cr.model}</span>
                                                <span className="model-row-dot" aria-hidden="true">·</span>
                                                <span className="model-row-dim">{cr.providerLabel}</span>
                                                {ctx && (
                                                    <>
                                                        <span className="model-row-dot" aria-hidden="true">·</span>
                                                        <span
                                                            className="model-row-dim"
                                                            title={`Max context: ${cr.contextLength?.toLocaleString()} tokens`}
                                                        >
                                                            {ctx}
                                                        </span>
                                                    </>
                                                )}
                                            </span>
                                            {/* BYOK endpoints expose no capability API, so we assume a
                                                modern provider model thinks / calls tools / sees images
                                                (mirrors modelSupportsCapability) and let the runtime
                                                tolerate a text-only one. Rendered on its own line like
                                                every other row. */}
                                            <CapabilityBadges capabilities={CAPABILITY_ORDER} />
                                        </div>
                                    </button>
                                );
                            }

                            const model = row.local;

                            // Ollama Cloud models (":cloud"/"-cloud" tags, flagged
                            // isCloud) run in Ollama's cloud on a paid ChatOSS plan —
                            // gate them EXACTLY like OpenRouter cloud rows: clickable
                            // when allowed, else dimmed with a hover Upgrade affordance.
                            if (model.isCloud || isOllamaCloudModel(model.name)) {
                                const allowed = canRunCloud;
                                const cloudCtx = formatContextLength(model.contextLength);
                                return (
                                    <button
                                        key={`local:${model.name}`}
                                        type="button"
                                        className={`model-row selectable cloud-row ollama-cloud-row ${isActive ? 'active' : ''} ${allowed ? '' : 'disabled'}`}
                                        onClick={() => (allowed ? handleSelect(model.name) : undefined)}
                                        title={allowed ? model.name : 'Upgrade your plan to run cloud models'}
                                    >
                                        <span className="model-check" aria-hidden="true">
                                            {isActive ? '✓' : ''}
                                        </span>
                                        <div className="model-row-main">
                                            <span className="model-row-head">
                                                <span className="model-row-ollama-logo" aria-hidden="true">
                                                    <OllamaLogo />
                                                </span>
                                                <span className="model-row-name">{model.name}</span>
                                                <span className="model-row-dot" aria-hidden="true">·</span>
                                                <span className="model-row-dim">cloud</span>
                                                {cloudCtx && (
                                                    <>
                                                        <span className="model-row-dot" aria-hidden="true">·</span>
                                                        <span
                                                            className="model-row-dim"
                                                            title={`Max context: ${model.contextLength?.toLocaleString()} tokens`}
                                                        >
                                                            {cloudCtx}
                                                        </span>
                                                    </>
                                                )}
                                            </span>
                                            <CapabilityBadges capabilities={model.capabilities} />
                                        </div>
                                        <span className="model-row-actions">
                                            {/* Runnable Ollama-cloud rows mirror the local row's hover
                                                Delete (onDelete uninstalls the :cloud manifest). Locked
                                                rows keep the Upgrade CTA instead — the two share the
                                                single right-anchored action slot, so only one shows. */}
                                            {allowed ? (
                                                <span
                                                    className="row-action danger"
                                                    role="button"
                                                    tabIndex={0}
                                                    title={`Delete ${model.name}`}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        onDelete(model.name);
                                                    }}
                                                    onKeyDown={(event) => {
                                                        if (event.key === 'Enter' || event.key === ' ') {
                                                            event.preventDefault();
                                                            event.stopPropagation();
                                                            onDelete(model.name);
                                                        }
                                                    }}
                                                >
                                                    Delete
                                                </span>
                                            ) : (
                                                <span
                                                    className="row-action"
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        onUpgrade?.();
                                                    }}
                                                >
                                                    Upgrade
                                                </span>
                                            )}
                                            <span className="row-cloud" title="Runs in the cloud" aria-hidden="true">
                                                <CloudIcon />
                                            </span>
                                        </span>
                                    </button>
                                );
                            }

                            const size = model.isCloud ? '' : formatBytes(model.size);
                            const ctx = formatContextLength(model.contextLength);
                            const param = model.parameterSize?.trim();
                            return (
                                <button
                                    key={`local:${model.name}`}
                                    type="button"
                                    className={`model-row selectable ${isActive ? 'active' : ''}`}
                                    onClick={() => handleSelect(model.name)}
                                >
                                    <span className="model-check" aria-hidden="true">
                                        {isActive ? '✓' : ''}
                                    </span>
                                    <div className="model-row-main">
                                        <span className="model-row-head">
                                            <span className="model-row-ollama-logo" aria-hidden="true">
                                                <OllamaLogo />
                                            </span>
                                            <span className="model-row-name">{model.name}</span>
                                        </span>
                                        {(() => {
                                            const dims: { label: string; className?: string; title?: string }[] = [];
                                            if (param) dims.push({ label: param, className: 'model-row-param', title: `Parameter size: ${param}` });
                                            if (size) dims.push({ label: size });
                                            if (ctx) dims.push({ label: ctx, title: `Max context: ${model.contextLength?.toLocaleString()} tokens` });
                                            if (dims.length === 0) return null;
                                            return (
                                                <span className="model-row-dims">
                                                    {dims.map((d, i) => (
                                                        <React.Fragment key={i}>
                                                            {i > 0 && <span className="model-row-dot" aria-hidden="true">·</span>}
                                                            <span className={`model-row-dim ${d.className ?? ''}`} title={d.title}>{d.label}</span>
                                                        </React.Fragment>
                                                    ))}
                                                </span>
                                            );
                                        })()}
                                        <CapabilityBadges capabilities={model.capabilities} isMlx={isMlxModel(model)} />
                                    </div>
                                    <span className="model-row-actions">
                                        <span
                                            className="row-action danger"
                                            role="button"
                                            tabIndex={0}
                                            title={`Delete ${model.name}`}
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                onDelete(model.name);
                                            }}
                                            onKeyDown={(event) => {
                                                if (event.key === 'Enter' || event.key === ' ') {
                                                    event.preventDefault();
                                                    event.stopPropagation();
                                                    onDelete(model.name);
                                                }
                                            }}
                                        >
                                            Delete
                                        </span>
                                    </span>
                                </button>
                            );
                        })}

                        {showPullAction && (
                            <button type="button" className="model-row pull-action" onClick={() => handlePull(trimmedQuery)}>
                                <span className="model-check" aria-hidden="true">
                                    ↓
                                </span>
                                <div className="model-row-main">
                                    <span className="model-row-name">Pull “{trimmedQuery}”</span>
                                    <span className="model-row-sub">Download from the Ollama registry</span>
                                </div>
                            </button>
                        )}

                        {/* A typed OpenRouter cloud id ("vendor/model") that isn't
                            saved yet → save it to the picker shortlist from here, no
                            trip to the Models app needed. Ollama ":cloud" tags are
                            handled by the Pull row above (they're daemon-pullable). */}
                        {showSaveCloudAction && onSaveCloudModel && (
                            <button
                                type="button"
                                className="model-row pull-action"
                                onClick={() => {
                                    onSaveCloudModel(trimmedQuery);
                                    handleSelect(trimmedQuery);
                                    setQuery('');
                                    setPanel(null);
                                }}
                            >
                                <span className="model-check" aria-hidden="true">
                                    +
                                </span>
                                <div className="model-row-main">
                                    <span className="model-row-name">Save “{trimmedQuery}”</span>
                                    <span className="model-row-sub">Add this OpenRouter model to your picker</span>
                                </div>
                            </button>
                        )}

                        {!showPullAction && unifiedRows.length === 0 && pullEntries.length === 0 && !activeMissing && (
                            <div className="model-empty">
                                {ollamaState === 'offline' ? '' : 'No models found. Type a name to pull one.'}
                            </div>
                        )}

                        {/* 🔒 Cloud models the user can't run yet — greyed out, not
                            selectable, with the push to unlock them. Trails the
                            runnable models so what the user can actually use stays on
                            top (see showLockedCloud). */}
                        {showLockedGroup && (
                            <div className="model-locked-group" role="group" aria-label="Cloud models">
                                <div className="model-locked-label">
                                    <CloudIcon />
                                    <span>Cloud models</span>
                                </div>
                                <div className="model-cloud-unlock">
                                    {cloudSignedIn ? (
                                        <>
                                            <p>
                                                <strong>Choose a paid plan to use cloud models.</strong> Local models
                                                stay free.
                                            </p>
                                            <div className="model-cloud-unlock-actions">
                                                <button
                                                    type="button"
                                                    className="model-cloud-unlock-primary"
                                                    onClick={unlockChoosePlan}
                                                >
                                                    Choose a plan
                                                </button>
                                            </div>
                                        </>
                                    ) : (
                                        <>
                                            <p>
                                                <strong>Create an account and choose a paid plan to use cloud models.</strong>{' '}
                                                Local models stay free.
                                            </p>
                                            <div className="model-cloud-unlock-actions">
                                                <button
                                                    type="button"
                                                    className="model-cloud-unlock-primary"
                                                    onClick={unlockCreateAccount}
                                                >
                                                    Create account
                                                </button>
                                                <button
                                                    type="button"
                                                    className="model-cloud-unlock-link"
                                                    onClick={unlockSignIn}
                                                >
                                                    Sign in
                                                </button>
                                            </div>
                                        </>
                                    )}
                                </div>
                                {lockedCloudModels.map((model) => {
                                    const label = cloudModelLabel(model.id);
                                    const ctx = formatContextLength(model.contextLength);
                                    const isActive = model.id === activeModel;
                                    return (
                                        <div
                                            key={`locked:${model.id}`}
                                            className={`model-row cloud-row disabled locked-row ${isActive ? 'active' : ''}`}
                                            title={lockedRowTitle(label)}
                                            aria-disabled="true"
                                        >
                                            <span className="model-check" aria-hidden="true">
                                                {isActive ? '✓' : ''}
                                            </span>
                                            <div className="model-row-main">
                                                <span className="model-row-head">
                                                    <span className="model-row-name">{label}</span>
                                                    {ctx && (
                                                        <>
                                                            <span className="model-row-dot" aria-hidden="true">·</span>
                                                            <span className="model-row-dim">{ctx}</span>
                                                        </>
                                                    )}
                                                </span>
                                            </div>
                                            <span className="model-row-actions">
                                                <span className="row-cloud" aria-hidden="true">
                                                    <CloudIcon />
                                                </span>
                                            </span>
                                        </div>
                                    );
                                })}
                                {lockedOllamaCloud.map((model) => {
                                    const ctx = formatContextLength(model.contextLength);
                                    const isActive = model.name === activeModel;
                                    return (
                                        <div
                                            key={`locked-ollama:${model.name}`}
                                            className={`model-row cloud-row ollama-cloud-row disabled locked-row ${isActive ? 'active' : ''}`}
                                            title={lockedRowTitle(model.name)}
                                            aria-disabled="true"
                                        >
                                            <span className="model-check" aria-hidden="true">
                                                {isActive ? '✓' : ''}
                                            </span>
                                            <div className="model-row-main">
                                                <span className="model-row-head">
                                                    <span className="model-row-ollama-logo" aria-hidden="true">
                                                        <OllamaLogo />
                                                    </span>
                                                    <span className="model-row-name">{model.name}</span>
                                                    <span className="model-row-dot" aria-hidden="true">·</span>
                                                    <span className="model-row-dim">cloud</span>
                                                    {ctx && (
                                                        <>
                                                            <span className="model-row-dot" aria-hidden="true">·</span>
                                                            <span className="model-row-dim">{ctx}</span>
                                                        </>
                                                    )}
                                                </span>
                                            </div>
                                            <span className="model-row-actions">
                                                <span className="row-cloud" aria-hidden="true">
                                                    <CloudIcon />
                                                </span>
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        {/* Discovery lives in the Models app, not the picker: signed-in
                            users get a pointer to browse + save more (local & cloud). */}
                        {cloudEnabled && cloudSignedIn && onOpenModelsApp && (
                            <button
                                type="button"
                                className="model-row pull-action model-browse-action"
                                onClick={() => {
                                    setPanel(null);
                                    onOpenModelsApp();
                                }}
                            >
                                <span className="model-check" aria-hidden="true">
                                    +
                                </span>
                                <div className="model-row-main">
                                    <span className="model-row-name">Browse &amp; save models…</span>
                                    <span className="model-row-sub">Find local + cloud models in the Models app</span>
                                </div>
                            </button>
                        )}

                    </div>
                </div>
            </EditComposerPopoverPortal>
            )}

            {panel === 'param' && (
                <EditComposerPopoverPortal
                    rootRef={rootRef}
                    align="right"
                    open={open}
                    estimatedHeight={320}
                    maxWidthCap={MODEL_POPOVER_MAX_WIDTH}
                >
                    <div
                        ref={popoverRef}
                        className={`model-popover model-popover-param ${dropUp ? '' : 'drop-down'}`}
                        style={popoverStyle}
                        role="menu"
                        aria-label="Parameter size"
                    >
                        <div className="model-popover-head">
                        <span className="model-popover-head-label">Parameters</span>
                        <span className="model-popover-head-value">{activeTag}</span>
                    </div>
                    <div className="model-list">
                        {familyVariants.map((model) => {
                            const isActive = model.name === activeModel;
                            const size = formatBytes(model.size);
                            const ctx = formatContextLength(model.contextLength);
                            return (
                                <button
                                    key={model.name}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={isActive}
                                    className={`model-row selectable ${isActive ? 'active' : ''}`}
                                    onClick={() => handleSelect(model.name)}
                                >
                                    <span className="model-check" aria-hidden="true">
                                        {isActive ? '✓' : ''}
                                    </span>
                                    <div className="model-row-main">
                                        <span className="model-row-head">
                                            <span className="model-row-name">{tagOf(model.name) || model.name}</span>
                                            {size && (
                                                <>
                                                    <span className="model-row-dot" aria-hidden="true">·</span>
                                                    <span className="model-row-dim">{size}</span>
                                                </>
                                            )}
                                            {ctx && (
                                                <>
                                                    <span className="model-row-dot" aria-hidden="true">·</span>
                                                    <span
                                                        className="model-row-dim"
                                                        title={`Max context: ${model.contextLength?.toLocaleString()} tokens`}
                                                    >
                                                        {ctx}
                                                    </span>
                                                </>
                                            )}
                                        </span>
                                        <CapabilityBadges capabilities={model.capabilities} isMlx={isMlxModel(model)} />
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                </div>
            </EditComposerPopoverPortal>
            )}
        </div>
    );
};

export default ModelSelector;
