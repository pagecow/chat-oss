// apiExplorerIndex — the pure model behind the API Explorer section.
//
// Turns the four live sources into ONE flat, searchable index of entries, then
// filters and groups them. No React, no I/O, no bridge — so all of it is
// testable in a bare `npx tsx` run (apiExplorerIndex.test.ts).
//
// 🔴 WHY THIS IS A BUILT-IN AND NOT A .aip APP. It was first built as a .aip
// app, on the reasoning that a tool showing what the platform offers should be
// built on that platform. The owner's rule is the better one: an app that
// INSPECTS OR ADMINISTERS THE OS ITSELF belongs in the OS. A system app has no
// business asking the sandbox for permission to describe the sandbox, and as a
// built-in it reads its four sources DIRECTLY — PLATFORM_API_REGISTRY,
// listAppApis(), getGlobalTools(), detectPlatform() — instead of round-tripping
// through window.chatoss and needing a wildcard `apiRequests` grant to do it.
// .aip is for apps that do user WORK (Code, Create, Kanban, Connect).

import type { PlatformNamespaceDoc, PlatformMethodDoc } from '../lib/platformApi';
import type { AppApiListing } from '../lib/appToAppApi';
import type { ToolDefinition } from '../lib/ollama';

/** Which of the four sources an entry came from. */
export type EntrySource = 'platform' | 'app' | 'tool' | 'machine';

export interface MachineInfo {
    name: string;
    version: string;
    os: string;
    arch?: string;
    osVersion?: string;
}

/** What "Try it" can do for an entry, or null when it must not be offered. */
export type TryIt =
    | { kind: 'platform'; namespaceId: string; methodName: string }
    | { kind: 'appApi'; appId: string; methodName: string }
    | null;

export interface ApiEntry {
    id: string;
    source: EntrySource;
    /** Groups entries under one heading in the list. */
    groupId: string;
    groupLabel: string;
    title: string;
    description: string;
    signature?: string;
    /** The capability an app must declare, or null for none. */
    capability: string | null;
    headless: boolean;
    prompts: boolean;
    mutating: boolean;
    tryIt: TryIt;
    /** Extra facts the detail pane renders (app id, running state, params…). */
    detail?: Record<string, string | boolean | undefined>;
}

export interface IndexSources {
    platformNamespaces?: PlatformNamespaceDoc[] | null;
    appListings?: AppApiListing[] | null;
    globalTools?: ToolDefinition[] | null;
    machineInfo?: MachineInfo | null;
}

// ── building ────────────────────────────────────────────────────────────────

const platformEntries = (namespaces: PlatformNamespaceDoc[]): ApiEntry[] => {
    const out: ApiEntry[] = [];
    for (const ns of namespaces) {
        for (const method of ns.methods ?? []) {
            // 🔴 A method's OWN capability wins, and `null` on the method means
            // "no capability" even when the namespace has one — so check for the
            // key's presence, never truthiness (see platformApi.ts).
            const capability = Object.prototype.hasOwnProperty.call(method, 'capability')
                ? ((method as PlatformMethodDoc).capability ?? null)
                : (ns.capability ?? null);
            out.push({
                id: `platform:${ns.id}.${method.name}`,
                source: 'platform',
                groupId: `platform:${ns.id}`,
                groupLabel: ns.title,
                title: `${ns.id}.${method.name}`,
                description: method.description,
                signature: method.signature,
                capability,
                headless: !!method.headless,
                prompts: !!method.prompts,
                mutating: !!method.mutating,
                // Only READ-ONLY platform methods get a Try it button. Running a
                // mutating call from a docs browser is not a feature.
                tryIt: method.mutating ? null : { kind: 'platform', namespaceId: ns.id, methodName: method.name },
                detail: { Namespace: ns.id, Purpose: ns.purpose },
            });
        }
    }
    return out;
};

const appEntries = (listings: AppApiListing[]): ApiEntry[] => {
    const out: ApiEntry[] = [];
    for (const listing of listings) {
        const groupId = `app:${listing.appId}`;
        const groupLabel = listing.name || listing.appId;
        out.push({
            id: `${groupId}:overview`,
            source: 'app',
            groupId,
            groupLabel,
            title: groupLabel,
            description: listing.builtIn
                ? 'A built-in ChatOSS service. Always available; booted on demand to answer a call.'
                : 'An installed app. Answers calls even when closed — the OS boots it headless.',
            capability: null,
            headless: true,
            prompts: false,
            mutating: false,
            tryIt: null,
            detail: {
                'App id': listing.appId,
                Version: listing.version,
                'Built-in': !!listing.builtIn,
                Running: !!listing.running,
                Exports: String((listing.exports ?? []).length),
                Requests: String((listing.requests ?? []).length),
            },
        });
        for (const exp of listing.exports ?? []) {
            out.push({
                id: `${groupId}.${exp.name}`,
                source: 'app',
                groupId,
                groupLabel,
                title: `${listing.appId}.${exp.name}`,
                description: exp.description || 'No description provided by the app.',
                capability: null,
                headless: true,
                prompts: false,
                // An app export has no machine-readable mutating flag, so we
                // cannot know — treat it as mutating and withhold Try it rather
                // than firing someone else's write from a docs browser.
                mutating: true,
                tryIt: null,
                detail: {
                    'App id': listing.appId,
                    'Also a global tool': !!exp.tools,
                    Why: exp.why,
                },
            });
        }
    }
    return out;
};

