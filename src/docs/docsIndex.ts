// The Docs search corpus — a single source of truth for the ChatOSS .aip
// contract, searchable by the Create agent's `search_docs` tool.
//
// The AI_BUILD_GUIDE (src/docs/aiGuide.ts) IS the complete, current .aip
// contract: every capability, the full runtime API, the permission model, the
// design pattern, and the delivery checklist. The Create agent's system prompt
// includes a CONDENSED summary (below) so it knows the landscape without
// burning ~7.5k tokens on the full guide every turn — and when it needs the
// exact API signature, content shape, or capability detail, it calls the
// `search_docs` tool, which searches THIS corpus (the full guide) and returns
// the matching section. So the agent always has the up-to-date documentation
// without the full guide sitting in its system prompt.
//
// 🔴 Keep this in lockstep with AI_BUILD_GUIDE — the corpus IS the guide.
// When the guide changes, the corpus changes automatically (it imports the
// same string). The condensed summary below must list every capability so the
// agent knows what to search for; update it when a capability is added.

import { AI_BUILD_GUIDE } from './aiGuide';
// The capability registry is the SINGLE SOURCE OF TRUTH for every capability a
// .aip app can declare. The capability-matrix page below is generated from it so
// the search corpus can never drift from what the OS enforces. capabilities.ts
// imports only types from appManifest (no runtime cycle through this file).
import { CAPABILITIES } from '../lib/capabilities';
import type { AppCapability } from '../lib/appManifest';

export interface DocsPage {
    /** Short identifier (matches the Docs sidebar topic id). */
    id: string;
    /** Human-readable title. */
    title: string;
    /** Lowercase keyword blob for matching — title + headings + key terms. */
    keywords: string;
    /** The full markdown content of the page. */
    markdown: string;
}

// The window.chatoss API surface each capability unlocks — mirrors the
// per-capability comments in lib/appManifest.ts + the AI build guide (kept in
// lockstep with the bridge). Typed as Record<AppCapability, string> so tsc
// forces an entry when a capability is added. This is the SAME mirror the
// in-app Docs page (DocsSection.tsx) carries; both derive rows from CAPABILITIES.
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
    // The old line here stopped at createColumn and said boards could not be
    // created or deleted — which is why the Kanban .aip shipped without five
    // agent tools and told the user to go use the built-in instead.
    boards:
        'window.chatoss.boards.list / .get / .createBoard / .deleteBoard / .createCard / .updateCard / .moveCard / .deleteCard / .createColumn / .renameColumn / .deleteColumn / .reorderColumns / .addSubtask / .updateSubtask / .deleteSubtask / .createLabel / .renameLabel / .deleteLabel / .addLabelOption / .updateLabelOption / .deleteLabelOption / .setCardLabel / .clearCardLabel / .addComment / .updateComment / .deleteComment / .addAttachment / .removeAttachment',
    sqlite: 'window.chatoss.db.open / .exec / .query / .close',
    appInstall: 'window.chatoss.appInstall.install',
    preview: 'window.chatoss.preview.launch / .close / .reload',
    proposeTask: 'window.chatoss.proposeTask.propose',
    secrets: 'window.chatoss.secrets.set / .get / .delete / .list',
    mcp: 'window.chatoss.mcp.httpRequest / .stdioStart / .stdioRequest / .stdioNotify / .stdioStop',
    // Drive (docs/drive-design.md §4). exportTo/importFrom cross onto the user's
    // REAL disk, so they additionally require `fileAccess` — the capability line
    // has to say so or an app author declares only `drive` and gets a rejection.
    drive:
        'window.chatoss.drive.list / .stat / .readFile / .writeFile / .mkdir / .move / .copy / .remove / .usage / .onChanged  (plus .exportTo / .importFrom, which also need "fileAccess")',
    driveShared:
        'the SAME window.chatoss.drive.* calls against a "_shared/…" path (the one drive area other apps can see)',
};

// Namespaces every app gets with NO capability at all. They are absent from
// CAPABILITY_API above (which is keyed by capability), so the matrix page would
// never mention them — and an app author who cannot find `approvals` or
// `platform` in the capability list concludes they do not exist.
const NO_CAPABILITY_APIS: { api: string; purpose: string }[] = [
    { api: 'window.chatoss.manifest.get', purpose: "Read this app's own installed manifest." },
    {
        api: 'window.chatoss.scopedData.get / .set / .delete / .list / .keys',
        purpose: 'Private per-app key→JSON storage. Use it for ALL app state.',
    },
    {
        api: 'window.chatoss.data.get / .onChanged / .publish',
        purpose:
            'The Global Data Store is public to all apps by design, so reading needs no declaration. `publish(key, value)` is the EPHEMERAL channel (no SQLite write, no cross-window broadcast) for high-frequency streams; only the durable `data.set` needs a `dataStoreRequests` entry.',
    },
    {
        api: 'window.chatoss.scopedTools.register / .list',
        purpose: "Tools private to this app's own chat turns — they never enter the global registry other apps' agents read.",
    },
    {
        api: 'window.chatoss.approvals.pending / .onPending',
        purpose:
            "Read-only view of THIS app's own unanswered permission prompts, so a call parked behind the modal can render \"waiting for your approval\" instead of looking hung.",
    },
    {
        api: 'window.chatoss.platform.info / .apis',
        purpose:
            'The REAL host OS (resolved host-side — never sniff the sandboxed frame\'s userAgent to decide shell quoting) and the machine-readable API registry.',
    },
    {
        api: 'window.chatoss.apps.listApis',
        purpose:
            'Every app-to-app surface the OS currently has. Discovery is free; CALLING still needs an `apiRequests` entry.',
    },
    { api: 'window.chatoss.background.isHeadlessRun', purpose: 'Gate load-time side effects in a headless run.' },
    { api: 'window.chatoss.documents.base64ToBytes', purpose: 'Decode base64 to bytes client-side. No capability check at all.' },
];

