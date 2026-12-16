import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import './models.css';
import { formatBytes, isCloudModelName, isMlxModel, type OllamaModel, type PullState } from '../lib/ollama';
import { fetchBrowsableCloudModels, cloudModelUpgradeMessage, type CloudModel, type CloudModelGate } from '../lib/cloud';
import { savedCloudModels, savedModelFromCloud, type SavedModel } from '../lib/savedModels';
import { openExternal, hasDesktopBridge } from '../lib/desktop';
import { windowLabel } from '../lib/windowRole';
import { copyToClipboard } from '../lib/clipboard';
import { formatContextLength } from '../lib/formatContext';
import {
    customModelRows,
    getProvidersSync,
    isCustomModelName,
    loadProviders,
    onProvidersChanged,
    saveProviders,
    type CustomModelRow,
    type CustomProvider,
} from '../lib/apiKeys';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { ModelsChatEngine } from './useModelsChat';
import ModelsChatPane from './ModelsChatPane';
import {
    benchmarksFor,
    codingIndexFor,
    expirationDateLabel,
    fetchHuggingFaceReadme,
    fetchModelEndpoints,
    fetchModelMeta,
    getCachedHuggingFaceReadme,
    intelligenceIndexFor,
    isOpenSourceModel,
    isGenerationOnlyModel,
    isNewModel,
    isVariantModel,
    knowledgeCutoffLabel,
    parameterSummaryFor,
    popularityScoreFor,
    providerKeyFor,
    providerLabelFor,
    releaseDateLabel,
    shortModelName,
    sweScoreFor,
    usageDrawFromPricing,
    USAGE_DRAW_LABEL,
    USAGE_DRAW_LEVEL,
    USAGE_DRAW_ORDER,
    type ModelMeta,
    type ProviderEndpoint,
    type UsageDraw,
} from '../lib/modelMeta';

// The Models app — laid out like the Kanban section, three columns:
//
//   [ your models (sidebar) | Model scout (AI chat) | browse/discover (main) ]
//
// • The SIDEBAR is the picker, always in view: installed locals + saved cloud +
//   API-key models, styled like the model-selector popup (click a row = use it;
//   hover a cloud row for remove). What's here is exactly what the picker shows.
// • The CHAT PANE is an agent with tool access to everything on this page (the
//   catalog, benchmarks, usage draw, the picker) — it recommends models for a
//   use case and can save/remove/switch them (see useModelsChat.ts). Resizable,
//   collapsible, and mounted at the app root so a turn survives section switches.
// • The MAIN column is discovery (ollama.com-style): search + filters now live
//   in ITS header (they moved out of the old left nav), then Popular / Newest /
//   the full catalog / Local / Saved views.
//
// The picker's set = installed locals (always) ∪ saved cloud (opt-in) ∪ API-key
// models (Settings → API Keys). See AGENTS.md "The Models section".

const SIDEBAR_COLLAPSED_KEY = 'chatoss.models.sidebarCollapsed.v1';
const CHAT_COLLAPSED_KEY = 'chatoss.models.chatPaneCollapsed.v1';
const CHAT_WIDTH_KEY = 'chatoss.models.chatPaneWidth.v1';

// Fixed sidebar width — must match --models-side-w in models.css (the resize
// math offsets the pointer by it, same convention as KanbanSection).
const SIDEBAR_WIDTH = 280;
const MIN_CHAT_PANE = 440;
const MAX_CHAT_PANE = 700;
const DEFAULT_CHAT_PANE = 460;

// No Ollama "list the whole registry" API exists (the search page is HTML, and
// fetching it cross-origin from the WKWebView is CORS-fragile), so we don't try
// to list pullable models in-app — we link out to the official search page and
// let the user pull any name they find via the search box.
const OLLAMA_SEARCH_URL = 'https://ollama.com/search';

// Models promoted to Starter (gate "low") users at the top of the Discover
// surface. These are low-usage-draw open-source models that perform well, so a
// Starter user gets the most out of their low-usage allowance. A couple
// low-draw open models follow as supporting suggestions. Rows not present in
// the live catalog are skipped at render time, so a stale/missing id degrades
// silently. Order = display order. (openai/* models are banned platform-wide.)
const STARTER_PICK_IDS: string[] = [
    'z-ai/glm-5.2',
    'deepseek/deepseek-v4-flash',
];

type ModelsFilter = 'all' | 'local' | 'cloud' | 'saved';
type CloudSort = 'popular' | 'newest' | 'agentic' | 'intelligence' | 'usage' | 'context' | 'name';
type ModelsViewMode = 'list' | 'table';
type WeightFilter = 'all' | 'open' | 'closed';
type FrontierScope = 'all' | 'open' | 'closed';

// The browse catalog survives a section remount (it's cheap + server-cached, but
// refetching each visit would flash empty). Module-level so it persists while the
// app is open; a fresh app launch refetches.
let cachedCatalog: CloudModel[] | null = null;

const clampPaneWidth = (value: number) => Math.max(MIN_CHAT_PANE, Math.min(MAX_CHAT_PANE, value));

const loadChatPaneWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(CHAT_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampPaneWidth(stored) : DEFAULT_CHAT_PANE;
    } catch {
        return DEFAULT_CHAT_PANE;
    }
};

interface ModelsSectionProps {
    models: OllamaModel[];
    pulls: Record<string, PullState>;
    ollamaState: 'checking' | 'online' | 'offline';
    activeModel: string;
    savedModels: SavedModel[];
    // A catalog the app may already hold (the gated /api/models list for signed-in
    // users) — used to seed the cloud list instantly; the public browse fetch then
    // refreshes it (and is the only source for signed-out/free users).
    gatedCatalog?: CloudModel[];
    onSaveModel: (entry: SavedModel) => void;
    onUnsaveModel: (id: string) => void;
    onSelectModel: (name: string) => void;
    onCloudSelect: (id: string) => void;
    onPullModel: (name: string) => void;
    onCancelPull: (name: string) => void;
    onUninstallModel: (name: string) => void;
    onRefreshModels: () => void;
    cloudSignedIn: boolean;
    cloudGate: CloudModelGate;
    onCloudSignIn: () => void;
    onUpgrade: () => void;
    // The Model-scout chat: the shared composer bundle + the engine (created at
    // the app root, like Kanban's, so background turns survive section switches).
    chatProps: KanbanChatProps;
    engine: ModelsChatEngine;
    // Optional: the bottom dock no longer rides with the sidebar (it's always
    // shown), so this is unused — kept optional for a possible future consumer.
    onSidebarOpenChange?: (open: boolean) => void;
}

// ── Small presentational bits ────────────────────────────────────────────────

const CAPABILITY_ORDER = ['thinking', 'tools', 'vision', 'audio'];
const CapabilityBadges: React.FC<{ capabilities?: string[]; isMlx?: boolean }> = ({ capabilities, isMlx }) => {
    const shown = (capabilities ?? [])
        .filter((c) => c !== 'completion' && !(isMlx && c === 'vision'))
        .sort((a, b) => {
            const ai = CAPABILITY_ORDER.indexOf(a);
            const bi = CAPABILITY_ORDER.indexOf(b);
            return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        });
    if (shown.length === 0) return null;
    return (
        <span className="mcap-badges">
            {shown.map((c) => (
                <span key={c} className={`mcap mcap--${c}`}>
                    {c}
                </span>
            ))}
        </span>
    );
};

// The 5-segment usage-draw meter. This is the ONLY cost signal in the app —
// never a dollar amount (owner rule; see lib/modelMeta.ts).
const UsageMeter: React.FC<{ draw: UsageDraw }> = ({ draw }) => {
    const level = USAGE_DRAW_LEVEL[draw];
    return (
        <span
            className={`usage-meter usage-meter--${draw}`}
            title={`${USAGE_DRAW_LABEL[draw]} usage draw — how quickly this model consumes your plan's monthly usage. Levels, not prices.`}
        >
            <span className="usage-meter-bars" aria-hidden="true">
                {[1, 2, 3, 4, 5].map((step) => (
                    <i key={step} className={step <= level ? 'on' : ''} />
                ))}
            </span>
            <span className="usage-meter-label">{USAGE_DRAW_LABEL[draw]}</span>
        </span>
    );
};

// Copy an exact model id/name to the clipboard (the owner wants names easy to
// grab). Shows a transient "Copied" state.
const CopyButton: React.FC<{ text: string }> = ({ text }) => {
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | null>(null);
    useEffect(() => () => window.clearTimeout(timer.current ?? undefined), []);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            // clipboard blocked — the id is still visible to select by hand
        }
        setCopied(true);
        window.clearTimeout(timer.current ?? undefined);
        timer.current = window.setTimeout(() => setCopied(false), 1400);
    };
    return (
        <button type="button" className={`models-copy ${copied ? 'is-copied' : ''}`} title={`Copy “${text}”`} onClick={copy}>
            {copied ? 'Copied ✓' : 'Copy id'}
        </button>
    );
};

const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ChatPaneIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h7.5A1.75 1.75 0 0 1 13.5 4.25v5A1.75 1.75 0 0 1 11.75 11H6.5l-3 2.5V11H4.25A1.75 1.75 0 0 1 2.5 9.25v-5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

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

// A key glyph on API-key model cards — "this runs on YOUR key, not the cloud"
// (matches the picker's ModelSelector KeyIcon).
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

const CheckIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// ── Hugging Face model-card markdown (Overview tab "Show more") ─────────────
// Reuses the SAME markdown stack the chat panes use (react-markdown + remark-
// gfm) and the SAME global rendered-markdown typography (.msg-body, defined
// once in App.css and loaded app-wide) so an inlined HF README matches the rest
// of ChatOSS — headings, lists, code, tables, links — in both themes with no new
// typography CSS here. Only three renderers are customized: code blocks get a
// hover copy button (mirrors this file's own CopyButton above), links resolve
// HF-relative paths and open externally (never inside the app's webview), and
// images resolve HF-relative paths against HF's raw-content host so they load.

// Flatten a React node tree to plain text, so a code block's copy button copies
// the rendered text rather than JSX.
const nodeToText = (node: React.ReactNode): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeToText).join('');
    if (React.isValidElement(node)) return nodeToText((node.props as { children?: React.ReactNode }).children);
    return '';
};

const HfCodeBlock: React.FC<React.ComponentProps<'pre'>> = ({ children, ...props }) => {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        const text = nodeToText(children).replace(/\n+$/, '');
        if (await copyToClipboard(text)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
        }
    };
    return (
        <div className="code-block">
            <button type="button" className={`code-copy ${copied ? 'copied' : ''}`} onClick={() => void copy()}>
                {copied ? 'Copied ✓' : 'Copy'}
            </button>
            <pre {...props}>{children}</pre>
        </div>
    );
};

// HF READMEs commonly use repo-relative links/images ("docs/usage.md",
// "images/logo.png"). Resolve anything that isn't already absolute (or a bare
// fragment/mailto) against the given HF base so it actually resolves; leave
// absolute URLs untouched.
const resolveHfUrl = (href: string | undefined, base: string): string | undefined => {
    if (!href) return href;
    if (/^(https?:|data:|mailto:|#)/i.test(href)) return href;
    try {
        return new URL(href, base).toString();
    } catch {
        return href;
    }
};

// Resolve every URL in an HTML `srcset` ("url 1x, url2 2x" / "url 640w, …")
// against the HF raw base so a model card's responsive <img>/<source> logos
// that use repo-relative paths still load; absolute URLs pass through untouched.
const resolveHfSrcset = (srcset: string | undefined, base: string): string | undefined => {
    if (!srcset) return srcset;
    return srcset
        .split(',')
        .map((candidate) => {
            const trimmed = candidate.trim();
            if (!trimmed) return '';
            const [url, ...descriptors] = trimmed.split(/\s+/);
            return [resolveHfUrl(url, base) ?? url, ...descriptors].join(' ');
        })
        .filter(Boolean)
        .join(', ');
};

// Sanitize schema for the raw HTML embedded in a Hugging Face model card.
//
// HF READMEs are Markdown that lean heavily on raw HTML for layout — centered
// logo blocks (<div align><picture><source><img>), small notice <div>s, <br>
// spacing, <details>/<summary>, tables. We render that HTML (react-markdown +
// rehype-raw) but ONLY after this sanitizer runs, so a hostile/injected card
// can't execute script, open an iframe, or smuggle a javascript:/data: URL.
//
// We start from hast-util-sanitize's GitHub-style `defaultSchema`, which is
// already close to what we want: it allows the presentational layout tags
// (div/span/picture/source/details/summary/sub/sup + the full table set) and
// the presentational attrs (align/width/height/color/…) via its `*` allowlist,
// restricts href to http(s)/mailto and src to http(s), and — critically —
// DROPS every attribute it doesn't list, which means inline `style` and all
// `on*` event handlers are stripped, and non-http(s) URLs (javascript:, data:)
// are removed from href/src. We extend it only minimally:
//   • `strip` the CONTENT of dangerous/inert containers (default only strips
//     <script>; without also stripping <style> its CSS text would leak through
//     as literal visible text, since unlisted tags are otherwise "unwrapped"),
//   • let <img>/<source> carry `srcset` (responsive logos) + explicit sizing.
// The #fff3cd "config update" notice <div> in the repro keeps its text but
// loses its inline background style — it renders as a plain block, which is the
// intended trade-off.
const HF_SANITIZE_SCHEMA: typeof defaultSchema = {
    ...defaultSchema,
    strip: Array.from(
        new Set([
            ...(defaultSchema.strip ?? []),
            'script',
            'style',
            'iframe',
            'object',
            'embed',
            'link',
            'meta',
            'base',
            'form',
            'noscript',
            'textarea',
        ]),
    ),
    attributes: {
        ...defaultSchema.attributes,
        // default img allowlist is [aria…, longDesc, src]; add srcset (responsive
        // logos) and explicit width/height (also covered by `*`, listed for clarity).
        img: [...(defaultSchema.attributes?.img ?? []), 'srcSet', 'width', 'height'],
        // default source allowlist is [srcSet]; add the picture-swap attrs a
        // dark/light logo block uses (media is in `*`; type/sizes are not).
        source: [...(defaultSchema.attributes?.source ?? []), 'media', 'type', 'sizes', 'width', 'height'],
    },
};

const buildHfMarkdownComponents = (hfId: string): Components => {
    const linkBase = `https://huggingface.co/${hfId}/blob/main/`;
    const imgBase = `https://huggingface.co/${hfId}/resolve/main/`;
    return {
        pre: ({ node, ...props }) => <HfCodeBlock {...props} />,
        // NB: these overrides apply to the FINAL hast tree, so they also cover
        // <a>/<img>/<source> that came from RAW HTML in the card (not just
        // Markdown-syntax links/images) — the whole point of Fix 1.
        a: ({ node, href, children, ...props }) => {
            const resolved = resolveHfUrl(href, linkBase);
            return (
                <a
                    {...props}
                    href={resolved}
                    onClick={(event) => {
                        if (!resolved) return;
                        event.preventDefault();
                        void openExternal(resolved);
                    }}
                >
                    {children}
                </a>
            );
        },
        img: ({ node, src, srcSet, alt, ...props }) => (
            <img
                {...props}
                src={resolveHfUrl(typeof src === 'string' ? src : undefined, imgBase)}
                srcSet={typeof srcSet === 'string' ? resolveHfSrcset(srcSet, imgBase) : undefined}
                alt={alt ?? ''}
                loading="lazy"
            />
        ),
        source: ({ node, srcSet, ...props }) => (
            <source {...props} srcSet={typeof srcSet === 'string' ? resolveHfSrcset(srcSet, imgBase) : undefined} />
        ),
        table: ({ node, ...props }) => (
            <div className="msg-table-wrap">
                <table {...props} />
            </div>
        ),
    };
};

const FILTERS: { id: ModelsFilter; label: string }[] = [
    { id: 'all', label: 'Discover' },
    { id: 'local', label: 'Local' },
    { id: 'cloud', label: 'Cloud' },
    { id: 'saved', label: 'Saved' },
];

const CTX_STOPS: { label: string; min: number }[] = [
    { label: '128K+', min: 131_072 },
    { label: '256K+', min: 262_144 },
    { label: '1M+', min: 1_000_000 },
];

const SORTS: { id: CloudSort; label: string }[] = [
    { id: 'popular', label: 'Popular' },
    { id: 'newest', label: 'Newest' },
    { id: 'intelligence', label: 'Intelligence Index' },
    { id: 'agentic', label: 'Agentic Coding' },
    { id: 'usage', label: 'Usage: low to high' },
    { id: 'context', label: 'Context Length' },
    { id: 'name', label: 'Name A–Z' },
];

const FRONTIER_SCOPES: { id: FrontierScope; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'open', label: 'Open' },
    { id: 'closed', label: 'Closed' },
];

const PROVIDER_FILTERS: { key: string; label: string }[] = [
    { key: 'deepseek', label: 'DeepSeek' },
    { key: 'z-ai', label: 'Z.ai (GLM)' },
    { key: 'moonshotai', label: 'Moonshot (Kimi)' },
    { key: 'qwen', label: 'Qwen' },
    { key: 'minimax', label: 'MiniMax' },
    { key: 'anthropic', label: 'Anthropic' },
    { key: 'google', label: 'Google' },
    { key: 'xiaomi', label: 'Xiaomi MiMo' },
    { key: 'mistralai', label: 'Mistral' },
    { key: 'nvidia', label: 'NVIDIA' },
];

// The desktop's enriched row — the same facts the web app's EnrichedModel
// carries, derived from the live browse catalog + public enrichment. Every
// sort/spotlight/card reads this shape so they can never disagree.
interface CloudViewModel {
    model: CloudModel;
    meta?: ModelMeta;
    catalogIndex: number;
    shortName: string;
    providerKey: string;
    providerLabel: string;
    open: boolean | null;
    draw: UsageDraw | null;
    intelligence: number | null;
    coding: number | null;
    swe: number | null;
    popularity: number;
    created?: number;
}

const toCloudView = (
    model: CloudModel,
    meta: Map<string, ModelMeta>,
    catalogIndex: number,
): CloudViewModel => {
    const entry = meta.get(model.id);
    return {
        model,
        meta: entry,
        catalogIndex,
        shortName: shortModelName(model.name),
        providerKey: providerKeyFor(model.id),
        providerLabel: providerLabelFor(model.id),
        open: isOpenSourceModel(model.id, meta),
        draw: usageDrawFromPricing(model.pricing),
        intelligence: intelligenceIndexFor(model.id, meta),
        coding: codingIndexFor(model.id, meta),
        swe: sweScoreFor(model.id),
        popularity: popularityScoreFor(model, meta, catalogIndex),
        created: entry?.created,
    };
};

// Scores are rendered with at most two decimals (the web's
// formatBenchmarkValue behavior); an absent score is an em dash, never 0.
const formatScore = (value: number | null | undefined, suffix = ''): string => {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const rounded = Math.round(value * 100) / 100;
    return `${rounded}${suffix}`;
};

// Deterministic provider-tinted monograms. The web uses vendor logos; the
// desktop stays offline-safe with a colored initial, but keeps the same scan
// affordance (provider identity at the left of every row).
const providerHue = (key: string): number => {
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) % 360;
    return hash;
};

