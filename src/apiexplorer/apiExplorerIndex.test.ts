// Run: npx tsx src/apiexplorer/apiExplorerIndex.test.ts
//
// Behaviour tests for the API Explorer's model, plus one that matters more than
// the rest: the Explorer is held against the REAL PLATFORM_API_REGISTRY, so a
// namespace added to the platform can never be invisible in the tool whose whole
// job is to show the platform.

import assert from 'node:assert/strict';
import {
    buildIndex,
    filterEntries,
    groupEntries,
    matchesQuery,
    classifyToolName,
    snippetFor,
    type ApiEntry,
} from './apiExplorerIndex';
import { PLATFORM_API_REGISTRY } from '../lib/platformApi';

let failures = 0;
const check = (name: string, fn: () => void): void => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
};

const find = (entries: ApiEntry[], id: string): ApiEntry => {
    const hit = entries.find((e) => e.id === id);
    assert.ok(hit, `no entry with id ${id}`);
    return hit;
};

console.log('apiExplorerIndex — the real platform registry');

check('every platform namespace and method appears in the index', () => {
    const entries = buildIndex({ platformNamespaces: PLATFORM_API_REGISTRY });
    const expected = PLATFORM_API_REGISTRY.reduce((n, ns) => n + (ns.methods?.length ?? 0), 0);
    assert.equal(entries.length, expected, 'one entry per documented method');
    assert.ok(expected > 100, `the registry should document the whole surface, got ${expected}`);
    for (const ns of PLATFORM_API_REGISTRY) {
        assert.ok(
            entries.some((e) => e.groupId === `platform:${ns.id}`),
            `namespace "${ns.id}" is missing from the index — it would be invisible in the Explorer`,
        );
    }
});

check('a method capability of null overrides a non-null namespace capability', () => {
    // documents.base64ToBytes / clipboard splits rely on this; truthiness checks
    // get it wrong, which is why the model checks for the KEY.
    const ns = {
        id: 'demo',
        title: 'Demo',
        purpose: 'p',
        capability: 'sqlite',
        methods: [
            { name: 'needsIt', signature: '()', description: 'd', headless: true, prompts: false, mutating: false },
            { name: 'freeOne', signature: '()', description: 'd', headless: true, prompts: false, mutating: false, capability: null },
        ],
    };
    const entries = buildIndex({ platformNamespaces: [ns as never] });
    assert.equal(find(entries, 'platform:demo.needsIt').capability, 'sqlite', 'inherits the namespace capability');
    assert.equal(find(entries, 'platform:demo.freeOne').capability, null, 'an explicit null must win');
});

console.log('apiExplorerIndex — Try it is offered only where it is safe');

check('read-only platform methods get Try it; mutating ones never do', () => {
    const ns = {
        id: 'demo',
        title: 'Demo',
        purpose: 'p',
        methods: [
            { name: 'read', signature: '()', description: 'd', headless: true, prompts: false, mutating: false },
            { name: 'write', signature: '()', description: 'd', headless: true, prompts: false, mutating: true },
        ],
    };
    const entries = buildIndex({ platformNamespaces: [ns as never] });
    assert.ok(find(entries, 'platform:demo.read').tryIt, 'a read-only method is safe to run');
    assert.equal(find(entries, 'platform:demo.write').tryIt, null, 'a mutating method must NOT be runnable from a docs browser');
});

check('an app-exported method is never runnable (no mutating flag exists for it)', () => {
    const entries = buildIndex({
        appListings: [
            {
                appId: 'com.x.notes',
                name: 'Notes',
                version: '1.0.0',
                installed: true,
                builtIn: false,
                running: false,
                exports: [{ name: 'deleteAll', description: 'Wipes everything.' }],
                requests: [],
            } as never,
        ],
    });
    const exported = find(entries, 'app:com.x.notes.deleteAll');
    assert.equal(exported.tryIt, null, 'we cannot know it is safe, so we must not offer to run it');
    assert.equal(exported.mutating, true, 'unknown must be treated as mutating');
});

console.log('apiExplorerIndex — tools, grouping, search');

check('tool names are classified by how they were registered', () => {
    assert.equal(classifyToolName('com.x.notes.getNotes'), 'App-exported tools');
    assert.equal(classifyToolName('mcp_github_search'), 'MCP tools (via Connect)');
    assert.equal(classifyToolName('read_file'), 'Other registered tools');
});

check('a tool signature marks optional params with ?', () => {
    const entries = buildIndex({
        globalTools: [
            {
                type: 'function',
                function: {
                    name: 'read_file',
                    description: 'Read a file.',
                    parameters: { type: 'object', properties: { path: {}, limit: {} }, required: ['path'] },
                },
            } as never,
        ],
    });
    assert.equal(find(entries, 'tool:read_file').signature, '(path, limit?)');
});

check('groups keep buildIndex order: platform, then apps, then tools, then machine', () => {
    const entries = buildIndex({
        platformNamespaces: PLATFORM_API_REGISTRY.slice(0, 1),
        appListings: [{ appId: 'a.b', name: 'B', version: '1', installed: true, builtIn: false, running: false, exports: [], requests: [] } as never],
        globalTools: [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: { type: 'object', properties: {}, required: [] } } } as never],
        machineInfo: { name: 'ChatOSS', version: '1.0.0', os: 'macos' },
    });
    assert.deepEqual(
        groupEntries(entries).map((g) => g.source),
        ['platform', 'app', 'tool', 'machine'],
    );
});

check('search matches names, descriptions and capabilities, case-insensitively', () => {
    const entry = buildIndex({ platformNamespaces: PLATFORM_API_REGISTRY })[0];
    assert.ok(matchesQuery(entry, ''), 'an empty query matches everything');
    assert.ok(matchesQuery(entry, entry.title.toUpperCase()), 'case-insensitive on the name');
    assert.ok(!matchesQuery(entry, 'zzz-not-a-real-token-zzz'));
});

check('the source filter narrows to one source', () => {
    const entries = buildIndex({
        platformNamespaces: PLATFORM_API_REGISTRY.slice(0, 1),
        machineInfo: { name: 'ChatOSS', version: '1.0.0', os: 'macos' },
    });
    assert.ok(filterEntries(entries, '', 'machine').every((e) => e.source === 'machine'));
    assert.equal(filterEntries(entries, '', 'machine').length, 1);
    assert.equal(filterEntries(entries, '', 'all').length, entries.length);
});

console.log('apiExplorerIndex — snippets');

check('an app-API snippet includes the apiRequests declaration the caller needs', () => {
    const entries = buildIndex({
        appListings: [
            { appId: 'com.x.notes', name: 'Notes', version: '1', installed: true, builtIn: false, running: false, exports: [{ name: 'getNotes' }], requests: [] } as never,
        ],
    });
    const snippet = snippetFor(find(entries, 'app:com.x.notes.getNotes'));
    assert.match(snippet, /apiRequests/, 'without the declaration the call is refused, so the snippet must show it');
    assert.match(snippet, /apps\.call\('com\.x\.notes', 'getNotes'/);
});

check('a platform snippet calls through window.chatoss', () => {
    const entries = buildIndex({ platformNamespaces: PLATFORM_API_REGISTRY });
    const snippet = snippetFor(entries[0]);
    assert.match(snippet, /window\.chatoss\./);
});

if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
}
console.log('\nall apiExplorerIndex checks passed');
