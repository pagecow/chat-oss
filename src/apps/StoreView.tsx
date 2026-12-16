import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    canDeleteStoreApp,
    loadStoreApps,
    newestApps,
    popularApps,
    recordStoreClick,
    removeStoreApp,
    STORE_CATEGORIES,
    STORE_REVIEW_MODEL_NAME,
    type RemoveStoreResult,
    type StoreApp,
} from './appStoreData';
import StorePublishDialog from './StorePublishDialog';
import { Icon, StatusIcon } from './storeIcons';
import { getCachedSession, loadSession, onSessionChanged } from '../lib/cloud';
import { openExternal, downloadUrlB64, hasDesktopBridge } from '../lib/desktop';
import { buildAipBytes, parseAipBytes } from '../lib/aip';
import { installExternalApp } from '../lib/externalApps';
import {
    checkLatestReleaseCached,
    checkRepoAppJsonCached,
    describeError,
    downloadReleaseAsset,
    downloadRepoAip,
    makeAppJsonSnapshot,
    makeSnapshot,
    pickInstallStrategy,
} from '../lib/aipUpdateCheck';

// The ChatOSS App Store (v1) — GitHub's logged-in page meets Reddit:
// a trending strip up top (popular = how often each GitHub link has been
// clicked), a New strip under it, then the full catalog with a slim
// category filter rail. Cards open the app's GitHub page in the DEFAULT
// browser (never in-app — the store hosts nothing; see appStoreData.ts).
//
// Publishing is a three-step wizard with the DeepSeek V4.1 Flash review in the
// middle: the AI instantly approves, asks for changes, or rejects, and its
// verdict becomes the listing's review. Review usage is charged to the
// signed-in ChatOSS account through the standard cloud path.

const agoLabel = (ts: number): string => {
    const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    const weeks = Math.floor(days / 7);
    if (weeks < 5) return `${weeks}w ago`;
    return `${Math.floor(days / 30)}mo ago`;
};

// ── Icons (shared with the publish dialog — see storeIcons.tsx) ──────────────
//
// `Icon` / `StatusIcon` moved to storeIcons.tsx when the publish wizard became
// its own component (Code > Create opens the same dialog, so the icons had to
// live somewhere both consumers can import). The per-category glyphs below stay
// here — they are browse-surface only.

const CATEGORY_ICONS: Record<string, React.ReactNode> = {
    'Developer Tools': (
        <Icon>
            <path d="m4 17 6-6-6-6" />
            <path d="M12 19h8" />
        </Icon>
    ),
    Design: (
        <Icon>
            <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
            <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
            <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
            <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
            <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
        </Icon>
    ),
    'Product Management': (
        <Icon>
            <path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4 2a2 2 0 0 1-1.788 0l-4-2a2 2 0 0 0-1.788 0l-4 2A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4-2a2 2 0 0 1 1.788 0z" />
            <path d="M15 5.764v15" />
            <path d="M9 3.236v15" />
        </Icon>
    ),
    Operations: (
        <Icon>
            <rect width="8" height="8" x="3" y="3" rx="2" />
            <path d="M7 11v4a2 2 0 0 0 2 2h4" />
            <rect width="8" height="8" x="13" y="13" rx="2" />
        </Icon>
    ),
    Marketing: (
        <Icon>
            <path d="m3 11 18-5v12L3 14v-3z" />
            <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
        </Icon>
    ),
    Sales: (
        <Icon>
            <circle cx="12" cy="12" r="10" />
            <circle cx="12" cy="12" r="6" />
            <circle cx="12" cy="12" r="2" />
        </Icon>
    ),
    'Customer Relations': (
        <Icon>
            <circle cx="12" cy="12" r="10" />
            <path d="m4.93 4.93 4.24 4.24" />
            <path d="m14.83 9.17 4.24-4.24" />
            <path d="m14.83 14.83 4.24 4.24" />
            <path d="m9.17 14.83-4.24 4.24" />
            <circle cx="12" cy="12" r="4" />
        </Icon>
    ),
    'Data & Analytics': (
        <Icon>
            <path d="M3 3v18h18" />
            <path d="M18 17V9" />
            <path d="M13 17V5" />
            <path d="M8 17v-3" />
        </Icon>
    ),
    Finance: (
        <Icon>
            <line x1="12" x2="12" y1="2" y2="22" />
            <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
        </Icon>
    ),
    'Human Resources': (
        <Icon>
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </Icon>
    ),
    'Legal & Compliance': (
        <Icon>
            <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
            <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
            <path d="M7 21h10" />
            <path d="M12 3v18" />
            <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
        </Icon>
    ),
    'Security & IT': (
        <Icon>
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="m9 12 2 2 4-4" />
        </Icon>
    ),
    Productivity: (
        <Icon>
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </Icon>
    ),
    'Writing & Notes': (
        <Icon>
            <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
            <path d="M14 2v4a2 2 0 0 0 2 2h4" />
            <path d="M16 13H8" />
            <path d="M16 17H8" />
            <path d="M10 9H8" />
        </Icon>
    ),
    'Reference & Knowledge': (
        <Icon>
            <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
            <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
        </Icon>
    ),
    Education: (
        <Icon>
            <path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z" />
            <path d="M22 10v6" />
            <path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5" />
        </Icon>
    ),
    Business: (
        <Icon>
            <rect width="20" height="14" x="2" y="6" rx="2" />
            <path d="M16 6V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2" />
        </Icon>
    ),
    'Health & Fitness': (
        <Icon>
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
            <path d="M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27" />
        </Icon>
    ),
    Messaging: (
        <Icon>
            <path d="M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            <path d="M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1" />
        </Icon>
    ),
    Religion: (
        <Icon>
            <path d="M10 9h4" />
            <path d="M12 7v5" />
            <path d="M14 21v-3a2 2 0 0 0-4 0v3" />
            <path d="m18 9 3.52 2.147a1 1 0 0 1 .48.854V19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6.999a1 1 0 0 1 .48-.854L6 9" />
            <path d="M6 21V7a1 1 0 0 1 .376-.782l5-3.999a1 1 0 0 1 1.249.001l5 4A1 1 0 0 1 18 7v14" />
        </Icon>
    ),
};

