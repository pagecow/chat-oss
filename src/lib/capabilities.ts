// The capability registry — the SINGLE SOURCE OF TRUTH for every OS capability
// an .aip app can declare.
//
// Before this file, capability metadata was duplicated across appManifest.ts
// (the valid-list literal), ApprovalModal.tsx (labels), externalApps.ts (the
// update-diff words), and the docs. Adding a capability meant editing all of
// them and hoping they stayed consistent.
//
// Now they all derive from CAPABILITIES below. Adding a capability is:
//   1. add the string to the `AppCapability` union in appManifest.ts,
//   2. add ONE entry here (TypeScript forces it — the Record is exhaustive),
//   3. add ONE bridge guard in appBridge.ts (+ proxy namespace),
//   4. for `allowlist`/native styles, add ONE Rust command in main.rs.
//
// The trust model + the three gating styles are specified in
// docs/native-surfaces-phase0-trust-model.md.

import type { AppCapability, AppManifest } from './appManifest';
// 🔴 The apiRequests + supersedes disclosure copy lives WITH its rule in
// appManifest.ts, so a wildcard `{ appId: '*' }` can never be disclosed here as
// the bland `Call the API of "*"`. appManifest imports ALL_CAPABILITIES back from
// this module — the cycle is safe because both directions are read only inside
// function bodies (never at module-evaluation time).
import { describeApiRequest, supersedeDisclosureLines } from './appManifest';
// describeTrigger renders a background task's schedule for the install-disclosure
// screen. auto/types is a pure, import-free module, so there's no runtime cycle.
import { describeTrigger } from '../auto/types';

/**
 * How consent for a capability is enforced (Phase 0 trust model §2):
 * - `declare`   — the manifest declaration (shown on the install screen) IS the
 *                 consent. No runtime prompt. For internal / user-action caps.
 * - `prompt`    — requestApproval() at first use, scoped, allow-once/always/deny.
 *                 For sensitive actions the user should judge in context. A
 *                 TRUSTED app auto-grants these (never prompts) — see the trust
 *                 model §1.
 * - `allowlist` — the security boundary is an allowlist IN THE MANIFEST, enforced
 *                 IN RUST, unwidenable by app JS. No per-call prompt (the
 *                 allowlist is the boundary). Trust CANNOT widen it.
 */
export type CapabilityGating = 'declare' | 'prompt' | 'allowlist';

export type CapabilityRisk = 'low' | 'medium' | 'high';

export interface CapabilityMeta {
    id: AppCapability;
    /** Human label for the approval modal + the install-disclosure screen. */
    label: string;
    /** Compact wording for the update-diff list ("Update asks for NEW: …"). */
    short: string;
    /** One-line plain-language description for the install screen + docs. */
    blurb: string;
    risk: CapabilityRisk;
    gating: CapabilityGating;
    /** For `allowlist` capabilities: the manifest field holding the allowlist
     *  (e.g. 'webviewAllowlist'). The install screen shows its contents. */
    allowlistField?: keyof AppManifest;
}

// ── The registry ─────────────────────────────────────────────────────────────
// `Record<AppCapability, …>` makes this EXHAUSTIVE at compile time: add a member
// to the union without an entry here and tsc fails. That is the safety net that
// keeps "a new capability" from silently missing its label/gating.