// Build the capability-matrix markdown from the live registry so the search
// corpus matches the in-app Docs page exactly. One `###` heading per capability
// lets searchDocs return a targeted section (e.g. search_docs("terminal")
// returns the terminal block, not the whole matrix).
const CAPABILITY_MATRIX_MARKDOWN = (() => {
    const caps = Object.values(CAPABILITIES);
    const lines: string[] = [];
    lines.push('# ChatOSS .aip — capability matrix');
    lines.push('');
    lines.push(
        'Every OS feature a .aip app can declare in its app.json `"capabilities"` array: the capability id, the `window.chatoss` namespace it unlocks, how consent is gated, and the risk level. Generated from the live `src/lib/capabilities.ts` registry — the single source of truth. Declare only what you use; undeclared capabilities are refused outright by the bridge.',
    );
    lines.push('');
    lines.push('## Gating styles');
    lines.push('');
    lines.push(
        '- **declare** — the manifest declaration IS the consent (shown at install, never prompts). For conveniences and app-private surfaces. Toggleable any time in the app\'s Permissions.',
    );
    lines.push(
        '- **prompt** — the user is asked at first use (Allow once / Allow always / Deny), scoped to the action. A trusted app auto-grants these (never `terminal` per command, never the `app-install`/`app-update` escalations). For genuine machine/data-access risk.',
    );
    lines.push(
        '- **allowlist** — the security boundary is a list IN THE MANIFEST, enforced in Rust, unwidenable by app JS. No per-call prompt; the list is the boundary. Trust can never widen it.',
    );
    lines.push('');
    lines.push('## Capabilities');
    lines.push('');
    lines.push(caps.length + ' capabilities. Each ### heading below is one capability.');
    lines.push('');
    for (const cap of caps) {
        lines.push(`### \`${cap.id}\` — ${cap.label}`);
        lines.push('');
        lines.push(`- **Unlocks:** \`${CAPABILITY_API[cap.id]}\``);
        lines.push(
            `- **Gating:** ${cap.gating}${
                cap.allowlistField ? ` (allowlist field: \`${cap.allowlistField}\`)` : ''
            }`,
        );
        lines.push(`- **Risk:** ${cap.risk}`);
        lines.push(`- ${cap.blurb}`);
        lines.push('');
    }
    lines.push('## Manifest-only declarations');
    lines.push('');
    lines.push(
        'app.json fields that are NOT capabilities themselves but either constrain an allowlist-style capability, declare the set of objects a capability may use, or declare shared-store / app-to-app access approved once at install (zero runtime prompts):',
    );
    lines.push('');
    const decls: { field: string; type: string; purpose: string }[] = [
        {
            field: 'webviewAllowlist',
            type: 'string[]',
            purpose:
                'Required with `webview`: bare domains a webview window may open + navigate to (subdomains match). OS-enforced in Rust as a navigation firewall; off-list links/redirects are cancelled. Ignored without `webview`.',
        },
        {
            field: 'httpAllowlist',
            type: 'string[]',
            purpose:
                'Required with `hostHttp`: bare domains an app may send HTTP requests to, no CORS (subdomains match). Enforced in Rust with an SSRF guard (never loopback/private/metadata; redirects not followed). Ignored without `hostHttp`.',
        },
        {
            field: 'openExternalAllowlist',
            type: 'string[]',
            purpose:
                'Optional with `openExternal`: http/https hosts (subdomains match) the app may open in the default browser. Rust allows http/https/mailto only (never file://). Optional — a mailto-only app needs no hosts.',
        },
        {
            field: 'shortcuts',
            type: 'string[]',
            purpose:
                'Required with `globalShortcut`: the accelerators (e.g. `"CmdOrCtrl+Shift+K"`) the app may register as system-wide hotkeys; the first registration of each prompts. Ignored without `globalShortcut`.',
        },
        {
            field: 'terminalCommandPrefixes',
            type: 'string[]',
            purpose:
                'Optional with `terminal`: command first-words (e.g. `["git","ls"]`) disclosed + approved at install so they run with no per-command prompt. Undeclared prefixes still prompt; in headless/background runs only declared prefixes may run.',
        },
        {
            field: 'backgroundTasks',
            type: '`{ id, name?, description?, trigger }`[]',
            purpose:
                'Required (non-empty) with `background`: the declared set of scheduled tasks — the host scheduler only ever fires ids from here. `trigger` is manual / interval / daily / weekly (interval floored at 5 min). Capped at 8 per app.',
        },
        {
            field: 'scopedDataKeys',
            type: 'string[]',
            purpose:
                "The app's private storage keys (read/written via `window.chatoss.scopedData.*`). Never shared, never prompt — documentation only.",
        },
        {
            field: 'scopedTools',
            type: 'string[]',
            purpose:
                "Names of the app's private AI tools (registered via `scopedTools.register`). Never published to the global Tools Store. Documentation only.",
        },
        {
            field: 'dataStoreRequests',
            type: '`{ key, what, why }`[]',
            purpose:
                'Shared Global Data Store keys the app wants to write (via `window.chatoss.data.set`). Approved once at install/update; `data.set` still prompts per key on first write, quoting your what/why. Reading (`data.get`) needs no declaration.',
        },
        {
            field: 'toolsStoreRequests',
            type: '`{ toolName, description, why }`[]',
            purpose:
                'Global AI tools the app wants to publish (via `tools.register`) — available to every chat\'s agent. Approved at install/update; `tools.register` prompts on first registration. Rare.',
        },
        {
            field: 'apiExports',
            type: '`{ name, description, params?, why }`[]',
            purpose:
                'Functions the app exports for other apps to call (via `window.chatoss.apps.registerApi`). Approved at install/update — zero runtime prompts. Exported APIs also become global tools `<appId>.<name>` callable by any agent, headless too.',
        },
        {
            field: 'apiRequests',
            type: '`{ appId, methods?, minVersion?, why }`[]',
            purpose:
                "Other apps' APIs this app wants to call (via `window.chatoss.apps.call`). Approved at install/update — zero runtime prompts; the target app answers even when closed (booted headless). `appId: \"*\"` is the WILDCARD — \"may call ANY installed app or built-in service\", the broadest grant in the system, disclosed unmistakably at install and meant only for developer tools that cannot name their targets; an exact appId entry wins over it. `minVersion` (dotted-numeric) is ENFORCED at call time against the target's manifest `version` and is rejected outright on a `\"*\"` entry. `methods: [\"*\"]` (or omitting it) = any exported method.",
        },
        {
            field: 'window',
            type: '`{ floating, width?, height?, minWidth?, minHeight?, alwaysOnTop?, decorations?, resizable?, skipTaskbar?, title? }`',
            purpose:
                "Opt in to opening as the app's OWN floating, dock-free OS window (a terminal, a calculator, a clock) instead of inside the main window's app area — like a Terminal window on a Mac. `floating` is required and must be a boolean; sizes are logical px 200-8000 and default to 720x480, `decorations` defaults to TRUE (an undecorated window has no system close button — the titlebar × ChatOSS draws is then the only way out), `alwaysOnTop`/`skipTaskbar` default to false, `title` defaults to the app `name`. 🔴 NOT a capability and grants nothing: same sandboxed iframe, same bridge, same declared capabilities — only the geometry changes, so there is no prompt and no disclosure line. No block (or `floating: false`) = today's inline behaviour, unchanged; the pill's right-click menu still offers \"Open in Main Window\". Cannot be combined with `supersedes`. Per-OS: `alwaysOnTop` may be ignored on Wayland, `skipTaskbar` is a no-op on macOS, and `decorations: false` also costs edge-drag resizing on Windows/Linux.",
        },
        {
            field: 'supersedes',
            type: 'string[]',
            purpose:
                'Built-in dock apps this .aip app REPLACES (e.g. `["code"]`). While the app is installed and dock-visible, that built-in\'s dock pill and section slot route here instead. Legal ids: `chat`, `kanban`, `code`, `models`, `connect`, `docs` (`apps` is deliberately NOT supersedable — it is the only surface that can uninstall the superseding app). 🔴 Reversible by construction: uninstalling or hiding the app restores the built-in immediately. Disclosed at install as the highest-risk line on the screen.',
        },
    ];
    for (const d of decls) {
        lines.push(`### \`${d.field}\``);
        lines.push('');
        lines.push(`- **Type:** ${d.type}`);
        lines.push(`- ${d.purpose}`);
        lines.push('');
    }
    lines.push('## APIs that need no capability');
    lines.push('');
    lines.push(
        'These are available to every app with nothing declared and nothing prompted — private storage, read-only metadata, and app-private surfaces:',
    );
    lines.push('');
    for (const entry of NO_CAPABILITY_APIS) {
        lines.push(`- \`${entry.api}\` — ${entry.purpose}`);
    }
    lines.push('');
    lines.push('## Two filesystems — `files` vs `drive`');
    lines.push('');
    lines.push(
        '🔴 App authors confuse these constantly. `files` (capability `fileAccess`) is the **user\'s real disk**: it needs a native picker and every path is confined to a root the user explicitly granted. `drive` (capability `drive`) is **ChatOSS-managed storage**: no picker, no prompt, one container per app, browsable by the user in the built-in Drive app, and the thing cloud backup will cover. Ask "is this the user\'s project, or is this my output?" — project → `files`, output → `drive`. They are deliberately separate namespaces with separate capabilities so that `files`\' "every path was user-consented" invariant stays true end to end (see `docs/drive-design.md` §1 and §6).',
    );
    lines.push('');
    lines.push('## The sandbox has no native dialogs');
    lines.push('');
    lines.push(
        '🔴 The app frame is `sandbox="allow-scripts"` with no `allow-modals`, so `window.confirm()` **always returns `false`**, `alert()`/`prompt()` are no-ops, and `window.print()` is blocked. This is silent — no exception, no console warning — so `if (!confirm("Delete?")) return;` makes the delete button do nothing forever. Build confirmations in-frame with the platform `.overlay`/`.modal` classes.',
    );
    return lines.join('\n');
})();