const CategoryGlyph: React.FC<{ category: string }> = ({ category }) => (
    <span className={`store-cat-icon is-${category.toLowerCase().replace(/[^a-z]+/g, '-')}`}>
        {CATEGORY_ICONS[category] ?? (
            <Icon>
                <path d="m7.5 4.27 9 5.15" />
                <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                <path d="m3.3 7 8.7 5 8.7-5" />
                <path d="M12 22V12" />
            </Icon>
        )}
    </span>
);

// Trending + New strip headers (Lucide TrendingUp / Sparkles) — replacing the
// fire + sparkles emoji for a consistent line-icon look.
const TrendingIcon: React.FC = () => (
    <Icon size={15}>
        <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
        <polyline points="16 7 22 7 22 13" />
    </Icon>
);

const NewIcon: React.FC = () => (
    <Icon size={15}>
        <path d="M9.937 15.25A2 2 0 0 0 8.5 14.06l-6.135-1.58a1 1 0 0 1 0-1.94l6.135-1.6a2 2 0 0 0 1.437-1.926V1.18a1.5 1.5 0 0 1 2.76-.91l.83 1.43a2 2 0 0 0 1.437.94l6.126 1.6a1 1 0 0 1 0 1.9l-6.126 1.58a2 2 0 0 0-1.437 1.925v3.18a1.5 1.5 0 0 1-2.76.91l-.83-1.43a2 2 0 0 0-1.437-.94z" />
        <path d="M20 3v4" />
        <path d="M22 5h-4" />
        <path d="M4 17v2" />
        <path d="M5 18H3" />
    </Icon>
);

// The empty-store glyph (Lucide Package) — replaces the storefront emoji.
const PackageGlyph: React.FC<{ size?: number }> = ({ size = 40 }) => (
    <Icon size={size}>
        <path d="m7.5 4.27 9 5.15" />
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
        <path d="m3.3 7 8.7 5 8.7-5" />
        <path d="M12 22V12" />
    </Icon>
);

const GithubGlyph: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
);

// ── App card ─────────────────────────────────────────────────────────────────