/** Group a registered global tool by how it got there — the name is the only
 *  signal available, and it is a reliable one: app exports are dotted, and the
 *  Connect app prefixes every MCP tool. */
export const classifyToolName = (name: string): string => {
    if (name.includes('.')) return 'App-exported tools';
    if (name.startsWith('mcp_')) return 'MCP tools (via Connect)';
    return 'Other registered tools';
};

const toolEntries = (defs: ToolDefinition[]): ApiEntry[] => {
    const out: ApiEntry[] = [];
    for (const def of defs) {
        const fn = def?.function;
        if (!fn?.name) continue;
        const props = (fn.parameters?.properties ?? {}) as Record<string, unknown>;
        const required: string[] = Array.isArray(fn.parameters?.required) ? fn.parameters.required : [];
        const names = Object.keys(props);
        const group = classifyToolName(fn.name);
        out.push({
            id: `tool:${fn.name}`,
            source: 'tool',
            groupId: `tool:${group}`,
            groupLabel: group,
            title: fn.name,
            description: fn.description || 'No description.',
            signature: names.length
                ? `(${names.map((p) => `${p}${required.includes(p) ? '' : '?'}`).join(', ')})`
                : '()',
            capability: null,
            headless: true,
            prompts: false,
            mutating: true,
            tryIt: null,
            detail: { Parameters: names.length ? names.join(', ') : 'none', Required: required.join(', ') || 'none' },
        });
    }
    return out;
};

const machineEntries = (info: MachineInfo | null | undefined): ApiEntry[] => {
    if (!info) return [];
    return [
        {
            id: 'machine:info',
            source: 'machine',
            groupId: 'machine',
            groupLabel: 'This Machine',
            title: 'This Machine',
            description: [info.name, info.version].filter(Boolean).join(' '),
            capability: null,
            headless: true,
            prompts: false,
            mutating: false,
            tryIt: null,
            detail: { Name: info.name, Version: info.version, OS: info.os, Arch: info.arch, 'OS version': info.osVersion },
        },
    ];
};

/** The flat, unified index. Any source may be missing — a partial load still
 *  renders everything else, which matters because these four load separately. */
export const buildIndex = (sources: IndexSources): ApiEntry[] => [
    ...platformEntries(sources.platformNamespaces ?? []),
    ...appEntries(sources.appListings ?? []),
    ...toolEntries(sources.globalTools ?? []),
    ...machineEntries(sources.machineInfo),
];

// ── search + filter ─────────────────────────────────────────────────────────

/** Free-text match over name, description, group, capability and signature.
 *  Case-insensitive substring — right for hundreds of methods, not thousands. */
export const matchesQuery = (entry: ApiEntry, query: string): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [entry.title, entry.description, entry.groupLabel, entry.capability, entry.signature]
        .filter((v): v is string => typeof v === 'string')
        .join(' \n ')
        .toLowerCase()
        .includes(q);
};

export type SourceFilter = 'all' | EntrySource;

export const filterEntries = (entries: ApiEntry[], query: string, source: SourceFilter): ApiEntry[] =>
    entries.filter((e) => (source === 'all' || e.source === source) && matchesQuery(e, query));

export interface EntryGroup {
    groupId: string;
    groupLabel: string;
    source: EntrySource;
    entries: ApiEntry[];
}

/** Group in first-seen order, so the list keeps buildIndex's deliberate
 *  ordering (platform → apps → tools → machine) instead of sorting it away. */
export const groupEntries = (entries: ApiEntry[]): EntryGroup[] => {
    const groups: EntryGroup[] = [];
    const byId = new Map<string, EntryGroup>();
    for (const entry of entries) {
        let group = byId.get(entry.groupId);
        if (!group) {
            group = { groupId: entry.groupId, groupLabel: entry.groupLabel, source: entry.source, entries: [] };
            byId.set(entry.groupId, group);
            groups.push(group);
        }
        group.entries.push(entry);
    }
    return groups;
};

/** The label shown above each source's groups in the list. */
export const SOURCE_LABEL: Record<EntrySource, string> = {
    platform: 'Platform APIs',
    app: 'App APIs',
    tool: 'Global tools',
    machine: 'This machine',
};

/** A copy-pasteable call for an entry, for the detail pane's snippet. */
export const snippetFor = (entry: ApiEntry): string => {
    if (entry.source === 'platform') {
        const args = entry.signature && !entry.signature.startsWith('()') ? '/* … */' : '';
        return `const result = await window.chatoss.${entry.title}(${args});\nconsole.log(result);`;
    }
    if (entry.source === 'app') {
        const dot = entry.title.lastIndexOf('.');
        if (dot === -1) return `// ${entry.title} — see its exported methods below.`;
        const appId = entry.title.slice(0, dot);
        const method = entry.title.slice(dot + 1);
        return [
            `// app.json: { "apiRequests": [{ "appId": "${appId}", "methods": ["${method}"], "why": "…" }] }`,
            `const result = await window.chatoss.apps.call('${appId}', '${method}', {});`,
        ].join('\n');
    }
    if (entry.source === 'tool') {
        return `// "${entry.title}" is advertised to the model as a tool — it is\n// called by the agent, not by your code.`;
    }
    return `const info = await window.chatoss.platform.info();\nconsole.log(info);`;
};