/**
 * The searchable Docs corpus. Currently a single page (the complete
 * AI_BUILD_GUIDE), structured so additional pages can be added later without
 * changing the search tool or the Create system prompt. The guide already
 * contains every capability, every runtime API method, the permission model,
 * the design pattern, and the delivery checklist — it is the single source.
 */
export const DOCS_PAGES: DocsPage[] = [
    {
        id: 'aip-contract',
        title: 'How to build a ChatOSS app (.aip) — the complete contract',
        keywords:
            'aip app build guide manifest app.json capabilities runtime api window.chatoss scopedData chat runTurn files terminal webview notifications clipboard hostHttp globalShortcut openExternal background documents permissions design checklist terminal spawn session.paste session.key bracketed paste keypress enter submit prompt unsubmitted input box orchestrator coding agent claude codex pdf word excel powerpoint jpg png export generate save documents generate pdf docx xlsx pptx jpg png window.chatoss.documents.generate window.chatoss.documents.save base64ToBytes file export blocks runs heading bold italic underline bullet list numbered DocumentBlock TextRun rich text formatting formatted content sqlite database db.open db.exec db.query db.close private database storage query rows persistent terminal sessions survive restart listSessions attachSession reattachSession killSession session history output files.search grep search binary read readFile binary base64 getScreen getCursor getOutput since isWaitingForInput onStateChange busy foregroundProcess terminalCommandPrefixes headless background declared prefixes process.spawn pipes subprocess stdio mcp server secrets keychain keyring server keys tokens appInstall publish install app preview preview.launch sandboxed live preview proposeTask start chip task app-to-app api apps.call apps.registerApi apiExports apiRequests headless service model global tools agent engine service com.chatoss.engine runTurn status cancel answer buildSystemPrompt shouldCompact compact platform coding agent engine modes plan ask orchestrate verify gate tsc compaction progress channel engine.progress data.onChanged executor caller default tool executor timeoutMs long running conversationId project context block status event kind boards createBoard deleteBoard kanban board card column subtask label comment attachment drive driveShared chatoss-managed storage container _shared shared space exportTo importFrom quota trash soft delete sha256 backup files vs drive approvals pending onPending waiting for approval platform info apis registry host os arch listApis discovery scopedTools app-private tools data.publish ephemeral stream spawnCodingAgent terminal.sessionCreated late approval wake-up session created abandoned spawn recovery claude codex permissionMode acceptEdits bypassPermissions onDegenerateOutput getDegenerateInfo answerPrompt isWaitingForInput unsupported third state windows caveat tcgetpgrp appUi.css appTheme.css data-theme tokens platform classes styling prefers-color-scheme confirm alert prompt allow-modals sandbox native modals no dialogs supersedes replace built-in wildcard apiRequests minVersion window floating app window own window separate window dock-free no dock alwaysOnTop always on top decorations undecorated skipTaskbar resizable minWidth minHeight terminal window small window open in main window floating: true',
        markdown: AI_BUILD_GUIDE,
    },
    {
        id: 'capabilities',
        title: 'ChatOSS .aip — capability matrix (every capability, its window.chatoss API, gating, and risk)',
        keywords:
            'capability matrix registry every capability id window.chatoss namespace api surface gating declare prompt allowlist risk low medium high terminal chatApi fileDrop fileAccess webSearch webview notifications clipboardRead clipboardWrite hostHttp globalShortcut openExternal background documents boards sqlite appInstall preview proposeTask secrets mcp manifest-only declarations webviewAllowlist httpAllowlist openExternalAllowlist shortcuts terminalCommandPrefixes backgroundTasks scopedDataKeys scopedTools dataStoreRequests toolsStoreRequests apiExports apiRequests supersedes window floating dock-free own window alwaysOnTop decorations skipTaskbar single source of truth consent approval drive driveShared no capability needed manifest scopedData scopedTools approvals platform apps.listApis data.publish files vs drive sandbox allow-modals confirm alert prompt native dialogs',
        markdown: CAPABILITY_MATRIX_MARKDOWN,
    },
];