const AppCard: React.FC<{
    app: StoreApp;
    onOpenRepo: (app: StoreApp) => void;
    onOpenDetail: (app: StoreApp) => void;
    onInstall: (app: StoreApp) => void;
    installing: boolean;
}> = ({ app, onOpenRepo, onOpenDetail, onInstall, installing }) => (
    <div className="store-card">
        <button
            type="button"
            className="store-card-main"
            onClick={() => onOpenDetail(app)}
            title={`View ${app.name} details`}
        >
            <span className="store-card-glyph">
                <CategoryGlyph category={app.category} />
            </span>
            <span className="store-card-body">
                <span className="store-card-title">
                    <span className="store-card-name">{app.name}</span>
                    <span className="store-card-cat">{app.category}</span>
                </span>
                <span className="store-card-desc">{app.description}</span>
            </span>
        </button>
        <div className="store-card-foot">
            <button
                type="button"
                className="store-card-repo"
                onClick={() => onOpenRepo(app)}
                title={`Open ${app.repoUrl} in your browser`}
            >
                <GithubGlyph />
                <span className="store-card-repo-path">{app.repoUrl.replace(/^https:\/\/github\.com\//, '')}</span>
            </button>
            <button
                type="button"
                className="store-card-install"
                disabled={installing}
                onClick={() => onInstall(app)}
                title={`Install ${app.name} from its GitHub repo`}
            >
                {installing ? 'Installing…' : 'Install'}
            </button>
            <span className="store-card-stats">
                {app.clicks > 0 && (
                    <span className="store-stat" title={`${app.clicks} click${app.clicks === 1 ? '' : 's'} on the GitHub link`}>
                        ⬆ {app.clicks}
                    </span>
                )}
                <span className="store-stat">{agoLabel(app.publishedAt)}</span>
            </span>
        </div>
    </div>
);

// ── Strip (trending / new) ───────────────────────────────────────────────────

const StoreStrip: React.FC<{
    title: string;
    icon: React.ReactNode;
    apps: StoreApp[];
    onOpenRepo: (app: StoreApp) => void;
    onOpenDetail: (app: StoreApp) => void;
}> = ({ title, icon, apps, onOpenRepo, onOpenDetail }) => (
    <section className="store-strip">
        <div className="store-strip-head">
            <span className="store-strip-title">
                {icon}
                {title}
            </span>
            <span className="store-strip-count">{apps.length}</span>
        </div>
        <div className="store-strip-scroll">
            {apps.map((app) => (
                <article key={app.id} className="store-strip-card">
                    <button type="button" className="store-strip-main" onClick={() => onOpenDetail(app)}>
                        <span className="store-strip-glyph">
                            <CategoryGlyph category={app.category} />
                        </span>
                        <span className="store-strip-body">
                            <span className="store-strip-name">{app.name}</span>
                            <span className="store-strip-meta">
                                {app.category}
                                <span aria-hidden="true">·</span>
                                <span>⬆ {app.clicks}</span>
                                <span aria-hidden="true">·</span>
                                <span>{agoLabel(app.publishedAt)}</span>
                            </span>
                        </span>
                    </button>
                    <button
                        type="button"
                        className="store-strip-repo"
                        title={`Open ${app.repoUrl} in your browser`}
                        onClick={() => onOpenRepo(app)}
                    >
                        <GithubGlyph />
                    </button>
                </article>
            ))}
        </div>
    </section>
);

// ── App detail (the reviewer notes live here, Reddit-post style) ─────────────

const AppDetail: React.FC<{
    app: StoreApp;
    onBack: () => void;
    onOpenRepo: (app: StoreApp) => void;
    onInstall: (app: StoreApp) => void;
    installing: boolean;
    installError: string | null;
    /** The viewer published this listing — show the delete affordance. */
    canDelete: boolean;
    onDelete: () => void;
    deleting: boolean;
    deleteError: string | null;
}> = ({ app, onBack, onOpenRepo, onInstall, installing, installError, canDelete, onDelete, deleting, deleteError }) => {
    // Two-step delete: the confirmation lives inline in the owner section —
    // the detail view IS the modal, so never stack another one on top.
    const [confirmingDelete, setConfirmingDelete] = useState(false);
    return (
    <div className="store-detail">
        <button type="button" className="store-back" onClick={onBack}>
            ← Back to the store
        </button>
        <div className="store-detail-head">
            <span className="store-detail-glyph">
                <CategoryGlyph category={app.category} />
            </span>
            <div className="store-detail-titles">
                <h1>{app.name}</h1>
                <p>
                    {app.category} · published {agoLabel(app.publishedAt)} ·{' '}
                    <a
                        href={app.repoUrl}
                        onClick={(event) => {
                            event.preventDefault();
                            onOpenRepo(app);
                        }}
                    >
                        {app.repoUrl.replace(/^https:\/\/github\.com\//, '')}
                    </a>
                </p>
            </div>
            <div className="store-detail-actions">
                <button
                    type="button"
                    className="store-get-btn install"
                    disabled={installing}
                    onClick={() => onInstall(app)}
                    title={`Install ${app.name} from its GitHub repo`}
                >
                    {installing ? 'Installing…' : 'Install'}
                </button>
                <button type="button" className="store-get-btn" onClick={() => onOpenRepo(app)}>
                    <GithubGlyph />
                    Get it on GitHub
                </button>
            </div>
        </div>
        {installError && <p className="store-install-error">{installError}</p>}
        <p className="store-detail-desc">{app.description}</p>
        <section className="store-review">
            <h2>
                <StatusIcon decision={app.review.decision} /> Store review
            </h2>
            <p className="store-review-verdict">{app.review.verdict}</p>
            {app.review.notes.length > 0 && (
                <ul className="store-review-notes">
                    {app.review.notes.map((note, i) => (
                        <li key={i}>{note}</li>
                    ))}
                </ul>
            )}
            <p className="store-review-meta">
                Reviewed instantly by {app.review.model ?? 'the store AI'} — reviews are charged to your ChatOSS
                account.
            </p>
        </section>
        <section className="store-review store-download">
            <h2>Get the app</h2>
            <p>
                ChatOSS hosts no <code>.aip</code> files — the publisher hosts the download. This link opens in
                your default browser:
            </p>
            <a
                className="store-download-link"
                href={app.repoUrl}
                onClick={(event) => {
                    event.preventDefault();
                    onOpenRepo(app);
                }}
            >
                <GithubGlyph /> {app.repoUrl}
            </a>
            <p className="store-download-hint">
                Tip: <strong>Install</strong> downloads the app from its GitHub repo — a <code>.aip</code> on the
                repo's <strong>Releases</strong> page, or the app files (<code>app.json</code> + entry) on the
                default branch. You can also drop a downloaded <code>.aip</code> anywhere in the Apps app.
            </p>
        </section>
        {canDelete && (
            <section className="store-review store-owner">
                <h2>Your listing</h2>
                {app.source === 'cloud' ? (
                    <p className="store-owner-note">
                        You published this app. Deleting removes it from the Store for every ChatOSS user — your
                        GitHub repo and the <code>.aip</code> downloads on it are not touched.
                    </p>
                ) : (
                    <p className="store-owner-note">
                        This is your own submission on this device{app.review.decision !== 'approved' ? ' — it never went live in the shared Store.' : '.'} Deleting removes the listing here.
                    </p>
                )}
                {deleteError && <p className="store-form-error">{deleteError}</p>}
                <div className="store-owner-actions">
                    {confirmingDelete ? (
                        <>
                            <button
                                type="button"
                                className="store-btn danger"
                                disabled={deleting}
                                onClick={onDelete}
                            >
                                {deleting ? 'Deleting…' : `Delete “${app.name}”`}
                            </button>
                            <button
                                type="button"
                                className="store-btn ghost"
                                disabled={deleting}
                                onClick={() => setConfirmingDelete(false)}
                            >
                                Cancel
                            </button>
                        </>
                    ) : (
                        <button
                            type="button"
                            className="store-btn danger"
                            onClick={() => setConfirmingDelete(true)}
                        >
                            Delete listing…
                        </button>
                    )}
                </div>
                <p className="store-review-meta">Only the publisher can delete a listing — this can't be undone.</p>
            </section>
        )}
    </div>
    );
};

// ── The Store view ───────────────────────────────────────────────────────────

/** Inline copy for a refused delete (the RLS rule in words). */
const deleteErrorMessage = (error: RemoveStoreResult['error']): string => {
    if (error === 'sign-in-required') return 'Sign in to ChatOSS to delete a listing from the shared Store.';
    if (error === 'not-author') return 'Only the publisher can delete this listing.';
    return 'Could not reach the Store — check your connection and try again.';
};

interface StoreViewProps {
    /** Called after a successful Store install so the Apps shell can show its
     *  notice (with an "Open it" action). */
    onInstalled?: (info: { appId: string; name: string; fresh: boolean }) => void;
}

const StoreView: React.FC<StoreViewProps> = ({ onInstalled }) => {
    const [apps, setApps] = useState<StoreApp[] | null>(null);
    const [filter, setFilter] = useState<string>('All');
    const [publishing, setPublishing] = useState(false);
    const [detailId, setDetailId] = useState<string | null>(null);
    // Which listing is mid-install (its Install button shows "Installing…").
    const [installingId, setInstallingId] = useState<string | null>(null);
    // The last install failure, shown on the detail view.
    const [installError, setInstallError] = useState<string | null>(null);
    // The signed-in viewer's user id — decides whose listings show the
    // publisher-only Delete affordance (cloud rows carry authorId).
    const [myUserId, setMyUserId] = useState<string | null>(getCachedSession()?.userId ?? null);
    // Which listing is mid-delete (its Delete button shows "Deleting…").
    const [deletingId, setDeletingId] = useState<string | null>(null);
    // The last delete failure, shown in the owner section of the detail view.
    const [deleteError, setDeleteError] = useState<string | null>(null);
    // Transient confirmation after a successful delete.
    const [notice, setNotice] = useState<string | null>(null);

    // Keep the viewer id fresh: loadSession re-reads this window's cache (a
    // same-window sign-in updates it in place), onSessionChanged covers a
    // sign-in/out in ANOTHER window (it drops the cache first), and the focus
    // listener catches the flow where Settings was used and the Store window
    // came back into focus still mounted.
    useEffect(() => {
        const sync = () => {
            void loadSession().then((session) => setMyUserId(session?.userId ?? null));
        };
        sync();
        const off = onSessionChanged(sync);
        window.addEventListener('focus', sync);
        return () => {
            off();
            window.removeEventListener('focus', sync);
        };
    }, []);

    useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => setNotice(null), 8000);
        return () => clearTimeout(timer);
    }, [notice]);

    const refresh = useCallback(() => {
        void loadStoreApps().then(setApps);
    }, []);

    useEffect(() => {
        refresh();
    }, [refresh]);

    const openRepo = useCallback(
        (app: StoreApp) => {
            void recordStoreClick(app.id).then(refresh);
            void openExternal(app.repoUrl);
        },
        [refresh],
    );

    // Install a Store app from its GitHub repo. Three strategies, in order
    // (pickInstallStrategy in lib/aipUpdateCheck.ts — the button NEVER silently
    // does nothing):
    //   • release — the repo's latest GitHub release has a .aip asset: download
    //     it through the Rust download_url command (browser fetch is
    //     CORS-blocked on release assets) and install it with a release
    //     snapshot.
    //   • repoRebuild — no installable release: the repo's app.json on the
    //     default branch (works for repos that never cut GitHub Releases, e.g.
    //     term-coder: commit + push, the version in app.json changes). The .aip
    //     is REBUILT from the repo's files (git/trees + raw.githubusercontent.com,
    //     both CORS-open) and installed with the repoUrl + an app.json snapshot
    //     recorded — that is what the Library's Updates section polls later.
    //   • openRepo — nothing installable (no release asset, no app.json): open
    //     the repo's GitHub page in the default browser instead of doing
    //     nothing.
    //   • error — both checks failed (offline / rate limit): show the reason.
    const installApp = useCallback(
        async (app: StoreApp) => {
            setInstallingId(app.id);
            setInstallError(null);
            try {
                if (!hasDesktopBridge()) {
                    // Browser preview: the Rust download command isn't available.
                    openRepo(app);
                    setInstallError('Install downloads the .aip in the desktop app — opening the repo instead.');
                    return;
                }
                const [releaseCheck, appJsonCheck] = await Promise.all([
                    checkLatestReleaseCached(app.repoUrl),
                    checkRepoAppJsonCached(app.repoUrl),
                ]);
                const plan = pickInstallStrategy({
                    release: releaseCheck,
                    appJson: appJsonCheck,
                    appSlug: app.id,
                });
                if (plan.strategy === 'release') {
                    const bytes = await downloadReleaseAsset(plan.asset.url, downloadUrlB64);
                    const parsed = parseAipBytes(bytes);
                    const result = await installExternalApp(parsed, {
                        repoUrl: app.repoUrl,
                        snapshot: makeSnapshot(app.repoUrl, plan.release),
                    });
                    onInstalled?.({
                        appId: result.record.id,
                        name: result.record.manifest.name,
                        fresh: result.fresh,
                    });
                    return;
                }
                if (plan.strategy === 'repoRebuild') {
                    const bytes = await downloadRepoAip(app.repoUrl, plan.appJson.branch, {
                        fetchFn: globalThis.fetch.bind(globalThis),
                        buildAip: buildAipBytes,
                    });
                    const parsed = parseAipBytes(bytes);
                    const result = await installExternalApp(parsed, {
                        repoUrl: app.repoUrl,
                        snapshot: makeAppJsonSnapshot(app.repoUrl, plan.appJson),
                    });
                    onInstalled?.({
                        appId: result.record.id,
                        name: result.record.manifest.name,
                        fresh: result.fresh,
                    });
                    return;
                }
                if (plan.strategy === 'error') {
                    throw new Error(`Could not reach GitHub for ${app.name}. Check your connection and try again.`);
                }
                // openRepo — nothing installable: open the repo page instead of
                // silently doing nothing.
                openRepo(app);
                setInstallError(
                    `${app.name} has no installable release or app files — opening its GitHub page instead.`,
                );
            } catch (err) {
                setInstallError(describeError(err));
            } finally {
                setInstallingId(null);
            }
        },
        [onInstalled, openRepo],
    );

    const listed = apps ?? [];

    // Delete a listing the viewer published (cloud row + local record). The
    // cloud row is removed FIRST inside removeStoreApp, so a refusal (signed
    // out / not the publisher / offline) leaves everything in place and shows
    // why, instead of the listing silently returning on the next refresh.
    const deleteListing = useCallback(
        async (app: StoreApp) => {
            setDeletingId(app.id);
            setDeleteError(null);
            const result = await removeStoreApp(app, listed);
            setDeletingId(null);
            if (!result.ok) {
                setDeleteError(deleteErrorMessage(result.error));
                return;
            }
            setApps(result.apps);
            setDetailId(null);
            setNotice(`“${app.name}” was deleted from the Store. Your GitHub repo was not touched.`);
        },
        [listed],
    );

    const filtered = useMemo(
        () => (filter === 'All' ? listed : listed.filter((app) => app.category === filter)),
        [listed, filter],
    );

    const trending = useMemo(() => popularApps(listed, 10), [listed]);
    const fresh = useMemo(() => newestApps(listed, 10), [listed]);

    const detailApp = detailId ? listed.find((app) => app.id === detailId) ?? null : null;

    const counts = useMemo(() => {
        const map = new Map<string, number>();
        for (const app of listed) map.set(app.category, (map.get(app.category) ?? 0) + 1);
        return map;
    }, [listed]);

    // ── Render ────────────────────────────────────────────────────────────
    return (
        <div className="store">
            <div className="store-drag" data-tauri-drag-region />
            <div className="store-body">
                <div className="store-content">
                    {detailApp ? (
                        <AppDetail
                            key={detailApp.id}
                            app={detailApp}
                            onBack={() => setDetailId(null)}
                            onOpenRepo={openRepo}
                            onInstall={(app) => void installApp(app)}
                            installing={installingId === detailApp.id}
                            installError={installError}
                            canDelete={canDeleteStoreApp(detailApp, myUserId)}
                            onDelete={() => void deleteListing(detailApp)}
                            deleting={deletingId === detailApp.id}
                            deleteError={deleteError}
                        />
                    ) : (
                        <>
                            <div className="store-main-scroll">
                                <div className="store-main-inner">
                                    <header className="store-hero">
                                        <div className="store-hero-text">
                                            <h1>Discover apps that help you build, work, learn, and live healthy.</h1>
                                            <p>
                                                Every app is reviewed by {STORE_REVIEW_MODEL_NAME} before it
                                                appears. Apps are hosted by their publishers on GitHub — links
                                                open in your browser, and the store itself never hosts files.
                                            </p>
                                        </div>
                                        <div className="store-hero-actions">
                                            <button
                                                type="button"
                                                className="store-btn primary"
                                                onClick={() => setPublishing(true)}
                                            >
                                                + Publish your app
                                            </button>
                                            <span className="store-hero-note">
                                                Reviewed instantly by {STORE_REVIEW_MODEL_NAME} — charged to your
                                                account.
                                            </span>
                                        </div>
                                    </header>

                                    {notice && (
                                        <p className="store-notice" role="status">
                                            {notice}
                                        </p>
                                    )}

                                    {listed.length > 0 ? (
                                        <>
                                            {trending.length > 0 && (
                                                <StoreStrip
                                                    title="Trending"
                                                    icon={<TrendingIcon />}
                                                    apps={trending}
                                                    onOpenRepo={openRepo}
                                                    onOpenDetail={(app) => {
                                                        setInstallError(null);
                                                        setDeleteError(null);
                                                        setDetailId(app.id);
                                                    }}
                                                />
                                            )}
                                            {fresh.length > 0 && (
                                                <StoreStrip
                                                    title="New"
                                                    icon={<NewIcon />}
                                                    apps={fresh}
                                                    onOpenRepo={openRepo}
                                                    onOpenDetail={(app) => {
                                                        setInstallError(null);
                                                        setDeleteError(null);
                                                        setDetailId(app.id);
                                                    }}
                                                />
                                            )}
                                        </>
                                    ) : (
                                        <div className="store-empty">
                                            <span className="store-empty-glyph" aria-hidden="true">
                                                <PackageGlyph />
                                            </span>
                                            <h2>No apps yet</h2>
                                            <p>
                                                The store is empty — publish the first one. Name, description,
                                                category, and a public GitHub repo link: the AI reviews it and it
                                                goes live instantly.
                                            </p>
                                            <button
                                                type="button"
                                                className="store-btn primary"
                                                onClick={() => setPublishing(true)}
                                            >
                                                + Publish your app
                                            </button>
                                        </div>
                                    )}

                                    {listed.length > 0 && (
                                        <section className="store-catalog">
                                            <h2 className="store-catalog-head">
                                                All apps <span className="store-catalog-count">{filtered.length}</span>
                                            </h2>
                                            <div className="store-catalog-row">
                                                <nav className="store-filters" aria-label="Categories">
                                                    <button
                                                        type="button"
                                                        className={`store-filter ${filter === 'All' ? 'active' : ''}`}
                                                        onClick={() => setFilter('All')}
                                                    >
                                                        All
                                                        <span className="store-filter-count">{listed.length}</span>
                                                    </button>
                                                    {STORE_CATEGORIES.map((cat) => (
                                                        <button
                                                            key={cat}
                                                            type="button"
                                                            className={`store-filter ${filter === cat ? 'active' : ''}`}
                                                            onClick={() => setFilter(cat)}
                                                        >
                                                            <span className="store-filter-emoji">
                                                                <CategoryGlyph category={cat} />
                                                            </span>
                                                            {cat}
                                                            <span className="store-filter-count">
                                                                {counts.get(cat) ?? 0}
                                                            </span>
                                                        </button>
                                                    ))}
                                                </nav>
                                                <div className="store-grid">
                                                    {filtered.length === 0 ? (
                                                        <p className="store-catalog-empty">
                                                            Nothing in this category yet — publish the first one.
                                                        </p>
                                                    ) : (
                                                        filtered.map((app) => (
                                                            <AppCard
                                                                key={app.id}
                                                                app={app}
                                                                onOpenRepo={openRepo}
                                                                onOpenDetail={(a) => {
                                                                    setInstallError(null);
                                                                    setDeleteError(null);
                                                                    setDetailId(a.id);
                                                                }}
                                                                onInstall={(a) => void installApp(a)}
                                                                installing={installingId === app.id}
                                                            />
                                                        ))
                                                    )}
                                                </div>
                                            </div>
                                        </section>
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </div>

            {publishing && (
                <StorePublishDialog
                    key="publish"
                    existing={listed}
                    onPublished={(next) => {
                        setApps(next);
                        setPublishing(false);
                        setDetailId(next[0]?.id ?? null);
                        // Re-pull the merged catalog so the fresh listing gets
                        // its CLOUD row (author id → the publisher's Delete
                        // section) instead of the untagged local copy.
                        refresh();
                    }}
                    onClose={() => setPublishing(false)}
                />
            )}
        </div>
    );
};

export default StoreView;
