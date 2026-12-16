import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './docs.css';
import { EXAMPLES, exampleFileBytes, exampleMarkdown, type ExampleApp } from './exampleApp';
import { AI_BUILD_GUIDE } from './aiGuide';
import { articleToMarkdown } from './pageMarkdown';
import { buildAipBytes, bytesToBase64, parseAipBytes } from '../lib/aip';
import { installExternalApp, useExternalApps } from '../lib/externalApps';
import { exportDataB64, hasDesktopBridge } from '../lib/desktop';
// The capability registry is the SINGLE SOURCE OF TRUTH for every capability a
// .aip app can declare (label/blurb/risk/gating). The matrix page renders from
// it directly so the docs can never drift from what the OS actually enforces.
import { CAPABILITIES } from '../lib/capabilities';
import type { AppCapability } from '../lib/appManifest';

// ChatOSS Docs — a utility app pinned to the right side of the dock.
// Two columns: [ sidebar nav | article ]. No chat pane.
//
// The docs are organized for two audiences with a hard line between them:
//   Start Here        — what ChatOSS is, the mental model, quickstart, and
//                       "Build with AI" (src/docs/aiGuide.ts — a copyable
//                       markdown contract for AI agents; keep it in lockstep
//                       with lib/appBridge.ts)
//   Example App       — Sticky Notes: the canonical three-column app with a
//                       project library, model-selectable CRUD agent, and canvas
//                       (src/docs/exampleApp.ts is the artifact source of truth)
//   window.chatoss API— one page per namespace, verified against appBridge.ts
//   Shipping          — manifest, permissions, packaging, documents
//   More              — design guidelines, FAQ
//
// Every page has a "Copy page" button (markdown for AI conversations —
// src/docs/pageMarkdown.ts converts the rendered DOM; example pages copy
// their full apps instead). Topic changes scroll the article to the top.
//
// Rule for every page: only document what actually works, with a complete
// copy-paste example.

export type DocsTopic =
    | 'overview'
    | 'how-apps-work'
    | 'quickstart'
    | 'ai-guide'
    | 'example-sticky-notes'
    | 'api-storage'
    | 'api-chat'
    | 'api-tools'
    | 'api-files'
    | 'api-db'
    | 'api-drive'
    | 'api-terminal'
    | 'engine-service'
    | 'manifest'
    | 'permissions'
    | 'capabilities'
    | 'packaging'
    | 'documents'
    | 'design'
    | 'faq';

export const DEFAULT_DOCS_TOPIC: DocsTopic = 'overview';

interface TopicEntry {
    id: DocsTopic;
    title: string;
    blurb: string;
}

interface TopicGroup {
    name: string;
    items: TopicEntry[];
}

const GROUPS: TopicGroup[] = [
    {
        name: 'Start Here',
        items: [
            { id: 'overview', title: 'What is ChatOSS?', blurb: 'The OS, the dock, and its apps' },
            { id: 'how-apps-work', title: 'How apps work', blurb: 'Folder → .aip → sandbox → bridge' },
            { id: 'quickstart', title: 'Quickstart', blurb: 'Your first app in 5 minutes' },
            { id: 'ai-guide', title: 'Build with AI', blurb: 'A guide you paste to any AI agent' },
        ],
    },
    {
        name: 'Example App',
        items: [
            { id: 'example-sticky-notes', title: 'Sticky Notes', blurb: 'Library + CRUD agent + canvas' },
        ],
    },
    {
        name: 'window.chatoss API',
        items: [
            { id: 'api-storage', title: 'Storage', blurb: 'Private data + shared data' },
            { id: 'api-chat', title: 'AI chat', blurb: 'Stream the ChatOSS engine' },
            { id: 'api-tools', title: 'AI tools', blurb: 'Let the model call your functions' },
            { id: 'api-files', title: 'Files', blurb: "Dialogs, the user's real disk" },
            { id: 'api-db', title: 'SQLite', blurb: 'Your own private database' },
            { id: 'api-drive', title: 'Drive', blurb: 'ChatOSS-managed storage' },
            { id: 'api-terminal', title: 'Terminal', blurb: 'Run commands on the machine' },
            { id: 'engine-service', title: 'Agent Engine service', blurb: 'The platform coding-agent engine' },
        ],
    },
    {
        name: 'Shipping',
        items: [
            { id: 'manifest', title: 'app.json reference', blurb: 'Every manifest field' },
            { id: 'permissions', title: 'Permissions', blurb: 'What prompts, and when' },
            { id: 'capabilities', title: 'Capabilities', blurb: 'Every capability, its API + gating + risk' },
            { id: 'packaging', title: 'Package & share', blurb: 'Zip it, icon it, ship it' },
            { id: 'documents', title: 'Generating documents', blurb: 'PDF, Word, Excel, PowerPoint' },
        ],
    },
    {
        name: 'More',
        items: [
            { id: 'design', title: 'Design guidelines', blurb: 'Make it feel like ChatOSS' },
            { id: 'faq', title: 'FAQ', blurb: 'Short answers to common questions' },
        ],
    },
];

// ── Search index ──────────────────────────────────────────────────────────────
// One entry per docs page. `keywords` is a lowercase blob of the page title,
// group name, section headings, and the terms a user would plausibly type when
// looking for that page. Keep these in lockstep with the render* functions below
// and the GROUPS sidebar — if you add a page or rename a heading, update here.
interface SearchEntry {
    id: DocsTopic;
    title: string; // sidebar label (kept here so results read like the nav)
    group: string;
    keywords: string;
}
const SEARCH_ENTRIES: SearchEntry[] = [
    {
        id: 'overview',
        title: 'What is ChatOSS?',
        group: 'Start Here',
        keywords:
            'what is chatoss overview os operating system dock apps install installable .aip ai work desktop built-in pinned utilities connect docs settings apps app',
    },
    {
        id: 'how-apps-work',
        title: 'How apps work',
        group: 'Start Here',
        keywords:
            'how apps work folder zip .aip manifest sandbox bridge window.chatoss aip:// entry index.html app.json install dock icon mental model four steps',
    },
    {
        id: 'quickstart',
        title: 'Quickstart',
        group: 'Start Here',
        keywords:
            'quickstart first app five minutes hello app.json index.html main.js zip compress .aip install iterate haiku chat.runTurn onToken',
    },
    {
        id: 'ai-guide',
        title: 'Build with AI',
        group: 'Start Here',
        keywords:
            'build with ai ai guide agent code paste prompt copy guide product architecture project library crud agent canvas tokens markdown',
    },
    {
        id: 'example-sticky-notes',
        title: 'Sticky Notes',
        group: 'Example App',
        keywords:
            'sticky notes example app reference pattern project library model-selectable crud agent canvas three-column trustworthy install download',
    },
    {
        id: 'api-storage',
        title: 'Storage',
        group: 'window.chatoss API',
        keywords:
            'storage scopedData private data shared global data store get set delete onChanged key dataStoreRequests scopedDataKeys readinglist persist database',
    },
    {
        id: 'api-chat',
        title: 'AI chat',
        group: 'window.chatoss API',
        keywords:
            'ai chat chat.runTurn chat.listModels chat.getDefaultModel model picker stream onToken onThinking messages system user assistant model chatApi options tools onToolCall abort',
    },
    {
        id: 'api-tools',
        title: 'AI tools',
        group: 'window.chatoss API',
        keywords:
            'ai tools function tool definition json schema parameters onToolCall scopedTools.register tools.register global tools toolsStoreRequests add_todo todo handler rounds',
    },
    {
        id: 'api-files',
        title: 'Files',
        group: 'window.chatoss API',
        keywords:
            'files openDialog saveDialog readFile writeFile pickFolder onDrop drag-and-drop fileDrop fileAccess save open read binary arraybuffer blob dialog',
    },
    {
        id: 'api-db',
        title: 'SQLite',
        group: 'window.chatoss API',
        keywords:
            'sqlite db database exec query close open params bind placeholder rows table sql structured storage private per-app app-dbs preview in-development flat shape handle',
    },
    {
        id: 'api-drive',
        title: 'Drive',
        group: 'window.chatoss API',
        keywords:
            'drive driveShared chatoss-managed storage container files app output report export list stat readFile writeFile mkdir move copy remove trash usage quota onChanged exportTo importFrom shared _shared backup sha256 files vs drive file manager',
    },
    {
        id: 'api-terminal',
        title: 'Terminal',
        group: 'window.chatoss API',
        keywords:
            'terminal run command machine access exec approval allow always first word capability shell stdout curl proxy cors approvals pending onPending waiting prompt spawnCodingAgent claude codex isWaitingForInput unsupported windows onDegenerateOutput getDegenerateInfo answerPrompt terminal.sessionCreated late approval wake up session created reattach abandoned spawn recovery approvalId',
    },
    {
        id: 'engine-service',
        title: 'Agent Engine service',
        group: 'window.chatoss API',
        keywords:
            'agent engine service com.chatoss.engine platform coding agent engine runTurn status cancel answer buildSystemPrompt shouldCompact compact app-to-app apps.call apiRequests modes agent plan ask orchestrate verify gate tsc compaction progress channel engine.progress data.onChanged token thinking toolCall toolResult ask modeRequest toolRequest plan queueTask done executor caller default tool executor timeoutMs long running built-in service headless boot picked roots seeded trust level',
    },
    {
        id: 'manifest',
        title: 'app.json reference',
        group: 'Shipping',
        keywords:
            'app.json manifest reference fields id name version description icon entry capabilities webviewAllowlist httpAllowlist shortcuts openExternalAllowlist scopedDataKeys dataStoreRequests toolsStoreRequests scopedTools builtIn',
    },
    {
        id: 'permissions',
        title: 'Permissions',
        group: 'Shipping',
        keywords:
            'permissions prompts approve approval built-in installed apps capability fileAccess terminal notifications clipboard clipboardRead clipboardWrite hostHttp webview globalShortcut openExternal webSearch sensitive manifest',
    },
    {
        id: 'capabilities',
        title: 'Capabilities',
        group: 'Shipping',
        keywords:
            'capabilities matrix registry every capability id window.chatoss namespace api surface gating declare prompt allowlist risk low medium high terminal chatApi fileDrop fileAccess webSearch webview notifications clipboardRead clipboardWrite hostHttp globalShortcut openExternal background documents boards sqlite appInstall preview proposeTask secrets mcp manifest-only declarations webviewAllowlist httpAllowlist openExternalAllowlist shortcuts terminalCommandPrefixes backgroundTasks scopedDataKeys scopedTools dataStoreRequests toolsStoreRequests apiExports apiRequests single source of truth',
    },
    {
        id: 'packaging',
        title: 'Package & share',
        group: 'Shipping',
        keywords:
            'package share zip compress .aip icon png size 20mb update reinstall airdrop export share install size vendored libraries',
    },
    {
        id: 'documents',
        title: 'Generating documents',
        group: 'Shipping',
        keywords:
            'generating documents pdf word excel powerpoint jpg png jspdf sheetjs xlsx docx pptxgenjs vendor library saveDialog writeFile binary arraybuffer ai content documents generate window.print print',
    },
    {
        id: 'design',
        title: 'Design guidelines',
        group: 'More',
        keywords:
            'design guidelines theme light dark accent three-column library agent canvas quality stream onToken icon whitespace conventions native',
    },
    {
        id: 'faq',
        title: 'FAQ',
        group: 'More',
        keywords:
            'faq node npm framework fetch internet cors curl model data scopedData shared updates script src aip:// browser develop zip reinstall',
    },
];

// ── Small building blocks ────────────────────────────────────────────────────

/** A code block with an optional file-name chip and a copy button. */
const Code: React.FC<{ file?: string; children: string }> = ({ file, children }) => {
    const [copied, setCopied] = useState(false);
    const copy = useCallback(() => {
        void navigator.clipboard?.writeText(children).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
        });
    }, [children]);
    return (
        <div className="docs-codeblock">
            <div className="docs-codebar">
                <span className="docs-codefile">{file ?? ''}</span>
                <button type="button" className="docs-copybtn" onClick={copy}>
                    {copied ? 'Copied' : 'Copy'}
                </button>
            </div>
            <pre className="docs-pre docs-pre--in-block">{children}</pre>
        </div>
    );
};

/** An API method: signature + description rows. */
const Method: React.FC<{ sig: string; children: React.ReactNode }> = ({ sig, children }) => (
    <div className="docs-method">
        <code className="docs-sig">{sig}</code>
        <div className="docs-method-body">{children}</div>
    </div>
);

// ── The interactive example explorer ─────────────────────────────────────────

const FILE_GLYPHS: Record<string, string> = {
    json: '{}',
    html: '<>',
    js: 'JS',
    css: '#',
    svg: '◇',
};

const ExampleExplorer: React.FC<{ app: ExampleApp; onOpenExternal?: (appId: string) => void }> = ({
    app,
    onOpenExternal,
}) => {
    const [selectedPath, setSelectedPath] = useState(app.files[0].path);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const external = useExternalApps();
    const installed = external.some((record) => record.id === app.id);
    const selected = app.files.find((file) => file.path === selectedPath) ?? app.files[0];

    const install = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
            // The REAL pipeline, end to end: files → zip → parse/validate → install.
            const parsed = parseAipBytes(buildAipBytes(exampleFileBytes(app)));
            await installExternalApp(parsed);
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setBusy(false);
        }
    }, [app]);

    const download = useCallback(async () => {
        setError(null);
        try {
            const bytes = buildAipBytes(exampleFileBytes(app));
            if (hasDesktopBridge()) {
                const { save } = await import('@tauri-apps/plugin-dialog');
                const path = await save({
                    defaultPath: app.fileName,
                    filters: [{ name: 'ChatOSS app', extensions: ['aip'] }],
                });
                if (!path) return;
                await exportDataB64(path, bytesToBase64(bytes));
            } else {
                const blob = new Blob([bytes.slice().buffer], { type: 'application/zip' });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = app.fileName;
                a.click();
                URL.revokeObjectURL(a.href);
            }
        } catch (err) {
            setError((err as Error).message);
        }
    }, [app]);

    return (
        <div className="docs-example">
            <div className="docs-example-actions">
                {installed ? (
                    <>
                        <button type="button" className="docs-btn primary" onClick={() => onOpenExternal?.(app.id)}>
                            Open {app.name}
                        </button>
                        <span className="docs-example-installed">Installed — it's in your dock</span>
                    </>
                ) : (
                    <button type="button" className="docs-btn primary" disabled={busy} onClick={() => void install()}>
                        {busy ? 'Installing…' : `Install ${app.name}`}
                    </button>
                )}
                <button type="button" className="docs-btn" onClick={() => void download()}>
                    Download {app.fileName}
                </button>
            </div>
            {error && <div className="docs-example-error">{error}</div>}

            <div className="docs-example-grid">
                <div className="docs-example-tree" aria-label="Example app files">
                    <div className="docs-example-root">{app.fileName}</div>
                    {app.files.map((file) => {
                        const ext = file.path.split('.').pop() ?? '';
                        return (
                            <button
                                key={file.path}
                                type="button"
                                className={`docs-example-file ${selectedPath === file.path ? 'active' : ''}`}
                                onClick={() => setSelectedPath(file.path)}
                            >
                                <span className={`docs-example-fileglyph is-${ext}`}>{FILE_GLYPHS[ext] ?? '·'}</span>
                                <span className="docs-example-filename">{file.path}</span>
                                <span className="docs-example-filerole">{file.role}</span>
                            </button>
                        );
                    })}
                </div>

                <div className="docs-example-view">
                    <Code file={selected.path}>{selected.contents}</Code>
                    <div className="docs-example-notes">
                        {selected.explanation.map((paragraph, i) => (
                            <p key={i}>{paragraph}</p>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
};

// ── The docs shell ───────────────────────────────────────────────────────────

interface DocsSectionProps {
    topic: DocsTopic;
    onTopicChange: (topic: DocsTopic) => void;
    /** Open an installed .aip app (the example page's "Open Sticky Notes"). */
    onOpenExternal?: (appId: string) => void;
}

// ── Search ───────────────────────────────────────────────────────────────────
// A lightweight client-side search over the docs pages. It matches the query
// (sub-string, case-insensitive) against each page's title, group, and curated
// keyword blob, ranks title hits first, and jumps to the top match on Enter.
const DocsSearch: React.FC<{ onPick: (topic: DocsTopic) => void }> = ({ onPick }) => {
    const [query, setQuery] = useState('');
    const [focused, setFocused] = useState(false);
    const [activeIndex, setActiveIndex] = useState(0);

    const results = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        const terms = q.split(/\s+/).filter(Boolean);
        const scored: { entry: SearchEntry; score: number }[] = [];
        for (const entry of SEARCH_ENTRIES) {
            const title = entry.title.toLowerCase();
            const keywords = entry.keywords.toLowerCase();
            // Every whitespace-separated term must appear somewhere (title,
            // group, or keywords) for a page to qualify — an AND search, so
            // "storage data" narrows to pages about storage AND data.
            const hay = `${title} ${entry.group.toLowerCase()} ${keywords}`;
            if (!terms.every((term) => hay.includes(term))) continue;
            let score = 0;
            // Title matches rank highest (and prefix matches higher still).
            if (title === q) score += 1000;
            else if (title.startsWith(q)) score += 500;
            else if (title.includes(q)) score += 250;
            // Each matched term adds a little, weighted toward keyword hits so
            // "pdf" floats the documents page up.
            for (const term of terms) {
                if (title.includes(term)) score += 30;
                if (keywords.includes(term)) score += 15;
            }
            scored.push({ entry, score });
        }
        return scored.sort((a, b) => b.score - a.score).map((s) => s.entry);
    }, [query]);

    // Keep the active row in range as the result set shrinks/grows, and reset to
    // the first row whenever the query changes.
    useEffect(() => {
        setActiveIndex(0);
    }, [query]);
    useEffect(() => {
        if (activeIndex >= results.length) setActiveIndex(0);
    }, [results.length, activeIndex]);

    const pick = useCallback(
        (entry?: SearchEntry) => {
            const target = entry ?? results[activeIndex];
            if (!target) return;
            onPick(target.id);
            setQuery('');
            (document.activeElement as HTMLElement | null)?.blur();
        },
        [onPick, results, activeIndex],
    );

    const onKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLInputElement>) => {
            if (e.key === 'ArrowDown' && results.length) {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % results.length);
            } else if (e.key === 'ArrowUp' && results.length) {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + results.length) % results.length);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                pick();
            } else if (e.key === 'Escape') {
                setQuery('');
                (e.target as HTMLInputElement).blur();
            }
        },
        [results.length, pick],
    );

    const showResults = focused && query.trim().length > 0;
    const listRef = useRef<HTMLDivElement | null>(null);
    // Scroll the active row into view inside the floating results (it may sit
    // below the fold once there are several matches).
    useEffect(() => {
        if (!showResults || !listRef.current) return;
        const active = listRef.current.querySelector<HTMLElement>(
            `[data-docs-search-idx="${activeIndex}"]`,
        );
        active?.scrollIntoView({ block: 'nearest' });
    }, [activeIndex, showResults]);

    return (
        <div className={`docs-search ${focused ? 'is-focused' : ''}`}>
            <span className="docs-search-glyph" aria-hidden="true">
                {/* A magnifier drawn inline so it inherits the theme color. */}
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="16.5" y1="16.5" x2="21" y2="21" />
                </svg>
            </span>
            <input
                type="text"
                className="docs-search-input"
                placeholder="Search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => {
                    // Defer blur so a click on a result fires before we hide the list.
                    window.setTimeout(() => setFocused(false), 120);
                }}
                onKeyDown={onKeyDown}
                aria-label="Search the docs"
                autoComplete="off"
                spellCheck={false}
            />
            {showResults && (
                <div className="docs-search-results" ref={listRef}>
                    {results.length === 0 ? (
                        <div className="docs-search-empty">No pages match “{query.trim()}”.</div>
                    ) : (
                        results.map((entry, i) => (
                            <button
                                key={entry.id}
                                type="button"
                                data-docs-search-idx={i}
                                className={`docs-search-row ${i === activeIndex ? 'active' : ''}`}
                                onMouseDown={(e) => {
                                    // mousedown (not click) beats the input's blur.
                                    e.preventDefault();
                                    pick(entry);
                                }}
                                onMouseEnter={() => setActiveIndex(i)}
                            >
                                <span className="docs-search-name">{entry.title}</span>
                                <span className="docs-search-group">{entry.group}</span>
                            </button>
                        ))
                    )}
                </div>
            )}
        </div>
    );
};