export const CAPABILITIES: Record<AppCapability, CapabilityMeta> = {
    terminal: {
        id: 'terminal',
        label: 'Terminal access',
        short: 'Terminal (full machine access)',
        blurb: 'Run commands on your computer — full machine access. Includes reading the live screen, cursor, and output of sessions it spawns. In headless/background runs, only its declared command prefixes may run.',
        risk: 'high',
        gating: 'prompt',
        // The declared command prefixes (terminalCommandPrefixes) are disclosed
        // and approved at install; undeclared commands still prompt per prefix.
        allowlistField: 'terminalCommandPrefixes',
    },
    chatApi: {
        id: 'chatApi',
        label: 'AI Chat API',
        short: 'AI chat',
        blurb: "Use ChatOSS's built-in AI models to generate text and call tools.",
        risk: 'low',
        gating: 'declare',
    },
    fileDrop: {
        id: 'fileDrop',
        label: 'Drag-and-drop file import',
        short: 'File drop',
        blurb: 'Accept files you drag and drop onto its window.',
        risk: 'low',
        gating: 'declare',
    },
    fileAccess: {
        id: 'fileAccess',
        label: 'File read/write access',
        short: 'File access',
        blurb: 'Open, save, list, watch, and search files on your computer through native dialogs and folders you pick.',
        risk: 'medium',
        gating: 'prompt',
    },
    webSearch: {
        id: 'webSearch',
        label: 'Web search + fetch',
        short: 'Web search',
        blurb: 'Search the web and fetch page contents.',
        risk: 'low',
        gating: 'declare',
    },
    webview: {
        id: 'webview',
        label: 'Open web windows (restricted to its allowlist)',
        short: 'Open web windows (limited to its allowlist)',
        blurb: 'Open real web windows, restricted to the sites it lists — enforced by the OS.',
        risk: 'high',
        gating: 'allowlist',
        allowlistField: 'webviewAllowlist',
    },
    notifications: {
        id: 'notifications',
        label: 'Notifications',
        short: 'Notifications',
        blurb: 'Show system notifications (banners in the macOS Notification Center).',
        // Stricter posture (Phase 0 trust model §2, D3): prompts on first use.
        risk: 'low',
        gating: 'prompt',
    },
    clipboardRead: {
        id: 'clipboardRead',
        label: 'Read the clipboard',
        short: 'Clipboard read',
        blurb: 'Read whatever you last copied to your clipboard.',
        // Owner policy, revised 2026-07-22: clipboard is a low-friction convenience,
        // NOT an install-time warning or a first-use prompt — only genuine
        // machine/data-access risks (terminal, files, notifications) interrupt the
        // user. So clipboard is `declare` (silent). Read is still the more sensitive
        // half (it can see a copied password) → 'medium' risk, surfaced in the
        // per-app Permissions modal where the user can turn it off any time.
        risk: 'medium',
        gating: 'declare',
    },
    clipboardWrite: {
        id: 'clipboardWrite',
        label: 'Copy to the clipboard',
        short: 'Clipboard write',
        blurb: 'Place text on your clipboard so you can paste it elsewhere.',
        // Owner policy, revised 2026-07-22: a convenience, not a security risk —
        // installs + runs silently (`declare`), toggleable any time in the per-app
        // Permissions modal.
        risk: 'low',
        gating: 'declare',
    },
    hostHttp: {
        id: 'hostHttp',
        label: 'Reach the internet (its listed sites, plus per-request approval for others)',
        short: 'Network access (allowlist + per-request approval)',
        blurb: 'Make network requests to the sites it lists — other hosts ask you per request, and never your private network (OS-enforced, SSRF-guarded).',
        // `allowlist`-gated like webview: the manifest httpAllowlist IS the boundary
        // (shown in the Permissions modal + enforced in Rust), so no per-call prompt
        // for declared hosts. Undeclared hosts prompt per request (scoped to the
        // host; "Allow always" persists) — the complete-version flow.
        risk: 'high',
        gating: 'allowlist',
        allowlistField: 'httpAllowlist',
    },
    globalShortcut: {
        id: 'globalShortcut',
        label: 'Global keyboard shortcuts',
        short: 'Global shortcuts',
        blurb: 'Register system-wide keyboard shortcuts (from the list it declares) that fire even when the app is not focused.',
        // A system-wide hotkey is a real OS effect worth a heads-up (like
        // notifications) — the first registration of each accelerator prompts.
        // `allowlistField: shortcuts` shows the declared accelerators on the install
        // screen + in the Permissions modal (the field is a declared set, not a
        // Rust-enforced network boundary — gating stays `prompt`).
        risk: 'medium',
        gating: 'prompt',
        allowlistField: 'shortcuts',
    },
    openExternal: {
        id: 'openExternal',
        label: 'Open links in your browser',
        short: 'Open external links',
        blurb: 'Open web links (its listed sites) in your default browser, and mailto: links in your mail app — never local files.',
        // `allowlist`-gated like webview: the manifest openExternalAllowlist + the
        // http/https/mailto scheme restriction ARE the boundary (enforced in Rust),
        // so no per-call prompt; shown + toggleable in the Permissions modal.
        risk: 'medium',
        gating: 'allowlist',
        allowlistField: 'openExternalAllowlist',
    },
    background: {
        id: 'background',
        label: 'Background execution',
        short: 'Background tasks (run while its window is closed)',
        blurb: 'Run scheduled tasks in the background — even while its window is closed — for as long as ChatOSS is open.',
        // Genuine "runs while you're not looking" power (Phase 3 §7): grouped with
        // terminal/files/notifications as a prompt-gated, install-disclosed risk.
        // Not `allowlistField` — the declared set is objects (backgroundTasks), not a
        // string[]; installDisclosureLines lists their schedules as a special case.
        risk: 'high',
        gating: 'prompt',
    },
    documents: {
        id: 'documents',
        label: 'Generate documents',
        short: 'Generate PDF/Word/Excel/PPT/images',
        blurb: 'Create real PDF, Word, Excel, PowerPoint, JPG, and PNG files through the OS — no vendored libraries.',
        // A pure convenience: the OS builds the document bytes (it bundles
        // jspdf/xlsx/docx/pptxgenjs), so an app needs no npm vendoring and no build
        // step to export. There is no machine access and no network — the bytes
        // stay in the app's sandbox until the app writes them via the File API —
        // so it is a low-risk, declare-only capability (silent; toggleable any time
        // in the per-app Permissions modal). Owner decision 2026-07-22 parity with
        // clipboard/chat/web: conveniences don't interrupt the user.
        risk: 'low',
        gating: 'declare',
    },
    boards: {
        id: 'boards',
        label: 'Manage Kanban boards',
        short: 'Kanban boards (read/create/move/update/delete boards & cards)',
        blurb: "Read your Kanban boards and create, move, update, or delete their boards, cards, and columns — the same boards the Kanban section uses.",
        // Read/write access to the user's own Kanban data. It touches no machine
        // resources and no network — the boards live in the local store. An app
        // can create/move/update/delete boards, cards, and columns the user has,
        // mirroring the Kanban section's own actions. So it is a low-risk,
        // declare-only capability (silent; toggleable any time in the per-app
        // Permissions modal), parity with clipboard/chat/web/documents: a
        // convenience that doesn't interrupt the user. The manifest declaration
        // (shown on the install screen) IS the consent.
        risk: 'low',
        gating: 'declare',
    },
    sqlite: {
        id: 'sqlite',
        label: 'SQLite database',
        short: 'Private SQLite database',
        blurb: 'Create and query its own private SQLite database files — stored per-app, never shared with other apps.',
        // The app's OWN private storage (like scopedData): files live under
        // <app-data-dir>/app-dbs/<app-id>/ and no other app can open them. No
        // machine resources, no network, no shared data — so it is a low-risk,
        // declare-only capability (silent; toggleable any time in the per-app
        // Permissions modal), parity with scopedData/chatApi. The manifest
        // declaration (shown on the install screen) IS the consent, and every
        // Rust command re-verifies the installed manifest declares it.
        risk: 'low',
        gating: 'declare',
    },
    drive: {
        id: 'drive',
        label: 'ChatOSS Drive storage',
        short: 'Its own folder in ChatOSS Drive',
        blurb: 'Create files and folders in its own ChatOSS Drive container \u2014 visible to you in the Files app, never readable by other apps.',
        // The app's OWN container under <app-data-dir>/drive/<app-id>/. Same
        // trust shape as sqlite: private per-app storage, no machine resources,
        // no network, nothing shared \u2014 so it is low-risk and declare-only
        // (silent, toggleable any time in the per-app Permissions modal), and
        // the Rust side re-confines every path to the container regardless of
        // what the app asks for. 🔴 This is NOT the user's disk: that is
        // `fileAccess` + a folder picker. Drive is ChatOSS-managed storage the
        // user browses in the Files app. See docs/drive-design.md §1.
        risk: 'low',
        gating: 'declare',
    },
    driveShared: {
        id: 'driveShared',
        label: 'Shared ChatOSS Drive space',
        short: 'The SHARED Drive space (all apps)',
        blurb: 'Read and write the shared ChatOSS Drive space that every app can see \u2014 not just its own private container.',
        // Crossing out of its own container is a real escalation: the shared
        // space is how apps hand files to each other, so anything written there
        // is readable by any other app that also holds this capability, and
        // anything already there is readable by THIS app. Prompt-gated on first
        // use, unlike the private `drive` container above.
        risk: 'medium',
        gating: 'prompt',
    },
    appInstall: {
        id: 'appInstall',
        label: 'Install apps into ChatOSS',
        short: 'Install .aip apps (publish)',
        blurb: 'Package a folder it picked into a .aip and install it into your ChatOSS — the installed app\u2019s own permission disclosure still shows before it lands.',
        // A real escalation: this app can put NEW apps (with their own
        // capabilities) into the OS. Prompt-gated on first use, and the
        // escalation is NEVER auto-allowed even for a trusted app
        // (TRUST_EXCLUDED). The installed app's own install disclosure is a
        // second, independent consent — the user approves the new app's
        // permissions before it lands.
        risk: 'high',
        gating: 'prompt',
    },
    preview: {
        id: 'preview',
        label: 'Live app previews',
        short: 'Preview .aip apps (sandboxed)',
        blurb: 'Mount a sandboxed live preview of an app folder it picked, with the full ChatOSS bridge — the previewed app\u2019s own manifest bounds what it can do.',
        // The preview runs the folder's code in the SAME sandboxed runtime a
        // docked .aip uses, and the previewed app's OWN manifest bounds its
        // capabilities (the bridge is built per-manifest). The previewing app
        // only picks WHICH folder to preview — so this is a medium-risk,
        // prompt-gated capability (first use prompts; toggleable in the
        // Permissions modal).
        risk: 'medium',
        gating: 'prompt',
    },
    proposeTask: {
        id: 'proposeTask',
        label: 'Propose follow-up tasks',
        short: 'Propose tasks (Start chips)',
        blurb: 'Suggest follow-up tasks as dismissible Start chips in the top-right corner — nothing runs until you click Start.',
        // The chip is INERT until the user clicks Start (which spins off a
        // fresh Code chat — the user's explicit action). The app only suggests,
        // so this is a low-risk, declare-only capability (silent; toggleable in
        // the per-app Permissions modal), parity with boards/documents.
        risk: 'low',
        gating: 'declare',
    },
    secrets: {
        id: 'secrets',
        label: 'Keychain secrets',
        short: 'Keychain secrets (its own)',
        blurb: 'Store and read its own secrets (server keys, tokens) in your OS keychain — per-app namespaced, never readable by other apps.',
        // The app's OWN secrets in the OS keychain (macOS Keychain / Windows
        // Credential Manager / Linux Secret Service). Per-app namespaced by the
        // host, so no other app can read them; values never touch SQLite or
        // localStorage. No machine resources, no network, no shared data — a
        // low-risk, declare-only capability (silent; toggleable in the per-app
        // Permissions modal), parity with sqlite/scopedData.
        risk: 'low',
        gating: 'declare',
    },
    mcp: {
        id: 'mcp',
        label: 'MCP client (connect to MCP servers)',
        short: 'MCP client (servers)',
        blurb: 'Connect to MCP servers (HTTP or local stdio) on the OS substrate — each server host and each command asks you first.',
        // An MCP client can spawn processes (stdio servers) and reach network
        // hosts (HTTP servers) — full machine access in both directions. So it
        // is prompt-gated per server host (httpRequest) and per command prefix
        // (stdioStart), like terminal + hostHttp combined. The user's explicit
        // approval of a URL is the guard for local hosts (local MCP servers are
        // legitimate, so there is no blanket SSRF block here).
        risk: 'high',
        gating: 'prompt',
    },
};