/**
 * Search the Docs corpus by keyword. Returns matching pages (or sections
 * within a page), ranked by relevance. Each result includes the page title
 * and the relevant markdown excerpt so the agent gets the full API detail
 * it searched for without loading the entire guide.
 *
 * The search is a simple substring match (case-insensitive) against each
 * page's keywords + markdown. When the query matches a heading inside the
 * guide, the excerpt starts at that heading and runs to the next heading of
 * the same level — so a search for "documents" returns the full Documents
 * section, not the whole guide.
 */
export function searchDocs(query: string, maxResults = 3): { title: string; excerpt: string }[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    const terms = q.split(/\s+/).filter(Boolean);
    const results: { title: string; excerpt: string; score: number }[] = [];

    for (const page of DOCS_PAGES) {
        const hay = `${page.title} ${page.keywords} ${page.markdown}`.toLowerCase();

        // Every term must appear somewhere for the page to qualify (AND search).
        if (!terms.every((term) => hay.includes(term))) continue;

        // Try to find the most relevant SECTION within the markdown (the
        // heading that contains the most query terms), so the excerpt is
        // targeted, not the whole guide.
        const excerpt = extractRelevantSection(page.markdown, terms);
        const score = terms.length * 10 + (excerpt.includes(q) ? 5 : 0);
        results.push({ title: page.title, excerpt, score });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, maxResults).map(({ title, excerpt }) => ({ title, excerpt }));
}

/**
 * Extract the most relevant section from a markdown document. Finds the
 * heading (## or ###) whose text contains the most query terms, then returns
 * from that heading to the next heading of the same or higher level. If no
 * heading matches, returns the first ~2000 chars (a useful slice).
 */