const ProviderMark: React.FC<{ providerKey: string; label: string; size?: 'sm' | 'md' | 'lg' }> = ({
    providerKey,
    label,
    size = 'md',
}) => (
    <span
        className={`provider-mark provider-mark--${size}`}
        style={{ '--provider-hue': providerHue(providerKey) } as React.CSSProperties}
        aria-hidden="true"
        title={label}
    >
        {(label.trim()[0] ?? '?').toUpperCase()}
    </span>
);

const relativeAge = (created?: number): string | null => {
    if (!created) return null;
    const seconds = Math.max(0, Date.now() / 1000 - created);
    const days = Math.floor(seconds / 86_400);
    if (days < 1) return 'Today';
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(months / 12)}y ago`;
};

const SpotlightCard: React.FC<{
    kicker: string;
    view: CloudViewModel;
    metricValue: string;
    metricUnit: string;
    subtext: string;
    onOpen: (id: string) => void;
}> = ({ kicker, view, metricValue, metricUnit, subtext, onOpen }) => (
    <button type="button" className="models-spotlight-card" onClick={() => onOpen(view.model.id)}>
        <span className="models-spotlight-kicker">{kicker}</span>
        <span className="models-spotlight-model">
            <ProviderMark providerKey={view.providerKey} label={view.providerLabel} />
            <span className="models-spotlight-name">{view.shortName}</span>
        </span>
        <span className="models-spotlight-metric">
            <strong>{metricValue}</strong>
            <span>{metricUnit}</span>
        </span>
        <span className="models-spotlight-sub">{subtext}</span>
    </button>
);

// ── Dense table view (web's OpenRouter-style alternate) ─────────────────────
const ModelsTable: React.FC<{
    views: CloudViewModel[];
    sort: CloudSort;
    activeModel: string;
    savedIds: Set<string>;
    onSortChange: (sort: CloudSort) => void;
    onOpen: (id: string) => void;
    onSave: (model: CloudModel) => void;
    onUnsave: (id: string) => void;
}> = ({ views, sort, activeModel, savedIds, onSortChange, onOpen, onSave, onUnsave }) => {
    const sortLabel = (id: CloudSort, label: string, direction: '↑' | '↓' = '↓') => (
        <button
            type="button"
            className={sort === id ? 'active' : ''}
            onClick={() => onSortChange(id)}
            title={`Sort by ${label}`}
        >
            {label} {sort === id ? direction : ''}
        </button>
    );
    return (
        <div className="models-table-wrap">
            <table className="models-table">
                <thead>
                    <tr>
                        <th className="models-table-model-col">{sortLabel('name', 'Model', '↑')}</th>
                        <th className="num">{sortLabel('agentic', 'Coding')}</th>
                        <th className="num">{sortLabel('intelligence', 'Intel')}</th>
                        <th className="num">{sortLabel('usage', 'Usage', '↑')}</th>
                        <th className="num">{sortLabel('context', 'Context')}</th>
                        <th className="num">{sortLabel('newest', 'Released')}</th>
                        <th className="models-table-action-col">Picker</th>
                    </tr>
                </thead>
                <tbody>
                    {views.map((view) => {
                        const saved = savedIds.has(view.model.id);
                        return (
                            <tr
                                key={view.model.id}
                                className={view.model.id === activeModel ? 'is-active' : ''}
                                tabIndex={0}
                                onClick={() => onOpen(view.model.id)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        onOpen(view.model.id);
                                    }
                                }}
                            >
                                <td>
                                    <span className="models-table-model">
                                        {sort === 'popular' && (
                                            <span className="models-table-rank">
                                                {views.indexOf(view) + 1}
                                            </span>
                                        )}
                                        <ProviderMark providerKey={view.providerKey} label={view.providerLabel} size="sm" />
                                        <span className="models-table-name">
                                            <span>
                                                {view.shortName}
                                                {view.open === true && <em>Open</em>}
                                                {view.model.id === activeModel && <b className="is-active-label">In use</b>}
                                            </span>
                                            <span className="models-table-id">{view.model.id}</span>
                                        </span>
                                    </span>
                                </td>
                                <td className="num strong">{formatScore(view.coding ?? view.swe)}</td>
                                <td className="num">{formatScore(view.intelligence)}</td>
                                <td className="num">{view.draw ? USAGE_DRAW_LABEL[view.draw] : '—'}</td>
                                <td className="num">{view.model.contextLength ? formatContextLength(view.model.contextLength) : '—'}</td>
                                <td className="num dim">{relativeAge(view.created) ?? '—'}</td>
                                <td className="models-table-action">
                                    <button
                                        type="button"
                                        className={`models-btn ${saved ? 'is-saved' : 'primary'}`}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            if (saved) onUnsave(view.model.id);
                                            else onSave(view.model);
                                        }}
                                    >
                                        {saved ? '✓ Saved' : '+ Save'}
                                    </button>
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
};

const ModelsSection: React.FC<ModelsSectionProps> = ({
    models,
    pulls,
    ollamaState,
    activeModel,
    savedModels,
    gatedCatalog,
    onSaveModel,
    onUnsaveModel,
    onSelectModel,
    onCloudSelect,
    onPullModel,
    onCancelPull,
    onUninstallModel,
    onRefreshModels,
    cloudSignedIn,
    cloudGate,
    onCloudSignIn,
    onUpgrade,
    chatProps,
    engine,
    onSidebarOpenChange,
}) => {
    const [collapsed, setCollapsed] = useState(() => {
        try {
            return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
        } catch {
            return false;
        }
    });
    const [chatCollapsed, setChatCollapsed] = useState(() => {
        try {
            return localStorage.getItem(CHAT_COLLAPSED_KEY) === '1';
        } catch {
            return false;
        }
    });
    const [chatPaneWidth, setChatPaneWidth] = useState(loadChatPaneWidth);
    const [resizing, setResizing] = useState(false);
    const shellRef = useRef<HTMLDivElement>(null);
    const mainBodyRef = useRef<HTMLDivElement>(null);
    const [filter, setFilter] = useState<ModelsFilter>('all');
    const [query, setQuery] = useState('');
    const [catalog, setCatalog] = useState<CloudModel[]>(() => cachedCatalog ?? gatedCatalog ?? []);
    const [catalogLoading, setCatalogLoading] = useState(cachedCatalog === null && !(gatedCatalog && gatedCatalog.length));
    // Enrichment (descriptions + release dates) joined onto catalog rows by id.
    // Empty map until the public index responds; everything renders without it.
    const [meta, setMeta] = useState<Map<string, ModelMeta>>(() => new Map());
    // The user's own API-key models (Settings → API Keys). Self-read from the
    // store (same pattern as ModelSelector) and refreshed on its change event so a
    // key added in Settings shows up here — and in the sidebar — at once.
    const [customRows, setCustomRows] = useState<CustomModelRow[]>(() => customModelRows());
    // The providers behind those rows (authoritative list from the store) — drives
    // the editable "Your API Key Models" group so an add box can target a specific
    // provider, and a provider whose last model is removed still shows an add box
    // (instead of vanishing). customDrafts holds each provider's add-input text.
    const [providers, setProviders] = useState<CustomProvider[]>(() => getProvidersSync());
    const [customDrafts, setCustomDrafts] = useState<Record<string, string>>({});
    // Discovery facets (session-only on purpose — a filter is a browsing gesture,
    // not a setting). These mirror the web app's /models sidebar: type,
    // capabilities, context, provider/family, usage tier, and variants.
    const [capFilter, setCapFilter] = useState<Set<string>>(() => new Set());
    const [usageFilter, setUsageFilter] = useState<Set<UsageDraw>>(() => new Set());
    const [providerFilter, setProviderFilter] = useState<Set<string>>(() => new Set());
    const [weightFilter, setWeightFilter] = useState<WeightFilter>('all');
    const [minCtx, setMinCtx] = useState<number | null>(null);
    const [sort, setSort] = useState<CloudSort>('popular');
    const [showVariants, setShowVariants] = useState(false);
    const [viewMode, setViewMode] = useState<ModelsViewMode>('list');
    // The Live Frontier Snapshot is the web-style "top models" hero. Users can
    // hide it for a dense list; the choice lasts for the session.
    const [showSpotlight, setShowSpotlight] = useState(true);
    const [frontierScope, setFrontierScope] = useState<FrontierScope>('all');
    // The web-style facet rail can be tucked away when the chat + library
    // columns leave the catalog tight (small windows). Session-only.
    const [filtersOpen, setFiltersOpen] = useState(true);
    // Which cloud cards have their full (un-clipped) description expanded. A
    // "Read more" button on a card toggles its id into this set (Card 9). The
    // clipped description is the default; expanding reveals the full upstream
    // blurb (scrubbed of $ amounts), so a long description doesn't force a wall
    // of text onto every card.
    const [expandedDesc, setExpandedDesc] = useState<Set<string>>(() => new Set());
    const toggleDesc = useCallback((id: string) => {
        setExpandedDesc((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }, []);

    // The single-model detail screen (owner ask: "click on a model to be taken
    // to just a single model screen showing everything about that model with
    // section selectors on the screen, like OpenRouter"). null = the list view.
    // Set to a model id to open that model's detail page. We resolve the id
    // against the cloud catalog, the installed locals, the saved entries, or the
    // API-key rows so any model the user can see opens a detail.
    const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
    // The detail page's in-page section selectors (Overview / Specs & capabilities /
    // Benchmarks / Providers) — a simple tab strip, like OpenRouter's model page
    // sections.
    const [detailTab, setDetailTab] = useState<'overview' | 'specs' | 'benchmarks' | 'providers'>('overview');
    // (The old "Best at code" / Popular / New quick-filter state is gone — those
    // were scroll anchors pretending to be filters. The new right-hand rail
    // filters by type, capabilities, context, family, and usage, and the sort
    // control owns popular/newest/intelligence/coding ordering.)

    // ── Richer model details (2026-07-23) — per-model on-demand fetch state ──
    // Both fetches are session-cached inside lib/modelMeta.ts itself (in-memory,
    // keyed by model id), so this component state only tracks what to SHOW for
    // the CURRENTLY open detail — reopening a model within the same session is
    // instant (cache hit) while a fresh model always triggers its own fetch.

    // The open-weight "Show more" Hugging Face model card. Single-slot (only one
    // detail screen is ever open at a time); `id` guards a stale response from
    // rendering after the user has already navigated to a different model.
    const [hfCard, setHfCard] = useState<{
        id: string;
        status: 'loading' | 'loaded' | 'error';
        content?: string;
        error?: string;
    } | null>(null);
    // Whether the open-weight model's full Hugging Face card is showing as a
    // FULL-SCREEN view that takes over the Models content pane (owner: "just show
    // more opens the full screen hugging face view of the model"). Lives alongside
    // the detail-view state machine (`selectedModelId`/`detailTab`): it's cleared
    // whenever the detail closes or the selected model changes, and "← Back" in
    // the full-screen header just flips it off to return to the detail Overview
    // (with detail state/tab preserved). Only ever true for a model with an hfId.
    const [hfFullScreen, setHfFullScreen] = useState(false);
    // "+N more" expander for the Specs tab's supported-parameters chip row.
    const [paramsExpanded, setParamsExpanded] = useState(false);
    // The Providers tab's per-model endpoint list, keyed by model id so
    // switching models and back doesn't show stale data, and a model already
    // fetched this session renders instantly.
    const [providersById, setProvidersById] = useState<
        Record<string, { status: 'loading' | 'loaded' | 'error'; endpoints?: ProviderEndpoint[]; error?: string }>
    >({});
    // Guards against re-issuing a fetch for a model already requested this
    // session (fetchModelEndpoints itself also caches, but this additionally
    // avoids a redundant call + loading-state flicker on every tab re-open).
    const providersRequestedRef = useRef<Set<string>>(new Set());

    // Opening a model's detail resets its in-page tab to Overview and clears the
    // previous model's expanded HF card / params expander — a freshly opened
    // model always starts collapsed, even when its data is cached and would
    // resolve instantly.
    const openModelDetail = useCallback((id: string) => {
        setSelectedModelId(id);
        setDetailTab('overview');
        setHfCard(null);
        setHfFullScreen(false);
        setParamsExpanded(false);
        // Scroll the detail pane to the top for the new model.
        requestAnimationFrame(() => mainBodyRef.current?.scrollTo({ top: 0 }));
    }, []);
    const closeModelDetail = useCallback(() => {
        setSelectedModelId(null);
        setHfFullScreen(false);
    }, []);

    // Open the full-screen Hugging Face model card for `modelId` (owner: "show
    // more opens the full screen hugging face view"). Flips the content pane to
    // the full-screen view and ensures the card is fetched: a cache hit (this
    // session already fetched it) resolves synchronously with no loading flash; a
    // miss fetches on demand while the full-screen view shows its loading state.
    // Re-opening an already-loaded card (after "← Back" then "Show more" again)
    // is instant — the loaded content in `hfCard` is kept as-is.
    const openHfFullScreen = useCallback((hfId: string, modelId: string) => {
        setHfFullScreen(true);
        setHfCard((prev) => {
            if (prev?.id === modelId && prev.status === 'loaded') return prev; // already loaded — keep it
            const cached = getCachedHuggingFaceReadme(hfId);
            if (cached) return { id: modelId, status: 'loaded', content: cached };
            void (async () => {
                try {
                    const content = await fetchHuggingFaceReadme(hfId);
                    setHfCard({ id: modelId, status: 'loaded', content });
                } catch (err) {
                    setHfCard({
                        id: modelId,
                        status: 'error',
                        error: err instanceof Error ? err.message : 'Could not load the model card',
                    });
                }
            })();
            return { id: modelId, status: 'loading' };
        });
    }, []);

    // Fetch a model's Providers-tab endpoints (or reuse this session's cache).
    // Exposed standalone (not only inside an effect) so a "Retry" button after an
    // error can re-trigger it directly.
    const loadProvidersFor = useCallback((modelId: string, canonicalSlug?: string) => {
        if (providersRequestedRef.current.has(modelId)) return;
        providersRequestedRef.current.add(modelId);
        setProvidersById((prev) => ({ ...prev, [modelId]: { status: 'loading' } }));
        fetchModelEndpoints(modelId, canonicalSlug)
            .then((endpoints) => {
                setProvidersById((prev) => ({ ...prev, [modelId]: { status: 'loaded', endpoints } }));
            })
            .catch((err) => {
                providersRequestedRef.current.delete(modelId); // let a Retry click re-fetch
                setProvidersById((prev) => ({
                    ...prev,
                    [modelId]: { status: 'error', error: err instanceof Error ? err.message : 'Failed to load providers' },
                }));
            });
    }, []);

    // Fetch providers the moment the Providers tab is opened for a model that
    // hasn't been requested yet this session.
    useEffect(() => {
        if (detailTab === 'providers' && selectedModelId) {
            loadProvidersFor(selectedModelId, meta.get(selectedModelId)?.canonicalSlug);
        }
    }, [detailTab, selectedModelId, meta, loadProvidersFor]);

    useEffect(() => {
        try {
            localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
        } catch {
            // non-essential UI state
        }
    }, [collapsed]);

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_COLLAPSED_KEY, chatCollapsed ? '1' : '0');
        } catch {
            // non-essential UI state
        }
    }, [chatCollapsed]);

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_WIDTH_KEY, String(chatPaneWidth));
        } catch {
            // non-essential UI state
        }
    }, [chatPaneWidth]);

    useEffect(() => {
        onSidebarOpenChange?.(!collapsed);
    }, [collapsed, onSidebarOpenChange]);

    // Native "View → Toggle Sidebar (⌘B)" menu → toggle BOTH the picker sidebar
    // and the chat pane at once while Models is on screen (mirrors Kanban/Code).
    // Desktop only — this component is only mounted in Models, so the event is a
    // no-op while another section is on screen. The browser-only ⌘B keydown lives
    // in App.tsx (Chat only); the native menu is the reliable path in WKWebView.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            // Menu command carries the focused shell window's label (Phase 4 ①);
            // act only in that window. Single window ⇒ target 'main' ⇒ as before.
            void listen<{ target: string }>('toggle-sidebar', (event) => {
                if (event.payload.target !== windowLabel()) return;
                setCollapsed((value) => !value);
                setChatCollapsed((value) => !value);
            }).then((un) => {
                if (cancelled) un();
                else unlisten = un;
            });
        });
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);

    // Browser-only ⌘B (dev preview): the native menu owns the accelerator in the
    // packaged app, so this is gated to !hasDesktopBridge() to avoid a double-toggle.
    useEffect(() => {
        if (hasDesktopBridge()) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
            if (event.key.toLowerCase() !== 'b') return;
            event.preventDefault();
            setCollapsed((value) => !value);
            setChatCollapsed((value) => !value);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    // Refresh the installed-model list on mount so it reflects any pulls/deletes
    // done elsewhere without needing a restart.
    useEffect(() => {
        onRefreshModels();
    }, [onRefreshModels]);

    // Load API-key models + providers once (async, from the app-data store) and
    // re-read on every add/edit/remove — whether from Settings or the editable
    // "Your API Key Models" group below (both go through the store's change event).
    useEffect(() => {
        const sync = () => {
            setCustomRows(customModelRows());
            setProviders(getProvidersSync());
        };
        void loadProviders().then(sync);
        return onProvidersChanged(sync);
    }, []);

    // Load the browsable cloud catalog (public endpoint — works signed-out). Prefer
    // a warm module cache; otherwise fetch, falling back to the gated seed if the
    // fetch comes back empty (offline / pre-deploy). Only a non-empty result is
    // cached, so a transient failure retries on the next visit.
    useEffect(() => {
        if (cachedCatalog && cachedCatalog.length) {
            setCatalog(cachedCatalog);
            setCatalogLoading(false);
            return;
        }
        let cancelled = false;
        void fetchBrowsableCloudModels().then((list) => {
            if (list.length) cachedCatalog = list;
            if (!cancelled) {
                setCatalog(list.length ? list : gatedCatalog ?? []);
                setCatalogLoading(false);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [gatedCatalog]);

    // Load the enrichment index (module-cached in lib/modelMeta.ts).
    useEffect(() => {
        let cancelled = false;
        void fetchModelMeta().then((map) => {
            if (!cancelled && map.size) setMeta(map);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    // Drag the handle between the chat pane and the main column to resize the
    // pane (same math as KanbanSection: pointer offset minus the sidebar track).
    const startResize = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const left = shellRef.current?.getBoundingClientRect().left ?? 0;
            const sideOffset = collapsed ? 0 : SIDEBAR_WIDTH;
            setResizing(true);
            const onMove = (moveEvent: MouseEvent) =>
                setChatPaneWidth(clampPaneWidth(moveEvent.clientX - left - sideOffset));
            const onUp = () => {
                setResizing(false);
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
        },
        [collapsed],
    );

    const canRunCloud = cloudSignedIn && cloudGate !== 'none';
    const needle = query.trim().toLowerCase();
    const matches = useCallback(
        (...fields: (string | undefined)[]) =>
            !needle || fields.some((f) => (f ?? '').toLowerCase().includes(needle)),
        [needle],
    );

    const installedNames = useMemo(() => new Set(models.map((m) => m.name)), [models]);
    const savedIds = useMemo(() => new Set(savedModels.map((m) => m.id)), [savedModels]);
    const catalogById = useMemo(() => new Map(catalog.map((m) => [m.id, m])), [catalog]);

    // ── Facet filtering ────────────────────────────────────────────────────────
    // These mirror the web app's /models rail: model type, capabilities,
    // context, family, and usage tier. Variants are hidden by default (the web
    // does the same) so routing aliases don't crowd the real models.
    const anyFacet =
        capFilter.size > 0 ||
        usageFilter.size > 0 ||
        providerFilter.size > 0 ||
        weightFilter !== 'all' ||
        minCtx !== null ||
        showVariants;

    const passesFacets = useCallback(
        (
            entry: { capabilities?: string[]; contextLength?: number | null; pricing?: CloudModel['pricing'] },
            opts?: { skipUsage?: boolean },
        ) => {
            if (capFilter.size > 0) {
                const caps = new Set(entry.capabilities ?? []);
                for (const wanted of capFilter) if (!caps.has(wanted)) return false;
            }
            if (minCtx !== null && (entry.contextLength ?? 0) < minCtx) return false;
            if (!opts?.skipUsage && usageFilter.size > 0) {
                const draw = usageDrawFromPricing(entry.pricing);
                if (!draw || !usageFilter.has(draw)) return false;
            }
            return true;
        },
        [capFilter, minCtx, usageFilter],
    );

    // Locals: search + capability/context facets (usage draw doesn't apply —
    // locals are free; an active usage filter shouldn't hide what you own).
    const installed = useMemo(
        () => models.filter((m) => matches(m.name) && passesFacets(m, { skipUsage: true })),
        [models, matches, passesFacets],
    );

    // Generation-only (image/video/audio output) models are not ChatOSS's
    // audience, and routing/batch aliases are hidden unless requested — same
    // defaults as the website. Indexing after this filter also matches the
    // web's catalog-order popularity baseline.
    const discoverableCatalog = useMemo(
        () => catalog.filter((m) => !isGenerationOnlyModel(m.id, meta)),
        [catalog, meta],
    );
    const cloudViews = useMemo(
        () => discoverableCatalog.map((model, index) => toCloudView(model, meta, index)),
        [discoverableCatalog, meta],
    );
    const cloudViewById = useMemo(
        () => new Map(cloudViews.map((view) => [view.model.id, view])),
        [cloudViews],
    );
    const catalogIndexById = useMemo(
        () => new Map(cloudViews.map((view) => [view.model.id, view.catalogIndex])),
        [cloudViews],
    );

    const cloudFiltered = useMemo(
        () =>
            cloudViews.filter(
                (view) =>
                    matches(view.model.name, view.model.id, view.meta?.description) &&
                    passesFacets(view.model) &&
                    (providerFilter.size === 0 || providerFilter.has(view.providerKey)) &&
                    (weightFilter === 'all' ||
                        (view.open !== null && view.open === (weightFilter === 'open'))) &&
                    (showVariants || !isVariantModel(view.model.id) || needle.length > 0),
            ),
        [cloudViews, matches, passesFacets, providerFilter, weightFilter, showVariants, needle],
    );

    // The active sort. Unknown/absent scores sink to the bottom; popularity is
    // the deterministic tie-break, exactly like the web's Intelligence and
    // Agentic sorts.
    const cloudSorted = useMemo(() => {
        const list = [...cloudFiltered];
        const byPopularity = (a: CloudViewModel, b: CloudViewModel) =>
            b.popularity - a.popularity || a.shortName.localeCompare(b.shortName);
        switch (sort) {
            case 'popular':
                list.sort(byPopularity);
                break;
            case 'newest':
                list.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || byPopularity(a, b));
                break;
            case 'agentic':
                list.sort((a, b) => {
                    const ac = a.coding ?? a.swe ?? -1;
                    const bc = b.coding ?? b.swe ?? -1;
                    return bc - ac || byPopularity(a, b);
                });
                break;
            case 'intelligence':
                list.sort((a, b) => (b.intelligence ?? -1) - (a.intelligence ?? -1) || byPopularity(a, b));
                break;
            case 'usage':
                list.sort(
                    (a, b) =>
                        (a.draw ? USAGE_DRAW_LEVEL[a.draw] : 99) -
                            (b.draw ? USAGE_DRAW_LEVEL[b.draw] : 99) || byPopularity(a, b),
                );
                break;
            case 'context':
                list.sort(
                    (a, b) =>
                        (b.model.contextLength ?? 0) - (a.model.contextLength ?? 0) || byPopularity(a, b),
                );
                break;
            case 'name':
                list.sort((a, b) => a.shortName.localeCompare(b.shortName));
                break;
        }
        return list;
    }, [cloudFiltered, sort]);

    // A stable 1..N popularity rank over the whole discoverable catalog, used by
    // the detail page's Specs tab and the Popular list's rank chips. This is the
    // live composite score's ordering, not the retired 18-id snapshot.
    const popularityRankById = useMemo(
        () =>
            new Map(
                [...cloudViews]
                    .sort((a, b) => b.popularity - a.popularity || a.shortName.localeCompare(b.shortName))
                    .map((view, index) => [view.model.id, index + 1]),
            ),
        [cloudViews],
    );
    // "Today's frontier" is the top six by Artificial Analysis Intelligence
    // Index, with Open/Closed scopes. Category winners sit beside it. All of it
    // is derived from the same live rows as the list, so a newly released model
    // appears the moment its scores land.
    const frontier = useMemo(() => {
        const ranked = cloudViews
            .filter((view) => !isVariantModel(view.model.id) && view.intelligence !== null)
            .sort((a, b) => (b.intelligence ?? 0) - (a.intelligence ?? 0) || b.popularity - a.popularity);
        return {
            all: ranked.slice(0, 6),
            open: ranked.filter((view) => view.open === true).slice(0, 6),
            closed: ranked.filter((view) => view.open === false).slice(0, 6),
        };
    }, [cloudViews]);
    const frontierList = frontier[frontierScope];
    const smartestIntel = frontier.all[0];
    const smartestOpen = frontier.open[0];
    const bestValueCoder = useMemo(() => {
        const candidates = cloudViews.filter(
            (view) =>
                !isVariantModel(view.model.id) &&
                view.coding !== null &&
                (view.draw === 'very-low' || view.draw === 'low'),
        );
        return candidates.sort(
            (a, b) =>
                (b.coding ?? 0) - (a.coding ?? 0) ||
                (a.draw ? USAGE_DRAW_LEVEL[a.draw] : 99) - (b.draw ? USAGE_DRAW_LEVEL[b.draw] : 99),
        )[0];
    }, [cloudViews]);
    const newestLaunch = useMemo(
        () =>
            cloudViews
                .filter(
                    (view) =>
                        !isVariantModel(view.model.id) &&
                        view.created !== undefined &&
                        view.intelligence !== null,
                )
                .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0],
        [cloudViews],
    );

    // Models promoted to Starter (gate "low") users at the top of Discover.
    // STARTER_PICK_IDS are low-usage-draw, performant open-source models that get
    // the most out of a Starter low-usage allowance; gpt-oss-120b is the headline
    // (low-cost but performant). Resolved against the full browse catalog so the
    // section is independent of the current Cloud filter/sort — rows missing from
    // the live catalog are skipped (a stale id degrades silently). Shown only for
    // Starter users; other tiers already see these models in their catalog.
    const starterPicks = useMemo<CloudModel[]>(() => {
        if (cloudGate !== 'low') return [];
        const picks: CloudModel[] = [];
        for (const id of STARTER_PICK_IDS) {
            const m = catalogById.get(id);
            if (m) picks.push(m);
        }
        return picks;
    }, [cloudGate, catalogById]);

    // The Discover category quick-jump pills and the old "Best at code" / open /
    // closed / per-usage sections are gone. The web-style frontier snapshot is
    // the curated landing surface now; the full list below it is already sorted
    // and filtered by the same controls, so repeating ten near-identical sections
    // just made users scroll past the same models.

    const savedFiltered = useMemo(
        () => savedModels.filter((m) => matches(m.id, m.name)),
        [savedModels, matches],
    );

    // ── The sidebar's picker groups (NOT search/facet-filtered — it's the
    // always-true picture of the picker, like the selector popup itself) ──────
    const sidebarCloud = useMemo(() => savedCloudModels(savedModels), [savedModels]);

    // Active in-progress pulls, surfaced in the local area so a pull started from
    // the search box shows progress here (not only in the picker).
    const activePulls = useMemo(() => Object.keys(pulls), [pulls]);

    // Offer to pull a typed name that isn't installed and isn't already pulling.
    const trimmed = query.trim();
    const showPullTyped =
        trimmed.length > 0 &&
        !installedNames.has(trimmed) &&
        !pulls[trimmed] &&
        // Never offer to pull a cloud (OpenRouter) id or a userkey:: custom id — it's
        // not an Ollama model and the pull fails "file does not exist".
        !isCloudModelName(trimmed) &&
        !isCustomModelName(trimmed);

    const toggleSetValue = <T,>(set: Set<T>, value: T): Set<T> => {
        const next = new Set(set);
        if (next.has(value)) next.delete(value);
        else next.add(value);
        return next;
    };

    const clearFacets = () => {
        setQuery('');
        setCapFilter(new Set());
        setUsageFilter(new Set());
        setProviderFilter(new Set());
        setWeightFilter('all');
        setMinCtx(null);
        setShowVariants(false);
    };

    // ── Editable "Your API Key Models": add/remove a provider's model_names ────
    // Mirror SettingsModal's ProviderCard mutations — edit the provider's models[]
    // and persist through the apiKeys store. saveProviders fires the change event
    // that refreshes `providers` + `customRows` (see the effect above), so the
    // sidebar (and the picker everywhere) update live. We build on the store's
    // synchronous snapshot so rapid edits always start from the latest saved list.
    const removeCustomModel = (providerId: string, model: string) => {
        void saveProviders(
            getProvidersSync().map((p) =>
                p.id === providerId ? { ...p, models: p.models.filter((m) => m !== model) } : p,
            ),
        );
    };
    const addCustomModel = (providerId: string, model: string) => {
        const trimmed = model.trim();
        if (!trimmed) return;
        void saveProviders(
            getProvidersSync().map((p) =>
                p.id === providerId && !p.models.includes(trimmed)
                    ? { ...p, models: [...p.models, trimmed] }
                    : p,
            ),
        );
    };
    const submitCustomModel = (providerId: string) => {
        const draft = (customDrafts[providerId] ?? '').trim();
        if (!draft) return;
        addCustomModel(providerId, draft);
        setCustomDrafts((prev) => ({ ...prev, [providerId]: '' }));
    };

    const headerCopy: Record<ModelsFilter, { title: string; sub: string }> = {
        all: {
            title: 'Discover models',
            sub: 'Browse and compare — or ask the chat to find the right model and manage your picker for you.',
        },
        local: {
            title: 'Local models',
            sub: 'Installed on your machine — free, private, no plan usage. Copy a name to reuse it, or pull a new one by name.',
        },
        cloud: {
            title: 'Cloud catalog',
            sub: 'Save the models you want in your picker. Filter by capability, usage draw, and context — or sort by benchmarks.',
        },
        saved: { title: 'Saved models', sub: 'Models you saved to your picker. Remove any you don’t want.' },
    };

    // ── Sidebar row renderers (selector-popup style) ──────────────────────────

    const sidebarLocalRow = (model: OllamaModel) => {
        const isActive = model.name === activeModel;
        const ctx = formatContextLength(model.contextLength);
        // Mirrors the saved-cloud / API-key rows: the whole row is "Use", and a
        // hover-revealed ✕ on the right uninstalls the local model from disk via
        // the same confirmation dialog the picker uses (handleDeleteModel in
        // App.tsx — "This removes the downloaded weights from disk and can't be
        // undone"). Owner ask: you can now delete local models from this sidebar
        // too, with the same confirm modal as deleting from the selector.
        return (
            <div key={`side-local-${model.name}`} className={`models-side-rowwrap ${isActive ? 'is-active' : ''}`}>
                <button
                    type="button"
                    className={`models-side-row ${isActive ? 'is-active' : ''}`}
                    title={`Use ${model.name}`}
                    onClick={() => onSelectModel(model.name)}
                >
                    <span className="models-side-check" aria-hidden="true">
                        {isActive && <CheckIcon />}
                    </span>
                    <span className="models-side-main">
                        <span className="models-side-name">{model.name}</span>
                        <span className="models-side-meta">
                            {ctx && <span>{ctx} ctx</span>}
                            <CapabilityBadges capabilities={model.capabilities} isMlx={isMlxModel(model)} />
                        </span>
                    </span>
                </button>
                <button
                    type="button"
                    className="models-side-remove models-side-remove--danger"
                    title={`Uninstall ${model.name} — removes the weights from disk`}
                    aria-label={`Uninstall ${model.name} from your local Ollama server`}
                    onClick={() => onUninstallModel(model.name)}
                >
                    ×
                </button>
            </div>
        );
    };

    const sidebarCloudRow = (model: CloudModel) => {
        const isActive = model.id === activeModel;
        const full = catalogById.get(model.id) ?? model;
        const ctx = formatContextLength(full.contextLength ?? model.contextLength);
        const draw = usageDrawFromPricing(full.pricing);
        // A saved cloud model can be above the user's tier (e.g. a closed-frontier
        // model saved before a downgrade, or a higher-draw model on Starter).
        // cloudModelUpgradeMessage returns the specific reason or null when allowed.
        const blockedReason = canRunCloud ? cloudModelUpgradeMessage(cloudGate, model.id, catalog) : null;
        return (
            <div key={`side-cloud-${model.id}`} className={`models-side-rowwrap ${isActive ? 'is-active' : ''}`}>
                <button
                    type="button"
                    className={`models-side-row ${isActive ? 'is-active' : ''}`}
                    title={
                        blockedReason
                            ? blockedReason
                            : canRunCloud
                              ? `Use ${model.name}`
                              : 'Cloud models need a plan — click to sign in / upgrade'
                    }
                    onClick={() => {
                        if (blockedReason) onUpgrade();
                        else if (canRunCloud) onCloudSelect(model.id);
                        else if (cloudSignedIn) onUpgrade();
                        else onCloudSignIn();
                    }}
                >
                    <span className="models-side-check" aria-hidden="true">
                        {isActive && <CheckIcon />}
                    </span>
                    <span className="models-side-main">
                        <span className="models-side-name">
                            {model.name}
                            <span className="models-side-glyph" title="Runs in the ChatOSS cloud">
                                <CloudIcon />
                            </span>
                        </span>
                        <span className="models-side-meta">
                            {ctx && <span>{ctx} ctx</span>}
                            {draw && <span>{USAGE_DRAW_LABEL[draw]} usage</span>}
                        </span>
                    </span>
                </button>
                <button
                    type="button"
                    className="models-side-remove"
                    title={`Remove ${model.name} from your picker`}
                    aria-label={`Remove ${model.name} from your picker`}
                    onClick={() => onUnsaveModel(model.id)}
                >
                    ×
                </button>
            </div>
        );
    };

    const sidebarCustomRow = (row: CustomModelRow) => {
        const isActive = row.id === activeModel;
        const ctx = formatContextLength(row.contextLength);
        return (
            <div key={`side-custom-${row.id}`} className={`models-side-rowwrap ${isActive ? 'is-active' : ''}`}>
                <button
                    type="button"
                    className={`models-side-row ${isActive ? 'is-active' : ''}`}
                    title={`Use ${row.model} (your ${row.providerLabel} key)`}
                    onClick={() => onSelectModel(row.id)}
                >
                    <span className="models-side-check" aria-hidden="true">
                        {isActive && <CheckIcon />}
                    </span>
                    <span className="models-side-main">
                        <span className="models-side-name">
                            {row.model}
                            <span className="models-side-glyph" title="Runs on your API key">
                                <KeyIcon />
                            </span>
                        </span>
                        <span className="models-side-meta">
                            <span>{row.providerLabel}</span>
                            {ctx && <span>{ctx} ctx</span>}
                        </span>
                    </span>
                </button>
                <button
                    type="button"
                    className="models-side-remove"
                    title={`Remove ${row.model} from ${row.providerLabel}`}
                    aria-label={`Remove ${row.model} from your API key models`}
                    onClick={() => removeCustomModel(row.providerId, row.model)}
                >
                    ×
                </button>
            </div>
        );
    };

    // A provider's block in the editable "Your API Key Models" group: its model
    // rows (each removable) + a compact add-a-model input scoped to THAT provider.
    // A per-provider sub-head shows only when there's more than one provider, so
    // the add box's target is unambiguous. Mirrors SettingsModal's ProviderCard.
    const sidebarProviderGroup = (provider: CustomProvider, showLabel: boolean) => {
        const rows = customModelRows([provider]);
        const draft = customDrafts[provider.id] ?? '';
        const label = provider.label.trim() || 'API key';
        return (
            <div key={`side-provider-${provider.id}`} className="models-side-provider">
                {showLabel && <div className="models-side-subhead" title={label}>{label}</div>}
                {rows.map(sidebarCustomRow)}
                <div className="models-side-add">
                    <input
                        className="models-side-add-input"
                        type="text"
                        spellCheck={false}
                        placeholder="Add a model…"
                        value={draft}
                        onChange={(e) => setCustomDrafts((prev) => ({ ...prev, [provider.id]: e.target.value }))}
                        onKeyDown={(e) => {
                            // Prevent arrow keys from inserting control characters at boundaries
                            const target = e.target as HTMLTextAreaElement | HTMLInputElement;
                            if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                if (target.selectionStart === 0 && target.selectionEnd === 0 && e.key === 'ArrowLeft') {
                                    e.preventDefault();
                                    return;
                                }
                                if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && e.key === 'ArrowRight') {
                                    e.preventDefault();
                                    return;
                                }
                            }
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                submitCustomModel(provider.id);
                            }
                        }}
                    />
                    <button
                        type="button"
                        className="models-side-add-btn"
                        title={`Add a model to ${label}`}
                        aria-label={`Add a model to ${label}`}
                        onClick={() => submitCustomModel(provider.id)}
                        disabled={!draft.trim()}
                    >
                        +
                    </button>
                </div>
            </div>
        );
    };

    // ── Main-column row renderers (ollama.com-style list rows) ────────────────

    const renderLocalCard = (model: OllamaModel) => {
        const isActive = model.name === activeModel;
        const size = formatBytes(model.size);
        const ctx = formatContextLength(model.contextLength);
        return (
            <div key={`local-${model.name}`} className={`model-card ${isActive ? 'is-active' : ''}`}>
                <div
                    className="model-card-body model-card-body--link"
                    title="View model details"
                    onClick={() => openModelDetail(model.name)}
                >
                    <div className="model-card-name-row">
                        <span className="model-card-name">{model.name}</span>
                        <span className="model-card-kind local">Local</span>
                        {isActive && <span className="model-card-active-tag">In use</span>}
                    </div>
                    <div className="model-card-meta">
                        <CapabilityBadges capabilities={model.capabilities} isMlx={isMlxModel(model)} />
                        {ctx && <span className="model-card-dim" title="Context window">{ctx} context</span>}
                        {size && <span className="model-card-dim">{size} on disk</span>}
                        <span className="usage-meter usage-meter--free" title="Runs on your machine — never draws on your plan.">
                            <span className="usage-meter-label">Free · no plan usage</span>
                        </span>
                    </div>
                </div>
                <div className="model-card-actions">
                    <CopyButton text={model.name} />
                    <button type="button" className="models-btn" onClick={() => onSelectModel(model.name)}>
                        Use
                    </button>
                    <button
                        type="button"
                        className="models-btn danger"
                        title="Uninstall — removes the weights from disk"
                        onClick={() => onUninstallModel(model.name)}
                    >
                        Uninstall
                    </button>
                </div>
            </div>
        );
    };

    const renderPullCard = (name: string, blurb?: string) => {
        const state = pulls[name];
        return (
            <div key={`pull-${name}`} className="model-card">
                <div className="model-card-body">
                    <div className="model-card-name-row">
                        <span className="model-card-name">{name}</span>
                        <span className="model-card-kind local">Local</span>
                    </div>
                    {blurb && (
                        <div className="model-card-meta">
                            <span className="model-card-dim">{blurb}</span>
                        </div>
                    )}
                    {state && !state.error && (
                        <div className="model-pull-track" aria-hidden="true">
                            <div
                                className={`model-pull-fill ${state.percent === null ? 'indeterminate' : ''}`}
                                style={state.percent !== null ? { width: `${state.percent}%` } : undefined}
                            />
                        </div>
                    )}
                    {state && (
                        <span className={`model-card-dim ${state.error ? 'is-error' : ''}`}>
                            {state.error ? state.error : `${state.status}${state.percent !== null ? ` · ${state.percent}%` : ''}`}
                        </span>
                    )}
                </div>
                <div className="model-card-actions">
                    <CopyButton text={name} />
                    {state ? (
                        // Running → Cancel; errored/stuck → Dismiss (both clear the entry
                        // via onCancelPull, which now drops it even with no live controller).
                        <button type="button" className="models-btn" onClick={() => onCancelPull(name)}>
                            {state.error ? 'Dismiss' : 'Cancel'}
                        </button>
                    ) : (
                        <button type="button" className="models-btn primary" onClick={() => onPullModel(name)}>
                            ↓ Pull
                        </button>
                    )}
                </div>
            </div>
        );
    };

    // A cloud catalog/saved row. `rank` = position chip in the Popular list.
    // Snapshot rows (saved entries) are re-joined to the live catalog by id so
    // pricing/capabilities stay fresh.
    const renderCloudViewCard = (view: CloudViewModel, opts?: { rank?: number }) => {
        const full = catalogById.get(view.model.id) ?? view.model;
        const model = full;
        const isActive = model.id === activeModel;
        const isSaved = savedIds.has(model.id);
        const ctx = formatContextLength(model.contextLength);
        const entryMeta = view.meta;
        const draw = view.draw;
        const source = view.open; // true=open, false=closed, null=unknown
        const released = releaseDateLabel(entryMeta?.created);
        const parameterSummary = parameterSummaryFor(model.id);
        const isExpanded = expandedDesc.has(model.id);
        // OpenRouter's public API only exposes a ~225-char blurb; when it ends in
        // "…" the vendor wrote more but the full text isn't in the API (it's on
        // the CORS-blocked website). See modelMeta.ts for the degraded states.
        const blurb = entryMeta?.description ?? '';
        const fullDesc = entryMeta?.fullDescription ?? '';
        const hasMore = Boolean(entryMeta?.fullDescription) && fullDesc.length > blurb.length + 1;
        const truncated = Boolean(entryMeta?.descriptionTruncated);
        // Open-weight models carry a Hugging Face id and get the full model card
        // (opened from their detail view), so they never show the external-link
        // affordance; that link is closed-only.
        const isOpenWeight = source === true;
        // Tier-aware block check: even when the user can run cloud models at all
        // (canRunCloud), their gate may exclude THIS model — a Plus user browsing
        // a closed-frontier model, or a Starter user browsing a higher-draw model.
        const blockedReason = canRunCloud ? cloudModelUpgradeMessage(cloudGate, model.id, catalog) : null;
        return (
            <div key={`cloud-${model.id}`} className={`model-card ${isActive ? 'is-active' : ''}`}>
                {opts?.rank !== undefined && <span className="model-card-rank">{opts.rank}</span>}
                <div
                    className="model-card-body model-card-body--link"
                    title="View model details"
                    onClick={() => openModelDetail(model.id)}
                >
                    <div className="model-card-topline">
                        <ProviderMark providerKey={view.providerKey} label={view.providerLabel} size="lg" />
                        <div className="model-card-heading">
                            <div className="model-card-name-row">
                                <span className="model-card-name">{view.shortName}</span>
                                {source === true && (
                                    <span className="model-card-source model-card-source--open" title="Open source — weights are available">
                                        Open
                                    </span>
                                )}
                                {source === false && (
                                    <span className="model-card-source model-card-source--closed" title="Closed / proprietary">
                                        Closed
                                    </span>
                                )}
                                <span className="model-card-cloud" title="Runs in the ChatOSS cloud">
                                    <CloudIcon />
                                </span>
                                {isNewModel(entryMeta?.created) && <span className="model-card-new">New</span>}
                                {isActive && <span className="model-card-active-tag">In use</span>}
                            </div>
                            <div className="model-card-subline">
                                <span>{view.providerLabel}</span>
                                <span aria-hidden="true">·</span>
                                <span className="model-card-id-inline">{model.id}</span>
                            </div>
                        </div>
                    </div>
                    {entryMeta?.description && (
                        <p className={`model-card-desc ${isExpanded ? 'is-expanded' : ''}`}>
                            {isExpanded ? fullDesc : blurb}
                        </p>
                    )}
                    {hasMore && (
                        <button
                            type="button"
                            className="model-card-desc-toggle"
                            onClick={(e) => {
                                // Stop the click from bubbling into the card body's
                                // "open detail" handler — Read more expands in place.
                                e.stopPropagation();
                                toggleDesc(model.id);
                            }}
                        >
                            {isExpanded ? 'Show less' : 'Read more'}
                        </button>
                    )}
                    {truncated && !hasMore && !isOpenWeight && (
                        <button
                            type="button"
                            className="model-card-desc-toggle model-card-desc-extlink"
                            onClick={(e) => {
                                e.stopPropagation();
                                void openExternal(`https://openrouter.ai/${model.id}`);
                            }}
                            title="OpenRouter's API only exposes a short blurb — read the full write-up on its model page"
                        >
                            View full on openrouter.ai ↗
                        </button>
                    )}
                    <div className="model-card-meta">
                        <CapabilityBadges capabilities={model.capabilities} />
                        {ctx && <span className="model-card-dim" title="Context window">{ctx} context</span>}
                        {parameterSummary && (
                            <span className="model-card-param" title="Parameter scale">
                                {parameterSummary}
                            </span>
                        )}
                        {draw && <UsageMeter draw={draw} />}
                        {view.intelligence !== null && (
                            <span className="bench-chip bench-chip--intel" title="Artificial Analysis Intelligence Index (0–100)">
                                Intel {formatScore(view.intelligence)}
                            </span>
                        )}
                        {view.coding !== null && (
                            <span
                                className="bench-chip"
                                title="Best available agentic-coding signal: Artificial Analysis agentic/coding index, or published SWE-bench Verified"
                            >
                                Coding {formatScore(view.coding)}
                            </span>
                        )}
                        {view.swe !== null && (
                            <span className="bench-chip" title="SWE-bench Verified — reported % of issues resolved (published figures; harnesses vary)">
                                SWE {formatScore(view.swe)}%
                            </span>
                        )}
                        {released && <span className="model-card-dim" title="Model release date">{released}</span>}
                    </div>
                    {canRunCloud && blockedReason && (
                        <p className="model-card-gate-msg">{blockedReason}</p>
                    )}
                </div>
                <div className="model-card-actions">
                    <CopyButton text={model.id} />
                    {isSaved ? (
                        <button
                            type="button"
                            className="models-btn is-saved"
                            title="Remove from your model picker"
                            onClick={() => onUnsaveModel(model.id)}
                        >
                            ✓ Saved
                        </button>
                    ) : (
                        <button
                            type="button"
                            className="models-btn primary"
                            title="Add to your model picker"
                            onClick={() => onSaveModel(savedModelFromCloud(full))}
                        >
                            + Save
                        </button>
                    )}
                    {canRunCloud && !blockedReason ? (
                        <button type="button" className="models-btn" onClick={() => onCloudSelect(model.id)}>
                            Use
                        </button>
                    ) : canRunCloud && blockedReason ? (
                        // Paid but this model is above the user's tier — show the
                        // tier-aware reason (closed-frontier / above-low-usage) as the
                        // button label tooltip; clicking opens the upgrade flow.
                        <button
                            type="button"
                            className="models-btn"
                            title={blockedReason}
                            onClick={onUpgrade}
                        >
                            Upgrade
                        </button>
                    ) : cloudSignedIn ? (
                        <button type="button" className="models-btn" onClick={onUpgrade}>
                            Upgrade
                        </button>
                    ) : (
                        <button type="button" className="models-btn" onClick={onCloudSignIn}>
                            Sign in
                        </button>
                    )}
                </div>
            </div>
        );
    };

    // Resolve a bare CloudModel (from the catalog, a saved snapshot, or a
    // detail cross-link) into its enriched view. Live catalog rows keep the
    // web-parity scores/popularity; a saved model not in the current catalog
    // still renders from its snapshot.
    const renderCloudCard = (model: CloudModel, opts?: { rank?: number }) => {
        const view =
            cloudViewById.get(model.id) ??
            toCloudView(
                catalogById.get(model.id) ?? model,
                meta,
                catalogIndexById.get(model.id) ?? 9999,
            );
        return renderCloudViewCard(view, opts);
    };

    // Saved view: render each saved entry in its natural card. A saved cloud model
    // uses its stored snapshot (re-joined to the live catalog inside
    // renderCloudCard); a saved local model shows its installed card when
    // present, else a pull card.
    const renderSavedCard = (entry: SavedModel) => {
        if (entry.kind === 'cloud') {
            return renderCloudCard({
                id: entry.id,
                name: entry.name?.trim() || entry.id,
                contextLength: entry.contextLength ?? null,
                capabilities: entry.capabilities,
                tier: entry.tier ?? 'max',
            });
        }
        const local = models.find((m) => m.name === entry.id);
        if (local) return renderLocalCard(local);
        return renderPullCard(entry.id, 'Saved · not installed');
    };

    // ── Single-model detail screen ────────────────────────────────────────────
    // Clicking a card's body opens this page (owner: "click on a model to be
    // taken to just a single model screen showing everything about that model
    // with section selectors on the screen, like OpenRouter"). It resolves the
    // selected id against every source the list can show — the cloud catalog,
    // installed locals, saved entries, and API-key rows — so any model renders a
    // detail page. The in-page tabs (Overview / Specs & capabilities / Benchmarks)
    // mirror OpenRouter's section selectors.
    const detailModel = useMemo(() => {
        if (!selectedModelId) return null;
        const id = selectedModelId;
        // Cloud catalog row (the richest source — pricing, capabilities, ctx).
        const cloud = catalogById.get(id);
        if (cloud) {
            const localMatch = models.find((m) => m.name === id);
            return { kind: 'cloud' as const, id, cloud, local: localMatch ?? null };
        }
        // Installed local Ollama model.
        const local = models.find((m) => m.name === id);
        if (local) return { kind: 'local' as const, id, local };
        // A saved entry not in the live catalog (e.g. a saved cloud id while the
        // catalog is still loading, or a saved local that's not installed).
        const saved = savedModels.find((m) => m.id === id);
        if (saved) {
            return { kind: 'saved' as const, id, saved };
        }
        // An API-key model (userkey::…) — resolve its provider row.
        const custom = customRows.find((r) => r.id === id);
        if (custom) return { kind: 'apikey' as const, id, custom };
        return null;
    }, [selectedModelId, catalogById, models, savedModels, customRows]);

    // If the selected model stops resolving (e.g. you uninstall the very local
    // model whose detail is open, or un-save a saved-only entry), drop back to the
    // list instead of leaving a blank detail pane with no way back. The render
    // already branches on detailModel, so this just tidies the dangling id.
    useEffect(() => {
        if (selectedModelId && !detailModel) {
            setSelectedModelId(null);
            setHfFullScreen(false);
        }
    }, [selectedModelId, detailModel]);

    // Render a default-parameter value (string/number/boolean/object/null) as a
    // short, honest string for the Specs tab's compact table. Never invents
    // formatting for a shape it doesn't recognize — falls back to JSON so the
    // real value is still visible rather than silently dropped.
    const formatParamValue = (value: unknown): string => {
        if (value === null || value === undefined) return '—';
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        if (typeof value === 'object') {
            try {
                return JSON.stringify(value);
            } catch {
                return String(value);
            }
        }
        return String(value);
    };

    // The Providers tab body — a table of per-provider endpoints (context, max
    // output, quantization, uptime, non-$ capability facts) fetched on demand
    // when the tab opens (see the effect near openModelDetail). Loading/error/
    // empty states so the detail view never blanks.
    const renderProvidersTab = (modelId: string, canonicalSlug?: string) => {
        const state = providersById[modelId];
        if (!state || state.status === 'loading') {
            return <p className="model-detail-empty">Loading providers…</p>;
        }
        if (state.status === 'error') {
            return (
                <p className="model-detail-empty">
                    Couldn't load providers for this model ({state.error}).{' '}
                    <button
                        type="button"
                        className="model-card-desc-toggle"
                        onClick={() => loadProvidersFor(modelId, canonicalSlug)}
                    >
                        Retry
                    </button>
                </p>
            );
        }
        const endpoints = state.endpoints ?? [];
        if (endpoints.length === 0) {
            return <p className="model-detail-empty">No providers are currently reported for this model.</p>;
        }
        return (
            <>
                <div className="model-detail-table-wrap">
                    <table className="model-detail-table">
                        <thead>
                            <tr>
                                <th>Provider</th>
                                <th>Context</th>
                                <th>Max output</th>
                                <th>Quantization</th>
                                <th>Uptime</th>
                                <th>Capabilities</th>
                            </tr>
                        </thead>
                        <tbody>
                            {endpoints.map((ep, index) => (
                                <tr key={`${ep.providerName}-${index}`} className={ep.isDegraded ? 'is-degraded' : ''}>
                                    <td>
                                        {ep.providerName}
                                        {ep.isDegraded && (
                                            <span
                                                className="model-detail-degraded-tag"
                                                title="This endpoint is reporting a non-healthy status upstream"
                                            >
                                                degraded
                                            </span>
                                        )}
                                    </td>
                                    <td>{ep.contextLength ? formatContextLength(ep.contextLength) : '—'}</td>
                                    <td>{ep.maxCompletionTokens ? formatContextLength(ep.maxCompletionTokens) : '—'}</td>
                                    <td>{ep.quantization ?? 'unknown'}</td>
                                    <td>{ep.uptimePct !== undefined ? `${ep.uptimePct}%` : '—'}</td>
                                    <td>
                                        {ep.capabilityFacts.length > 0 ? (
                                            <span className="mcap-badges">
                                                {ep.capabilityFacts.map((fact) => (
                                                    <span key={fact} className="mcap mcap--fact">
                                                        {fact}
                                                    </span>
                                                ))}
                                            </span>
                                        ) : (
                                            '—'
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <p className="model-detail-note">Providers and uptime are reported by OpenRouter and can change frequently.</p>
            </>
        );
    };

    const renderModelDetail = () => {
        if (!detailModel) return null;
        const id = detailModel.id;
        const entryMeta = meta.get(id);
        const bench = benchmarksFor(id);
        const source = isOpenSourceModel(id, meta);
        const released = releaseDateLabel(entryMeta?.created);
        const isLocal = detailModel.kind === 'local' || (detailModel.kind === 'cloud' && detailModel.local);
        const isActive = id === activeModel;
        const isSaved = savedIds.has(id);

        // Pull display fields together across the variants.
        const displayName =
            detailModel.kind === 'cloud'
                ? (detailModel.cloud.name ?? id)
                : detailModel.kind === 'local'
                  ? detailModel.local.name
                  : detailModel.kind === 'saved'
                    ? (detailModel.saved.name?.trim() || id)
                    : detailModel.custom.model;
        const ctx =
            detailModel.kind === 'cloud'
                ? formatContextLength(detailModel.cloud.contextLength)
                : detailModel.kind === 'local'
                  ? formatContextLength(detailModel.local.contextLength)
                  : detailModel.kind === 'saved'
                    ? formatContextLength(detailModel.saved.contextLength)
                    : formatContextLength(detailModel.custom.contextLength);
        const caps =
            detailModel.kind === 'cloud'
                ? detailModel.cloud.capabilities
                : detailModel.kind === 'local'
                  ? detailModel.local.capabilities
                  : detailModel.kind === 'saved'
                    ? detailModel.saved.capabilities
                    : undefined;
        const draw =
            detailModel.kind === 'cloud' ? usageDrawFromPricing(detailModel.cloud.pricing) : null;
        const size = detailModel.kind === 'local' ? formatBytes(detailModel.local.size) : '';
        const blurb = entryMeta?.description ?? '';
        const fullDesc = entryMeta?.fullDescription ?? '';
        const hasMore = Boolean(entryMeta?.fullDescription) && fullDesc.length > blurb.length + 1;
        const truncated = Boolean(entryMeta?.descriptionTruncated);
        const isDescExpanded = expandedDesc.has(id);
        // Extra OpenRouter-style facts for the Specs tab.
        const rank = popularityRankById.get(id) ?? null;
        const modalities = entryMeta?.outputModalities;
        // A plain local (not a property access) so truthiness narrowing survives
        // into the nested closures below (onClick handlers, the markdown
        // components builder) — TS doesn't carry `entryMeta?.x` narrowing across
        // a closure boundary the way it does a local const.
        const hfId = entryMeta?.huggingFaceId;
        const knowledgeCutoff = knowledgeCutoffLabel(entryMeta?.knowledgeCutoff);
        const maxOutputTokens = entryMeta?.topProvider?.maxCompletionTokens;
        const isModerated = entryMeta?.topProvider?.isModerated;
        const reasoningInfo = entryMeta?.reasoning;
        const hasReasoningSupport = Boolean(
            reasoningInfo &&
                (reasoningInfo.mandatory || reasoningInfo.defaultEnabled || (reasoningInfo.supportedEfforts?.length ?? 0) > 0),
        );
        const supportedParameters = entryMeta?.supportedParameters ?? [];
        const defaultParameters = entryMeta?.defaultParameters;
        const canonicalSlug = entryMeta?.canonicalSlug;
        // A composed, honest, no-invented-prose fact line for a closed/truncated
        // model's Overview — only fields that actually exist on this model.
        const overviewFactParts: string[] = [];
        if (knowledgeCutoff) overviewFactParts.push(`Knowledge cutoff ${knowledgeCutoff}`);
        if (maxOutputTokens) overviewFactParts.push(`Max output ${formatContextLength(maxOutputTokens)} tokens`);
        if (modalities && modalities.length > 0) overviewFactParts.push(`Outputs ${modalities.join(', ')}`);
        if (hasReasoningSupport) overviewFactParts.push('Reasoning supported');
        const overviewFactLine = overviewFactParts.join(' · ');
        // OpenRouter-reported third-party indices — a DIFFERENT source from
        // ChatOSS's own curated `bench` (SWE-bench/Terminal-Bench) below; kept
        // in its own visually-distinct subsection, never conflated.
        const reported = entryMeta?.reportedBenchmarks;
        const hasReportedBench = Boolean(reported && (reported.artificialAnalysis || reported.designArena));
        // One coherent benchmark view, matching the cards and the website:
        // ChatOSS's audited agentic index + the same live intelligence/SWE/AA
        // figures the Popular score uses. No more two competing "SWE" sources.
        const detailAgenticIndex = entryMeta?.agenticCodingIndex ?? null;
        const detailIntelligence = intelligenceIndexFor(id, meta);
        const detailCoding = codingIndexFor(id, meta);
        const detailSwe = sweScoreFor(id);
        const hasAnyBenchmark =
            detailAgenticIndex !== null ||
            detailIntelligence !== null ||
            detailCoding !== null ||
            detailSwe !== null ||
            Boolean(bench?.terminal) ||
            hasReportedBench;

        // The kind chip + glyph.
        const kindLabel = detailModel.kind === 'apikey' ? 'API key' : isLocal ? 'Local' : 'Cloud';
        const TierBadge: React.FC = () => (
            <span
                className={`model-card-kind ${isLocal ? 'local' : detailModel.kind === 'apikey' ? 'apikey' : 'cloud'}`}
            >
                {kindLabel}
            </span>
        );

        // Action buttons — reuse the same gating as the cards.
        const blockedReason = canRunCloud ? cloudModelUpgradeMessage(cloudGate, id, catalog) : null;
        const canUseLocal = isLocal;
        const canUseCloud = !isLocal && canRunCloud && !blockedReason;

        // Full-screen Hugging Face model card (open-weight models only) — takes
        // over the whole content pane, replacing the detail body. "← Back" flips
        // hfFullScreen off to return to the detail Overview with its tab/state
        // intact. The `&& hfId` guard means a model whose hfId disappeared (or a
        // closed model) can never get stuck here — it falls through to the detail.
        if (hfFullScreen && hfId) {
            const card = hfCard?.id === id ? hfCard : null;
            return (
                <div className="model-hf-fs">
                    <header className="model-hf-fs-head">
                        <button type="button" className="model-detail-back model-hf-fs-back" onClick={() => setHfFullScreen(false)}>
                            ← Back
                        </button>
                        <span className="model-hf-fs-name" title={id}>{displayName}</span>
                        <button
                            type="button"
                            className="model-hf-fs-extlink"
                            onClick={() => void openExternal(`https://huggingface.co/${hfId}`)}
                            title="Open this model's page on huggingface.co"
                        >
                            Open on huggingface.co ↗
                        </button>
                    </header>
                    <div className="model-hf-fs-inner">
                        {(!card || card.status === 'loading') && (
                            <p className="model-detail-empty">Loading the Hugging Face model card…</p>
                        )}
                        {card?.status === 'error' && (
                            <p className="model-detail-hf-error">
                                Couldn't load the Hugging Face model card ({card.error}).{' '}
                                <button
                                    type="button"
                                    className="model-card-desc-toggle model-card-desc-extlink"
                                    onClick={() => void openExternal(`https://huggingface.co/${hfId}`)}
                                >
                                    View on huggingface.co ↗
                                </button>
                            </p>
                        )}
                        {card?.status === 'loaded' && card.content && (
                            <div className="model-hf-fs-body msg-body">
                                <ReactMarkdown
                                    remarkPlugins={[remarkGfm]}
                                    rehypePlugins={[rehypeRaw, [rehypeSanitize, HF_SANITIZE_SCHEMA]]}
                                    components={buildHfMarkdownComponents(hfId)}
                                >
                                    {card.content}
                                </ReactMarkdown>
                            </div>
                        )}
                    </div>
                </div>
            );
        }

        return (
            <div className="model-detail">
                <button type="button" className="model-detail-back" onClick={closeModelDetail}>
                    ← Back to models
                </button>

                <header className="model-detail-head">
                    <div className="model-detail-title-row">
                        <h1 className="model-detail-name">{displayName}</h1>
                        <TierBadge />
                        {source === true && <span className="model-card-source model-card-source--open" title="Open source — weights available">Open</span>}
                        {source === false && <span className="model-card-source model-card-source--closed" title="Closed / proprietary">Closed</span>}
                        {isNewModel(entryMeta?.created) && <span className="model-card-new">New</span>}
                        {isActive && <span className="model-card-active-tag">In use</span>}
                    </div>
                    <div className="model-detail-id-row">
                        <span className="model-card-id-inline">{id}</span>
                        <CopyButton text={id} />
                    </div>
                </header>

                {/* Deprecation banner — shown above ALL tabs (owner spec: "at the
                    top of the DETAIL view, all tabs"), not just Overview. */}
                {entryMeta?.expirationDate &&
                    (() => {
                        // expirationDateLabel() returns '' for an unparseable date, which
                        // would render "…expiration date of  —…" (blank). Compute it once
                        // and drop the date from the wording when it can't be formatted.
                        const label = expirationDateLabel(entryMeta?.expirationDate);
                        return (
                            <div className="model-detail-deprecation" role="note">
                                <strong>Scheduled for retirement.</strong>{' '}
                                {label
                                    ? `The provider lists an expiration date of ${label} — consider migrating to a newer model before then.`
                                    : 'This model has an announced deprecation — consider migrating to a newer model.'}
                            </div>
                        );
                    })()}

                {/* Section selectors — OpenRouter-style in-page tabs. */}
                <nav className="model-detail-tabs" aria-label="Model detail sections">
                    {(['overview', 'specs', 'benchmarks', 'providers'] as const).map((tab) => (
                        <button
                            key={tab}
                            type="button"
                            className={`model-detail-tab ${detailTab === tab ? 'active' : ''}`}
                            aria-pressed={detailTab === tab}
                            onClick={() => setDetailTab(tab)}
                        >
                            {tab === 'overview'
                                ? 'Overview'
                                : tab === 'specs'
                                  ? 'Specs & capabilities'
                                  : tab === 'benchmarks'
                                    ? 'Benchmarks'
                                    : 'Providers'}
                        </button>
                    ))}
                </nav>

                <div className="model-detail-actions-row">
                    {detailModel.kind === 'cloud' && (
                        isSaved ? (
                            <button
                                type="button"
                                className="models-btn is-saved"
                                title="Remove from your model picker"
                                onClick={() => onUnsaveModel(id)}
                            >
                                ✓ Saved
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="models-btn primary"
                                title="Add to your model picker"
                                onClick={() =>
                                    onSaveModel(savedModelFromCloud(detailModel.cloud))
                                }
                            >
                                + Save
                            </button>
                        )
                    )}
                    {canUseLocal && (
                        <button type="button" className="models-btn" onClick={() => onSelectModel(id)}>
                            Use
                        </button>
                    )}
                    {canUseCloud && (
                        <button type="button" className="models-btn" onClick={() => onCloudSelect(id)}>
                            Use
                        </button>
                    )}
                    {!isLocal && canRunCloud && blockedReason && (
                        <button type="button" className="models-btn" title={blockedReason} onClick={onUpgrade}>
                            Upgrade
                        </button>
                    )}
                    {!isLocal && !canRunCloud && cloudSignedIn && (
                        <button type="button" className="models-btn" onClick={onUpgrade}>
                            Upgrade
                        </button>
                    )}
                    {!isLocal && !canRunCloud && !cloudSignedIn && (
                        <button type="button" className="models-btn" onClick={onCloudSignIn}>
                            Sign in
                        </button>
                    )}
                    {isLocal && (
                        <button
                            type="button"
                            className="models-btn danger"
                            title="Uninstall — removes the weights from disk"
                            onClick={() => onUninstallModel(id)}
                        >
                            Uninstall
                        </button>
                    )}
                </div>
                {canRunCloud && blockedReason && !isLocal && (
                    <p className="model-card-gate-msg model-detail-gate">{blockedReason}</p>
                )}

                {/* ── Overview ── */}
                {detailTab === 'overview' && (
                    <section className="model-detail-section">
                        <h2 className="model-detail-section-head">Overview</h2>
                        {fullDesc || blurb ? (
                            <p className={`model-detail-desc ${isDescExpanded ? 'is-expanded' : ''}`}>
                                {isDescExpanded ? fullDesc : blurb || fullDesc}
                            </p>
                        ) : (
                            <p className="model-detail-empty">
                                No description available for this model yet.
                            </p>
                        )}
                        {hasMore && (
                            <button
                                type="button"
                                className="model-card-desc-toggle"
                                onClick={() => toggleDesc(id)}
                            >
                                {isDescExpanded ? 'Show less' : 'Read more'}
                            </button>
                        )}

                        {hfId ? (
                            // Open-weight model: OpenRouter's blurb is a teaser at best —
                            // "Show more" opens the FULL public Hugging Face model card as a
                            // full-screen view (owner ask), never a link-out to openrouter.ai.
                            // Fetched on demand on first click, cached for the session (see
                            // lib/modelMeta.ts) so back-and-forth is instant.
                            <div className="model-detail-hf-card">
                                <button
                                    type="button"
                                    className="model-card-desc-toggle"
                                    onClick={() => openHfFullScreen(hfId, id)}
                                >
                                    Show more — full Hugging Face model card
                                </button>
                            </div>
                        ) : (
                            truncated && (
                                <>
                                    {overviewFactLine && (
                                        <p className="model-detail-note model-detail-factline">{overviewFactLine}</p>
                                    )}
                                    <button
                                        type="button"
                                        className="model-card-desc-toggle model-card-desc-extlink"
                                        onClick={() => void openExternal(`https://openrouter.ai/${id}`)}
                                        title="OpenRouter's API only exposes a short blurb — read the full write-up on its model page"
                                    >
                                        View full on openrouter.ai ↗
                                    </button>
                                </>
                            )
                        )}

                        {isLocal && (
                            <p className="model-detail-note">
                                Runs on your machine — free, private, and never draws on your plan.
                            </p>
                        )}
                    </section>
                )}

                {/* ── Specs & capabilities ── */}
                {detailTab === 'specs' && (
                    <section className="model-detail-section">
                        <h2 className="model-detail-section-head">Specs &amp; capabilities</h2>
                        <dl className="model-detail-specs">
                            <div className="model-detail-spec">
                                <dt>Context window</dt>
                                <dd>{ctx ? `${ctx} tokens` : 'Not reported'}</dd>
                            </div>
                            <div className="model-detail-spec">
                                <dt>Capabilities</dt>
                                <dd>
                                    {caps && caps.length > 0 ? (
                                        <CapabilityBadges capabilities={caps} isMlx={isMlxModel(detailModel.kind === 'local' ? detailModel.local : undefined)} />
                                    ) : (
                                        <span className="model-detail-muted">Text</span>
                                    )}
                                </dd>
                            </div>
                            {draw && (
                                <div className="model-detail-spec">
                                    <dt>Usage draw</dt>
                                    <dd><UsageMeter draw={draw} /></dd>
                                </div>
                            )}
                            {isLocal && size && (
                                <div className="model-detail-spec">
                                    <dt>Size on disk</dt>
                                    <dd>{size}</dd>
                                </div>
                            )}
                            {released && (
                                <div className="model-detail-spec">
                                    <dt>Released</dt>
                                    <dd>{released}</dd>
                                </div>
                            )}
                            {knowledgeCutoff && (
                                <div className="model-detail-spec">
                                    <dt>Knowledge cutoff</dt>
                                    <dd>{knowledgeCutoff}</dd>
                                </div>
                            )}
                            {typeof maxOutputTokens === 'number' && maxOutputTokens > 0 && (
                                <div className="model-detail-spec">
                                    <dt>Max output</dt>
                                    <dd>{formatContextLength(maxOutputTokens)} tokens</dd>
                                </div>
                            )}
                            {typeof isModerated === 'boolean' && (
                                <div className="model-detail-spec">
                                    <dt>Moderated</dt>
                                    <dd>{isModerated ? 'Yes — provider-side moderation' : 'No'}</dd>
                                </div>
                            )}
                            {hasReasoningSupport && (
                                <div className="model-detail-spec">
                                    <dt>Reasoning</dt>
                                    <dd>
                                        {reasoningInfo?.mandatory
                                            ? 'Always on'
                                            : reasoningInfo?.defaultEnabled
                                              ? 'On by default'
                                              : 'Supported'}
                                        {reasoningInfo?.supportedEfforts && reasoningInfo.supportedEfforts.length > 0 && (
                                            <> — efforts: {reasoningInfo.supportedEfforts.join(', ')}</>
                                        )}
                                    </dd>
                                </div>
                            )}
                            {source !== null && (
                                <div className="model-detail-spec">
                                    <dt>Source</dt>
                                    <dd>{source === true ? 'Open source — weights available' : 'Closed / proprietary'}</dd>
                                </div>
                            )}
                            {rank !== null && (
                                <div className="model-detail-spec">
                                    <dt>Popularity</dt>
                                    <dd>#{rank} by real-world use this week</dd>
                                </div>
                            )}
                            {modalities && modalities.length > 0 && (
                                <div className="model-detail-spec">
                                    <dt>Outputs</dt>
                                    <dd className="model-detail-capitalize">{modalities.join(', ')}</dd>
                                </div>
                            )}
                            {hfId && (
                                <div className="model-detail-spec">
                                    <dt>Hugging Face</dt>
                                    <dd>
                                        <button
                                            type="button"
                                            className="model-detail-link"
                                            onClick={() => void openExternal(`https://huggingface.co/${hfId}`)}
                                        >
                                            huggingface.co/{hfId} ↗
                                        </button>
                                    </dd>
                                </div>
                            )}
                            {supportedParameters.length > 0 && (
                                <div className="model-detail-spec">
                                    <dt>Supported parameters</dt>
                                    <dd>
                                        <span className="mcap-badges">
                                            {(paramsExpanded ? supportedParameters : supportedParameters.slice(0, 12)).map((p) => (
                                                <span key={p} className="mcap mcap--fact">
                                                    {p}
                                                </span>
                                            ))}
                                        </span>
                                        {supportedParameters.length > 12 && (
                                            <button
                                                type="button"
                                                className="model-card-desc-toggle model-detail-params-toggle"
                                                onClick={() => setParamsExpanded((v) => !v)}
                                            >
                                                {paramsExpanded ? 'Show fewer' : `+${supportedParameters.length - 12} more`}
                                            </button>
                                        )}
                                    </dd>
                                </div>
                            )}
                            {defaultParameters && Object.keys(defaultParameters).length > 0 && (
                                <div className="model-detail-spec">
                                    <dt>Default parameters</dt>
                                    <dd>
                                        <div className="model-detail-table-wrap">
                                            <table className="model-detail-table model-detail-table--compact">
                                                <tbody>
                                                    {Object.entries(defaultParameters).map(([key, value]) => (
                                                        <tr key={key}>
                                                            <th>{key}</th>
                                                            <td>{formatParamValue(value)}</td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </dd>
                                </div>
                            )}
                            <div className="model-detail-spec">
                                <dt>Model id</dt>
                                <dd className="model-detail-spec-id">{id}</dd>
                            </div>
                        </dl>
                        {canonicalSlug && canonicalSlug !== id && (
                            <p className="model-detail-note model-detail-canonical">
                                Canonical id: <code className="model-detail-spec-id">{canonicalSlug}</code>
                            </p>
                        )}
                    </section>
                )}

                {/* ── Benchmarks ── */}
                {detailTab === 'benchmarks' && (
                    <section className="model-detail-section">
                        <h2 className="model-detail-section-head">Benchmarks</h2>
                        {hasAnyBenchmark ? (
                            <dl className="model-detail-specs">
                                {detailAgenticIndex !== null && (
                                    <div className="model-detail-spec">
                                        <dt>ChatOSS Agentic Coding Index</dt>
                                        <dd>{formatScore(detailAgenticIndex)}</dd>
                                    </div>
                                )}
                                {detailIntelligence !== null && (
                                    <div className="model-detail-spec">
                                        <dt>Artificial Analysis Intelligence</dt>
                                        <dd>{formatScore(detailIntelligence)} / 100</dd>
                                    </div>
                                )}
                                {detailAgenticIndex === null && detailCoding !== null && (
                                    <div className="model-detail-spec">
                                        <dt>Coding index</dt>
                                        <dd>{formatScore(detailCoding)}</dd>
                                    </div>
                                )}
                                {detailSwe !== null && (
                                    <div className="model-detail-spec">
                                        <dt>SWE-bench Verified</dt>
                                        <dd>{formatScore(detailSwe)}% resolved</dd>
                                    </div>
                                )}
                                {bench?.terminal !== undefined && (
                                    <div className="model-detail-spec">
                                        <dt>Terminal-Bench 2.1</dt>
                                        <dd>{bench.terminal.toFixed(1)}% completed</dd>
                                    </div>
                                )}
                                {reported?.designArena?.rank !== undefined && (
                                    <div className="model-detail-spec">
                                        <dt>Design Arena rank</dt>
                                        <dd>
                                            #{reported.designArena.rank}
                                            {reported.designArena.elo !== undefined
                                                ? ` · Elo ${reported.designArena.elo}`
                                                : ''}
                                        </dd>
                                    </div>
                                )}
                            </dl>
                        ) : (
                            <p className="model-detail-empty">
                                No agentic-coding benchmark scores are reported for this model. Scores are
                                collected from public leaderboards and vendor announcements; harnesses vary,
                                so treat them as directional.
                            </p>
                        )}
                        <p className="model-detail-note">
                            The Agentic Coding Index is ChatOSS's audited composite of DeepSWE,
                            Terminal-Bench, Code Migration, and Vibe Code Bench (shown only with full
                            evidence). Intelligence and coding indices come from Artificial Analysis via
                            OpenRouter. SWE-bench figures are published results; harnesses vary, so treat
                            them as directional.
                        </p>
                    </section>
                )}

                {/* ── Providers ── */}
                {detailTab === 'providers' && (
                    <section className="model-detail-section">
                        <h2 className="model-detail-section-head">Providers</h2>
                        {renderProvidersTab(id, canonicalSlug)}
                    </section>
                )}
            </div>
        );
    };

    const sidebarCount = models.length + sidebarCloud.length + customRows.length;
    const activeLocal = models.some((model) => model.name === activeModel);
    const activeKind = activeLocal
        ? 'Local · Ollama'
        : isCustomModelName(activeModel)
          ? 'Your API key'
          : 'Cloud';
    const activeLabel = activeModel ? shortModelName(activeModel) : '';

    return (
        <div
            ref={shellRef}
            className={`models-shell ${collapsed ? 'models-shell--collapsed' : ''} ${
                chatCollapsed ? 'models-shell--chat-collapsed' : ''
            } ${resizing ? 'models-shell--resizing' : ''}`}
            style={{ '--models-chat-pane-w': `${chatPaneWidth}px` } as React.CSSProperties}
        >
            <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={collapsed ? 'Show your models' : 'Hide your models'}
                    title={collapsed ? 'Show your models' : 'Hide your models'}
                    onClick={() => setCollapsed((v) => !v)}
                >
                    <SidebarIcon />
                </button>
                <button
                    className={`win-btn ${chatCollapsed ? '' : 'win-btn--active'}`}
                    type="button"
                    aria-label={chatCollapsed ? 'Show chat' : 'Hide chat'}
                    title={chatCollapsed ? 'Show chat' : 'Hide chat'}
                    onClick={() => setChatCollapsed((v) => !v)}
                >
                    <ChatPaneIcon />
                </button>
            </div>

            {/* ── Column 1: your models (the picker, always current) ─────────── */}
            <aside className="models-sidebar" data-tauri-drag-region>
                <div className="models-side-title">
                    Your models <span className="models-side-count">{sidebarCount}</span>
                </div>
                <p className="models-side-sub">What your model picker shows. Click one to use it.</p>
                <div className="models-side-scroll">
                    {activeModel && (
                        <div className="models-side-active">
                            <span className="models-side-active-head"><i /> Active model</span>
                            <span className="models-side-active-name" title={activeModel}>{activeLabel}</span>
                            <span className="models-side-active-meta">{activeKind}</span>
                        </div>
                    )}
                    {models.length > 0 && (
                        <div className="models-side-group">
                            <div className="models-side-head">Ollama local</div>
                            {models.map(sidebarLocalRow)}
                        </div>
                    )}
                    {sidebarCloud.length > 0 && (
                        <div className="models-side-group">
                            <div className="models-side-head">Saved cloud</div>
                            {sidebarCloud.map(sidebarCloudRow)}
                        </div>
                    )}
                    {providers.length > 0 && (
                        <div className="models-side-group">
                            <div className="models-side-head">Your API Key Models</div>
                            {providers.map((p) => sidebarProviderGroup(p, providers.length > 1))}
                        </div>
                    )}
                    {sidebarCount === 0 && providers.length === 0 && (
                        <div className="models-side-empty">
                            Nothing here yet. Pull a local model or save cloud models from the list — or ask the chat.
                        </div>
                    )}
                </div>
                <p className="models-side-hint">
                    Local models are free. Hover a local row and click × to uninstall it from disk. Cloud models draw on your plan.
                </p>
            </aside>

            {/* ── Column 2: the Model-scout chat ─────────────────────────────── */}
            <ModelsChatPane chat={chatProps} engine={engine} />
            <div
                className={`models-pane-resize ${resizing ? 'dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize chat panel"
                title="Drag to resize the chat panel"
                onMouseDown={startResize}
            />

            {/* ── Column 3: discovery ────────────────────────────────────────── */}
            <main className="models-main">
                {/* A slim, non-scrolling window-drag strip so the top of the window
                    moves the app — matching the topbars in Chat/Kanban/Code. Page
                    content scrolls in .models-main-body BELOW it, so nothing ever
                    sits under the strip to swallow clicks. */}
                <div className="models-titlebar" data-tauri-drag-region aria-hidden="true" />
                {/*
                    The main column is now two panes (owner: "add an additional
                    left sidebar in the Models content section with category
                    headers and selectors"):
                      [ filters sidebar | results OR single-model detail ]
                    The filters live in the sidebar (Discover, Best at code,
                    Openness, Capabilities, Context, and — Cloud view — Sort). The
                    rail is hidden while viewing a single-model detail (a focused,
                    full-width page like OpenRouter) and in the Saved view (search
                    is its only filter) so the content pane gets the full width.
                */}
                <div className="models-content">
                    {!detailModel && filter !== 'saved' && filtersOpen && (
                        <aside className="models-filters" aria-label="Filter models">
                            <div className="models-filters-scroll">
                                {/* Cloud-only lenses only render where their data exists. */}
                                {(filter === 'all' || filter === 'cloud') && (
                                    <>
                                        <section className="models-filter-group">
                                            <h3 className="models-filter-head">Model type</h3>
                                            <div className="models-filter-segmented">
                                                {(
                                                    [
                                                        { id: 'all', label: 'Any' },
                                                        { id: 'open', label: 'Open' },
                                                        { id: 'closed', label: 'Closed' },
                                                    ] as const
                                                ).map((tab) => (
                                                    <button
                                                        key={tab.id}
                                                        type="button"
                                                        className={`models-filter-segment ${weightFilter === tab.id ? 'active' : ''}`}
                                                        aria-pressed={weightFilter === tab.id}
                                                        onClick={() => setWeightFilter(tab.id)}
                                                    >
                                                        {tab.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </section>

                                        <section className="models-filter-group">
                                            <h3 className="models-filter-head">Families &amp; labs</h3>
                                            <div className="models-filter-pills">
                                                {PROVIDER_FILTERS.map((provider) => (
                                                    <button
                                                        key={provider.key}
                                                        type="button"
                                                        className={`models-filter-pill ${providerFilter.has(provider.key) ? 'active' : ''}`}
                                                        aria-pressed={providerFilter.has(provider.key)}
                                                        onClick={() => setProviderFilter((prev) => toggleSetValue(prev, provider.key))}
                                                    >
                                                        {provider.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </section>

                                        <section className="models-filter-group">
                                            <h3 className="models-filter-head">Usage tier</h3>
                                            <div className="models-filter-pills">
                                                {USAGE_DRAW_ORDER.map((draw) => (
                                                    <button
                                                        key={draw}
                                                        type="button"
                                                        className={`models-filter-pill ${usageFilter.has(draw) ? 'active' : ''}`}
                                                        aria-pressed={usageFilter.has(draw)}
                                                        onClick={() => setUsageFilter((prev) => toggleSetValue(prev, draw))}
                                                    >
                                                        {USAGE_DRAW_LABEL[draw]}
                                                    </button>
                                                ))}
                                            </div>
                                        </section>
                                    </>
                                )}

                                <section className="models-filter-group">
                                    <h3 className="models-filter-head">Capabilities</h3>
                                    <div className="models-filter-pills">
                                        {CAPABILITY_ORDER.map((cap) => (
                                            <button
                                                key={cap}
                                                type="button"
                                                className={`models-filter-pill ${capFilter.has(cap) ? 'active' : ''}`}
                                                aria-pressed={capFilter.has(cap)}
                                                onClick={() => setCapFilter((prev) => toggleSetValue(prev, cap))}
                                            >
                                                {cap}
                                            </button>
                                        ))}
                                    </div>
                                </section>

                                <section className="models-filter-group">
                                    <h3 className="models-filter-head">Context window</h3>
                                    <div className="models-filter-pills">
                                        {CTX_STOPS.map((stop) => (
                                            <button
                                                key={stop.min}
                                                type="button"
                                                className={`models-filter-pill ${minCtx === stop.min ? 'active' : ''}`}
                                                aria-pressed={minCtx === stop.min}
                                                onClick={() => setMinCtx((prev) => (prev === stop.min ? null : stop.min))}
                                            >
                                                {stop.label}
                                            </button>
                                        ))}
                                    </div>
                                </section>

                                {(filter === 'all' || filter === 'cloud') && (
                                    <label className="models-filter-toggle">
                                        <span>Show batch &amp; router variants</span>
                                        <input
                                            type="checkbox"
                                            checked={showVariants}
                                            onChange={(event) => setShowVariants(event.target.checked)}
                                        />
                                    </label>
                                )}

                                {(anyFacet || needle) && (
                                    <button type="button" className="models-filters-clear" onClick={clearFacets}>
                                        Reset all filters
                                    </button>
                                )}
                            </div>
                        </aside>
                    )}

                    <div className="models-main-body" ref={mainBodyRef}>
                    {detailModel ? (
                        renderModelDetail()
                    ) : (
                    <>
                    <header className="models-header">
                        <div className="models-header-copy">
                            <h1>{headerCopy[filter].title}</h1>
                            <p>{headerCopy[filter].sub}</p>
                        </div>
                        <nav className="models-tabs" aria-label="Model source">
                            {FILTERS.map((f) => (
                                <button
                                    key={f.id}
                                    type="button"
                                    className={`models-tab ${filter === f.id ? 'active' : ''}`}
                                    aria-pressed={filter === f.id}
                                    onClick={() => setFilter(f.id)}
                                >
                                    {f.label}
                                    {f.id === 'cloud' && catalog.length > 0 && (
                                        <span className="models-tab-count">{catalog.length}</span>
                                    )}
                                    {f.id === 'local' && <span className="models-tab-count">{models.length}</span>}
                                    {f.id === 'saved' && savedModels.length > 0 && (
                                        <span className="models-tab-count">{savedModels.length}</span>
                                    )}
                                </button>
                            ))}
                        </nav>
                    </header>

                    <div className="models-toolbar">
                        <div className="models-toolbar-row">
                            <div className="models-search-wrap">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                    <circle cx="11" cy="11" r="8" />
                                    <path d="m21 21-4.3-4.3" />
                                </svg>
                                <input
                                    className="models-toolbar-search"
                                    type="search"
                                    placeholder="Search models, providers, or type an Ollama name to pull…"
                                    value={query}
                                    onChange={(e) => setQuery(e.target.value)}
                                    onKeyDown={(e) => {
                                        // Prevent arrow keys from inserting control characters at boundaries
                                        const target = e.target as HTMLTextAreaElement | HTMLInputElement;
                                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                            if (target.selectionStart === 0 && target.selectionEnd === 0 && e.key === 'ArrowLeft') {
                                                e.preventDefault();
                                                return;
                                            }
                                            if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && e.key === 'ArrowRight') {
                                                e.preventDefault();
                                                return;
                                            }
                                        }
                                        if (e.key === 'Enter' && showPullTyped) {
                                            e.preventDefault();
                                            onPullModel(trimmed);
                                            setQuery('');
                                        }
                                    }}
                                />
                            </div>
                        </div>
                        <div className="models-toolbar-row models-toolbar-controls">
                            {(filter === 'all' || filter === 'cloud') && (
                                <label className="models-sort-control">
                                    <span>↕ Sort</span>
                                    <select
                                        aria-label="Sort models"
                                        value={sort}
                                        onChange={(event) => setSort(event.target.value as CloudSort)}
                                    >
                                        {SORTS.map((entry) => (
                                            <option key={entry.id} value={entry.id}>
                                                {entry.label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            )}
                            {(filter === 'all' || filter === 'cloud') && (
                                <div className="models-view-toggle" role="group" aria-label="View mode">
                                    <button
                                        type="button"
                                        className={viewMode === 'list' ? 'active' : ''}
                                        aria-pressed={viewMode === 'list'}
                                        onClick={() => setViewMode('list')}
                                    >
                                        List
                                    </button>
                                    <button
                                        type="button"
                                        className={viewMode === 'table' ? 'active' : ''}
                                        aria-pressed={viewMode === 'table'}
                                        onClick={() => setViewMode('table')}
                                    >
                                        Table
                                    </button>
                                </div>
                            )}
                            {filter !== 'saved' && (
                                <button
                                    type="button"
                                    className={`models-filter-toggle ${filtersOpen ? 'active' : ''}`}
                                    aria-pressed={filtersOpen}
                                    onClick={() => setFiltersOpen((open) => !open)}
                                >
                                    {filtersOpen ? 'Hide filters' : 'Filters'}
                                </button>
                            )}
                        </div>
                    </div>

                    {filter === 'all' && showSpotlight && frontier.all.length > 0 && (
                        <section className="models-frontier" aria-label="Frontier highlights">
                            <div className="models-frontier-head">
                                <div>
                                    <span className="models-frontier-live"><i /> Live frontier snapshot</span>
                                    <h2>
                                        {frontierList[0]
                                            ? `${frontierList[0].shortName} leads the frontier`
                                            : 'No scored models in this scope'}
                                    </h2>
                                    <p>
                                        Ranked by Artificial Analysis Intelligence Index and live coding scores.
                                        Select any model to inspect it.
                                    </p>
                                </div>
                                <div className="models-frontier-actions">
                                    <div className="models-frontier-scopes" role="group" aria-label="Filter frontier by model type">
                                        {FRONTIER_SCOPES.map((scope) => (
                                            <button
                                                key={scope.id}
                                                type="button"
                                                className={frontierScope === scope.id ? 'active' : ''}
                                                aria-pressed={frontierScope === scope.id}
                                                onClick={() => setFrontierScope(scope.id)}
                                            >
                                                {scope.label}
                                            </button>
                                        ))}
                                    </div>
                                    <button
                                        type="button"
                                        className="models-frontier-hide"
                                        onClick={() => setShowSpotlight(false)}
                                    >
                                        Hide
                                    </button>
                                </div>
                            </div>
                            <div className="models-frontier-grid">
                                <div className="models-frontier-board">
                                    <div className="models-frontier-board-head">
                                        <span>Model</span>
                                        <span>Intelligence (0–100)</span>
                                    </div>
                                    <ol>
                                        {frontierList.length === 0 ? (
                                            <li className="models-frontier-empty">
                                                No {frontierScope === 'open' ? 'open-weight' : 'closed'} models with an
                                                intelligence score yet.
                                            </li>
                                        ) : (
                                            frontierList.map((view, index) => {
                                            const max = Math.max(
                                                ...frontierList.map((entry) => entry.intelligence ?? 0),
                                                1,
                                            );
                                            const score = view.intelligence ?? 0;
                                            const pct = Math.min(100, Math.round((score / max) * 100));
                                            return (
                                                <li key={view.model.id}>
                                                    <button
                                                        type="button"
                                                        className="models-frontier-row"
                                                        onClick={() => openModelDetail(view.model.id)}
                                                    >
                                                        <span className="models-frontier-rank">{index + 1}</span>
                                                        <ProviderMark providerKey={view.providerKey} label={view.providerLabel} />
                                                        <span className="models-frontier-model">
                                                            <span className="models-frontier-name">
                                                                {view.shortName}
                                                                {view.open === true && <em>Open</em>}
                                                            </span>
                                                            <span className="models-frontier-provider">
                                                                {view.providerLabel}
                                                                {view.draw ? ` · ${USAGE_DRAW_LABEL[view.draw]} usage` : ''}
                                                            </span>
                                                        </span>
                                                        <span className="models-frontier-score">
                                                            <span className="models-frontier-bar" aria-hidden="true">
                                                                <i style={{ width: `${pct}%` }} />
                                                            </span>
                                                            <strong>{formatScore(view.intelligence)}</strong>
                                                        </span>
                                                    </button>
                                                </li>
                                            );
                                        })
                                        )}
                                    </ol>
                                </div>
                                <div className="models-spotlight-grid">
                                    {smartestOpen && (
                                        <SpotlightCard
                                            kicker="Smartest open-weight"
                                            view={smartestOpen}
                                            metricValue={formatScore(smartestOpen.intelligence)}
                                            metricUnit="intelligence index"
                                            subtext={
                                                smartestOpen.swe !== null
                                                    ? `${formatScore(smartestOpen.swe)}% SWE-bench Verified`
                                                    : 'Open weights · frontier intelligence'
                                            }
                                            onOpen={openModelDetail}
                                        />
                                    )}
                                    {bestValueCoder && (
                                        <SpotlightCard
                                            kicker="Best low-usage coder"
                                            view={bestValueCoder}
                                            metricValue={bestValueCoder.draw ? USAGE_DRAW_LABEL[bestValueCoder.draw] : 'Low'}
                                            metricUnit="usage draw"
                                            subtext={
                                                bestValueCoder.coding !== null
                                                    ? `${formatScore(bestValueCoder.coding)} coding index`
                                                    : 'Strong coding at a lower usage tier'
                                            }
                                            onOpen={openModelDetail}
                                        />
                                    )}
                                    {smartestIntel && (
                                        <SpotlightCard
                                            kicker="#1 Intelligence index"
                                            view={smartestIntel}
                                            metricValue={formatScore(smartestIntel.intelligence)}
                                            metricUnit="intelligence index"
                                            subtext={
                                                smartestIntel.swe !== null
                                                    ? `${formatScore(smartestIntel.swe)}% SWE-bench Verified`
                                                    : smartestIntel.model.contextLength
                                                      ? `${formatContextLength(smartestIntel.model.contextLength)} context window`
                                                      : 'Highest intelligence score'
                                            }
                                            onOpen={openModelDetail}
                                        />
                                    )}
                                    {newestLaunch && (
                                        <SpotlightCard
                                            kicker="Newest frontier release"
                                            view={newestLaunch}
                                            metricValue={relativeAge(newestLaunch.created) ?? 'New'}
                                            metricUnit="released"
                                            subtext={
                                                newestLaunch.model.contextLength
                                                    ? `${formatContextLength(newestLaunch.model.contextLength)} context window`
                                                    : 'Now live in the catalog'
                                            }
                                            onOpen={openModelDetail}
                                        />
                                    )}
                                </div>
                            </div>
                        </section>
                    )}
                    {filter === 'all' && !showSpotlight && frontier.all.length > 0 && (
                        <button type="button" className="models-frontier-show" onClick={() => setShowSpotlight(true)}>
                            Show frontier highlights
                        </button>
                    )}

                    {(filter === 'all' || filter === 'cloud' || filter === 'local') && (
                        <div className="models-results-meta">
                            <span>
                                Showing{' '}
                                <strong>
                                    {filter === 'local' ? installed.length : cloudSorted.length}
                                </strong>{' '}
                                {(filter === 'local' ? installed.length : cloudSorted.length) === 1
                                    ? 'model'
                                    : 'models'}
                                {(anyFacet || needle) && filter !== 'local' ? ' matching filters' : ''}
                            </span>
                            {(anyFacet || needle) && (
                                <button type="button" onClick={clearFacets}>
                                    Reset all filters
                                </button>
                            )}
                        </div>
                    )}

                    {showPullTyped && (filter === 'all' || filter === 'local') && (
                        <div className="models-group">
                            <div className="models-group-list">{renderPullCard(trimmed)}</div>
                        </div>
                    )}

                    {filter === 'all' && (
                        <>
                            {activePulls.length > 0 && (
                                <section className="models-group">
                                    <h2 className="models-group-head">Pulling now</h2>
                                    <div className="models-group-list">
                                        {activePulls.map((name) => renderPullCard(name))}
                                    </div>
                                </section>
                            )}

                            {!needle && !anyFacet && starterPicks.length > 0 && (
                                <section className="models-group" id="cat-starter">
                                    <h2 className="models-group-head">
                                        Recommended for your plan
                                        <span className="models-group-note">
                                            low-usage models that get the most out of Starter
                                        </span>
                                    </h2>
                                    <div className="models-group-list">
                                        {starterPicks.map((model) => renderCloudCard(model))}
                                    </div>
                                </section>
                            )}

                            {catalogLoading ? (
                                <div className="models-empty">Loading the cloud catalog…</div>
                            ) : cloudSorted.length === 0 ? (
                                <div className="models-empty">
                                    <p>No cloud models match your search or filters.</p>
                                    <button type="button" className="models-btn" onClick={clearFacets}>
                                        Clear filters
                                    </button>
                                </div>
                            ) : (
                                <section className="models-group models-group--results">
                                    <div className="models-list-toolbar">
                                        <h2 className="models-group-head">
                                            {needle || anyFacet
                                                ? 'Matching models'
                                                : sort === 'popular'
                                                  ? 'Popular models'
                                                  : sort === 'newest'
                                                    ? 'Newest models'
                                                    : sort === 'intelligence'
                                                      ? 'Top by intelligence'
                                                      : sort === 'agentic'
                                                        ? 'Top agentic coders'
                                                        : 'All models'}
                                            <span className="models-group-count">{cloudSorted.length}</span>
                                        </h2>
                                    </div>
                                    {viewMode === 'table' ? (
                                        <ModelsTable
                                            views={cloudSorted}
                                            sort={sort}
                                            activeModel={activeModel}
                                            savedIds={savedIds}
                                            onSortChange={setSort}
                                            onOpen={openModelDetail}
                                            onSave={(model) => onSaveModel(savedModelFromCloud(model))}
                                            onUnsave={onUnsaveModel}
                                        />
                                    ) : (
                                        <div className="models-group-list">
                                            {cloudSorted.map((view, index) =>
                                                renderCloudViewCard(view, {
                                                    rank: sort === 'popular' && !needle && !anyFacet ? index + 1 : undefined,
                                                }),
                                            )}
                                        </div>
                                    )}
                                </section>
                            )}
                        </>
                    )}

                    {filter === 'saved' && (
                        <section className="models-group">
                            {savedFiltered.length === 0 ? (
                                <div className="models-empty">
                                    You haven’t saved any models yet. Browse <button type="button" className="models-inline-link" onClick={() => setFilter('cloud')}>Cloud</button> or <button type="button" className="models-inline-link" onClick={() => setFilter('local')}>Local</button> and hit Save.
                                </div>
                            ) : (
                                <div className="models-group-list">{savedFiltered.map(renderSavedCard)}</div>
                            )}
                        </section>
                    )}

                    {filter === 'local' && (
                        <>
                            <section className="models-group">
                                <h2 className="models-group-head">
                                    Installed <span className="models-group-count">{installed.length}</span>
                                </h2>
                                {ollamaState === 'offline' ? (
                                    <div className="models-empty">
                                        Ollama is offline. Start it with <code>ollama serve</code> to see installed models.
                                    </div>
                                ) : installed.length === 0 ? (
                                    <div className="models-empty">
                                        {models.length === 0 ? 'No models installed yet. Pull one below.' : 'No installed models match your filters.'}
                                    </div>
                                ) : (
                                    <div className="models-group-list">{installed.map((m) => renderLocalCard(m))}</div>
                                )}
                            </section>

                            <section className="models-group">
                                <h2 className="models-group-head">Add a local model</h2>
                                <div className="models-banner">
                                    <span>
                                        Browse the Ollama library on ollama.com, then pull any model by name with the
                                        search box above.
                                    </span>
                                    <button
                                        type="button"
                                        className="models-btn primary"
                                        onClick={() => void openExternal(OLLAMA_SEARCH_URL)}
                                    >
                                        Browse ollama.com ↗
                                    </button>
                                </div>
                                {activePulls.length > 0 && (
                                    <div className="models-group-list">{activePulls.map((name) => renderPullCard(name))}</div>
                                )}
                            </section>
                        </>
                    )}

                    {filter === 'cloud' && (
                        <section className="models-group">
                            <div className="models-list-toolbar">
                                <h2 className="models-group-head">
                                    All cloud models{' '}
                                    {!catalogLoading && <span className="models-group-count">{cloudSorted.length}</span>}
                                </h2>
                            </div>
                            {!cloudSignedIn && (
                                <div className="models-banner">
                                    <span>Browse freely. To run a cloud model, sign in and pick a plan.</span>
                                    <button type="button" className="models-btn primary" onClick={onCloudSignIn}>
                                        Sign in
                                    </button>
                                </div>
                            )}
                            {catalogLoading ? (
                                <div className="models-empty">Loading the cloud catalog…</div>
                            ) : cloudSorted.length === 0 ? (
                                <div className="models-empty">
                                    {catalog.length === 0
                                        ? 'The cloud catalog isn’t available right now. Check your connection and try again.'
                                        : 'No cloud models match your search or filters.'}
                                </div>
                            ) : viewMode === 'table' ? (
                                <ModelsTable
                                    views={cloudSorted}
                                    sort={sort}
                                    activeModel={activeModel}
                                    savedIds={savedIds}
                                    onSortChange={setSort}
                                    onOpen={openModelDetail}
                                    onSave={(model) => onSaveModel(savedModelFromCloud(model))}
                                    onUnsave={onUnsaveModel}
                                />
                            ) : (
                                <div className="models-group-list">
                                    {cloudSorted.map((view, index) =>
                                        renderCloudViewCard(view, {
                                            rank: sort === 'popular' && !needle && !anyFacet ? index + 1 : undefined,
                                        }),
                                    )}
                                </div>
                            )}
                        </section>
                    )}
                    </>
                    )}
                    </div>
                </div>
            </main>
        </div>
    );
};

export default ModelsSection;