// ── Capability matrix ─────────────────────────────────────────────────────────
// The window.chatoss API surface each capability unlocks. The CAPABILITIES
// registry (src/lib/capabilities.ts) holds label/blurb/risk/gating but NOT the
// exact namespace, so this map mirrors the per-capability comments in
// lib/appManifest.ts + the AI build guide (kept in lockstep with the bridge).
// Typed as Record<AppCapability, string> so tsc FORCES an entry when a new
// capability is added to the union — the matrix page can never silently miss one.
const CAPABILITY_API: Record<AppCapability, string> = {
    terminal:
        'window.chatoss.terminal.exec / .spawn / .mount / .listSessions / .attachSession / .reattachSession / .killSession  (window.chatoss.process.* rides the same capability)',
    chatApi: 'window.chatoss.chat.listModels / .getDefaultModel / .runTurn',
    fileDrop: 'window.chatoss.files.onDrop',
    fileAccess:
        'window.chatoss.files.saveDialog / .openDialog / .readFile / .writeFile / .pickFolder / .listDir / .watch / .search',
    webSearch: 'window.chatoss.web.search / .fetch  (also web_search / web_fetch chat tools)',
    webview: 'window.chatoss.webview.open / .mount / .embed / .navigate / .setBounds',
    notifications: 'window.chatoss.notifications.send',
    clipboardRead: 'window.chatoss.clipboard.readText',
    clipboardWrite: 'window.chatoss.clipboard.writeText',
    hostHttp: 'window.chatoss.http.request',
    globalShortcut: 'window.chatoss.shortcuts.register / .unregister',
    openExternal: 'window.chatoss.openExternal.open',
    background: 'window.chatoss.background.onTask / .isHeadlessRun',
    documents: 'window.chatoss.documents.generate / .save / .base64ToBytes',
    // 🔴 FULL parity with the built-in Kanban, INCLUDING createBoard/deleteBoard.
    // The old line stopped at createColumn and claimed boards could not be
    // created or deleted — which is why the Kanban .aip shipped without five
    // agent tools and told the user to go use the built-in instead.
    boards:
        'window.chatoss.boards.list / .get / .createBoard / .deleteBoard / .createCard / .updateCard / .moveCard / .deleteCard / .createColumn / .renameColumn / .deleteColumn / .reorderColumns / .addSubtask / .updateSubtask / .deleteSubtask / .createLabel / .renameLabel / .deleteLabel / .addLabelOption / .updateLabelOption / .deleteLabelOption / .setCardLabel / .clearCardLabel / .addComment / .updateComment / .deleteComment / .addAttachment / .removeAttachment',
    sqlite: 'window.chatoss.db.exec / .query / .close (the flat shape — preferred) / .open (returns a client-side handle)',
    appInstall: 'window.chatoss.appInstall.install',
    preview: 'window.chatoss.preview.launch / .close / .reload',
    proposeTask: 'window.chatoss.proposeTask.propose',
    secrets: 'window.chatoss.secrets.set / .get / .delete / .list',
    mcp: 'window.chatoss.mcp.httpRequest / .stdioStart / .stdioRequest / .stdioNotify / .stdioStop',
    // Drive (docs/drive-design.md §4). exportTo/importFrom cross onto the user's
    // REAL disk, so they additionally need `fileAccess` — the row has to say so,
    // or an author declares only `drive` and gets a rejection they can't explain.
    drive:
        'window.chatoss.drive.list / .stat / .readFile / .writeFile / .mkdir / .move / .copy / .remove / .usage / .onChanged  (plus .exportTo / .importFrom, which also need "fileAccess")',
    driveShared:
        'the SAME window.chatoss.drive.* calls against a "_shared/…" path — the one drive area other apps can see',
};

// Namespaces every app gets with NO capability at all. Absent from
// CAPABILITY_API above (which is keyed by capability), so the matrix page would
// never mention them — and an author who can't find `approvals` or `platform`
// in the capability list concludes they don't exist.
const NO_CAPABILITY_APIS: { api: string; purpose: string }[] = [
    { api: 'window.chatoss.manifest.get', purpose: "Read this app's own installed manifest." },
    {
        api: 'window.chatoss.scopedData.get / .set / .delete / .list / .keys',
        purpose: 'Private per-app key→JSON storage. Use it for ALL app state.',
    },
    {
        api: 'window.chatoss.data.get / .onChanged / .publish',
        purpose:
            'The Global Data Store is public to all apps by design, so reading needs no declaration. publish(key, value) is the EPHEMERAL channel — no SQLite write, no cross-window broadcast — for high-frequency streams; only the durable data.set needs a dataStoreRequests entry.',
    },
    {
        api: 'window.chatoss.scopedTools.register / .list',
        purpose: "Tools private to this app's own chat turns; they never enter the global registry other apps' agents read.",
    },
    {
        api: 'window.chatoss.approvals.pending / .onPending',
        purpose:
            'Read-only view of THIS app\'s own unanswered permission prompts, so a call parked behind the modal can say "waiting for your approval" instead of looking hung.',
    },
    {
        api: 'window.chatoss.platform.info / .apis',
        purpose:
            "The REAL host OS (resolved host-side — never sniff the sandboxed frame's userAgent to decide shell quoting) and the machine-readable API registry.",
    },
    {
        api: 'window.chatoss.apps.listApis',
        purpose: 'Every app-to-app surface the OS currently has. Discovery is free; CALLING still needs an apiRequests entry.',
    },
    { api: 'window.chatoss.background.isHeadlessRun', purpose: 'Gate load-time side effects in a headless background run.' },
    { api: 'window.chatoss.documents.base64ToBytes', purpose: 'Decode base64 to bytes client-side. No capability check at all.' },
];