function extractRelevantSection(markdown: string, terms: string[]): string {
    const lines = markdown.split('\n');
    const headings: { lineIndex: number; level: number; text: string }[] = [];

    for (let i = 0; i < lines.length; i++) {
        const match = lines[i].match(/^(#{2,4})\s+(.+)$/);
        if (match) {
            headings.push({
                lineIndex: i,
                level: match[1].length,
                text: match[2].toLowerCase(),
            });
        }
    }

    // Score each heading by how many query terms it contains.
    let bestHeading: { lineIndex: number; level: number; score: number } | null = null;
    for (const h of headings) {
        let score = 0;
        for (const term of terms) {
            if (h.text.includes(term)) score++;
        }
        if (score > 0 && (!bestHeading || score > bestHeading.score)) {
            bestHeading = { lineIndex: h.lineIndex, level: h.level, score };
        }
    }

    if (bestHeading) {
        // Find the next heading of the same or higher level (smaller or equal
        // number) to bound the excerpt.
        const end = headings.find(
            (h) => h.lineIndex > bestHeading!.lineIndex && h.level <= bestHeading!.level,
        );
        const endLine = end ? end.lineIndex : lines.length;
        const excerpt = lines.slice(bestHeading.lineIndex, Math.min(endLine, bestHeading.lineIndex + 120)).join('\n');
        // Cap at a reasonable size so the tool result isn't enormous.
        return excerpt.length > 6000 ? excerpt.slice(0, 6000) + '\n…(truncated)' : excerpt;
    }

    // No heading matched — return a slice from the top.
    const slice = markdown.slice(0, 2000);
    return slice.length < markdown.length ? slice + '\n…(truncated)' : slice;
}

/**
 * A condensed summary of the .aip contract for the Create agent's system
 * prompt. It lists EVERY capability and API namespace so the agent knows the
 * full landscape and what to search for, but omits the detailed code samples
 * and content shapes — those are retrieved on demand via search_docs.
 *
 * 🔴 When a capability is added to the platform, add it here too (one line)
 * so the agent knows it exists and can search_docs for the details. This is
 * the list that prevents the "agent didn't know about the feature" failure.
 */
export const AIP_GUIDE_SUMMARY = `# ChatOSS .aip app — contract summary

A .aip app is a folder of plain HTML/CSS/JS with an app.json manifest, zipped and named anything.aip. No frameworks, no build step, no npm, no server. app.json needs: lowercase reverse-DNS "id" (NOT com.chatoss.*), "name", "version", "description", and "capabilities" (declare ONLY what you use). Unpacked limit 20 MB.

## All capabilities (declare in app.json "capabilities" array)

- **chatApi** — AI chat: window.chatoss.chat.listModels(), chat.getDefaultModel(), chat.runTurn({ model, messages, tools, onToken, onToolCall, signal }). No API keys. No prompt.
- **fileAccess** — Files: window.chatoss.files.saveDialog(), openDialog(), readFile(path, { binary? }) (binary → base64), writeFile(), pickFolder(), listDir(path), watch(path, cb), search(query, { path?, contextLines?, caseSensitive?, maxResults? }) → { matches: [{ path, lineNumber, line, contextBefore, contextAfter }], truncated } (native grep confined to picked folders). writeFile accepts string OR binary (ArrayBuffer/Blob). listDir/watch/search only accept paths from pickFolder() (or inside one). watch() returns an unsubscribe function and fires debounced { type, path } batches. Prompts once on first use.
- **fileDrop** — Drag-and-drop: window.chatoss.files.onDrop(callback). No prompt.
- **webSearch** — Web: window.chatoss.web.search(query, n), web.fetch(url). Also lets the model call web_search/web_fetch in chat turns. No prompt.
- **webview** — Open real web windows / embed real web pages: window.chatoss.webview.open({url}), webview.mount(element, {url}), webview.embed({url, rect}), webview.navigate(), webview.setBounds(). Requires "webviewAllowlist" (bare domains; OS-enforced in Rust). No per-call prompt.
- **notifications** — window.chatoss.notifications.send({ title, body }). Prompts once on first send.
- **clipboardRead** — window.chatoss.clipboard.readText(). No prompt (toggle in Permissions).
- **clipboardWrite** — window.chatoss.clipboard.writeText(text). No prompt.
- **hostHttp** — window.chatoss.http.request({ url, method, headers, body }). No CORS. Requires "httpAllowlist" for silent requests; an UNDECLARED host prompts per request (scoped to the host, "Allow always" persists). Rust SSRF guard blocks private/localhost; Set-Cookie response headers are redacted.
- **globalShortcut** — window.chatoss.shortcuts.register(accelerator, callback). Requires "shortcuts" list. Prompts once per accelerator.
- **openExternal** — window.chatoss.openExternal.open(url). http/https to "openExternalAllowlist" + mailto. Rust-enforced. No prompt.
- **background** — window.chatoss.background.onTask(handler), background.isHeadlessRun(). Requires "backgroundTasks" list. Runs while window closed. Prompts once on first fire.
- **documents** — Generate real PDF/Word/Excel/PowerPoint/JPG/PNG: window.chatoss.documents.generate({ type, content }), documents.save({ type, content, defaultPath }), documents.base64ToBytes(b64). OS bundles jspdf/xlsx/docx/pptxgenjs. No vendored library needed. No window.print() (BLOCKED in sandbox). No prompt. Declare "fileAccess" too if using documents.save(). Content shapes: pdf/docx { title?, blocks?: DocumentBlock[], paragraphs?: string[], text? } — for ANY formatted content (bold/italic/underline, headings, lists) pass content.blocks (structured blocks + styled runs); paragraphs/text are PLAIN text only (markdown/HTML is NOT parsed — formatting is LOST; text splits on line breaks into paragraphs). DocumentBlock = { type:'heading', level:1|2|3, text } | { type:'paragraph', runs: TextRun[] } | { type:'list', list:{ type:'bullet'|'number', items:(string|TextRun[])[] } }; TextRun = string | { text, bold?, italic?, underline? }. 🔴 The export only matches your preview if you convert your editor's content to blocks/runs first (the API takes blocks, NOT HTML) — put spaces INSIDE runs (no auto-space between adjacent runs); one block per heading/paragraph/list. xlsx { sheets?: { name?, rows: (string|number|boolean|null)[][] }[] }; pptx { title?, slides?: { title?, bullets?: string[] }[] }; jpg/png { image: string } (data URL or http(s) URL). Call search_docs("documents") for the full formatting guide incl. an HTML→blocks converter.
- **boards** — Kanban boards, full CRUD across every board: window.chatoss.boards.list/get, createBoard/deleteBoard, createCard/updateCard/moveCard/deleteCard, createColumn/renameColumn/deleteColumn/reorderColumns, addSubtask/updateSubtask/deleteSubtask, createLabel/renameLabel/deleteLabel, addLabelOption/updateLabelOption/deleteLabelOption, setCardLabel/clearCardLabel, addComment/updateComment/deleteComment, addAttachment/removeAttachment. 🔴 boards.toolDefs() returns the canonical ID-BASED agent tool schemas — advertise those instead of writing your own; every name is dispatchable by the Agent Engine service. Declare the "boards" capability. Call search_docs("boards") for the full section.
- **sqlite** — Private SQLite databases. The FLAT shape is the real surface and the one to prefer: db.exec(name, sql, params?) → affected rows, db.query(name, sql, params?) → rows as objects keyed by column name, db.close(name); db.open(name) → a handle (exec/query/close bound to that name) built client-side on top of the same calls. 🔴 params really are BOUND — use ? placeholders, never string-concatenate SQL. Per-app private DB files, one per name, persist across restarts; a previewed/in-development app gets a real namespaced database too. No prompt (declare only). Call search_docs("sqlite") for the full section.
- **boards** — The user's real Kanban boards, the SAME store the built-in Kanban section uses (changes show up live in both directions). 🔴 FULL parity with the built-in, INCLUDING creating and deleting boards — an app never needs to send the user to the built-in Kanban. window.chatoss.boards.list() → [{ id, name }]; get(id) → { id, name, columns, cards, labels? }; createBoard(name?, folderId?) → id; deleteBoard(boardId); createCard(boardId, { title, description?, columnId }) → id; updateCard(boardId, cardId, { title?, description?, done? }); moveCard(boardId, cardId, toColumnId, toIndex?); deleteCard; createColumn(boardId, { name }) → id; renameColumn; deleteColumn; reorderColumns(boardId, orderedColumnIds) (must list EVERY column id); addSubtask → id; updateSubtask(…, { title?, completed? }); deleteSubtask; createLabel → id; renameLabel; deleteLabel; addLabelOption(…, name, color?) → id; updateLabelOption(…, { name?, color? }); deleteLabelOption; setCardLabel; clearCardLabel; addComment(…, text, author?) → id; updateComment; deleteComment; addAttachment(…, { name, dataUrl }) → id; removeAttachment. No prompt (declare only); works headless. If the app has an agent, give it a tool for EVERY board method its UI exposes.
- **drive** — ChatOSS-managed storage: this app's OWN real directory tree, owned by the OS, browsable by the user in the built-in Drive app. 🔴 NOT the user's disk — that is \`files\`. Ask "is this the user's project, or is this my output?": project → files, output (reports, exports, transcripts) → drive. window.chatoss.drive.list(path?) / stat(path) / readFile(path, { binary? }) / writeFile(path, contents, { binary?, mime? }) → { path, size, sha256 } / mkdir(path) / move(from, to) / copy(from, to) / remove(path, { permanent? }) (soft-deletes to .trash by default) / usage() → { bytes, files, quotaBytes } / onChanged(cb) → unsubscribe. A path is a KEY not an OS path: relative, forward-slash, no "..", no absolute prefix — the same string on every platform. writeFile takes a plain STRING (base64 when binary), NOT an ArrayBuffer/Blob like files.writeFile. NO SIZE LIMITS — Drive is the user's own disk, so there is no per-file cap, no per-container quota and no per-directory cap; only path safety (path ≤ 1024 chars, depth ≤ 32) and the disk bound a write, and usage() reports quotaBytes: null. CLOUD BACKUP is the user's own: they point Drive at their own S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, Supabase Storage, Google Cloud Storage, DigitalOcean Spaces, Wasabi, MinIO) in Drive → Backup and everything an app writes is uploaded there — an app never configures or triggers backup, it just writes to Drive; each entry's backupState reports local|queued|syncing|synced|failed|excluded. No prompt (declare only); reads/writes work headless. drive.exportTo(path, destAbsolutePath) and drive.importFrom(srcAbsolutePath, path) cross onto the real disk, so they ALSO need "fileAccess" and are refused headless.
- **driveShared** — the SAME drive.* calls against a "_shared/…" path, the one drive area other apps' containers can see. PROMPT-GATED (plain \`drive\` never prompts). Declare it only when cross-app hand-off is genuinely the feature; drive.onChanged never watches _shared.
- **terminal** — window.chatoss.terminal.exec(cmd, opts) (one-shot), terminal.spawn(cmd, opts) (live session: paste/key/write/modes/resize/kill/onData/onExit/getOutput), terminal.spawnCodingAgent('claude'|'codex', { permissionMode: 'acceptEdits'|'bypassPermissions', model?, cwd?, cols?, rows?, extraArgs? }) (same handle shape as spawn, with the auto-approval flags so the CLI never stalls on an edit prompt), terminal.mount(el, sessionId). 🔴 For driving coding CLIs use paste() + key('enter'), NEVER write(text+'\\r'). OBSERVABILITY: session.getScreen() → { lines, cursor, cols, rows } (the VISIBLE screen, ANSI interpreted), session.getCursor(), session.getOutput({ since }) (seq from onData(chunk, seq)), session.onStateChange(cb) → { busy, foregroundProcess }, session.onDegenerateOutput(cb) → { pattern, count, kind } when the output collapses into a repeated-token/gibberish loop (kill the session instead of burning quota), session.getDegenerateInfo() (one-shot read of the last episode, or null), session.answerPrompt(optionIndex) (detect a live multiple-choice prompt and pick option i, 0-based; resolves the chosen text or null if no prompt was on screen). 🔴 session.isWaitingForInput() has THREE states: true | false | the literal string 'unsupported'. 'unsupported' means the host could NOT observe the state — treat it as UNKNOWN, never as "the turn is done"; it is also what an unknown/dead session id returns. PLATFORM CAVEAT: terminal state observation reads the PTY's foreground process group via tcgetpgrp, which is Unix-only, so on WINDOWS isWaitingForInput() always resolves 'unsupported' and onStateChange reports the unsupported state — design turn-completion so it still works with no state signal (own sentinel, onData quiet time, getScreen). Everything else about the terminal works on all three platforms. Declare "terminalCommandPrefixes" (e.g. ["git","ls"]) to skip per-command prompts (install-approved); in headless/background runs ONLY declared prefixes run — but they DO run, terminal is in the headless working set. Sessions PERSIST across window close + app restart: terminal.listSessions(), terminal.attachSession(id) (metadata + full output history), terminal.reattachSession(id) (live handle), terminal.killSession(id). Background-capable apps' sessions also survive ChatOSS quitting. Prompts per command prefix. 🔴 LATE-APPROVAL WAKE-UP: an approval prompt stays answerable for up to 5 minutes, and your own spawn await may time out first — a later user approval STILL creates the session (your null was your give-up, not a denial). Subscribe with data.onChanged('terminal.sessionCreated', cb) BEFORE spawning: when an approval-gated spawn creates its session, the host publishes { approvalId, sessionId, appId, command, cwd, createdAt } there (ephemeral, this window — like engine.progress), approvalId matching the id approvals.pending() exposed; take reattachSession(sessionId) for a live handle. Polling also always works with no subscription: listSessions()/attachSession()/reattachSession() list the late-created session for your app from the moment it exists. The normal path is unchanged — a caller still awaiting resolves with the session id and can ignore the duplicate event. If the approval itself times out (5 min, unpersisted denial), nothing is created and nothing is published. Call search_docs("terminal") for the full section.
- **process** — Pipe-based subprocesses (NO PTY — for MCP stdio servers and line-delimited protocols): window.chatoss.process.spawn(cmd, { args?, cwd?, env? }) → session id (rides the "terminal" capability + its per-prefix approval), session.write(data), session.kill(), session.onData(cb), session.onStderr(cb), session.onExit(cb).
- **secrets** — OS-keychain secrets: window.chatoss.secrets.set(name, value), secrets.get(name), secrets.delete(name), secrets.list() → names. Per-app namespaced (macOS Keychain / Windows Credential Manager / Linux Secret Service); values never in localStorage/SQLite, never readable by other apps. No prompt (declare only).
- **mcp** — MCP client on the OS substrate: window.chatoss.mcp.httpRequest({ url, body, headers?, timeoutMs? }) → { status, contentType, body, sessionId } (Streamable HTTP; server host prompts per request), mcp.stdioStart({ command, args?, env? }) → session id (command prefix prompts), mcp.stdioRequest(session, payload, requestId, timeoutMs?) → response line, mcp.stdioNotify(session, payload), mcp.stdioStop(session).
- **appInstall** — Publish apps from an app: window.chatoss.appInstall.install(folderPath) → { install, fileName } (folderPath inside a picked folder; its CONTENTS become the app root). Packages + installs a .aip into the OS (the installed app's own disclosure still shows). Prompt-gated escalation, never auto-allowed even for Trusted apps.
- **preview** — Live app previews: window.chatoss.preview.launch(folderPath) → { id } (sandboxed, REAL window.chatoss injected, host-owned overlay), preview.reload(id), preview.close(id). Prompts on first use.
- **proposeTask** — Start chips: window.chatoss.proposeTask.propose({ title, description, projectRoot?, boardId?, worktree? }) → { id }. The chip is inert until the user clicks Start (spins off a fresh Code chat). No prompt (declare only).
- **apps (app-to-app API)** — Export functions other apps call: declare "apiExports" [{ name, description, params?, why }] and register with window.chatoss.apps.registerApi(name, handler) (data in, data out). Call other apps: declare "apiRequests" [{ appId, methods?, minVersion?, why }] and call window.chatoss.apps.call(appId, method, args, { timeoutMs? }). The target answers EVEN WHEN CLOSED (the OS boots it headless; 30s default call timeout, 5-min idle timeout). Exported APIs also become global tools "<appId>.<name>" callable by any agent, headless too. Zero runtime prompts (install-approved). appId "*" is the WILDCARD — "may call ANY installed app or built-in service", the broadest grant in the system, disclosed unmistakably at install and only for developer tools that cannot name their targets (an exact appId entry wins over it; a minVersion pin is rejected on it). minVersion is ENFORCED at call time against the target's manifest version. window.chatoss.apps.listApis() lists every app-to-app surface the OS has (built-ins + installed apps, with exports/requests and live-session status) and needs NO capability and no declaration — but discovery is not permission, you still need an apiRequests entry to call. Call search_docs("app-to-app") for the full section.
- **Agent Engine service (com.chatoss.engine)** — The platform coding-agent engine as a built-in service: call window.chatoss.apps.call('com.chatoss.engine', 'runTurn', { conversationId, messages, tools, mode: 'agent'|'auto'|'plan'|'ask'|'orchestrate', model?, projectRoot?, projectRoots?, verify?, executor? }, { timeoutMs: 30*60_000 }) → { messages, finalMessage, aborted, rounds }. runTurn is LONG-RUNNING — always pass a long timeoutMs. Progress streams to the shared data key "engine.progress" (subscribe via data.onChanged; kinds: token/thinking/toolCall/toolResult/status/plan/queueTask/assistantMessage/ask/modeRequest/toolRequest/done). 🔴 EVERY event carries conversationId — including the interactive ones (ask/modeRequest/toolRequest), which previously did not, so an app running two conversations could answer the wrong one's question. Filter on conversationId for every kind. The high-frequency kinds (token/thinking/toolCall/toolResult) ride data.publish — ephemeral and this-window-only, so subscribe BEFORE starting the run. Interactive events also carry an id — answer via apps.call('com.chatoss.engine', 'answer', { callId, id, value }). 🔴 Pass projectRoot (and hostOs): the service builds a project-context block from them, the same one the built-in Code agent gets; without it the model does not know where it is, writes absolute paths, and picks the wrong shell quoting. executor: 'default' = the service executes tools (built-in trust level; its file access is seeded with YOUR picked roots); 'caller' = the service publishes each tool call and YOUR app executes it with its own executor and answers. Also exported: status({conversationId}), cancel({conversationId}), buildSystemPrompt, shouldCompact, compact. Declare apiRequests for com.chatoss.engine in app.json. Call search_docs("agent engine") for the full section.

## APIs that need NO capability (nothing declared, nothing prompted)

- window.chatoss.manifest.get() — this app's own manifest.
- window.chatoss.scopedData.set(key, value) / get(key) / delete(key) / list() / keys() — private per-app, persists across launches. Use for ALL app state. list()/keys() return the stored keys (no need to track them manually).
- window.chatoss.data.get(key) / onChanged(key, cb) / publish(key, value) — the Global Data Store is public to all apps by design, so reading needs no declaration. publish() is the EPHEMERAL channel: it notifies THIS window's subscribers and updates the in-memory cache but does NO SQLite write and NO cross-window broadcast — for high-frequency streams (agent tokens, progress ticks) where a set() per event would hammer the DB. Nothing published survives a store reload. The durable data.set(key, value) still needs a dataStoreRequests entry + approval.
- window.chatoss.scopedTools.register(def) / list() — tools private to this app's own runTurn calls; never enter the global registry other apps' agents read, so no approval and no toolsStoreRequests entry.
- window.chatoss.approvals.pending() → [{ id, appId, appName, capability, scope?, what, why, since }] / onPending(cb) → unsubscribe — THIS app's own unanswered permission prompts. A terminal/http call parked behind the modal looks identical to a hang from inside the app; render "waiting for your approval" instead. An unanswered prompt settles as DENIED after 5 minutes, so nothing hangs forever. 🔴 If YOUR await on a terminal.spawn gives up before the user answers, the prompt is NOT cancelled: a later approval still runs the command and the host publishes { approvalId, sessionId, appId, command, cwd, createdAt } to data key "terminal.sessionCreated" (approvalId = the pending() id) so you can reattach — subscribe before spawning, or just poll terminal.listSessions().
- window.chatoss.platform.info() → { name, version, os: 'macos'|'windows'|'linux', arch?, osVersion? } / platform.apis() → the machine-readable API registry as plain data. 🔴 platform.info().os is the REAL host OS, resolved host-side — NEVER sniff navigator.userAgent/platform from the sandboxed frame to decide shell quoting or path style. platform.apis() is kept in lockstep with the real bridge by a test, so query it instead of trusting a possibly-stale doc.
- window.chatoss.apps.listApis() — every app-to-app surface on the OS.
- window.chatoss.background.isHeadlessRun(), window.chatoss.documents.base64ToBytes(b64).

## Permission model

- Never prompt (declare only): chatApi, fileDrop, webSearch, documents, sqlite, secrets, proposeTask, boards, drive, clipboardRead/Write, openExternal, webview + hostHttp (the manifest allowlist IS the boundary).
- Prompt once: fileAccess (first use), notifications (first send), globalShortcut (per accelerator), background (first fire), terminal (per undeclared command prefix), hostHttp (per UNDECLARED host), driveShared, appInstall, preview, mcp (per server host / command prefix), data.set, tools.register.
- Handle null/false/rejection from EVERY gated call — any capability can be switched off in the app's Permissions panel at any time, even ones that never prompt.

## What does NOT exist in the sandbox

🔴 The frame is sandbox="allow-scripts" with NO allow-modals. window.confirm() ALWAYS returns false (silently — no exception, no console warning), alert() and prompt() are no-ops, and window.print() is blocked. So \`if (!confirm('Delete?')) return;\` makes the delete button do nothing forever — this has shipped and broken every delete action in a real app. Build confirmations in-frame with the platform .overlay/.modal classes. For documents use the documents API, never print().

## Styling — the platform stylesheet

ChatOSS injects appTheme.css (design TOKENS: --bg, --surface, --surface-2, --border, --text, --text-2, --muted, --faint, --accent, --accent-fg, --link, --danger, --green, --amber, --blue, --purple, --radius, --sans, --mono, …) then appUi.css (platform COMPONENT CLASSES: .app-shell/--two/--plain, .app-sidebar, .app-main, .app-aside, .app-titlebar, .app-title, .app-body, .app-footer, .toolbar, .spacer; .btn/.btn-primary/.btn-danger/.btn-ghost/.btn-sm/.btn-icon/.btn-row, .seg/.seg-item; .field/.field-row/.label/.hint/.input/.textarea/.select/.checkbox; .list/.list-row/.list-row-title/.list-row-meta; .chat/.msg/.msg-role/.bubble/.msg-body/.composer/.tool/.tool-head/.tool-name/.tool-status/.tool-body; .badge(+-success/-warn/-danger/-info)/.chip/.chip-dot/.statusline/.spinner/.card; .overlay/.modal/.modal-head/.modal-body/.modal-foot/.modal-close; .empty/.empty-title/.empty-text/.code-block; .muted/.faint/.mono/.truncate/.nowrap), and THEN your CSS — so you can override any platform selector, and bare semantic HTML already looks right. THREE RULES, each of which has broken real apps: (1) build the UI from the platform classes + tokens first; (2) 🔴 NEVER redefine the colour tokens on :root — that freezes your app in one theme while the OS switches; name your own extras (--myapp-*) instead; (3) 🔴 NEVER use @media (prefers-color-scheme: dark) — the host follows the ChatOSS Light/Dark/System setting, not the OS preference, and publishes it by stamping data-theme="light"/"dark" on your document root (re-stamped live). If you truly need a per-theme rule, key it off [data-theme='dark']. Never hardcode #fff on an --accent surface (it is near-black in light, near-white in dark) — use var(--accent-fg). Check both themes.

## Design

Three-column pattern for collection apps: left = project library, middle = AI chat (model picker + CRUD tools), right = product canvas. Stream AI with onToken. App must work by hand too. Agent tools must be complete and orthogonal — every mutation the UI can do, the agent can do.

## Licensing & remixing — state this when the user publishes

🔴 Every app published in ChatOSS is OPEN SOURCE under the MIT license. Publishing means anyone may read the app's code, remix it, update it, and redistribute it — including sending changes back to the user's repo as a pull request. Tell the user this plainly before the first publish, and if they want their code kept proprietary, say that publishing as a ChatOSS app is not the right vehicle. This is what makes the remix system legitimate: users can remix any installed .aip app (Code → Remix, or an app's own Remix button), keep pulling the publisher's upstream updates while keeping their changes, and submit their remix back as a PR to the app's GitHub repo.

## Delivery checklist

1. app.json: valid JSON, lowercase reverse-DNS id, capabilities = ONLY what you use.
2. Entry HTML uses plain relative paths.
3. Every window.chatoss call is awaited; gated calls handle null/denied.
4. State persists via scopedData (or db for structured data); app OUTPUT files go in drive, the user's own files stay in files.
5. If chat: model picker from listModels(), persists per project.
6. Built from platform classes + tokens; no :root colour overrides, no prefers-color-scheme; verified in BOTH ChatOSS Light and Dark.
7. No confirm()/alert()/prompt()/window.print() anywhere — they do not work. Destructive actions use an in-frame .modal.
8. Icon file named in "icon".
9. For document export: use the OS documents API (capability "documents"), NOT window.print() or a vendored library unless you need full layout control.
10. You ARE inside ChatOSS Code: when the app is finished, ask the user to publish, then call publish_app.`;