/** Every declarable capability id (runtime list derived from the registry). */
export const ALL_CAPABILITIES = Object.keys(CAPABILITIES) as AppCapability[];

/** Type guard: is this string a real, declarable capability? */
export const isAppCapability = (value: unknown): value is AppCapability =>
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(CAPABILITIES, value);

// ── Pseudo-capabilities ────────────────────────────────────────────────────
// Labels the approval flow shows that are NOT manifest-declarable capabilities:
// per-key data-store writes, per-tool registrations, and the update-diff prompt.
// They live here so ApprovalModal has ONE label source.

export const PSEUDO_CAPABILITY_LABELS: Record<string, string> = {
    dataStore: 'Global Data Store',
    toolsStore: 'Global Tools Store',
    'app-update': 'App update — new permissions',
    'app-install': 'Install app',
};

/** The label to show for any capability or pseudo-capability id. */
export const capabilityLabel = (id: string): string =>
    (isAppCapability(id) ? CAPABILITIES[id].label : undefined) ?? PSEUDO_CAPABILITY_LABELS[id] ?? id;

/** Compact wording for the update-diff list. */
export const capabilityShort = (id: string): string =>
    (isAppCapability(id) ? CAPABILITIES[id].short : undefined) ?? id;

/** Does this capability prompt in-context (the caps a trusted app auto-grants)? */
export const isPromptGated = (id: AppCapability): boolean => CAPABILITIES[id].gating === 'prompt';