const DocsSection: React.FC<DocsSectionProps> = ({ topic, onTopicChange, onOpenExternal }) => {
    const link = useCallback(
        (to: DocsTopic, label: string) => (
            <button type="button" className="docs-link" onClick={() => onTopicChange(to)}>
                {label}
            </button>
        ),
        [onTopicChange],
    );

    // Every topic change starts at the top of the article — never mid-scroll.
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const articleRef = useRef<HTMLElement | null>(null);
    useEffect(() => {
        bodyRef.current?.scrollTo({ top: 0 });
    }, [topic]);

    // "Copy page": every page copies as markdown for pasting into an AI.
    // The example page copies its FULL app (all files) from the source of truth;
    // the AI-guide page copies the guide itself; everything else converts the
    // rendered article DOM.
    const [copied, setCopied] = useState<string | null>(null);
    const copyText = useCallback(async (text: string, tag: string) => {
        await navigator.clipboard?.writeText(text);
        setCopied(tag);
        window.setTimeout(() => setCopied((current) => (current === tag ? null : current)), 1800);
    }, []);
    const copyPage = useCallback(() => {
        let markdown: string;
        if (topic === 'ai-guide') {
            markdown = AI_BUILD_GUIDE;
        } else if (topic === 'example-sticky-notes') {
            markdown = exampleMarkdown(EXAMPLES.stickyNotes);
        } else {
            markdown = articleRef.current ? articleToMarkdown(articleRef.current) : '';
        }
        void copyText(markdown, 'page');
    }, [topic, copyText]);

    // ── Start Here ───────────────────────────────────────────────────────────

    const renderOverview = () => (
        <>
            <h1>What is ChatOSS?</h1>
            <p className="docs-lede">
                ChatOSS is a desktop <strong>operating system for AI work</strong>. The dock at the bottom holds
                apps — some built in, some installed by you — and every app can use the same OS services: storage,
                the AI chat engine, files, and the terminal.
            </p>

            <h2>The dock</h2>
            <ul className="docs-list">
                <li>
                    <strong>Left of the divider:</strong> your working apps — Code, Kanban, Chat, Models,
                    Files, Apps — plus every app you install, each with its icon. Drag pills to reorder them.
                    When the window gets narrow, the dock shows icons only — hover for the name.
                </li>
                <li>
                    <strong>Right of the divider:</strong> pinned utilities — Connect, Docs (this app), and
                    Settings. Icon-only, always there.
                </li>
            </ul>
            <p>
                The <strong>Apps</strong> app (the colorful grid tile on the left side of the dock) is the control
                panel: install apps, review their permissions, hide any working app from the dock — or right-click
                an app tile inside it to manage that app — and remove apps you installed. Hidden apps stay
                reachable from the macOS <em>Apps</em> menu.
            </p>

            <h2>Apps you can install</h2>
            <p>
                An installable ChatOSS app is a <strong>.aip file</strong> ("AI Program") — a zip of a folder of
                plain HTML, CSS, and JavaScript. No frameworks, no build step, no app store. Drop a .aip onto the
                Apps app and it appears in your dock with its own icon.
            </p>

            <h2>What apps can do</h2>
            <p>Through one small API (<code>window.chatoss</code>), an installed app can:</p>
            <ul className="docs-list">
                <li>
                    <strong>Store data</strong> — private to the app, or shared with the whole OS.
                </li>
                <li>
                    <strong>Use the AI</strong> — stream chats through the model you've picked in ChatOSS, including
                    tool calls the app defines. No API keys in the app.
                </li>
                <li>
                    <strong>Read and write files</strong> — through native open/save dialogs the user drives.
                </li>
                <li>
                    <strong>Run terminal commands</strong> — with explicit user approval, for the rare app that
                    needs the machine.
                </li>
            </ul>
            <p>
                Installed apps run in a sandbox and every sensitive capability needs your approval — see{' '}
                {link('permissions', 'Permissions')}.
            </p>

            <div className="docs-card docs-card-blue">
                <strong>Want to build one?</strong> Read {link('how-apps-work', 'How apps work')}, then the{' '}
                {link('quickstart', 'Quickstart')} — you'll have an app in your dock in about five minutes.
            </div>
        </>
    );

    const renderHowAppsWork = () => (
        <>
            <h1>How apps work</h1>
            <p className="docs-lede">
                One mental model, four steps. Everything else in these docs hangs off this page.
            </p>

            <div className="docs-flow">
                <div className="docs-flow-step">
                    <div className="docs-flow-num">1</div>
                    <div className="docs-flow-title">A folder</div>
                    <div className="docs-flow-body">
                        Plain HTML, CSS, and JS + an <code>app.json</code> manifest. No build step.
                    </div>
                </div>
                <div className="docs-flow-arrow">→</div>
                <div className="docs-flow-step">
                    <div className="docs-flow-num">2</div>
                    <div className="docs-flow-title">Zipped: .aip</div>
                    <div className="docs-flow-body">
                        Zip the folder, name it <code>anything.aip</code>. That file <em>is</em> the app.
                    </div>
                </div>
                <div className="docs-flow-arrow">→</div>
                <div className="docs-flow-step">
                    <div className="docs-flow-num">3</div>
                    <div className="docs-flow-title">Installed</div>
                    <div className="docs-flow-body">
                        Drop it on the Apps app. It shows up in the dock with its icon.
                    </div>
                </div>
                <div className="docs-flow-arrow">→</div>
                <div className="docs-flow-step">
                    <div className="docs-flow-num">4</div>
                    <div className="docs-flow-title">Running, sandboxed</div>
                    <div className="docs-flow-body">
                        Your app gets its own window and talks to the OS only through{' '}
                        <code>window.chatoss</code>.
                    </div>
                </div>
            </div>

            <h2>The folder</h2>
            <p>The smallest real app is three files; a typical one looks like this:</p>
            <Code file="my-app.aip (a zipped folder)">{`my-app/
├── app.json      ← the manifest: name, id, icon, capabilities   (required)
├── index.html    ← the entry point ChatOSS opens                (required)
├── main.js       ← your JavaScript — any files, any folders
├── style.css     ← your CSS
├── icon.png      ← your dock icon (named by "icon" in app.json)
└── libs/         ← vendored libraries, if you use any
    └── jspdf.umd.js`}</Code>
            <p>
                Your <code>index.html</code> references files exactly like on the web —{' '}
                <code>{'<script src="main.js">'}</code>, <code>{'<link rel="stylesheet" href="style.css">'}</code>,{' '}
                <code>{'<img src="logo.png">'}</code>, even <code>{"fetch('data.json')"}</code>. ChatOSS serves your
                installed files at real URLs (<code>aip://your.app.id/…</code>), so relative paths just work.
            </p>

            <h2>The sandbox</h2>
            <p>
                Installed apps run in an isolated window: they can't touch ChatOSS's interface, other apps, or your
                disk directly. Their <em>only</em> door to the outside is the <code>window.chatoss</code> bridge,
                and each part of that door is gated by the capabilities the app declared in its manifest — plus
                your approval for the sensitive ones.
            </p>
            <div className="docs-card docs-card-amber">
                🔴 <strong>For app authors: the frame is <code>sandbox="allow-scripts"</code> with no{' '}
                <code>allow-modals</code>.</strong> So <code>window.confirm()</code> always returns{' '}
                <code>false</code>, <code>alert()</code>/<code>prompt()</code> are no-ops, and{' '}
                <code>window.print()</code> is blocked — silently, with no exception and no console warning. Build
                confirmations in-frame with the platform <code>.overlay</code>/<code>.modal</code> classes; see{' '}
                {link('design', 'Design guidelines')}.
            </div>

            <h2>The bridge, at a glance</h2>
            <table className="docs-table">
                <thead>
                    <tr>
                        <th>Namespace</th>
                        <th>What it does</th>
                        <th>Docs</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td><code>chatoss.scopedData</code></td>
                        <td>The app's private storage (drafts, settings)</td>
                        <td>{link('api-storage', 'Storage')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.data</code></td>
                        <td>The shared Global Data Store all apps can read</td>
                        <td>{link('api-storage', 'Storage')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.chat</code></td>
                        <td>Stream the ChatOSS AI engine, with tool calls</td>
                        <td>{link('api-chat', 'AI chat')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.scopedTools</code> / <code>chatoss.tools</code></td>
                        <td>Define functions the model can call</td>
                        <td>{link('api-tools', 'AI tools')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.files</code></td>
                        <td>The user's REAL disk, via native open/save dialogs + drag-and-drop</td>
                        <td>{link('api-files', 'Files')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.drive</code></td>
                        <td>ChatOSS-managed storage — the app's own container, browsable in the Drive app</td>
                        <td>{link('api-drive', 'Drive')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.db</code></td>
                        <td>The app's own private SQLite databases</td>
                        <td>{link('api-db', 'SQLite')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.boards</code></td>
                        <td>The user's Kanban boards — full parity with the built-in Kanban section</td>
                        <td>{link('capabilities', 'Capabilities')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.terminal</code> / <code>chatoss.terminal.spawnCodingAgent</code></td>
                        <td>Run commands on the machine (approval-gated)</td>
                        <td>{link('api-terminal', 'Terminal')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.approvals</code></td>
                        <td>See your own pending approval prompts (read-only, no capability)</td>
                        <td>{link('api-terminal', 'Terminal')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.platform</code></td>
                        <td>
                            <code>info()</code> — the REAL host OS; <code>apis()</code> — the machine-readable API
                            registry (no capability)
                        </td>
                        <td>{link('capabilities', 'Capabilities')}</td>
                    </tr>
                    <tr>
                        <td><code>chatoss.manifest</code></td>
                        <td><code>get()</code> — read your own app.json</td>
                        <td>—</td>
                    </tr>
                </tbody>
            </table>
            <p>
                Every bridge call returns a <strong>Promise</strong> — always <code>await</code> them.
            </p>

            <div className="docs-card docs-card-green">
                Next: the {link('quickstart', 'Quickstart')} builds a working app from nothing, or jump straight to{' '}
                {link('example-sticky-notes', 'the Sticky Notes reference app')} to click through finished ones.
            </div>
        </>
    );

    const renderQuickstart = () => (
        <>
            <h1>Quickstart</h1>
            <p className="docs-lede">
                A working AI app — three files, five minutes, nothing to install on your machine.
            </p>

            <h2>1. Make a folder with three files</h2>
            <p>
                Create a folder called <code>hello</code> containing <code>app.json</code>,{' '}
                <code>index.html</code>, and <code>main.js</code>:
            </p>
            <Code file="app.json">{`{
  "id": "com.you.hello",
  "name": "Hello",
  "version": "1.0.0",
  "description": "My first ChatOSS app.",
  "capabilities": ["chatApi"]
}`}</Code>
            <Code file="index.html">{`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body { font: 15px/1.6 system-ui; margin: 28px; }
    #out { margin-top: 16px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <button id="ask">Ask the AI for a haiku</button>
  <div id="out"></div>
  <script src="main.js"></script>
</body>
</html>`}</Code>
            <Code file="main.js">{`const out = document.getElementById('out');

document.getElementById('ask').addEventListener('click', async () => {
  out.textContent = '';
  await window.chatoss.chat.runTurn({
    messages: [{ role: 'user', content: 'Write a haiku about desktops.' }],
    onToken: (token) => { out.textContent += token; }   // streams live
  });
});`}</Code>

            <h2>2. Zip the folder and call it .aip</h2>
            <ol className="docs-steps">
                <li>
                    In Finder, right-click the <code>hello</code> folder → <strong>Compress</strong>.
                </li>
                <li>
                    Rename <code>hello.zip</code> to <code>hello.aip</code>. (A .aip <em>is</em> a zip — the Apps
                    app accepts either extension.)
                </li>
            </ol>

            <h2>3. Install it</h2>
            <ol className="docs-steps">
                <li>Open the <strong>Apps</strong> app in the dock.</li>
                <li>
                    Drag <code>hello.aip</code> anywhere onto the page (or click <em>Install from file…</em>).
                </li>
                <li>
                    <strong>Hello</strong> appears in your dock. Click it, then click the button — the haiku streams
                    in from the model you've selected in ChatOSS.
                </li>
            </ol>

            <h2>4. Iterate</h2>
            <p>
                Edit your files, re-zip, and drop the .aip on the Apps app again — an app with the same{' '}
                <code>id</code> updates in place.
            </p>

            <div className="docs-card docs-card-green">
                That's the whole loop. From here, click through{' '}
                {link('example-sticky-notes', 'the Sticky Notes example')} — it adds the canonical project library,
                AI chat, and canvas — or go straight to the {link('api-storage', 'API reference')}.
            </div>
        </>
    );

    // ── The canonical example app ────────────────────────────────────────────

    const renderExampleStickyNotes = () => (
        <>
            <h1>Sticky Notes — the ChatOSS app pattern</h1>
            <p className="docs-lede">
                This is the one reference app to copy: projects on the left, a model-selectable AI agent with full
                CRUD over the selected project in the middle, and the app's unique working canvas on the right.
            </p>
            <ExampleExplorer app={EXAMPLES.stickyNotes} onOpenExternal={onOpenExternal} />

            <h2>What to copy</h2>
            <div className="docs-columns">
                <div className="docs-column">
                    <div className="docs-column-title">Left — project library</div>
                    <p className="docs-column-body">Create, select, rename, and delete the user's durable workspaces.</p>
                </div>
                <div className="docs-column">
                    <div className="docs-column-title">Middle — project agent</div>
                    <p className="docs-column-body">Let the user choose a model, stream replies, and expose complete CRUD tools.</p>
                </div>
                <div className="docs-column">
                    <div className="docs-column-title">Right — product canvas</div>
                    <p className="docs-column-body">Replace the sticky-note grid with the thing that makes your app unique.</p>
                </div>
            </div>

            <h2>Why the agent is trustworthy</h2>
            <ul className="docs-list">
                <li>The system message includes a fresh snapshot of the selected project.</li>
                <li>Project and note tools cover create, read, update, delete, open, and move actions.</li>
                <li>Every mutation returns a concrete result string; the agent is told not to claim unconfirmed work.</li>
                <li>The same operations remain available directly in the UI — AI is a second interface, not the only one.</li>
            </ul>

            <div className="docs-card docs-card-blue">
                Most new ChatOSS apps should preserve these first two columns and change only the right-hand canvas.
                Small single-purpose utilities are the exception.
            </div>
        </>
    );

    // ── Build with AI ────────────────────────────────────────────────────────

    const renderAiGuide = () => (
        <>
            <h1>Build with AI</h1>
            <p className="docs-lede">
                Copy this guide into ChatOSS Code, then describe the app you want. It teaches the agent the exact
                .aip contract plus the default ChatOSS product architecture: project library, model-selectable CRUD
                agent, and a product-specific canvas.
            </p>

            <div className="docs-example-actions">
                <button
                    type="button"
                    className="docs-btn primary"
                    onClick={() => void copyText(AI_BUILD_GUIDE, 'guide')}
                >
                    {copied === 'guide' ? 'Copied — paste it to your AI' : 'Copy the guide'}
                </button>
                <span className="docs-example-installed">
                    {Math.round(AI_BUILD_GUIDE.length / 4).toLocaleString()} tokens-ish of markdown
                </span>
            </div>

            <h2>How to use it</h2>
            <ol className="docs-steps">
                <li>Copy the guide (button above).</li>
                <li>
                    Paste it into a ChatOSS Code conversation, followed by what you want — for example:{' '}
                    <em>"Build a research app; keep the project library and agent, and make the right canvas a source map."</em>
                </li>
                <li>
                    When the app is done, the agent can publish it straight into your dock. Outside ChatOSS Code,
                    it will give you the normal zip-and-drop instructions instead.
                </li>
            </ol>

            <h2>The guide</h2>
            <Code file="chatoss-aip-guide.md">{AI_BUILD_GUIDE}</Code>
        </>
    );

    // ── API reference ────────────────────────────────────────────────────────

    const renderApiStorage = () => (
        <>
            <h1>Storage</h1>
            <p className="docs-lede">
                Two stores, one rule: <strong>private by default</strong>. Use <code>scopedData</code> for your
                app's own state; use <code>data</code> only for things other apps should see.
            </p>

            <h2>scopedData — your app's private storage</h2>
            <p>
                Invisible to every other app, never prompts the user. Values can be anything JSON-friendly
                (strings, numbers, arrays, objects). Persists in ChatOSS's local database.
            </p>
            <Method sig="await chatoss.scopedData.get(key) → value | undefined">
                Read a value you stored earlier.
            </Method>
            <Method sig="await chatoss.scopedData.set(key, value)">Store a value.</Method>
            <Method sig="await chatoss.scopedData.delete(key)">Remove a key.</Method>
            <Method sig="chatoss.scopedData.list() → string[]">
                List the keys currently stored for this app's scope — no need to track keys manually.
                <code>keys()</code> is an alias for <code>list()</code>.
            </Method>
            <Code file="Example — persist app state">{`// Restore on launch
const state = await window.chatoss.scopedData.get('myapp.state');
if (state) render(state);

// Save after a user edit
editor.addEventListener('input', async () => {
  await window.chatoss.scopedData.set('myapp.state', serialize());
});`}</Code>
            <p>
                Declare the keys you use in your manifest's <code>scopedDataKeys</code> — it documents your app and
                shows in the Apps manager.
            </p>

            <h2>data — the shared Global Data Store</h2>
            <p>
                One OS-wide key-value space. <strong>Any app can read any key.</strong> Writing a key requires (1)
                declaring it in your manifest's <code>dataStoreRequests</code> with a plain-English{' '}
                <code>what</code> and <code>why</code>, and (2) the user approving the first write.
            </p>
            <Method sig="await chatoss.data.get(key) → value | undefined">
                Read a shared value — yours or another app's (for example, a list the Kanban app shares).
            </Method>
            <Method sig="await chatoss.data.set(key, value) → boolean">
                Write a shared value. Returns <code>false</code> if the key isn't declared in your manifest or the
                user denied it.
            </Method>
            <Method sig="chatoss.data.onChanged(key, callback)">
                Call <code>callback(newValue)</code> whenever that key changes — including when another app changes
                it. Lives until your app closes.
            </Method>
            <Code file="Example — share a reading list across apps">{`// app.json
"dataStoreRequests": [
  {
    "key": "readinglist.items",
    "what": "The user's reading list",
    "why": "So other apps (and their AI agents) can see saved articles."
  }
]

// main.js
await window.chatoss.data.set('readinglist.items', [
  { title: 'A Philosophy of Software Design', done: false }
]);

window.chatoss.data.onChanged('readinglist.items', (items) => {
  render(items); // live update if any app changes the list
});`}</Code>

            <div className="docs-card docs-card-amber">
                Ask one question before using <code>data</code>: "should <em>every</em> app on this machine be able
                to read this?" If not, it belongs in <code>scopedData</code>.
            </div>
        </>
    );

    const renderApiChat = () => (
        <>
            <h1>AI chat</h1>
            <p className="docs-lede">
                <code>chat.runTurn()</code> is the ChatOSS engine — the same one behind the built-in apps. Your app
                can use the user's default model or show its own picker from ChatOSS's safe model list. API keys and
                account tokens never cross into the app.
            </p>
            <p>
                Requires <code>"chatApi"</code> in your manifest's <code>capabilities</code>. It doesn't prompt —
                the user sees the capability when they install your app.
            </p>

            <Method sig="await chatoss.chat.listModels() → models">
                Lists the models available to apps. Each row has <code>id</code>, <code>name</code>,{' '}
                <code>source</code> (<code>local</code> / <code>cloud</code> / <code>custom</code>),{' '}
                <code>capabilities</code>, <code>contextLength</code>, <code>available</code>, and an optional{' '}
                <code>unavailableReason</code>. Pass the opaque <code>id</code> back to <code>runTurn</code>.
            </Method>
            <Method sig="await chatoss.chat.getDefaultModel() → modelId">
                Reads the app-wide ChatOSS default. Use it to seed your picker when a project has no saved choice.
            </Method>
            <Method sig="await chatoss.chat.runTurn(options) → result">
                Runs one full turn (including any tool-call rounds) and resolves when the reply is complete.
            </Method>

            <h2>Model picker</h2>
            <Code file="main.js">{`const models = await window.chatoss.chat.listModels();
const defaultModel = await window.chatoss.chat.getDefaultModel();

for (const model of models) {
  const option = document.createElement('option');
  option.value = model.id;
  option.textContent = model.name + ' · ' + model.source;
  option.disabled = !model.available;
  modelSelect.append(option);
}
modelSelect.value = savedProjectModel || defaultModel;

// Persist this per project, then pass it explicitly on every turn:
const result = await window.chatoss.chat.runTurn({
  model: modelSelect.value,
  messages,
  onToken: (token) => { output.textContent += token; }
});`}</Code>
            <div className="docs-card docs-card-blue">
                <code>listModels()</code> exposes display metadata only. It never reveals provider credentials,
                sign-in details, or the unsaved cloud catalog. Keep the user's chosen model in your app's private
                project state.
            </div>

            <h2>Options</h2>
            <table className="docs-table">
                <thead>
                    <tr>
                        <th>Option</th>
                        <th>Meaning</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td><code>messages</code></td>
                        <td>
                            The conversation: <code>{'[{ role, content }]'}</code> with roles{' '}
                            <code>system</code> / <code>user</code> / <code>assistant</code>. Required.
                        </td>
                    </tr>
                    <tr>
                        <td><code>onToken(text)</code></td>
                        <td>Called for each streamed chunk of the reply — build live UIs with this.</td>
                    </tr>
                    <tr>
                        <td><code>onThinking(text)</code></td>
                        <td>Streamed reasoning, when the model exposes it.</td>
                    </tr>
                    <tr>
                        <td><code>tools</code> + <code>onToolCall(call)</code></td>
                        <td>
                            Function-calling — see {link('api-tools', 'AI tools')}.
                        </td>
                    </tr>
                    <tr>
                        <td><code>model</code></td>
                        <td>
                            Optional model id from <code>chat.listModels()</code>. Defaults to the app-wide choice
                            returned by <code>chat.getDefaultModel()</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>think</code></td>
                        <td>Ask the model to reason before answering (if it supports thinking).</td>
                    </tr>
                    <tr>
                        <td><code>signal</code></td>
                        <td>An <code>AbortSignal</code> — abort it to stop the turn.</td>
                    </tr>
                </tbody>
            </table>

            <h2>The result</h2>
            <Code>{`{
  content: "…the full reply…",
  thinking: "…reasoning trace, if any…",
  toolCalls: [],          // every tool call the model made
  usage: { promptTokens, completionTokens },   // when reported
  aborted: false
}`}</Code>

            <h2>Complete example — streaming with cancel</h2>
            <Code file="main.js">{`let controller = null;

askBtn.addEventListener('click', async () => {
  controller = new AbortController();
  out.textContent = '';

  const result = await window.chatoss.chat.runTurn({
    messages: [
      { role: 'system', content: 'You are a concise assistant.' },
      { role: 'user', content: input.value }
    ],
    onToken: (token) => { out.textContent += token; },
    signal: controller.signal
  });

  if (result.aborted) out.textContent += ' [stopped]';
});

stopBtn.addEventListener('click', () => controller?.abort());`}</Code>

            <div className="docs-card docs-card-blue">
                Your app's chats are <strong>isolated</strong>: the model sees only the tools your app passes — never
                the user's MCP servers or the built-in apps' tools.
            </div>

            <h2>Web search in a turn</h2>
            <p>
                Declare <code>"webSearch"</code> in <code>capabilities</code> and the model can call the OS's{' '}
                <code>web_search</code> / <code>web_fetch</code> tools during a turn — ChatOSS answers them for you
                (your <code>onToolCall</code> is <em>not</em> invoked for them). Web access rides the user's backend:
                a signed-in Ollama account, or a paid ChatOSS plan. When neither is available the tools simply aren't
                advertised.
            </p>
            <p>
                You can also search directly, without a model turn, via <code>window.chatoss.web</code>:
            </p>
            <Code>{`// Requires "webSearch" in capabilities.
const results = await window.chatoss.web.search('latest Ollama release', 5);
// → [{ title, url, content }]

const page = await window.chatoss.web.fetch('https://ollama.com');
// → { title, content, links }`}</Code>

            <h2>Web windows (webview)</h2>
            <p>
                Your app runs in a sandboxed iframe, so <code>{'<iframe src="https://…">'}</code> only shows sites
                that permit framing — many send <code>X-Frame-Options</code> and render blank, and nothing in your
                app can change that (you can't strip a response header). To open real sites — a browser, a kiosk, a
                kid-safe launcher — declare the <code>"webview"</code> capability and a <code>webviewAllowlist</code>,
                then open a real top-level window:
            </p>
            <Code>{`// app.json → "capabilities": ["webview"], "webviewAllowlist": ["wikipedia.org", "khanacademy.org"]
const { id } = await window.chatoss.webview.open({ url: 'https://en.wikipedia.org', title: 'Wikipedia' });
await window.chatoss.webview.close(id);`}</Code>
            <p>
                The window's navigation is locked to your allowlist <strong>at the OS level</strong>: a click or
                redirect to any host you didn't list is cancelled before it loads — a real firewall your page can't
                widen or escape. <code>open()</code> rejects if the URL's host isn't allowed. Because it's a window
                (not an iframe), sites that refuse framing load fine. A JS-only allowlist inside an iframe is{' '}
                <em>not</em> a security boundary — this is.
            </p>

            <h2>Embedded web views (in-app tabs)</h2>
            <p>
                The same <code>"webview"</code> capability can render a page <strong>inside your own
                layout</strong> instead of a separate window — the basis for in-app browser tabs, embedded
                dashboards, or preview panes. The easy path is <code>mount</code>, which glues a real web view
                to one of your elements and keeps it there as the window scrolls or resizes:
            </p>
            <Code>{`const box = document.getElementById('viewport');   // an element you sized in your layout
const view = window.chatoss.webview.mount(box, { url: 'https://en.wikipedia.org' });
await view.ready;                                   // { id }
view.onEvent(({ url, loading }) => {/* drive a URL bar / spinner / tab title */});
await view.navigate('https://en.wikipedia.org/wiki/Cat');
// view.close() removes it and stops tracking.`}</Code>
            <p>
                For many tabs sharing one area, use the primitives: <code>embed({'{'} url, rect {'}'})</code>,{' '}
                <code>setBounds({'{'} id, rect {'}'})</code> (call on scroll/resize), <code>navigate</code>,{' '}
                <code>goBack/goForward/reload(id)</code>, <code>on(id, cb)</code>, and <code>close(id)</code>.
            </p>
            <p>
                The embedded view is a <strong>native layer that floats above your DOM</strong> — it can't be
                overlapped by menus/modals and won't clip to rounded corners, so reserve a clear rectangle and
                hide it (<code>setBounds</code> offscreen or <code>close</code>) when you show UI on top. The
                same OS-enforced allowlist applies: an embedded view can never leave your{' '}
                <code>webviewAllowlist</code>.
            </p>

            <h2>Notifications</h2>
            <p>
                Declare the <code>"notifications"</code> capability and post an OS notification banner:
            </p>
            <Code>{`// app.json → "capabilities": ["notifications"]
const shown = await window.chatoss.notifications.send({
  title: 'Build finished',
  body: 'All 42 tests passed.',
});
// shown === true if dispatched, false if the user denied.`}</Code>
            <p>
                The first send prompts the user once (Allow once / Allow always / Deny); an app the user marks{' '}
                <strong>Trusted</strong> in the Apps manager sends without prompting. On macOS the app also needs the
                system notification permission, which ChatOSS requests the first time.
            </p>

            <h2>Clipboard</h2>
            <p>
                Read and write are <strong>separate</strong> capabilities — declare only what you use. A copy
                button needs just <code>"clipboardWrite"</code>; <code>"clipboardRead"</code> is more sensitive
                (it sees whatever the user last copied, possibly a password), so request it only if you
                genuinely need to paste in.
            </p>
            <Code>{`// app.json → "capabilities": ["clipboardRead", "clipboardWrite"]
const wrote = await window.chatoss.clipboard.writeText('Copied from my app!'); // resolves true
const text  = await window.chatoss.clipboard.readText();                       // resolves the clipboard text`}</Code>
            <p>
                Clipboard is a low-friction convenience, so it does <strong>not</strong> prompt (only terminal,
                files, and notifications ask). The user can still turn either capability off any time from the
                app's <strong>Permissions</strong> panel — the <strong>⋯ menu → Settings</strong> on the app's row
                in the Apps manager — so wrap clipboard calls in try/catch.
            </p>

            <h2>Host HTTP (call any API)</h2>
            <p>
                Your sandboxed iframe is subject to CORS, so <code>fetch()</code> to most third-party APIs fails.
                Declare <code>"hostHttp"</code> + an <code>"httpAllowlist"</code> and make requests through the OS
                with <strong>no CORS</strong>, restricted to the domains you list:
            </p>
            <Code>{`// app.json → "capabilities": ["hostHttp"], "httpAllowlist": ["api.github.com"]
const res = await window.chatoss.http.request({
  url: 'https://api.github.com/repos/ollama/ollama',
  method: 'GET',                 // POST/PUT/PATCH/DELETE/HEAD too
  headers: { Accept: 'application/vnd.github+json' },
});
// res = { status, headers, body } — body is text; JSON.parse it yourself.`}</Code>
            <p>
                The allowlist is enforced <strong>in Rust</strong>: a request to a host you didn't list is refused,
                and so is one that resolves to a <strong>private / loopback / link-local / cloud-metadata</strong>{' '}
                address — an SSRF guard means an app can never reach <code>localhost</code> or{' '}
                <code>169.254.169.254</code>, even through a listed domain that resolves there. Redirects aren't
                followed. The allowlist comes from your manifest, so your page JS can't widen it.
            </p>

            <h2>Global shortcuts</h2>
            <p>
                Register a system-wide hotkey that fires even when your app isn't focused — a launcher,
                quick-capture tool, etc. List the accelerators in <code>"shortcuts"</code>, then register one:
            </p>
            <Code>{`// app.json → "capabilities": ["globalShortcut"], "shortcuts": ["CmdOrCtrl+Shift+K"]
const ok = await window.chatoss.shortcuts.register('CmdOrCtrl+Shift+K', () => {
  // fires on every press, even when another app is focused
});
// await window.chatoss.shortcuts.unregister('CmdOrCtrl+Shift+K');`}</Code>
            <p>
                You can only register accelerators you declared. The first registration of each prompts once
                (<code>ok</code> is <code>false</code> if denied), and shortcuts are released when your app closes.
            </p>

            <h2>Open external links</h2>
            <p>
                Hand a URL to the user's default browser or mail client — a "read more" link, an OAuth start
                page, a support email. List the web hosts in <code>"openExternalAllowlist"</code> (
                <code>mailto:</code> always works):
            </p>
            <Code>{`// app.json → "capabilities": ["openExternal"], "openExternalAllowlist": ["example.com"]
await window.chatoss.openExternal.open('https://example.com/docs');
await window.chatoss.openExternal.open('mailto:support@example.com?subject=Help');`}</Code>
            <p>
                Only <code>http</code>/<code>https</code> (to a listed host) and <code>mailto:</code> open —{' '}
                <code>file://</code>, other schemes, and off-list hosts are refused in Rust, so an app can't launch
                a local file/executable or reach an unlisted site.
            </p>

            <h2>Background tasks</h2>
            <p>
                Run work on a schedule <strong>while your app's window is closed</strong> — sync, poll, a daily
                digest. List the tasks in <code>"backgroundTasks"</code> (this set is the ceiling; app code can't
                invent a new schedule), then register <strong>one</strong> handler at load. ChatOSS fires a due
                task by mounting your app <strong>headless</strong> (offscreen, no UI), calling your handler with
                the task id, and disposing it when the handler resolves:
            </p>
            <Code>{`// app.json → "capabilities": ["background", "hostHttp"],
//   "httpAllowlist": ["api.example.com"],
//   "backgroundTasks": [{ "id": "sync", "name": "Sync inbox",
//     "trigger": { "type": "interval", "minutes": 30 } }]
window.chatoss.background.onTask(async (taskId) => {
  if (taskId === 'sync') {
    const res = await window.chatoss.http.request({ url: 'https://api.example.com/inbox' });
    await window.chatoss.scopedData.set('inbox', JSON.parse(res.body));
  }
});`}</Code>
            <p>
                Triggers: <code>interval</code> (minutes, floored to 5), <code>daily</code>, <code>weekly</code>, or{' '}
                <code>manual</code> (Run-now only). Max 8 tasks. Keep each run <strong>short and idempotent</strong> —
                there's a ~30–60s budget, then the run is force-disposed, and only one run per task goes at a time.
            </p>
            <p>
                <strong>Your whole app boots for each headless run</strong> — with no window — so gate load-time
                side effects on <code>await window.chatoss.background.isHeadlessRun()</code>: a headless boot
                should register <code>onTask</code> and nothing else. Headless runs can use{' '}
                <code>scopedData</code>/<code>data</code>, <code>http</code>, <code>chat.runTurn</code>,{' '}
                <code>notifications</code>, and <code>clipboard.writeText</code>; window-dependent APIs (
                <code>webview</code>, <code>files</code>, <code>shortcuts</code>, <code>terminal</code>,{' '}
                <code>clipboard.readText</code>, <code>openExternal</code>) refuse, so store results in{' '}
                <code>scopedData</code> and render them next time the window opens. Tasks fire only while ChatOSS
                is running — a closed window is fine, a full quit is not (a missed schedule fires on next launch).
                It prompts once on first fire and is shown on the install screen; switching it off in Permissions
                stops every task.
            </p>
            <p>
                Users can see every declared task too: <strong>Apps → Background activity</strong> lists each one
                with its schedule, live status, and run history, and lets them fire it immediately with{' '}
                <strong>Run now</strong>. The per-app <strong>Permissions</strong> panel — not this view — is
                where they switch a task's capability off.
            </p>
        </>
    );

    const renderApiTools = () => (
        <>
            <h1>AI tools</h1>
            <p className="docs-lede">
                Give the model functions it can call — the same tool-calling that powers the Kanban and Code
                agents, in your app.
            </p>

            <h2>How it works</h2>
            <ol className="docs-steps">
                <li>
                    Describe your functions as <strong>tool definitions</strong> (name, description, JSON-schema
                    parameters).
                </li>
                <li>
                    Pass them to <code>runTurn</code> via <code>tools</code>, and handle calls in{' '}
                    <code>onToolCall</code> — run the function and <strong>return a string result</strong>.
                </li>
                <li>
                    The engine loops automatically: model calls tool → your code answers → model continues, up to 8
                    rounds.
                </li>
            </ol>

            <h2>Complete example — a todo the AI can edit</h2>
            <Code file="main.js">{`const todos = [];

const TOOLS = [{
  type: 'function',
  function: {
    name: 'add_todo',
    description: 'Add an item to the todo list.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The todo text' } },
      required: ['text']
    }
  }
}];

await window.chatoss.chat.runTurn({
  messages: [
    { role: 'system', content: 'Manage the todo list with your tools.' },
    { role: 'user', content: 'Add milk and eggs to my list.' }
  ],
  tools: TOOLS,
  onToolCall: async (call) => {
    if (call.function.name === 'add_todo') {
      const args = JSON.parse(call.function.arguments);
      todos.push(args.text);
      render();
      return 'Added: ' + args.text;   // what the model reads back
    }
    return 'Error: unknown tool';
  }
});`}</Code>

            <h2>Registering tools once</h2>
            <Method sig="await chatoss.scopedTools.register(def)">
                Registers a tool for your app's lifetime — every later <code>runTurn</code> advertises it
                automatically (you still execute it in <code>onToolCall</code>). Equivalent to passing it in{' '}
                <code>tools</code> each call.
            </Method>

            <h2>Global tools — offering a tool to every ChatOSS agent</h2>
            <p>
                Your app can also publish a tool that <strong>ChatOSS's own agents</strong> (Chat, Kanban, Code,
                and the rest) advertise to their models. Declare it in your manifest's{' '}
                <code>toolsStoreRequests</code> (the user approves it once), then register the definition{' '}
                <em>and a handler</em>:
            </p>
            <Code file="main.js">{`await window.chatoss.tools.register(
  {
    type: 'function',
    function: {
      name: 'add_reading_item',
      description: "Add an article to the user's reading list.",
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url']
      }
    }
  },
  // Your handler answers calls from ANY app's agent — args arrive parsed.
  async (args) => {
    items.push(args.url);
    render();
    return 'Added ' + args.url;
  }
);`}</Code>
            <p>
                The one honest limitation: <strong>your handler runs while your app is open.</strong> If an agent
                calls the tool while your app is closed, the model gets a clear error telling the user to open
                your app — nothing fails silently. For tools only your own app's chats need, scoped tools have no
                such caveat.
            </p>
        </>
    );

    const renderApiFiles = () => (
        <>
            <h1>Files</h1>
            <p className="docs-lede">
                File access built around native dialogs: <strong>the user picks every path</strong>. Apps can't
                quietly scan or write your disk.
            </p>
            <p>
                Requires <code>"fileAccess"</code> in <code>capabilities</code> (drag-and-drop needs{' '}
                <code>"fileDrop"</code>). The first dialog call asks the user to approve file access for your app —
                Allow once, Allow always, or Deny.
            </p>

            <Method sig="await chatoss.files.saveDialog({ defaultPath?, filters? }) → path | null">
                Native save dialog. <code>null</code> = cancelled or denied — always check.
            </Method>
            <Method sig="await chatoss.files.writeFile(path, contents)">
                Write to a path from a dialog. <code>contents</code> can be a string <em>or binary</em> — an{' '}
                <code>ArrayBuffer</code>, typed array, or <code>Blob</code> (what PDF/Excel libraries produce).
            </Method>
            <Method sig="await chatoss.files.openDialog({ filters?, multiple? }) → path | path[] | null">
                Native open dialog.
            </Method>
            <Method sig="await chatoss.files.readFile(path, { binary? }) → string">
                Read a picked file as text (UTF-8). Pass <code>{'{ binary: true }'}</code> to read the raw bytes
                as a base64 string (decode with <code>atob()</code>). For binary <em>input</em>, drag-and-drop
                also hands you real bytes.
            </Method>
            <Method sig="await chatoss.files.pickFolder() → path | null">Native folder picker.</Method>
            <Method sig="await chatoss.files.listDir(path) → { name, isDir, size }[]">
                List one directory level (non-recursive) for a path from <code>pickFolder()</code> (or inside
                one). Paths outside picked folders are rejected.
            </Method>
            <Method sig="await chatoss.files.search(query, { path?, contextLines?, caseSensitive?, maxResults? }) → { matches, truncated }">
                Native grep over the picked folders — no shell, no approval prompt. Each match is{' '}
                <code>{'{ path, lineNumber, line, contextBefore, contextAfter }'}</code>; <code>path</code>{' '}
                narrows the search to one subtree inside a picked folder, <code>contextLines</code> adds
                surrounding lines (0–5), and <code>truncated</code> reports the <code>maxResults</code> cap was
                hit. Skips dot-directories (.git, node_modules, …), symlinks, files over 1MB, and binary files.
            </Method>
            <Method sig="chatoss.files.watch(path, cb) → unsubscribe">
                Watch a path (recursive) inside a picked folder for changes. The callback fires with debounced
                batches (~300ms) of <code>{'{ type, path }'}</code> events where <code>type</code> is{' '}
                <code>create</code> / <code>modify</code> / <code>delete</code>. Returns an unsubscribe function;
                watchers are also torn down on app close. <code>chatoss.files.unwatch(id)</code> stops a watcher
                by id. Paths outside picked folders are rejected.
            </Method>
            <Method sig="chatoss.files.onDrop(files => { … })">
                Files dragged onto your app's window. Each file has <code>name</code>, <code>type</code>,{' '}
                <code>size</code>, and async <code>text()</code> / <code>arrayBuffer()</code>. Needs{' '}
                <code>"fileDrop"</code>.
            </Method>

            <h2>Complete example — open, edit, save</h2>
            <Code file="main.js">{`// Open
openBtn.addEventListener('click', async () => {
  const path = await window.chatoss.files.openDialog({
    filters: [{ name: 'Markdown', extensions: ['md', 'txt'] }]
  });
  if (!path) return;
  editor.value = await window.chatoss.files.readFile(path);
});

// Save
saveBtn.addEventListener('click', async () => {
  const path = await window.chatoss.files.saveDialog({
    defaultPath: 'notes.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  });
  if (!path) return;
  await window.chatoss.files.writeFile(path, editor.value);
});

// Drag a file in
window.chatoss.files.onDrop(async (files) => {
  editor.value = await files[0].text();
});`}</Code>

            <h2>Generating documents</h2>
            <p>
                To create real PDF, Word, Excel, PowerPoint, JPG, or PNG files, declare the{' '}
                <code>"documents"</code> capability and use <code>window.chatoss.documents.generate()</code> — the OS
                builds the bytes for you (no vendored library). See{' '}
                {link('documents', 'Generating documents')}.
            </p>
        </>
    );

    const renderApiDb = () => (
        <>
            <h1>SQLite</h1>
            <p className="docs-lede">
                When key-value storage stops fitting — conversations, terminal history, anything you want to{' '}
                <em>query</em> — declare <code>"sqlite"</code> and get your own private SQLite database files.
            </p>
            <p>
                Declare-only: no prompt, just like <code>scopedData</code>. The files live in ChatOSS's own app-data
                directory (<code>app-dbs/&lt;appId&gt;/&lt;name&gt;.db</code>), one per name you open, and survive
                restarts. The app id comes from your manifest <em>host-side</em>, never from your arguments, so an app
                can only ever reach its own databases.
            </p>

            <h2>The flat shape (prefer this)</h2>
            <p>
                <code>exec</code>, <code>query</code> and <code>close</code> all take the database{' '}
                <strong>name</strong> as their first argument. This is the real bridge surface.
            </p>
            <Method sig="await chatoss.db.open(name) → handle | null">
                Create or open a database. The name is sanitised to <code>[a-zA-Z0-9_-]</code>.
            </Method>
            <Method sig="await chatoss.db.exec(name, sql, params?) → number">
                Run DDL/DML (CREATE / INSERT / UPDATE / DELETE). Resolves the affected-row count.
            </Method>
            <Method sig="await chatoss.db.query(name, sql, params?) → rows">
                Run a SELECT. Resolves an array of plain objects keyed by column name.
            </Method>
            <Method sig="await chatoss.db.close(name)">
                Drop the cached connection. The file itself persists.
            </Method>
            <Code file="Example — a notes table">{`// app.json: "capabilities": ["sqlite"]

await window.chatoss.db.open('myapp');
await window.chatoss.db.exec('myapp',
  'CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT, created INTEGER)');

await window.chatoss.db.exec('myapp',
  'INSERT INTO notes (text, created) VALUES (?, ?)', ['hello', Date.now()]);

const rows = await window.chatoss.db.query('myapp',
  'SELECT * FROM notes WHERE text = ? ORDER BY created DESC', ['hello']);
// → [{ id: 1, text: 'hello', created: 1770000000000 }]

await window.chatoss.db.close('myapp');`}</Code>

            <div className="docs-card docs-card-amber">
                🔴 <strong><code>params</code> really are bound.</strong> Use <code>?</code> placeholders and pass
                values positionally — never string-concatenate SQL into the statement. (In an older build{' '}
                <code>params</code> was silently dropped, so a parameterised INSERT inserted nothing. That is fixed.)
            </div>

            <h2>The handle shape</h2>
            <p>
                <code>open(name)</code> also resolves a handle with the name already bound, built client-side on top
                of the same flat calls — so the two can never drift.
            </p>
            <Code file="Example — the handle">{`const db = await window.chatoss.db.open('myapp');   // → handle, or null
await db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT)');
const rows = await db.query('SELECT * FROM notes WHERE text = ?', ['hello']);
await db.close();`}</Code>

            <div className="docs-card docs-card-blue">
                <strong>A previewed app gets a real database too.</strong> An app with no installed record — running
                under {link('api-storage', 'preview')} or the Create app's live preview — is namespaced to its own
                container rather than refused, so you can build and test the whole schema before publishing. Works
                headless as well, so a background task can read and write it.
            </div>

            <h2>Which store should I use?</h2>
            <p>
                <code>scopedData</code> for app state and settings (a handful of keys). <code>db</code> for rows you
                want to query, sort, or count. {link('api-drive', 'drive')} for actual <em>files</em> the user should
                be able to see and open. {link('api-files', 'files')} for the user's own disk.
            </p>
        </>
    );

    const renderApiDrive = () => (
        <>
            <h1>Drive</h1>
            <p className="docs-lede">
                Your app's own real directory tree, owned by ChatOSS. No picker, no prompt — and the user can browse
                it in the built-in <strong>Files</strong> app under your app's name.
            </p>

            <div className="docs-card docs-card-amber">
                🔴 <strong><code>files</code> vs <code>drive</code> — never confuse them.</strong>{' '}
                {link('api-files', 'files')} is the <em>user's real disk</em>: it needs a native picker and every path
                is confined to a root the user explicitly granted. <code>drive</code> is{' '}
                <em>ChatOSS-managed storage</em>: your app writes into its own container the way it writes to its own
                database. Ask yourself: <em>is this the user's project, or is this my output?</em> Project →{' '}
                <code>files</code>. Output (a generated report, an exported chart, a scraped dataset, a saved
                transcript) → <code>drive</code>. They are separate namespaces with separate capabilities on purpose —
                that is what keeps <code>files</code>' "every path was user-consented" invariant true end to end, and
                gives cloud backup a clean boundary: <strong>drive is backed up; files is the user's own disk and is
                not.</strong>
            </div>

            <p>
                Requires <code>"drive"</code> in <code>capabilities</code>. Declare-only — no prompt, exactly like{' '}
                <code>sqlite</code>, because writing into your own container is no more sensitive than writing to your
                own database. Reads and writes work in a headless background run, so a scheduled task can generate a
                report into it.
            </p>

            <h2>Paths are keys, not OS paths</h2>
            <p>
                A drive path is relative, forward-slash, with no <code>..</code>, no absolute prefix and no empty
                segments — the same string on macOS, Windows and Linux. Write{' '}
                <code>'reports/2026/august.md'</code> everywhere; never join or split an OS path.
            </p>

            <Method sig="await chatoss.drive.list(path?) → entries">
                One directory level. <code>''</code> or omitted = your container root.
            </Method>
            <Method sig="await chatoss.drive.stat(path) → entry | null">
                One entry, or <code>null</code> if it isn't there.
            </Method>
            <Method sig="await chatoss.drive.readFile(path, { binary? }) → string">
                File contents; base64 when <code>binary</code>.
            </Method>
            <Method sig="await chatoss.drive.writeFile(path, contents, { binary?, mime? }) → { path, size, sha256 }">
                Write a file, creating parent directories. <strong>Contents is a plain string</strong> (base64 when{' '}
                <code>binary</code>) — unlike <code>files.writeFile</code>, it does <em>not</em> accept an
                ArrayBuffer, typed array or Blob. The <code>sha256</code> is the change-detection key cloud backup
                will use.
            </Method>
            <Method sig="await chatoss.drive.mkdir(path) → { path }">Create a directory and its parents.</Method>
            <Method sig="await chatoss.drive.move(from, to) → { path }">Move or rename an entry.</Method>
            <Method sig="await chatoss.drive.copy(from, to) → { path }">Copy an entry.</Method>
            <Method sig="await chatoss.drive.remove(path, { permanent? }) → { removed }">
                <strong>Soft-deletes into <code>.trash/</code> by default</strong> — the user can restore it from the
                Drive app. Pass <code>{'{ permanent: true }'}</code> only when they explicitly asked for that.
            </Method>
            <Method sig="await chatoss.drive.usage() → { bytes, files, quotaBytes }">
                Your container's own usage. <code>quotaBytes</code> is always <code>null</code> — Drive has no quota.
            </Method>
            <Method sig="chatoss.drive.onChanged(callback) → unsubscribe">
                Fires when anything in <strong>your own</strong> container changes — never <code>_shared</code>.
            </Method>

            <Code file="Example — write a report and list it">{`// app.json: "capabilities": ["drive"]

await window.chatoss.drive.mkdir('reports/2026');
const { path, size, sha256 } = await window.chatoss.drive.writeFile(
  'reports/2026/august.md',
  '# August\n\nEverything shipped.',
  { mime: 'text/markdown' }
);

const entries = await window.chatoss.drive.list('reports/2026');
// → [{ name, path, kind: 'file' | 'dir', size, mime?, createdAt, updatedAt, backupState }]
//   backupState: 'local' | 'queued' | 'syncing' | 'synced' | 'failed' | 'excluded'

const text = await window.chatoss.drive.readFile('reports/2026/august.md');
const logo = await window.chatoss.drive.readFile('logo.png', { binary: true }); // base64

const stop = window.chatoss.drive.onChanged(() => refreshFileList());`}</Code>

            <h2>No size limits</h2>
            <p>
                Drive is storage on the user&rsquo;s <strong>own disk</strong>, so there is{' '}
                <strong>no per-file cap, no per-container quota and no per-directory cap</strong> — write a multi-gigabyte
                export if that is what the user asked for. The only bounds are path safety (path ≤{' '}
                <strong>1024</strong> characters, depth ≤ <strong>32</strong>, no <code>..</code>) and the disk itself,
                and <code>usage()</code> reports <code>quotaBytes: null</code>.
            </p>

            <h2>Cloud backup belongs to the user</h2>
            <p>
                In <strong>Drive → Backup</strong> the user can point Drive at their <em>own</em> S3-compatible bucket —
                AWS S3, Cloudflare R2, Backblaze B2, Supabase Storage, Google Cloud Storage, DigitalOcean Spaces,
                Wasabi, or a self-hosted MinIO — and everything an app writes to Drive is uploaded there. Bytes go
                straight from their machine to their storage; nothing routes through a ChatOSS server and no ChatOSS
                account is involved.
            </p>
            <p>
                <strong>An app has no backup API and nothing to configure.</strong> Writing to Drive <em>is</em> opting
                the file into whatever backup the user set up — which is a strong reason to prefer <code>drive</code>
                over stuffing blobs into SQLite for anything the user would miss. Each entry&rsquo;s{' '}
                <code>backupState</code> reports where it stands: <code>local</code> → <code>queued</code> →{' '}
                <code>synced</code>, or <code>failed</code> / <code>excluded</code>.
            </p>

            <h2>Crossing to the user's real disk</h2>
            <p>
                <code>exportTo</code> and <code>importFrom</code> touch the user's own filesystem, so they{' '}
                <strong>also require <code>"fileAccess"</code></strong> and are refused in a headless run.
            </p>
            <Method sig="await chatoss.drive.exportTo(path, destAbsolutePath) → { bytes }">
                Copy a drive file OUT to a real path — a save-as. Pair it with{' '}
                <code>files.saveDialog()</code>.
            </Method>
            <Method sig="await chatoss.drive.importFrom(srcAbsolutePath, path) → { path, size }">
                Copy a real file IN. The source must be inside a folder this app already picked — that is{' '}
                <code>files</code>' consent rule, not a second one.
            </Method>
            <Code file="Example — save-as out of drive">{`// app.json: "capabilities": ["drive", "fileAccess"]

const dest = await window.chatoss.files.saveDialog({
  defaultPath: 'august.md',
  filters: [{ name: 'Markdown', extensions: ['md'] }]
});
if (dest) await window.chatoss.drive.exportTo('reports/2026/august.md', dest);`}</Code>

            <h2>The shared space</h2>
            <p>
                The same <code>drive.*</code> calls with a path under <code>_shared/</code> reach the one drive area
                other apps' containers can see. That is a different trust decision, so it needs the separate{' '}
                <code>"driveShared"</code> capability — <strong>the only prompt-gated drive path</strong>. Declare it
                only when cross-app hand-off is genuinely the feature.
            </p>
        </>
    );

    const renderApiTerminal = () => (
        <>
            <h1>Terminal</h1>
            <p className="docs-lede">
                Run commands on the user's machine. This is the most powerful capability in
                ChatOSS — <strong>full machine access</strong> — so it's held behind per-command approval.
            </p>
            <p>
                Requires <code>"terminal"</code> in <code>capabilities</code>. Every call prompts the user with the
                exact command. <em>Allow always</em> is scoped to the command's <strong>first word</strong> — approving{' '}
                <code>git status</code> forever covers future <code>git</code> commands from your app, but a first{' '}
                <code>node</code> or <code>rm</code> still prompts. Returns <code>null</code> when denied.
            </p>
            <p className="docs-note">
                While a call is waiting on its approval prompt, you can observe it:{' '}
                <code>window.chatoss.approvals.pending()</code> lists the calling app's own unanswered
                permission prompts (and <code>window.chatoss.approvals.onPending(cb)</code> fires when one
                appears or resolves) — use it to show <em>"waiting for your approval"</em> while a{' '}
                <code>terminal.spawn</code>/<code>exec</code> call is blocked, instead of timing out silently.
                No capability is required — it is read-only observability.
            </p>

            <p>
                There are <strong>two APIs</strong>. Use <code>exec</code> for one-shot commands where you just want
                the output. Use <code>spawn</code> for long-running interactive CLIs (codex, claude, a dev server)
                that stream output live and stay alive for minutes or hours.
            </p>

            {/* ── exec ─────────────────────────────────────────────────────── */}
            <h2>One-shot: terminal.exec</h2>
            <Method sig="await chatoss.terminal.exec(command, { cwd?, timeoutMs? }) → result | null">
                Run one command to completion. The result:
            </Method>
            <Code>{`{
  output: "…stdout and stderr, combined…",
  exitCode: 0,
  timedOut: false,
  cancelled: false
}`}</Code>
            <Code file="main.js">{`const result = await window.chatoss.terminal.exec('git status', { cwd: null, timeoutMs: 30000 });
if (!result) { /* user denied */ }
else if (result.exitCode === 0) { console.log(result.output); }`}</Code>

            {/* ── spawn ────────────────────────────────────────────────────── */}
            <h2>Live interactive sessions: terminal.spawn</h2>
            <p>
                Spawn a command attached to a PTY (pseudo-terminal). It stays alive until you{' '}
                <code>kill()</code> it or the child exits. Output streams live; stdin flows in via{' '}
                <code>paste()</code> / <code>key()</code> (or raw <code>write()</code>). Multiple sessions
                can run at once; all are killed when the app closes.
            </p>
            <Method sig="const session = await chatoss.terminal.spawn(cmd, { args?, cwd?, cols?, rows? }) → handle | null">
                <code>null</code> when the user denies. Approval is per command-PREFIX, like <code>exec</code>.
                The returned handle:
            </Method>
            <Code>{`{
  id,                       // the session id (string) — pass to mount()
  paste(text),              // send TEXT to an interactive CLI → Promise<boolean>
  key(name),                // send ONE keypress ('enter', 'up', …) → Promise<void>
  write(data),              // raw stdin bytes (no read-boundary handling) → Promise<void>
  modes(),                  // → Promise<{ bracketedPaste: boolean }>
  resize(cols, rows),       // resize the PTY         → Promise<void>
  kill(),                   // kill + clean up         → Promise<void>
  onData(cb),               // cb(chunk, seq) per output chunk → returns unsub
  onExit(cb),               // cb(code: number|null) once on exit  → returns unsub
  getOutput(),              // → Promise<string> — all output so far (up to ~64KB)
  getOutput({ since }),     // → Promise<string> — only output after the seq onData gave you
  getScreen(),              // → Promise<{ lines, cursor, cols, rows }> — the current VISIBLE
                            //    screen, ANSI interpreted (what a user would SEE, not raw escapes)
  getCursor(),              // → Promise<{ x, y }> (0-based)
  isWaitingForInput(),      // → Promise<boolean | 'unsupported'> — the "is the agent's turn
                            //    done" signal, observed from the PTY's foreground process group.
                            //    🔴 THREE states — 'unsupported' means UNKNOWN, never "done".
  onStateChange(cb),        // cb({ busy, foregroundProcess }) on every transition → returns unsub
  onDegenerateOutput(cb),   // cb({ pattern, count, kind }) when the output collapses into a
                            //    repeated-token / gibberish loop → returns unsub
  getDegenerateInfo(),      // → Promise<{ pattern, count, kind } | null> — the last episode
  answerPrompt(i),          // detect a live multiple-choice prompt and pick option i (0-based)
                            //    → Promise<string | null> (null = no prompt was on screen)
}`}</Code>
            <p className="docs-note">
                The handle's methods are proxy stubs — each one crosses the sandbox boundary by id.
                Call them on the handle object returned by <code>spawn</code>; you never need the raw id
                except to pass to <code>mount()</code>.
            </p>
            <Code file="main.js">{`const session = await window.chatoss.terminal.spawn('ollama', {
  args: ['run', 'codex'],
  cwd: '/path/to/project',
  cols: 120,
  rows: 40,
});
if (!session) { console.log('User declined.'); return; }

// Stream output live:
const unsub = session.onData(chunk => {
  console.log('GOT:', chunk);  // each output chunk as it arrives
});

// Send a task to an interactive CLI — paste the text, then press Enter:
await session.paste('fix the bug');
await session.key('enter');

// Read the current terminal state at any time:
const currentOutput = await session.getOutput();
console.log('Terminal now shows:', currentOutput);

// When the child process exits:
session.onExit(code => console.log('Exited with', code));

// Clean up:
unsub();
await session.kill();`}</Code>

            {/* ── input fidelity ──────────────────────────────────────────── */}
            <h2>Driving an interactive CLI: paste() and key()</h2>
            <p className="docs-note">
                <strong>Use <code>paste()</code> for text and <code>key()</code> for keys. Never{' '}
                <code>write(text + '\r')</code>.</strong> This is the single most common way an app that
                supervises a coding agent breaks, and the failure is silent.
            </p>
            <p>
                <code>write()</code> is raw bytes, so text written immediately before a{' '}
                <code>'\r'</code> reaches the child in <strong>one</strong> <code>read()</code>. An
                Ink-based TUI — Claude Code, Codex — treats a large single read as a <em>paste</em>, and a{' '}
                <code>'\r'</code> inside pasted content becomes a literal newline in the input box instead
                of an Enter keypress. The task then sits in the CLI's input box, unsubmitted, indefinitely.
            </p>
            <Method sig="await session.paste(text) → Promise<boolean>">
                Sends <code>text</code> as content rather than keystrokes. ChatOSS wraps it in
                bracketed-paste markers (<code>ESC[200~ … ESC[201~</code>) <strong>only when the child has
                that mode enabled</strong>, and resolves <code>true</code> when it did. Inside brackets,
                newlines stay literal — a multi-line prompt arrives as one message instead of submitting
                itself line by line, so you don't need to flatten your prompts.
            </Method>
            <Method sig="await session.key(name) → Promise<void>">
                Sends one keypress, delivered as its own <code>read()</code> so the CLI handles it as a
                keystroke. Names: <code>enter</code>, <code>up</code>, <code>down</code>,{' '}
                <code>left</code>, <code>right</code>, <code>escape</code>, <code>tab</code>,{' '}
                <code>shift+tab</code>, <code>backspace</code>, <code>delete</code>, <code>home</code>,{' '}
                <code>end</code>, <code>pageup</code>, <code>pagedown</code>, <code>space</code>,{' '}
                <code>ctrl+c</code>, <code>ctrl+d</code>, <code>ctrl+u</code>. Rejects on an unknown name.
            </Method>
            <Method sig="await session.modes() → Promise<{ bracketedPaste: boolean }>">
                What ChatOSS has observed the child turn on — mostly a window into what{' '}
                <code>paste()</code> will do when you're driving an unfamiliar CLI.
            </Method>
            <Code file="main.js">{`// Submit a task to a coding agent — no delays, no retries, no screen scraping:
await session.paste('Fix the login bug in src/auth.ts and run the tests');
await session.key('enter');

// Navigate an interactive menu:
await session.key('down');
await session.key('enter');

// Interrupt a running agent:
await session.key('ctrl+c');`}</Code>
            <p className="docs-note">
                Why the OS decides this and not your app: the bracketed-paste mode set lives in the
                child's <em>output</em> stream, which your app never sees decoded — and guessing wrong types
                a literal <code>[200~</code> into the CLI's input box. Forcing a read boundary isn't
                possible from app code either. Both facts live in the host, so the decision does too.
            </p>

            {/* ── mount ───────────────────────────────────────────────────── */}
            <h2>Real terminal widget: terminal.mount</h2>
            <p>
                Render a live xterm.js terminal bound to a <code>spawn</code> session into a DOM element.
                The OS bundles xterm.js (injected as <code>window.__chatossXtermAssets</code>), so you{' '}
                <strong>need no vendored library</strong> — no CDN script tags, no npm install.
            </p>
            <p>
                <code>mount</code> wires everything automatically: session output → terminal display,
                and terminal keyboard input → session stdin. You don't need to call <code>onData</code> or{' '}
                <code>write</code> manually for the terminal to work — <code>mount</code> handles it.
            </p>
            <Method sig="const view = chatoss.terminal.mount(element, sessionId, opts?) → { dispose() }">
                <code>opts</code> is passed to the xterm.js <code>Terminal</code> constructor
                (e.g. <code>{'{ fontSize: 14 }'}</code>). Returns a handle with <code>dispose()</code>.
            </Method>
            <Code file="main.js">{`const session = await window.chatoss.terminal.spawn('ollama', { args: ['run', 'codex'] });
if (!session) return;

// Render the live terminal into a <div>:
const view = window.chatoss.terminal.mount(
  document.getElementById('term'),
  session.id,
  { fontSize: 14 }
);

// The user can type in the terminal AND your code can drive it:
// (mount already wired output→display and input→stdin, but you can
// also send text programmatically:)
await session.paste('create a hello world component');
await session.key('enter');

// Read what's on the terminal right now:
const screen = await session.getOutput();

// Tear down:
view.dispose();
await session.kill();`}</Code>

            {/* ── AI control pattern ───────────────────────────────────────── */}
            <h2>AI agent control of terminals</h2>
            <p>
                For an orchestrator app (like Term Code), the AI needs to <strong>see terminal output</strong>{' '}
                and <strong>send input</strong> to drive a CLI agent. Here's the complete pattern:
            </p>
            <Code file="main.js">{`// 1. Spawn a CLI agent in a terminal:
const session = await window.chatoss.terminal.spawn('ollama', {
  args: ['run', 'codex'],
  cwd: worktreePath,
  cols: 120, rows: 40,
});
if (!session) return null;

// 2. Mount a live terminal widget so the user can watch:
const view = window.chatoss.terminal.mount(container, session.id);

// 3. Send a task to the CLI agent — paste the text, then press Enter.
//    NEVER write(text + '\\r'): both land in one read() and an Ink TUI
//    reads that as a paste, so the '\\r' becomes a literal newline and
//    the task is never submitted.
await session.paste('Fix the login bug in auth.ts');
await session.key('enter');

// 4. Check what the terminal shows (the AI reads this to decide
//    what to do next — wait, send more input, or mark the task done):
const output = await session.getOutput();
// → "Working on it...\\nFile: auth.ts\\nLine 42: missing await..."

// 5. Navigate interactive menus by key name (no escape sequences to hand-roll):
await session.key('down');   // highlight the 2nd option
await session.key('enter');  // choose it

// 6. Stream output live to react to it in real time:
const unsub = session.onData(chunk => {
  if (chunk.includes('Done!')) {
    // The CLI agent finished — mark the Kanban card done, etc.
    boards.updateCard(boardId, cardId, { done: true });
  }
});

// 7. Kill when the task is complete:
await session.kill();
view.dispose();`}</Code>
            <p className="docs-note">
                <strong>Reading output:</strong> use <code>getOutput()</code> to poll the current terminal
                state at any time, or <code>onData(cb)</code> to react to output chunks in real time. Both
                are available simultaneously — <code>getOutput()</code> returns the full accumulated buffer
                (up to ~64KB), while <code>onData</code> fires per chunk.
            </p>
            <p className="docs-note">
                <strong>Sending input:</strong> <code>write(data)</code> accepts any string, including
                control sequences for arrow keys (<code>{'\\x1b[A'}</code> = up), Enter (<code>{'\\r'}</code>),
                Ctrl+C (<code>{'\\x03'}</code>), and Escape (<code>{'\\x1b'}</code>). This lets the AI
                navigate interactive TUI menus (like ollama's model picker) programmatically.
            </p>

            {/* ── Special keys reference ───────────────────────────────────── */}
            <h2>Special key codes reference</h2>
            <Code>{`Key          Code        String
─────────────────────────────────────
Enter        \\r          "\\r"
Tab          \\t          "\\t"
Backspace    \\x7f        "\\x7f"
Ctrl+C       \\x03        "\\x03"
Ctrl+D       \\x04        "\\x04"
Escape       \\x1b        "\\x1b"
ArrowUp      \\x1b[A      "\\x1b[A"
ArrowDown    \\x1b[B      "\\x1b[B"
ArrowRight   \\x1b[C      "\\x1b[C"
ArrowLeft    \\x1b[D      "\\x1b[D"`}</Code>

            <h2>Complete example — ping a host</h2>
            <Code file="main.js">{`runBtn.addEventListener('click', async () => {
  const result = await window.chatoss.terminal.exec('ping -c 3 example.com');
  if (!result) {
    out.textContent = 'The user declined.';
    return;
  }
  out.textContent = result.output + '\\n(exit ' + result.exitCode + ')';
});`}</Code>

            <h2>Supervising an agent: the observability APIs</h2>
            <p>
                For orchestrator apps that drive a coding CLI, the session handle now exposes the real
                terminal state — no more scraping raw escape sequences or guessing from silence timers:
            </p>
            <Code file="main.js">{`// The current VISIBLE screen (ANSI interpreted by a host-side headless
// xterm) — what a user would SEE right now, not raw escape sequences:
const screen = await session.getScreen();
// → { lines: ['$ codex', '…'], cursor: { x, y }, cols, rows }

// Just the cursor position:
const { x, y } = await session.getCursor();

// Output since a point you already saw (seq comes from onData):
let lastSeq = 0;
session.onData((chunk, seq) => { lastSeq = seq; });
const fresh = await session.getOutput({ since: lastSeq });

// THE "is the agent's turn done" signal — observed from the PTY's foreground
// process group (the shell at the prompt, or a REPL blocked on a tty read),
// not guessed from silence. THREE states, not two:
const waiting = await session.isWaitingForInput();
if (waiting === 'unsupported') {
  // UNKNOWN — the host could not observe the state. NOT "false", and NOT "done".
  // Fall back to your own evidence (a sentinel the agent prints, onData quiet
  // time, getScreen()). Reading this as "done" declares victory on a running agent.
} else if (waiting) {
  // the CLI is at its prompt — safe to send the next task
}

// React to busy/waiting transitions:
session.onStateChange(({ busy, foregroundProcess }) => {
  console.log(busy ? 'working' : 'waiting for input', foregroundProcess);
});

// Runaway output: kill the session instead of letting it burn the user's quota.
session.onDegenerateOutput(({ pattern, count, kind }) => {
  console.log('stuck in a', kind, 'loop:', pattern, 'x', count);
  session.kill();
});

// Answer a multiple-choice prompt without screen-scraping (0-based option index):
const chosen = await session.answerPrompt(0);   // → the option text, or null if none was shown`}</Code>

            <div className="docs-card docs-card-amber">
                🔴 <strong>Platform caveat — terminal state observation is a stub on Windows.</strong> The signal is
                read from the PTY's foreground process group via <code>tcgetpgrp</code>, which only exists on Unix.
                On Windows there is no equivalent, so <code>isWaitingForInput()</code> always resolves{' '}
                <code>'unsupported'</code> and <code>onStateChange</code> reports the unsupported state. Everything
                else about the terminal — spawn, write/paste/key, onData, getOutput, getScreen, kill, persistence —
                works on all three platforms. If your app drives a CLI agent, design turn-completion so it still
                works with <em>no</em> state signal at all.
            </div>

            <h2>Launching a coding-agent CLI</h2>
            <p>
                A bare <code>spawn('claude')</code> starts the CLI in its default manual-permission mode, so it
                stalls on the first edit-approval prompt with nobody to answer it.{' '}
                <code>spawnCodingAgent</code> builds the right flags for you and returns the{' '}
                <em>same session handle shape</em> as <code>spawn</code>.
            </p>
            <Method sig="await chatoss.terminal.spawnCodingAgent(agent, { permissionMode?, model?, cwd?, cols?, rows?, extraArgs? }) → session | null">
                <code>agent</code> is <code>'claude'</code> or <code>'codex'</code>;{' '}
                <code>permissionMode</code> is <code>'acceptEdits'</code> or{' '}
                <code>'bypassPermissions'</code>. Rides the same <code>terminal</code> capability and per-prefix
                approval as <code>spawn</code>.
            </Method>

            <h2>Declared command prefixes + headless runs</h2>
            <p>
                List the command prefixes your app will run in <code>"terminalCommandPrefixes"</code> (e.g.{' '}
                <code>["git", "ls", "grep", "npm"]</code>). They are disclosed and approved at install, then
                run <strong>without per-command prompts</strong>; undeclared prefixes still prompt. In{' '}
                <strong>headless/background runs</strong> (the app's window is closed), only declared prefixes
                may run — undeclared commands are auto-denied with a clear error, because there is no window to
                prompt in. An unanswered permission prompt settles as denied after 5 minutes, so a tool call
                never hangs forever. If your app declares <code>"background"</code>, its spawned sessions also
                survive ChatOSS quitting and re-attach on next launch via <code>listSessions()</code> /{' '}
                <code>reattachSession()</code>.
            </p>

            <h2>Late approvals: a spawn you already gave up on</h2>
            <p className="docs-note">
                An approval prompt stays answerable for <strong>up to 5 minutes</strong>, and your own{' '}
                <code>await</code> on <code>spawn</code>/<code>spawnCodingAgent</code> may time out first.
                Those two timers are independent: <code>null</code> from your timed-out await means{' '}
                <em>you</em> gave up — it does <strong>not</strong> cancel the prompt. If the user approves
                later, the command <strong>does</strong> run, and a live session exists that your first await
                never reported.
            </p>
            <p>
                To recover it, subscribe <strong>before</strong> spawning: the host publishes one event per
                approval-gated spawn that created its session on the shared data key{' '}
                <code>terminal.sessionCreated</code> (ephemeral, this window — the same channel as{' '}
                <code>engine.progress</code>), carrying{' '}
                <code>{'{ approvalId, sessionId, appId, command, cwd, createdAt }'}</code>. Match on{' '}
                <code>approvalId</code> — the id <code>approvals.pending()</code> exposed for the prompt you
                saw — then call <code>reattachSession(sessionId)</code> for a live handle.
            </p>
            <Code file="main.js">{`// BEFORE spawning (the event is ephemeral — late subscribers miss it):
window.chatoss.data.onChanged('terminal.sessionCreated', (ev) => {
  if (!ev || ev.approvalId !== myApprovalId) return;
  // The user approved after our await gave up — re-adopt the session:
  window.chatoss.terminal.reattachSession(ev.sessionId);
});
const session = await window.chatoss.terminal.spawn('claude', { cwd: folder });
if (!session) {
  // Our await gave up — check approvals.pending() for the still-open prompt
  // and keep its id to match the wake-up event; or poll listSessions().
}`}</Code>
            <p>
                Polling needs no subscription: <code>listSessions()</code> / <code>attachSession()</code> /{' '}
                <code>reattachSession()</code> list the late-created session for your app from the moment it
                exists, so a caller can recover even without subscribing. The normal path is unchanged — a
                caller still awaiting resolves with the session id and can ignore the duplicate event. If the
                approval itself times out (5 minutes), nothing is created and nothing is published.
            </p>

            <h2>When to reach for it</h2>
            <ul className="docs-list">
                <li>Running a script with real packages (Node, Python) that browser JS can't replace.</li>
                <li>Invoking developer tools: git, ffmpeg, compilers.</li>
                <li>Spawning interactive CLI agents (codex, claude) in live terminal widgets.</li>
                <li>Anything that genuinely needs the machine, not the sandbox.</li>
            </ul>

            <div className="docs-card docs-card-red">
                Ask for <code>terminal</code> only when your app truly needs it, and write an honest{' '}
                <code>why</code> in your manifest — the user reads it in the approval prompt. Apps that don't need
                the machine shouldn't request the machine.
            </div>
        </>
    );

    const renderEngineService = () => (
        <>
            <h1>Agent Engine service</h1>
            <p className="docs-lede">
                <code>com.chatoss.engine</code> is a <strong>built-in service app</strong> that hosts the ONE
                battle-tested coding-agent engine — the multi-round tool loop with modes, the tsc verify gate,
                compaction, the read cache, and the edit-retry circuit breaker. Code, Create, Term Coder, and any
                coding app plug into it through the app-to-app API instead of each reimplementing ~5-8k lines of
                agent-loop code. It is always available (no install) and answers headless.
            </p>
            <p>
                Declare the request in <code>app.json</code> like any app-to-app call, then call{' '}
                <code>window.chatoss.apps.call('com.chatoss.engine', …)</code>. The raw primitives (
                <code>chat.runTurn</code>, <code>terminal</code>, <code>files</code>) stay available as the escape
                hatch for custom orchestrators.
            </p>

            <Method sig="await chatoss.apps.call('com.chatoss.engine', 'runTurn', args, { timeoutMs }) → { messages, finalMessage, aborted, rounds }">
                Runs one full agent turn. <strong>runTurn is long-running</strong> — always pass a long{' '}
                <code>timeoutMs</code> (the default 30s call timeout would cut it off).
            </Method>

            <h2>Running a turn</h2>
            <Code file="app.json">{`"apiRequests": [
  { "appId": "com.chatoss.engine",
    "methods": ["runTurn", "status", "cancel", "answer", "buildSystemPrompt", "shouldCompact", "compact"],
    "why": "Run the platform coding-agent engine." }
]`}</Code>
            <Code file="main.js">{`const result = await window.chatoss.apps.call('com.chatoss.engine', 'runTurn', {
  conversationId: 'my-conv-1',
  messages: [{ role: 'user', content: 'Add a dark mode toggle.' }],
  tools: myToolDefinitions,          // OpenAI-style function defs
  mode: 'agent',                     // FIVE modes: agent | auto | plan | ask | orchestrate
  model: modelId,                    // optional (OS default)
  projectRoot: '/path/to/project',   // 🔴 pass it — the engine builds its project-context
  projectRoots: ['/path/to/project'],//    block from this (see the note below)
  hostOs: (await window.chatoss.platform.info()).os,   // so it quotes shell commands correctly
  verify: true,                      // tsc --noEmit after file changes
  executor: 'default',               // 'default' = the service executes tools;
                                     // 'caller' = YOUR app executes them (below)
}, { timeoutMs: 30 * 60_000 });
// → { messages, finalMessage, aborted, rounds }`}</Code>

            <h2>Streaming progress</h2>
            <p>
                The app-to-app API is data-in/data-out (no callbacks), so the service publishes live progress
                events to the shared data key <code>engine.progress</code> while a run is in flight. Subscribe with{' '}
                <code>data.onChanged</code> and filter by <code>conversationId</code>:
            </p>
            <p>
                Event kinds: <code>token</code>, <code>thinking</code>, <code>toolCall</code>,{' '}
                <code>toolResult</code>, <code>status</code>, <code>plan</code>, <code>queueTask</code>,{' '}
                <code>assistantMessage</code>, <code>ask</code>, <code>modeRequest</code>,{' '}
                <code>toolRequest</code>, <code>done</code>. The four high-frequency kinds (
                <code>token</code>, <code>thinking</code>, <code>toolCall</code>, <code>toolResult</code>) ride{' '}
                <code>data.publish</code> — ephemeral and this-window-only, with no SQLite row per token — so
                subscribe <em>before</em> you start the run and don't expect to replay them later.
            </p>
            <Code file="main.js">{`window.chatoss.data.onChanged('engine.progress', (ev) => {
  if (!ev || ev.conversationId !== 'my-conv-1') return;
  if (ev.kind === 'token') output.textContent += ev.text;        // streamed tokens
  if (ev.kind === 'thinking') thinkingEl.textContent += ev.text;
  if (ev.kind === 'toolCall') showToolBlock(ev.name, ev.args);
  if (ev.kind === 'toolResult') fillToolResult(ev.name, ev.result);
  if (ev.kind === 'plan') renderPlan(ev.steps);
  if (ev.kind === 'done') setStatus(ev.aborted ? 'Stopped.' : 'Done.');
});`}</Code>

            <h2>Interactive hooks</h2>
            <p>
                When the engine needs the user (<code>ask_question</code>, <code>request_agent_mode</code>) or the
                caller (tool execution in caller mode, <code>spawn_subagent</code> delegation), it publishes an
                event with an <code>id</code>, a <code>callId</code> and a <code>conversationId</code>, then waits;
                your app answers through the <code>answer</code> API:
            </p>
            <div className="docs-card docs-card-amber">
                🔴 <strong>Every event carries <code>conversationId</code> — the interactive ones included.</strong>{' '}
                <code>ask</code> / <code>modeRequest</code> / <code>toolRequest</code> used to arrive without it, so
                an app running two conversations at once could answer the wrong one's question. Filter on{' '}
                <code>conversationId</code> for <em>every</em> kind, not just the streaming ones.
            </div>
            <Code file="main.js">{`// ev.kind === 'ask' → show the question, then:
await window.chatoss.apps.call('com.chatoss.engine', 'answer',
  { callId: ev.callId, id: ev.id, value: 'Yes' });

// ev.kind === 'toolRequest' (executor: 'caller') → run it with YOUR executor:
const result = await myToolExecutor(ev.name, ev.args, ev.turnCtx);
await window.chatoss.apps.call('com.chatoss.engine', 'answer',
  { callId: ev.callId, id: ev.id, value: result });`}</Code>

            <h2>Executor modes</h2>
            <ul className="docs-list">
                <li>
                    <code>executor: 'default'</code> — the SERVICE executes the tools on its own bridge. It is a
                    built-in, so it carries the built-in trust level: terminal runs without per-command prompts, and
                    its file access is seeded with YOUR app's picked roots (the folders your user already consented
                    to).
                </li>
                <li>
                    <code>executor: 'caller'</code> — the engine's hook design preserved: the service publishes each
                    tool call to the progress channel and YOUR app executes it with its own executor (e.g. to
                    supervise its own live terminal pane) and answers via <code>answer</code>.
                </li>
            </ul>

            <h2>status / cancel / helpers</h2>
            <Method sig="await chatoss.apps.call('com.chatoss.engine', 'status', { conversationId }) → { running, callId, startedAt, round } | null">
                Reports the state of an in-flight run.
            </Method>
            <Method sig="await chatoss.apps.call('com.chatoss.engine', 'cancel', { conversationId }) → { cancelled }">
                Aborts the in-flight run — it resolves with <code>aborted: true</code>.
            </Method>
            <Method sig="buildSystemPrompt({ mode, projectRoot, projectRoots, headless, declaredPrefixes }) → string">
                The engine's system prompt for a mode + project context (the same prompt <code>runTurn</code>{' '}
                prepends).
            </Method>
            <div className="docs-card docs-card-blue">
                <strong>Pass <code>projectRoot</code> (and <code>hostOs</code>) to{' '}
                <code>runTurn</code> — the engine builds a project-context block from them,</strong> the same one
                the built-in Code agent gets: the root, the host OS, and the folders it may touch. Without it the
                model is working blind — it writes absolute paths, asks the user which directory to use, and picks
                the wrong shell quoting. A sub-agent the engine spawns inherits the same context, so get it right
                on the parent call.
            </div>
            <Method sig="shouldCompact({ messages, compaction }) → boolean">
                Whether a conversation's live region is long enough to compact (the engine's threshold).
            </Method>
            <Method sig="compact({ messages, compaction, model }) → compaction | null">
                Summarizes the older part of a conversation into a compaction block (best-effort).
            </Method>

            <div className="docs-card docs-card-blue">
                The engine's exported APIs also become global tools (<code>com.chatoss.engine.runTurn</code>,{' '}
                <code>…status</code>, <code>…cancel</code>, …) callable by any AI agent, headless too — the same
                contract as any app's <code>apiExports</code>.
            </div>
        </>
    );

    // ── Shipping ─────────────────────────────────────────────────────────────

    const renderManifest = () => (
        <>
            <h1>app.json reference</h1>
            <p className="docs-lede">
                The manifest is your app's identity and its <strong>permission contract</strong>: everything the app
                can ask for is declared here, and the user sees these declarations when installing and approving.
            </p>

            <h2>A complete manifest</h2>
            <Code file="app.json">{`{
  "id": "com.you.myapp",
  "name": "My App",
  "version": "1.0.0",
  "description": "One honest sentence about what this app does.",
  "icon": "icon.png",
  "entry": "index.html",
  "capabilities": ["chatApi", "fileAccess", "fileDrop", "terminal"],
  "scopedDataKeys": ["myapp.settings", "myapp.draft"],
  "dataStoreRequests": [
    { "key": "myapp.items", "what": "The user's saved items", "why": "So other apps can read them." }
  ],
  "toolsStoreRequests": [],
  "scopedTools": []
}`}</Code>

            <h2>Fields</h2>
            <table className="docs-table">
                <thead>
                    <tr>
                        <th>Field</th>
                        <th>Required</th>
                        <th>Meaning</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td><code>id</code></td>
                        <td>yes</td>
                        <td>
                            Unique, reverse-DNS style, <strong>lowercase</strong> (it becomes your app's URL:{' '}
                            <code>aip://com.you.myapp/…</code>). Installing a .aip with the same id{' '}
                            <strong>updates that app in place</strong>. <code>com.chatoss.*</code> is reserved.
                        </td>
                    </tr>
                    <tr>
                        <td><code>name</code></td>
                        <td>yes</td>
                        <td>Shown in the dock, the Apps manager, and approval prompts.</td>
                    </tr>
                    <tr>
                        <td><code>version</code></td>
                        <td>yes</td>
                        <td>Free-form string, shown in the Apps manager.</td>
                    </tr>
                    <tr>
                        <td><code>description</code></td>
                        <td>yes</td>
                        <td>One line, shown in the Apps manager.</td>
                    </tr>
                    <tr>
                        <td><code>icon</code></td>
                        <td>no</td>
                        <td>
                            An image file in your app folder (PNG, JPEG, WebP, GIF, or SVG) — becomes your dock and
                            Apps-manager icon. Square, 64×64 or larger. Without it, ChatOSS shows the first letter
                            of your app's name.
                        </td>
                    </tr>
                    <tr>
                        <td><code>entry</code></td>
                        <td>no</td>
                        <td>The HTML file to open. Defaults to <code>index.html</code>.</td>
                    </tr>
                    <tr>
                        <td><code>capabilities</code></td>
                        <td>no</td>
                        <td>
                            The OS features your app may use: <code>chatApi</code>, <code>fileAccess</code>,{' '}
                            <code>fileDrop</code>, <code>terminal</code>, <code>webSearch</code>, <code>webview</code>,{' '}
                            <code>notifications</code>, <code>clipboardRead</code>, <code>clipboardWrite</code>,{' '}
                            <code>hostHttp</code>, <code>globalShortcut</code>, <code>openExternal</code>,{' '}
                            <code>background</code>, <code>documents</code>, <code>boards</code>,{' '}
                            <code>sqlite</code>, <code>appInstall</code>, <code>preview</code>,{' '}
                            <code>proposeTask</code>, <code>secrets</code>, <code>mcp</code>, <code>drive</code>,{' '}
                            <code>driveShared</code>. Undeclared = the matching calls are refused. The full list
                            with each one's API, gating and risk is on {link('capabilities', 'Capabilities')}; see
                            also {link('permissions', 'Permissions')}.
                        </td>
                    </tr>
                    <tr>
                        <td><code>webviewAllowlist</code></td>
                        <td>no</td>
                        <td>
                            Required with the <code>webview</code> capability: the domains a webview window may open
                            and navigate to (e.g. <code>["wikipedia.org"]</code>; subdomains match). The OS enforces
                            it as a navigation firewall. Ignored without <code>webview</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>httpAllowlist</code></td>
                        <td>no</td>
                        <td>
                            Required with the <code>hostHttp</code> capability: the domains an app may send HTTP
                            requests to (subdomains match). Enforced in Rust with an SSRF guard (never
                            localhost/private/metadata, even if a listed domain resolves there; redirects not
                            followed). Ignored without <code>hostHttp</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>shortcuts</code></td>
                        <td>no</td>
                        <td>
                            Required with the <code>globalShortcut</code> capability: the accelerators an app may
                            register as system-wide hotkeys (e.g. <code>["CmdOrCtrl+Shift+K"]</code>). First
                            registration of each prompts. Ignored without <code>globalShortcut</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>openExternalAllowlist</code></td>
                        <td>no</td>
                        <td>
                            With the <code>openExternal</code> capability: http/https hosts (subdomains match) the
                            app may open in the default browser. Rust enforces http/https/mailto schemes only (never{' '}
                            <code>file://</code>). Optional — <code>mailto:</code> always works. Ignored without{' '}
                            <code>openExternal</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>scopedDataKeys</code></td>
                        <td>no</td>
                        <td>The private storage keys your app uses (documentation; never prompts).</td>
                    </tr>
                    <tr>
                        <td><code>dataStoreRequests</code></td>
                        <td>no</td>
                        <td>
                            Shared keys your app wants to <em>write</em>: <code>{'{ key, what, why }'}</code> each.
                            The <code>what</code>/<code>why</code> appear verbatim in the approval prompt.
                        </td>
                    </tr>
                    <tr>
                        <td><code>toolsStoreRequests</code></td>
                        <td>no</td>
                        <td>
                            Global tools your app wants to publish: <code>{'{ toolName, description, why }'}</code>{' '}
                            each. Rare — see {link('api-tools', 'AI tools')}.
                        </td>
                    </tr>
                    <tr>
                        <td><code>scopedTools</code></td>
                        <td>no</td>
                        <td>
                            Names of your app-private tools (documentation only —{' '}
                            <code>window.chatoss.scopedTools.register</code> needs no approval, because these tools
                            never leave your own chat turns).
                        </td>
                    </tr>
                    <tr>
                        <td><code>apiExports</code></td>
                        <td>no</td>
                        <td>
                            <code>{'{ name, description, params?, why }'}</code>[] — functions this app{' '}
                            <strong>exports</strong> for other apps to call (registered with{' '}
                            <code>apps.registerApi</code>). Approved at install; zero runtime prompts. They also
                            become global tools <code>&lt;appId&gt;.&lt;name&gt;</code> any AI agent can call,
                            headless too.
                        </td>
                    </tr>
                    <tr>
                        <td><code>apiRequests</code></td>
                        <td>no</td>
                        <td>
                            <code>{'{ appId, methods?, minVersion?, why }'}</code>[] — other apps' APIs this app
                            wants to <strong>call</strong>. Approved at install; zero runtime prompts.{' '}
                            <code>appId: "*"</code> is the wildcard (any installed app or built-in service) — the
                            broadest grant in the system, and an exact <code>appId</code> entry wins over it.{' '}
                            <code>minVersion</code> is enforced at call time against the target's{' '}
                            <code>version</code>, and is rejected on a <code>"*"</code> entry.
                        </td>
                    </tr>
                    <tr>
                        <td><code>window</code></td>
                        <td>no</td>
                        <td>
                            <code>{'{ floating, width?, height?, minWidth?, minHeight?, alwaysOnTop?, decorations?, resizable?, skipTaskbar?, title? }'}</code>{' '}
                            — opt in to opening as the app's <strong>own floating, dock-free OS window</strong>{' '}
                            instead of inside the main window's app area, the way a Terminal window behaves on a
                            Mac. <code>floating</code> is required; sizes are logical px 200–8000 (default
                            720×480) and <code>decorations</code> defaults to <code>true</code>. 🔴 Not a
                            capability — the app gets the same sandboxed iframe, the same bridge and the same
                            declared capabilities, so there is no prompt. No block = inline, unchanged. Cannot be
                            combined with <code>supersedes</code>.
                        </td>
                    </tr>
                    <tr>
                        <td><code>supersedes</code></td>
                        <td>no</td>
                        <td>
                            <code>string[]</code> — built-in dock apps this app <strong>replaces</strong> (legal
                            ids: <code>chat</code>, <code>kanban</code>, <code>code</code>, <code>models</code>,{' '}
                            <code>connect</code>, <code>docs</code>). Reversible by construction — uninstalling or
                            hiding the app restores the built-in immediately. Disclosed at install as the
                            highest-risk line.
                        </td>
                    </tr>
                </tbody>
            </table>
            <p>
                (<code>builtIn</code> exists in the format but is ignored for installed apps — only the apps that
                ship inside ChatOSS are built-in.)
            </p>
        </>
    );

    const renderCapabilities = () => {
        // Rendered from the live registry — the single source of truth — so the
        // matrix can never drift from what the OS enforces. Object.values keeps
        // the registry's author-intended grouping (terminal/process → chat →
        // files → web → …) instead of an arbitrary alphabetical sort.
        const caps = Object.values(CAPABILITIES);
        return (
            <>
                <h1>Capabilities</h1>
                <p className="docs-lede">
                    Every OS feature a .aip app can declare in its <code>app.json</code>{' '}
                    <code>"capabilities"</code> array: the capability id, the{' '}
                    <code>window.chatoss</code> namespace it unlocks, how consent is gated, and the
                    risk level. This matrix is rendered from the live{' '}
                    <code>src/lib/capabilities.ts</code> registry — the single source of truth — so
                    it never drifts from what the OS actually enforces. Declare only what you use;
                    undeclared capabilities are refused outright by the bridge.
                </p>

                <h2>The three gating styles</h2>
                <p>
                    Every capability enforces consent one of three ways (the Phase-0 trust model):
                </p>
                <dl className="docs-list">
                    <dt>
                        <code>declare</code>
                    </dt>
                    <dd>
                        The manifest declaration IS the consent — shown at install, never prompts at
                        runtime. For conveniences and app-private surfaces (chat, clipboard,
                        storage, documents, boards). Toggleable any time in the app's Permissions.
                    </dd>
                    <dt>
                        <code>prompt</code>
                    </dt>
                    <dd>
                        The user is asked at first use (Allow once / Allow always / Deny), scoped to
                        the action. A <em>trusted</em> app auto-grants these — but never{' '}
                        <code>terminal</code> per command, and never the <code>app-install</code> /
                        <code>app-update</code> escalations. For genuine machine/data-access risk.
                    </dd>
                    <dt>
                        <code>allowlist</code>
                    </dt>
                    <dd>
                        The security boundary is a list IN THE MANIFEST, enforced in Rust, unwidenable
                        by app JS. No per-call prompt — the list is the boundary. Trust can never
                        widen it. The list is shown at install and toggleable in Permissions.
                    </dd>
                </dl>

                <h2>Every capability</h2>
                <p>
                    {caps.length} capabilities. The <strong>Unlocks</strong> column is the exact{' '}
                    <code>window.chatoss</code> surface the capability gates; the{' '}
                    <strong>What it does</strong> column is the registry's <code>blurb</code> — the
                    plain-language line shown on the install screen and in the per-app Permissions
                    panel.
                </p>
                <table className="docs-table">
                    <thead>
                        <tr>
                            <th>Capability</th>
                            <th>Unlocks (window.chatoss)</th>
                            <th>Gating</th>
                            <th>Risk</th>
                            <th>What it does</th>
                        </tr>
                    </thead>
                    <tbody>
                        {caps.map((cap) => (
                            <tr key={cap.id}>
                                <td>
                                    <code>{cap.id}</code>
                                    <div className="docs-cap-label">{cap.label}</div>
                                </td>
                                <td>
                                    <code>{CAPABILITY_API[cap.id]}</code>
                                </td>
                                <td>
                                    <code>{cap.gating}</code>
                                    {cap.allowlistField && (
                                        <>
                                            {' '}
                                            <span className="docs-cap-note">
                                                (<code>{cap.allowlistField}</code>)
                                            </span>
                                        </>
                                    )}
                                </td>
                                <td>{cap.risk}</td>
                                <td>{cap.blurb}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>

                <h2>Manifest-only declarations</h2>
                <p>
                    These are <code>app.json</code> fields that are NOT capabilities themselves but
                    either constrain an allowlist-style capability, declare the set of objects a
                    capability may use, or declare shared-store / app-to-app access approved once
                    at install (with zero runtime prompts). They pair with a capability (or none):
                </p>
                <table className="docs-table">
                    <thead>
                        <tr>
                            <th>Field</th>
                            <th>Type</th>
                            <th>Pairs with / purpose</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>
                                <code>webviewAllowlist</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Required with <code>webview</code>: bare domains a webview window
                                may open + navigate to (subdomains match). The OS enforces it in Rust
                                as a navigation firewall — off-list links/redirects are cancelled.
                                Ignored without <code>webview</code>.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>httpAllowlist</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Required with <code>hostHttp</code>: bare domains an app may send
                                HTTP requests to, no CORS (subdomains match). Enforced in Rust with
                                an SSRF guard (never loopback/private/metadata; redirects not
                                followed). Ignored without <code>hostHttp</code>.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>openExternalAllowlist</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Optional with <code>openExternal</code>: http/https hosts (subdomains
                                match) the app may open in the default browser. Rust allows
                                http/https/mailto only (never <code>file://</code>). Optional — a
                                mailto-only app needs no hosts.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>shortcuts</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Required with <code>globalShortcut</code>: the accelerators (e.g.{' '}
                                <code>"CmdOrCtrl+Shift+K"</code>) the app may register as
                                system-wide hotkeys; the first registration of each prompts. Ignored
                                without <code>globalShortcut</code>.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>terminalCommandPrefixes</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Optional with <code>terminal</code>: command first-words (e.g.{' '}
                                <code>["git", "ls"]</code>) disclosed + approved at install so they
                                run with no per-command prompt. Undeclared prefixes still prompt; in{' '}
                                <em>headless/background</em> runs only declared prefixes may run.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>backgroundTasks</code>
                            </td>
                            <td>
                                <code>{'{ id, name?, description?, trigger }'}</code>[]
                            </td>
                            <td>
                                Required (non-empty) with <code>background</code>: the declared set
                                of scheduled tasks — the host scheduler only ever fires ids from
                                here. <code>trigger</code> is <code>manual</code> /{' '}
                                <code>interval</code> / <code>daily</code> / <code>weekly</code>{' '}
                                (interval floored at 5 min). Capped at 8 per app.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>scopedDataKeys</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                The app's <strong>private</strong> storage keys (read/written via{' '}
                                <code>window.chatoss.scopedData.*</code>). Never shared, never
                                prompt — documentation only. See{' '}
                                {link('api-storage', 'Storage')}.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>scopedTools</code>
                            </td>
                            <td>string[]</td>
                            <td>
                                Names of the app's <strong>private</strong> AI tools (registered via{' '}
                                <code>scopedTools.register</code>). Never published to the global
                                Tools Store. Documentation only.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>dataStoreRequests</code>
                            </td>
                            <td>
                                <code>{'{ key, what, why }'}</code>[]
                            </td>
                            <td>
                                Shared <strong>Global Data Store</strong> keys the app wants to{' '}
                                <em>write</em> (via <code>window.chatoss.data.set</code>). Approved
                                once at install/update; <code>data.set</code> still prompts per key
                                on first write, quoting your <code>what</code>/<code>why</code>.
                                Reading (<code>data.get</code>) needs no declaration.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>toolsStoreRequests</code>
                            </td>
                            <td>
                                <code>{'{ toolName, description, why }'}</code>[]
                            </td>
                            <td>
                                Global AI tools the app wants to publish (via{' '}
                                <code>tools.register</code>) — available to every chat's agent.
                                Approved at install/update; <code>tools.register</code> prompts on
                                first registration. Rare. See {link('api-tools', 'AI tools')}.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>apiExports</code>
                            </td>
                            <td>
                                <code>{'{ name, description, params?, why }'}</code>[]
                            </td>
                            <td>
                                Functions the app <strong>exports</strong> for other apps to call
                                (via <code>window.chatoss.apps.registerApi</code>). Approved at
                                install/update — zero runtime prompts. Exported APIs also become
                                global tools <code>&lt;appId&gt;.&lt;name&gt;</code> callable by any
                                agent, headless too.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>apiRequests</code>
                            </td>
                            <td>
                                <code>{'{ appId, methods?, minVersion?, why }'}</code>[]
                            </td>
                            <td>
                                Other apps' APIs this app wants to <strong>call</strong> (via{' '}
                                <code>window.chatoss.apps.call</code>). Approved at install/update —
                                zero runtime prompts; the target app answers even when closed
                                (booted headless). <code>appId: "*"</code> is the wildcard — "may
                                call ANY installed app or built-in service", the broadest grant in
                                the system, disclosed unmistakably at install and meant only for
                                developer tools that cannot name their targets; an exact{' '}
                                <code>appId</code> entry wins over it. <code>minVersion</code>{' '}
                                (dotted-numeric) is <strong>enforced at call time</strong> against
                                the target's manifest <code>version</code>, and is rejected outright
                                on a <code>"*"</code> entry.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>window</code>
                            </td>
                            <td>
                                <code>{'{ floating, width?, … }'}</code>
                            </td>
                            <td>
                                Opt in to opening as the app's <strong>own floating, dock-free OS
                                window</strong> — for an app that wants to be small and always to hand
                                (a terminal, a calculator, a clock). Its window renders <strong>no app
                                dock</strong> and the app fills it, like a Terminal window on a Mac.{' '}
                                <code>floating</code> is required and must be a boolean; the rest are
                                optional: <code>width</code>/<code>height</code> (logical px, 200–8000,
                                default 720×480), <code>minWidth</code>/<code>minHeight</code> (never
                                larger than the size), <code>alwaysOnTop</code> (default false),{' '}
                                <code>decorations</code> (default <strong>true</strong> — an
                                undecorated window has no system close button, so the × ChatOSS draws
                                in the app's titlebar is then the only way out),{' '}
                                <code>resizable</code> (default true), <code>skipTaskbar</code>{' '}
                                (default false) and <code>title</code> (defaults to the app{' '}
                                <code>name</code>). 🔴 This is <strong>not a capability and grants the
                                app nothing</strong>: it is the same <code>allow-scripts</code> iframe,
                                the same bridge and the same declared capabilities — only the geometry
                                changes — so it prompts nothing and adds no install-disclosure line.
                                Omit it (or say <code>{'{ "floating": false }'}</code>) and the app
                                opens inline exactly as before; the user can still open a floating app
                                inline from its dock pill's right-click menu ("Open in Main Window").
                                Cannot be combined with <code>supersedes</code> (a superseding app
                                renders in the main window's section slot). Per-OS:{' '}
                                <code>alwaysOnTop</code> works on macOS and Windows and may be ignored
                                by a Wayland compositor; <code>skipTaskbar</code> is a{' '}
                                <strong>no-op on macOS</strong> and hides the window from the Windows
                                taskbar / Linux window list; <code>decorations: false</code> also costs
                                edge-drag resizing on Windows and Linux.
                            </td>
                        </tr>
                        <tr>
                            <td>
                                <code>supersedes</code>
                            </td>
                            <td>
                                <code>string[]</code>
                            </td>
                            <td>
                                Built-in dock apps this app <strong>replaces</strong> (e.g.{' '}
                                <code>["code"]</code>): while it is installed and dock-visible, that
                                built-in's pill and section slot route here instead. Legal ids:{' '}
                                <code>chat</code>, <code>kanban</code>, <code>code</code>,{' '}
                                <code>models</code>, <code>connect</code>, <code>docs</code> —{' '}
                                <code>apps</code> is deliberately not supersedable, since it is the
                                only surface that can uninstall the superseding app. 🔴 Reversible by
                                construction: uninstalling or hiding the app restores the built-in
                                immediately. Disclosed at install as the highest-risk line.
                            </td>
                        </tr>
                    </tbody>
                </table>

                <h2>APIs that need no capability</h2>
                <p>
                    Available to every app with nothing declared and nothing prompted — private
                    storage, read-only metadata, and app-private surfaces:
                </p>
                <table className="docs-table">
                    <thead>
                        <tr>
                            <th>API</th>
                            <th>What it's for</th>
                        </tr>
                    </thead>
                    <tbody>
                        {NO_CAPABILITY_APIS.map((entry) => (
                            <tr key={entry.api}>
                                <td>
                                    <code>{entry.api}</code>
                                </td>
                                <td>{entry.purpose}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>

                <div className="docs-card docs-card-amber">
                    🔴 <strong><code>files</code> vs <code>drive</code> — never confuse them.</strong>{' '}
                    <code>files</code> (capability <code>fileAccess</code>) is the <em>user's real
                    disk</em>: a native picker, every path confined to a root the user granted.{' '}
                    <code>drive</code> (capability <code>drive</code>) is <em>ChatOSS-managed
                    storage</em>: no picker, no prompt, one container per app, browsable in the
                    built-in Drive app, and the thing cloud backup will cover. Ask "is this the
                    user's project, or is this my output?" — project → {link('api-files', 'files')},
                    output → {link('api-drive', 'drive')}.
                </div>

                <div className="docs-card docs-card-blue">
                    Storage that needs <em>no</em> capability: <code>window.chatoss.scopedData.*</code>{' '}
                    (private, per-app, persists across launches) and <code>window.chatoss.data.get</code>{' '}
                    (the Global Data Store is public to all apps by design). Only{' '}
                    <code>window.chatoss.data.set</code> needs a <code>dataStoreRequests</code> entry.
                    See {link('api-storage', 'Storage')} and {link('permissions', 'Permissions')}.
                </div>
            </>
        );
    };

    const renderPermissions = () => (
        <>
            <h1>Permissions</h1>
            <p className="docs-lede">
                Two kinds of app, one rule. <strong>Built-in apps</strong> ship inside ChatOSS and are pre-trusted.{' '}
                <strong>Installed apps</strong> (.aip files) are not: everything sensitive is declared in the
                manifest and approved by the user.
            </p>

            <h2>What prompts, and when</h2>
            <table className="docs-table">
                <thead>
                    <tr>
                        <th>The app does…</th>
                        <th>Needs in manifest</th>
                        <th>User sees</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td>Uses its private storage (<code>scopedData</code>)</td>
                        <td>—</td>
                        <td>No prompt, ever — it's private to the app.</td>
                    </tr>
                    <tr>
                        <td>Reads shared data (<code>data.get</code>)</td>
                        <td>—</td>
                        <td>No prompt — the Global Data Store is public to all apps by design.</td>
                    </tr>
                    <tr>
                        <td>Writes shared data (<code>data.set</code>)</td>
                        <td><code>dataStoreRequests</code></td>
                        <td>A prompt quoting your <code>what</code> and <code>why</code>, on first write per key.</td>
                    </tr>
                    <tr>
                        <td>Calls the AI (<code>chat.runTurn</code>)</td>
                        <td><code>"chatApi"</code></td>
                        <td>No prompt — the capability is visible at install; chats run on the user's model.</td>
                    </tr>
                    <tr>
                        <td>Searches / fetches the web (<code>web.search</code>, web tools in chat)</td>
                        <td><code>"webSearch"</code></td>
                        <td>
                            No prompt — the capability is visible at install. Runs on the user's web backend
                            (signed-in Ollama account or paid plan); calls fail with a clear error when none is
                            available.
                        </td>
                    </tr>
                    <tr>
                        <td>Opens file dialogs / reads / writes</td>
                        <td><code>"fileAccess"</code></td>
                        <td>One approval on first use (Allow once / Allow always / Deny) + they pick every path.</td>
                    </tr>
                    <tr>
                        <td>Accepts dropped files</td>
                        <td><code>"fileDrop"</code></td>
                        <td>No prompt — dropping a file <em>is</em> the user's action.</td>
                    </tr>
                    <tr>
                        <td>Opens a web window (<code>webview.open</code>)</td>
                        <td><code>"webview"</code></td>
                        <td>
                            No per-call prompt — the manifest's <code>webviewAllowlist</code> IS the boundary (shown
                            at install, enforced by the OS). Windows can only open and navigate to those domains; an
                            off-list link or redirect is cancelled.
                        </td>
                    </tr>
                    <tr>
                        <td>Runs a terminal command</td>
                        <td><code>"terminal"</code></td>
                        <td>
                            A prompt showing <strong>the exact command</strong>. Allow always covers that{' '}
                            <em>program</em> only (the command's first word) — a new program prompts again. The
                            prompt warns this is full machine access. Declared{' '}
                            <code>terminalCommandPrefixes</code> are approved at install and skip the prompts; in
                            headless/background runs only declared prefixes may run. An unanswered prompt settles
                            as denied after 5 minutes.
                        </td>
                    </tr>
                    <tr>
                        <td>Shows a notification (<code>notifications.send</code>)</td>
                        <td><code>"notifications"</code></td>
                        <td>One approval on first send (Allow once / Allow always / Deny). Denied sends return <code>false</code>.</td>
                    </tr>
                    <tr>
                        <td>Copies to the clipboard (<code>clipboard.writeText</code>)</td>
                        <td><code>"clipboardWrite"</code></td>
                        <td>No prompt — a low-friction convenience. Can be switched off in the app's Permissions.</td>
                    </tr>
                    <tr>
                        <td>Reads the clipboard (<code>clipboard.readText</code>)</td>
                        <td><code>"clipboardRead"</code></td>
                        <td>
                            No prompt, but a <em>separate</em> capability from write (reading can see whatever was
                            last copied). Switch it off any time in the app's Permissions.
                        </td>
                    </tr>
                    <tr>
                        <td>Calls an HTTP API (<code>http.request</code>)</td>
                        <td><code>"hostHttp"</code> + <code>httpAllowlist</code></td>
                        <td>
                            No prompt for listed hosts — the allowlist IS the boundary (enforced in Rust + an SSRF
                            guard). An UNDECLARED host prompts per request (scoped to the host; "Allow always"
                            persists). Internal-address requests are always refused. Shown + toggleable in the
                            app's Permissions.
                        </td>
                    </tr>
                    <tr>
                        <td>Installs an app (<code>appInstall.install</code>)</td>
                        <td><code>"appInstall"</code></td>
                        <td>
                            A prompt on first use — a real escalation (this app can put NEW apps into the OS), so
                            it never auto-allows even for a Trusted app. The installed app's own permission
                            disclosure still shows before it lands.
                        </td>
                    </tr>
                    <tr>
                        <td>Previews an app folder (<code>preview.launch</code>)</td>
                        <td><code>"preview"</code></td>
                        <td>A prompt on first use. The preview runs sandboxed with the previewed app's own manifest bounding its capabilities.</td>
                    </tr>
                    <tr>
                        <td>Connects to an MCP server (<code>mcp.httpRequest</code> / <code>mcp.stdioStart</code>)</td>
                        <td><code>"mcp"</code></td>
                        <td>A prompt per server host (HTTP) or per command prefix (stdio) — the user sees the exact server/command.</td>
                    </tr>
                    <tr>
                        <td>Stores secrets (<code>secrets.set</code>)</td>
                        <td><code>"secrets"</code></td>
                        <td>No prompt — the app's OWN secrets in the OS keychain, per-app namespaced (never readable by other apps). Toggleable in Permissions.</td>
                    </tr>
                    <tr>
                        <td>Proposes a task (<code>proposeTask.propose</code>)</td>
                        <td><code>"proposeTask"</code></td>
                        <td>No prompt — the chip is inert until the user clicks Start (which spins off a fresh Code chat).</td>
                    </tr>
                    <tr>
                        <td>Calls another app's API (<code>apps.call</code>)</td>
                        <td><code>apiRequests</code></td>
                        <td>No runtime prompt — the request is disclosed and approved at install; the OS enforces it. The target app answers even when closed (booted headless). <code>appId: "*"</code> is the wildcard (any installed app or built-in service) — the broadest grant in the system, disclosed unmistakably at install; a <code>minVersion</code> pin is enforced at call time and rejected on a wildcard entry.</td>
                    </tr>
                    <tr>
                        <td>Reads and writes its own ChatOSS-managed storage (<code>drive.*</code>)</td>
                        <td><code>"drive"</code></td>
                        <td>No prompt — the app's own container, no more sensitive than its own SQLite database. The user sees and manages the files in the built-in Drive app. <code>drive.exportTo</code> / <code>drive.importFrom</code> cross onto the real disk, so they also need <code>"fileAccess"</code>.</td>
                    </tr>
                    <tr>
                        <td>Reads and writes the cross-app shared drive space (<code>drive.*</code> under <code>_shared/</code>)</td>
                        <td><code>"driveShared"</code></td>
                        <td>Prompt-gated — it is the one drive path other apps' containers can see, so it is a different trust decision from the app's own container.</td>
                    </tr>
                    <tr>
                        <td>Opens in its own floating, dock-free window</td>
                        <td><code>window</code> (<code>{'{ "floating": true }'}</code>)</td>
                        <td>No prompt and no install-disclosure line — it is presentation, not reach. The app runs in the same sandboxed iframe with the same declared capabilities; only the geometry changes. Omit the block for today's inline behaviour.</td>
                    </tr>
                    <tr>
                        <td>Replaces a built-in dock app</td>
                        <td><code>supersedes</code></td>
                        <td>No runtime prompt, but it is the <strong>highest-risk line on the install screen</strong> ("This app replaces the built-in Code app"). Reversible by construction: uninstalling or hiding the app restores the built-in immediately.</td>
                    </tr>
                    <tr>
                        <td>Serves an API to other apps (<code>apps.registerApi</code>)</td>
                        <td><code>apiExports</code></td>
                        <td>No runtime prompt — the exports are disclosed and approved at install; the OS validates every registered name against the manifest.</td>
                    </tr>
                    <tr>
                        <td>Registers a global shortcut (<code>shortcuts.register</code>)</td>
                        <td><code>"globalShortcut"</code> + <code>shortcuts</code></td>
                        <td>One approval per accelerator on first registration (a system-wide hotkey). Denied registrations return <code>false</code>.</td>
                    </tr>
                    <tr>
                        <td>Opens a link externally (<code>openExternal.open</code>)</td>
                        <td><code>"openExternal"</code> + <code>openExternalAllowlist</code></td>
                        <td>No prompt — Rust allows only http/https to listed hosts + mailto (never file:// or a local path). Toggleable in Permissions.</td>
                    </tr>
                    <tr>
                        <td>Generates a document (<code>documents.generate</code>)</td>
                        <td><code>"documents"</code></td>
                        <td>No prompt — the OS builds the bytes (PDF/Word/Excel/PowerPoint/image); nothing touches the machine or network. Writing to disk still needs <code>"fileAccess"</code>. Toggleable in Permissions.</td>
                    </tr>
                    <tr>
                        <td>Reads and writes Kanban boards (<code>boards.*</code> — full parity with the built-in Kanban, <strong>including <code>createBoard</code> and <code>deleteBoard</code></strong>)</td>
                        <td><code>"boards"</code></td>
                        <td>No prompt — the same store the Kanban section uses, so changes show up live in both directions. No machine or network access. Toggleable in Permissions.</td>
                    </tr>
                    <tr>
                        <td>Publishes a global AI tool</td>
                        <td><code>toolsStoreRequests</code></td>
                        <td>A prompt quoting the tool's <code>description</code> and <code>why</code>.</td>
                    </tr>
                    <tr>
                        <td>Updates itself with NEW permissions</td>
                        <td>—</td>
                        <td>
                            Installing a same-id .aip that asks for anything the installed version didn't have
                            shows the <strong>full list of additions</strong> — denying keeps the current version.
                        </td>
                    </tr>
                </tbody>
            </table>

            <h2>Reviewing and revoking</h2>
            <p>
                Every decision is visible and reversible: in the <strong>Apps</strong> app, open the{' '}
                <strong>⋯ menu → Settings</strong> next to an installed app to open its <strong>Permissions</strong>{' '}
                panel — a switch for every capability it declared, on or off, changeable any time (even
                capabilities that never prompt, like clipboard). <strong>Reset all</strong> clears every decision,
                and the app asks again on next use.
            </p>

            <h2>The approval prompt</h2>
            <p>
                Every prompt names the app, the capability, and the <code>what</code>/<code>why</code> you wrote in
                the manifest. The user can <strong>Allow once</strong>, <strong>Allow always</strong> (remembered
                for your app), or <strong>Deny</strong>. Denied calls return <code>null</code>/<code>false</code> —
                handle them gracefully.
            </p>

            <h2>The sandbox behind it</h2>
            <ul className="docs-list">
                <li>Your app can't touch ChatOSS's interface, other apps' windows, or their private data.</li>
                <li>Undeclared capabilities aren't just un-approved — the bridge refuses the calls outright.</li>
                <li>Disk access only flows through user-driven dialogs and drops. There is no "list directory".</li>
                <li>Removing an app removes it from the dock and the OS; its private data is kept, so reinstalling restores it.</li>
            </ul>

            <div className="docs-card docs-card-blue">
                Write your <code>why</code> strings like you're explaining to a person — because you are. "Sync your
                reading list so other apps can see it" beats "app functionality".
            </div>
        </>
    );

    const renderPackaging = () => (
        <>
            <h1>Package & share</h1>
            <p className="docs-lede">
                A .aip <strong>is</strong> a zip of your app folder with a different name. Packaging is one step;
                there's no store, no review, no signing.
            </p>

            <h2>Package</h2>
            <ol className="docs-steps">
                <li>
                    Put <code>app.json</code> and your entry HTML at the <strong>root</strong> of the folder (zipping
                    the folder itself also works — ChatOSS handles the extra directory level).
                </li>
                <li>Right-click the folder → <strong>Compress</strong>.</li>
                <li>
                    Rename the result to <code>yourapp.aip</code>. Done — that file is your app.
                </li>
            </ol>

            <h2>The icon</h2>
            <ul className="docs-list">
                <li>
                    Add an image to your folder and name it in the manifest: <code>"icon": "icon.png"</code>.
                </li>
                <li>PNG, JPEG, WebP, GIF, or SVG. Square, 64×64 or larger looks right in the dock.</li>
                <li>
                    It appears in the dock pill, the Apps manager, and the app's titlebar. No icon = a letter
                    fallback.
                </li>
            </ul>

            <h2>Share & install</h2>
            <p>
                Send the .aip like any file — AirDrop, email, a repo, a download link. The receiver drops it onto
                their <strong>Apps</strong> app. They'll see your name, description, and capability list; sensitive
                capabilities prompt on first use.
            </p>

            <h2>Update</h2>
            <p>
                Ship a new .aip with the same <code>id</code> — installing it replaces the old version in place.
                The app's private data survives updates (and even remove + reinstall). If the new version asks for{' '}
                <strong>permissions the installed one didn't have</strong> (a new capability, shared-data key, or
                global tool), the user sees the exact list and can keep the current version instead — so write
                honest manifests from v1 and additions stay rare.
            </p>

            <h2>Size</h2>
            <p>
                Apps are stored inside ChatOSS — keep them lean. The unpacked limit is <strong>20 MB</strong>;
                vendored libraries fit comfortably, giant videos don't.
            </p>

            <div className="docs-card docs-card-green">
                Want a reference to copy? {link('example-sticky-notes', 'Download sticky-notes.aip')} from the example page and unzip
                it — it's the complete, working starting point.
            </div>
        </>
    );

    const renderDocuments = () => (
        <>
            <h1>Generating documents</h1>
            <p className="docs-lede">
                PDF, Word, Excel, PowerPoint, JPG, and PNG. Two paths: let the <strong>OS build them</strong> for you
                (no library needed), or vendor a browser-pure library and generate bytes yourself.
            </p>

            <h2>Easiest — the OS documents API</h2>
            <p>
                Declare the <code>"documents"</code> capability and call <code>window.chatoss.documents.generate()</code>.
                ChatOSS bundles the generators (jspdf, xlsx, docx, pptxgenjs) and builds real file bytes in the host — so
                you create a document with <strong>no vendored library, no build step, and no <code>window.print()</code></strong>
                (which is blocked in the sandboxed iframe — the sandbox grants no <code>allow-modals</code>).
            </p>
            <Code file="app.json">{`{
  "id": "com.you.exporter",
  "name": "Exporter",
  "version": "1.0.0",
  "description": "Export documents.",
  "capabilities": ["documents", "fileAccess"]
}`}</Code>
            <Code file="main.js — a real PDF in 4 lines">{`exportBtn.addEventListener('click', async () => {
  const saved = await window.chatoss.documents.save({
    type: 'pdf',
    content: { title: 'Report', paragraphs: ['First paragraph.', 'Second paragraph.'] },
    defaultPath: 'report.pdf'
  });
  // saved === the chosen path, or null if the user cancelled/denied
});`}</Code>
            <p>
                <code>save()</code> generates the bytes, shows the native save dialog, and writes the file in one call.
                Prefer <code>generate()</code> when you want to inspect or transform the bytes first (it returns
                <code>{'{ bytesB64, ext, mimeType }'}</code> — decode with <code>documents.base64ToBytes()</code> and
                pass to <code>files.writeFile</code>).
            </p>

            <h3>Supported types</h3>
            <table className="docs-table">
                <thead>
                    <tr>
                        <th><code>type</code></th>
                        <th><code>content</code> shape</th>
                        <th>Notes</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td><code>pdf</code> / <code>docx</code></td>
                        <td><code>{'{ title?, blocks?, paragraphs?, text? }'}</code></td>
                        <td><code>blocks</code> keeps formatting (headings, bold/italic/underline, lists); <code>paragraphs</code>/<code>text</code> are plain text only. See below.</td>
                    </tr>
                    <tr>
                        <td><code>xlsx</code></td>
                        <td><code>{'{ sheets?: { name?, rows: cell[][] }[] }'}</code></td>
                        <td>One or more worksheets of plain rows; <code>cell</code> = string/number/boolean/null.</td>
                    </tr>
                    <tr>
                        <td><code>pptx</code></td>
                        <td><code>{'{ title?, slides?: { title?, bullets?: string[] }[] }'}</code></td>
                        <td>A deck with one slide per entry.</td>
                    </tr>
                    <tr>
                        <td><code>jpg</code> / <code>png</code></td>
                        <td><code>{'{ image: string }'}</code></td>
                        <td><code>image</code> = a data URL or http(s) URL, re-encoded (JPG gets a white background).</td>
                    </tr>
                </tbody>
            </table>

            <h3>Formatting PDF/DOCX so the export matches your preview</h3>
            <p>
                The PDF and DOCX generators accept <strong>two</strong> content shapes. Picking the right one is what
                makes the exported file's formatting match what your app's editor or preview shows — the most common
                document bug is passing formatted content through the plain-text shape and losing the styling.
            </p>
            <p>
                <strong>Plain text</strong> — <code>{'{ paragraphs?: string[], text?: string }'}</code>: every paragraph
                becomes one unstyled line. There is <strong>no</strong> bold, italic, headings, or lists. Markdown or
                HTML is rendered as literal text (the API does <strong>not</strong> parse it), so formatting is lost.
                Use this only for genuinely plain-text content.
            </p>
            <p>
                <strong>Structured blocks</strong> — <code>{'{ blocks: DocumentBlock[] }'}</code>: carries headings,
                inline <strong>bold</strong>/<em>italic</em>/<u>underline</u> runs, and bullet/numbered lists into the
                file, so what the app renders is what exports. <code>blocks</code> takes precedence over
                <code>paragraphs</code>/<code>text</code>. A <code>DocumentBlock</code> is one of
                <code>{'{ type:"heading", level:1|2|3, text }'}</code>, <code>{'{ type:"paragraph", runs: TextRun[] }'}</code>,
                or <code>{'{ type:"list", list:{ type:"bullet"|"number", items:(string|TextRun[])[] } }'}</code>. A
                <code>TextRun</code> is a plain string or <code>{'{ text, bold?, italic?, underline? }'}</code>.
            </p>
            <Code file="main.js — a formatted PDF/DOCX with blocks">{`await window.chatoss.documents.save({
  type: 'docx', // or 'pdf'
  content: {
    title: 'Project Brief',
    blocks: [
      { type: 'heading', level: 1, text: 'Overview' },
      { type: 'paragraph', runs: [
          { text: 'This is ' },
          { text: 'bold', bold: true },
          { text: ' and ' },
          { text: 'italic', italic: true },
          { text: ' text.' }
      ]},
      { type: 'heading', level: 2, text: 'Tasks' },
      { type: 'list', list: { type: 'bullet', items: ['Design', 'Build', 'Ship'] } },
      { type: 'list', list: { type: 'number', items: ['Step one', 'Step two'] } }
    ]
  },
  defaultPath: 'brief.docx'
});`}</Code>
            <div className="docs-card docs-card-amber">
                The documents API does <strong>not</strong> parse markdown or HTML. If your app's editor produces
                markdown/HTML, convert it to <code>blocks</code> + styled runs <em>yourself</em> before calling
                <code>generate()</code> — a <code>**bold**</code> or <code>{'<b>'}</code> passed as a plain
                <code>paragraphs</code> string appears literally, not styled. Supported inline styles are bold,
                italic, underline only; for pixel-perfect layout, vendor your own library (below).
            </div>

            <Code file="main.js — Excel and PowerPoint">{`// Excel: a worksheet of rows
await window.chatoss.documents.save({
  type: 'xlsx',
  content: { sheets: [{ name: 'Q1', rows: [['Item', 'Qty'], ['Widget', 42]] }] },
  defaultPath: 'q1.xlsx'
});

// PowerPoint: a few slides
await window.chatoss.documents.save({
  type: 'pptx',
  content: { title: 'Plan', slides: [
    { title: 'Goal', bullets: ['Ship the app', 'Get feedback'] },
    { title: 'Next', bullets: ['Iterate', 'Repeat'] }
  ]},
  defaultPath: 'plan.pptx'
});`}</Code>

            <div className="docs-card docs-card-green">
                <code>documents</code> is a <strong>declare-only</strong> capability — it touches no machine resources
                and no network, so it never prompts. The bytes stay in your sandbox until you write them with the
                (separately-gated) {link('api-files', 'File API')}.
            </div>

            <h2>Full control — vendor your own library</h2>
            <p>
                For complete layout control, vendor a browser-pure library into <code>libs/</code> and generate bytes
                in the iframe yourself:
            </p>
            <ol className="docs-steps">
                <li>
                    Download a library's pre-built browser file into <code>libs/</code> in your app folder:
                    <ul className="docs-list">
                        <li><strong>PDF</strong> — jspdf, pdf-lib</li>
                        <li><strong>Excel</strong> — SheetJS (xlsx), exceljs</li>
                        <li><strong>Word</strong> — docx</li>
                        <li><strong>PowerPoint</strong> — pptxgenjs</li>
                    </ul>
                </li>
                <li>
                    Load it before your code: <code>{'<script src="libs/jspdf.umd.js"></script>'}</code>
                </li>
                <li>Generate bytes, then save them:</li>
            </ol>
            <Code file="main.js — a real PDF in 8 lines">{`exportBtn.addEventListener('click', async () => {
  const pdf = new jspdf.jsPDF();
  pdf.text('Hello from my ChatOSS app!', 20, 30);
  const bytes = pdf.output('arraybuffer');

  const path = await window.chatoss.files.saveDialog({
    defaultPath: 'hello.pdf',
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  });
  if (path) await window.chatoss.files.writeFile(path, bytes);  // binary is fine
});`}</Code>
            <p>
                <code>writeFile</code> accepts an <code>ArrayBuffer</code>, typed array, or <code>Blob</code>{' '}
                directly — whatever your library produces.
            </p>

            <h2>Let the AI write the content</h2>
            <p>
                Combine the chat API with either path — ask the model for the text, then format it as a document:
            </p>
            <Code file="main.js">{`const result = await window.chatoss.chat.runTurn({
  messages: [{ role: 'user', content: 'Draft a one-page project brief for ' + topic }]
});

// Easiest: let the OS build the PDF from the AI's text.
await window.chatoss.documents.save({
  type: 'pdf',
  content: { title: topic, text: result.content },
  defaultPath: 'brief.pdf'
});`}</Code>

            <h2>If you truly need real packages</h2>
            <p>
                For native modules or a real package manager, use the {link('api-terminal', 'Terminal API')} to run
                a host-side script — that's the escape hatch, not the default.
            </p>
        </>
    );

    // ── More ─────────────────────────────────────────────────────────────────

    const renderDesign = () => (
        <>
            <h1>Design guidelines</h1>
            <p className="docs-lede">
                Your app owns its window — these are conventions, not rules. Apps that follow them feel native to
                ChatOSS on day one.
            </p>

            <h2>Style from the platform stylesheet</h2>
            <p>
                ChatOSS injects two stylesheets into every app frame, before your own CSS:{' '}
                <code>appTheme.css</code> (the design <strong>tokens</strong> — <code>--bg</code>,{' '}
                <code>--surface</code>, <code>--surface-2</code>, <code>--border</code>, <code>--text</code>,{' '}
                <code>--text-2</code>, <code>--muted</code>, <code>--faint</code>, <code>--accent</code>,{' '}
                <code>--accent-fg</code>, <code>--link</code>, <code>--danger</code>, <code>--green</code>,{' '}
                <code>--amber</code>, <code>--blue</code>, <code>--purple</code>, <code>--radius</code>,{' '}
                <code>--sans</code>, <code>--mono</code>, …) and then <code>appUi.css</code> (the platform{' '}
                <strong>component classes</strong>). These are the same names and values the built-in ChatOSS
                sections use, so an app styled with them is literally the same colour as the OS around it. Your
                CSS loads last and nothing is namespaced, so you can override any platform selector — override,
                don't replace.
            </p>
            <p>
                The vocabulary: <code>.app-shell</code> / <code>.app-shell--two</code> /{' '}
                <code>.app-shell--plain</code>, <code>.app-sidebar</code>, <code>.app-sidebar-label</code>,{' '}
                <code>.app-main</code>, <code>.app-aside</code>, <code>.app-titlebar</code>,{' '}
                <code>.app-title</code>, <code>.app-body</code>, <code>.app-footer</code>,{' '}
                <code>.toolbar</code>, <code>.spacer</code>; <code>.btn</code> <code>.btn-primary</code>{' '}
                <code>.btn-danger</code> <code>.btn-ghost</code> <code>.btn-sm</code> <code>.btn-icon</code>{' '}
                <code>.btn-row</code> <code>.seg</code>/<code>.seg-item</code>; <code>.field</code>{' '}
                <code>.field-row</code> <code>.label</code> <code>.hint</code> <code>.input</code>{' '}
                <code>.textarea</code> <code>.select</code> <code>.checkbox</code>; <code>.list</code>{' '}
                <code>.list-row</code> <code>.list-row-title</code> <code>.list-row-meta</code>;{' '}
                <code>.chat</code> <code>.msg</code> <code>.msg-role</code> <code>.bubble</code>{' '}
                <code>.msg-body</code> <code>.composer</code> <code>.tool</code>/<code>.tool-head</code>/
                <code>.tool-name</code>/<code>.tool-status</code>/<code>.tool-body</code>; <code>.badge</code>{' '}
                (+<code>-success</code>/<code>-warn</code>/<code>-danger</code>/<code>-info</code>){' '}
                <code>.chip</code> <code>.chip-dot</code> <code>.statusline</code> <code>.spinner</code>{' '}
                <code>.card</code>; <code>.overlay</code> <code>.modal</code> <code>.modal-head</code>/
                <code>-body</code>/<code>-foot</code> <code>.modal-close</code>; <code>.empty</code>/
                <code>.empty-title</code>/<code>.empty-text</code>, <code>.code-block</code>;{' '}
                <code>.muted</code> <code>.faint</code> <code>.mono</code> <code>.truncate</code>{' '}
                <code>.nowrap</code>. Bare <code>&lt;input&gt;</code>, <code>&lt;textarea&gt;</code>,{' '}
                <code>&lt;select&gt;</code>, <code>&lt;button&gt;</code>, <code>h1</code>–<code>h4</code>,{' '}
                <code>a</code> and <code>hr</code> are styled too, so plain semantic HTML already looks right.
            </p>
            <div className="docs-card docs-card-amber">
                🔴 <strong>Two things never to do.</strong> (1) Never redefine the colour tokens on{' '}
                <code>:root</code> — that overwrites the host palette for your frame only, so your app freezes in
                one theme while the rest of the OS switches; name your own extras (<code>--myapp-*</code>) instead.
                (2) Never use <code>@media (prefers-color-scheme: dark)</code>. The host does not follow the OS
                preference — it follows the ChatOSS Light/Dark/System setting, and publishes it by stamping{' '}
                <code>data-theme="light"</code> or <code>data-theme="dark"</code> on your document's root element
                (re-stamped live when the user changes it). A <code>prefers-color-scheme</code> rule therefore fires
                at the wrong times: a user in explicit Light mode on a dark-mode machine sees your app go dark while
                every other app stays light. If you truly need a per-theme rule of your own, key it off the stamp:{' '}
                <code>[data-theme='dark'] .my-thing {'{ … }'}</code>. Usually you need no such rule — style with the
                tokens and both themes come for free. And never hardcode <code>#fff</code> on an{' '}
                <code>--accent</code> surface: <code>--accent</code> is near-black in light and near-white in dark,
                so use its paired <code>var(--accent-fg)</code>. Check both themes before you ship.
            </div>

            <h2>There are no native dialogs</h2>
            <div className="docs-card docs-card-amber">
                🔴 The app frame is <code>sandbox="allow-scripts"</code> and deliberately has no{' '}
                <code>allow-modals</code>. So <code>window.confirm()</code> <strong>always returns{' '}
                <code>false</code></strong>, <code>alert()</code> and <code>prompt()</code> are no-ops, and{' '}
                <code>window.print()</code> is blocked. This is silent — no exception, no console warning — which
                makes it the most destructive mistake in a ChatOSS app:{' '}
                <code>if (!confirm('Delete this card?')) return;</code> makes the delete button do{' '}
                <strong>nothing, forever</strong>. Every destructive path written that way is dead code. Build the
                confirmation in-frame with the platform <code>.overlay</code> / <code>.modal</code> classes
                (<code>[hidden]</code> is forced to <code>display: none</code> by the platform sheet, so toggling
                the attribute is enough), and use the {link('documents', 'documents API')} instead of{' '}
                <code>print()</code>.
            </div>

            <h2>The default three-column pattern</h2>
            <p>
                ChatOSS's productivity apps — and the Sticky Notes reference — share one layout. Use this by default
                for apps that manage projects or durable collections:
            </p>
            <div className="docs-columns">
                <div className="docs-column">
                    <div className="docs-column-title">Left — library</div>
                    <p className="docs-column-body">The user's things: projects, boards, files, saved items.</p>
                </div>
                <div className="docs-column">
                    <div className="docs-column-title">Middle — AI chat</div>
                    <p className="docs-column-body">
                        An agent with tools over the app's data (see {link('api-tools', 'AI tools')}).
                    </p>
                </div>
                <div className="docs-column">
                    <div className="docs-column-title">Right — canvas</div>
                    <p className="docs-column-body">The main working surface: the board, editor, or preview.</p>
                </div>
            </div>
            <p>
                Preserve the library and agent columns for most apps; make the right canvas your product. A tiny,
                genuinely single-purpose utility is the exception. The agent should receive a fresh selected-project
                snapshot and complete CRUD tools for everything the user can change by hand.
            </p>

            <h2>Small things that read as quality</h2>
            <ul className="docs-list">
                <li>Stream AI output with <code>onToken</code> — never a spinner followed by a wall of text.</li>
                <li>Disable buttons while work runs; say what's happening in a status line.</li>
                <li>Handle <code>null</code> from dialogs and denied approvals without breaking flow.</li>
                <li>Ship an icon. The letter fallback works; a real icon feels installed.</li>
            </ul>
        </>
    );

    const renderFaq = () => (
        <>
            <h1>FAQ</h1>

            <h2>Do I need Node, npm, or a framework?</h2>
            <p>
                No. Apps are plain HTML/CSS/JS, loaded as-is. If you want a library, vendor its browser build as a
                file in your folder and script-tag it.
            </p>

            <h2>Can my app fetch from the internet?</h2>
            <p>
                Yes — <code>fetch()</code> works like on any web page, subject to the remote server's CORS policy.
                For APIs without CORS, proxy through {link('api-terminal', 'Terminal')} (e.g. <code>curl</code>)
                with the user's approval.
            </p>

            <h2>Which AI model answers my app's chats?</h2>
            <p>
                Whatever the user selected in ChatOSS — local Ollama or their cloud models. Your app can pass{' '}
                <code>model</code> to override, but the default is usually right. No keys, no billing code in your
                app.
            </p>

            <h2>Where does my app's data live?</h2>
            <p>
                <code>scopedData</code> persists in ChatOSS's local database on the user's machine. Nothing leaves
                the machine unless your app sends it somewhere.
            </p>

            <h2>Can other apps read my data?</h2>
            <p>
                Not your <code>scopedData</code> — that's private. Only what you explicitly write to the shared{' '}
                <code>data</code> store is readable by other apps (that's its purpose).
            </p>

            <h2>How do updates work?</h2>
            <p>
                Ship a new .aip with the same <code>id</code>; installing replaces the app in place. Private data
                survives updates and even remove/reinstall.
            </p>

            <h2>Why is my <code>&lt;script src&gt;</code> not loading?</h2>
            <p>
                Check the path matches a file in the zip exactly (case-sensitive, no leading <code>/</code>).
                Files inside the .aip are served at <code>aip://your.app.id/&lt;path&gt;</code>; external CDN URLs
                load over the network as usual.
            </p>

            <h2>Can I read my app's own files at runtime?</h2>
            <p>
                Yes — <code>{"fetch('data.json')"}</code> (or any relative path) returns the file from your .aip.
                Handy for bundled datasets, templates, and locales.
            </p>

            <h2>Can I open my app in a browser while developing?</h2>
            <p>
                The HTML/CSS/JS parts, yes — but <code>window.chatoss</code> only exists inside ChatOSS. The fastest
                loop is: edit → re-zip → drop on Apps (same id = in-place update) → click the dock pill.
            </p>
        </>
    );

    const CONTENT: Record<DocsTopic, () => React.ReactNode> = {
        overview: renderOverview,
        'how-apps-work': renderHowAppsWork,
        quickstart: renderQuickstart,
        'ai-guide': renderAiGuide,
        'example-sticky-notes': renderExampleStickyNotes,
        'api-storage': renderApiStorage,
        'api-chat': renderApiChat,
        'api-tools': renderApiTools,
        'api-files': renderApiFiles,
        'api-db': renderApiDb,
        'api-drive': renderApiDrive,
        'api-terminal': renderApiTerminal,
        'engine-service': renderEngineService,
        manifest: renderManifest,
        permissions: renderPermissions,
        capabilities: renderCapabilities,
        packaging: renderPackaging,
        documents: renderDocuments,
        design: renderDesign,
        faq: renderFaq,
    };

    return (
        <div className="docs-shell">
            <div className="window-controls" />

            <aside className="docs-sidebar" data-tauri-drag-region>
                <div className="docs-side-title">Docs</div>
                <p className="docs-side-sub">How ChatOSS works, and how to build apps for it.</p>
                <DocsSearch onPick={onTopicChange} />
                <nav className="docs-side-nav">
                    {GROUPS.map((group) => (
                        <div key={group.name} className="docs-side-group">
                            <div className="docs-side-group-name">{group.name}</div>
                            {group.items.map((entry) => (
                                <button
                                    key={entry.id}
                                    type="button"
                                    className={`docs-side-row ${topic === entry.id ? 'active' : ''}`}
                                    onClick={() => onTopicChange(entry.id)}
                                >
                                    <span className="docs-side-name">{entry.title}</span>
                                    <span className="docs-side-blurb">{entry.blurb}</span>
                                </button>
                            ))}
                        </div>
                    ))}
                </nav>
            </aside>

            <main className="docs-main">
                <div className="docs-main-drag" data-tauri-drag-region />
                <div className="docs-main-body" ref={bodyRef}>
                    <div className="docs-pagebar">
                        <button
                            type="button"
                            className="docs-btn docs-copypage"
                            title="Copy this page as markdown — paste it into an AI conversation"
                            onClick={copyPage}
                        >
                            {copied === 'page' ? 'Copied' : 'Copy page'}
                        </button>
                    </div>
                    <article className="docs-article" ref={articleRef}>
                        {CONTENT[topic]?.() ?? renderOverview()}
                    </article>
                </div>
            </main>
        </div>
    );
};

export default DocsSection;