// ── Install-disclosure copy ─────────────────────────────────────────────────
// Plain-language lines describing everything an external app requests, for the
// install consent screen (approvals.requestInstallConsent). Sourced entirely
// from the registry + manifest so it stays honest as capabilities are added.

export interface DisclosureLine {
    /** Short heading (e.g. the capability label). */
    title: string;
    /** One-line explanation. */
    detail: string;
    risk: CapabilityRisk;
}

/** Display name of a built-in dock module for the supersede disclosure line
 *  ("Replaces the built-in Code app"). Every SUPERSEDABLE_MODULES id is a plain
 *  lowercase word whose label is its capitalisation, so this needs no table to
 *  drift out of sync with the dock. */
const builtInModuleLabel = (module: string): string =>
    module.charAt(0).toUpperCase() + module.slice(1);

export const installDisclosureLines = (manifest: AppManifest): DisclosureLine[] => {
    const lines: DisclosureLine[] = [];
    for (const cap of manifest.capabilities ?? []) {
        if (!isAppCapability(cap)) continue;
        const meta = CAPABILITIES[cap];
        // Owner policy, revised 2026-07-22: the install screen is a SECURITY
        // WARNING, not a feature list — surface ONLY capabilities that actually gate
        // the user (gating === 'prompt': terminal, files, notifications). Low-risk
        // conveniences (clipboard, web windows, chat/search) install silently and
        // are viewable + toggleable any time in the per-app Permissions modal. If an
        // app requests nothing prompt-gated, no install screen shows at all.
        if (meta.gating !== 'prompt') continue;
        let detail = meta.blurb;
        // Allowlist-style capabilities: show the exact hosts the app is bounded to.
        if (meta.allowlistField) {
            const list = (manifest[meta.allowlistField] as unknown as string[]) ?? [];
            if (Array.isArray(list) && list.length > 0) {
                detail += ` Allowed: ${list.join(', ')}.`;
            }
        }
        // Background tasks aren't a string[] allowlist — spell out the declared
        // schedules so the install screen is honest about what runs unattended.
        if (cap === 'background') {
            const tasks = manifest.backgroundTasks ?? [];
            if (tasks.length > 0) {
                detail += ` Tasks: ${tasks
                    .map((t) => `${t.name || t.id} (${describeTrigger(t.trigger)})`)
                    .join(', ')}.`;
            }
        }
        lines.push({ title: meta.label, detail, risk: meta.risk });
    }
    for (const req of manifest.dataStoreRequests ?? []) {
        lines.push({
            title: `Share data "${req.key}"`,
            detail: `${req.what} — ${req.why}`,
            risk: 'medium',
        });
    }
    for (const req of manifest.toolsStoreRequests ?? []) {
        lines.push({
            title: `Publish AI tool "${req.toolName}"`,
            detail: `${req.description} — available to your other apps' agents while this app is open.`,
            risk: 'medium',
        });
    }
    for (const exp of manifest.apiExports ?? []) {
        lines.push({
            title: `Serve API "${exp.name}" to other apps`,
            detail: `${exp.description} — ${exp.why}`,
            risk: 'medium',
        });
    }
    // 🔴 apiRequests: describeApiRequest owns the copy (appManifest.ts, next to
    // apiRequestAllows). Hand-rolling it here rendered the WILDCARD grant — the
    // broadest in the system, "may call ANY installed app's API" — as an
    // indistinguishable `Call the API of "*"` line at medium risk.
    for (const req of manifest.apiRequests ?? []) {
        lines.push(describeApiRequest(req));
    }
    // 🔴 supersedes: an app REPLACING a built-in section is the single most
    // consequential thing an install can do (the user's Code/Kanban pill now
    // opens third-party code), and the install screen said nothing about it.
    lines.push(...supersedeDisclosureLines(manifest, builtInModuleLabel));
    // Highest risk first — the install screen is a security warning, so the
    // wildcard-API and supersede lines must never sit below a medium-risk
    // data-key line. Array.prototype.sort is stable, so same-risk lines keep the
    // order above (capabilities, data keys, tools, exports, requests, supersedes).
    const rank: Record<CapabilityRisk, number> = { high: 0, medium: 1, low: 2 };
    return lines.sort((a, b) => rank[a.risk] - rank[b.risk]);
};
