// Run: npx tsx src/docs/capabilitiesMatrix.test.ts
//
// Locks the capability-matrix page's data flow: the docs search corpus
// (src/docs/docsIndex.ts) builds its "capabilities" page markdown from the LIVE
// capabilities.ts registry (the single source of truth), so the docs can never
// drift from what the OS enforces. This test pins three things:
//   1. The generated markdown lists EVERY capability in CAPABILITIES (by id AND
//      label) — a capability added to the registry but missed by the page would
//      fail here, not ship silently.
//   2. The generated markdown lists every manifest-only declaration the page
//      documents (webviewAllowlist, httpAllowlist, … apiRequests).
//   3. The search_docs tool (searchDocs) actually discovers the new page for
//      capability-focused queries, and returns a targeted excerpt for a
//      per-capability query.
//
// The in-app React page (DocsSection.tsx::renderCapabilities) renders from the
// same CAPABILITIES object via Object.values(...).map — type-checked by tsc and
// verified clean by `npx tsc --noEmit`; this test covers the data layer both
// pages share.

import assert from 'node:assert/strict';
import { CAPABILITIES } from '../lib/capabilities';
import { DOCS_PAGES, searchDocs } from './docsIndex';

let failures = 0;
const ok = (cond: boolean, msg: string) => {
    try {
        assert.ok(cond, msg);
        console.log(`  ✓ ${msg}`);
    } catch (e) {
        console.log(`  ✗ ${msg}`);
        console.log(`    ${(e as Error).message}`);
        failures += 1;
    }
};

console.log('capabilitiesMatrix — the docs corpus is built from the registry');
const page = DOCS_PAGES.find((p) => p.id === 'capabilities');
ok(page !== undefined, 'DOCS_PAGES has a "capabilities" entry');
if (page) {
    // Every capability id + label appears in the generated markdown.
    for (const cap of Object.values(CAPABILITIES)) {
        ok(
            page.markdown.includes(`### \`${cap.id}\``),
            `markdown has a ### section for capability "${cap.id}"`,
        );
        ok(page.markdown.includes(cap.label), `markdown includes the label for "${cap.id}"`);
    }
    // Every manifest-only declaration the page documents appears in the markdown.
    const declarations = [
        'webviewAllowlist',
        'httpAllowlist',
        'openExternalAllowlist',
        'shortcuts',
        'terminalCommandPrefixes',
        'backgroundTasks',
        'scopedDataKeys',
        'scopedTools',
        'dataStoreRequests',
        'toolsStoreRequests',
        'apiExports',
        'apiRequests',
    ];
    for (const field of declarations) {
        ok(
            page.markdown.includes(`### \`${field}\``),
            `markdown has a manifest-only declaration section for "${field}"`,
        );
    }
    ok(
        page.keywords.toLowerCase().includes('matrix'),
        'the "capabilities" page keywords include "matrix"',
    );
}

console.log('\ncapabilitiesMatrix — search_docs discovers the page');
const rMatrix = searchDocs('capabilities matrix');
ok(
    rMatrix.some((r) => r.title.toLowerCase().includes('capability matrix')),
    'searchDocs("capabilities matrix") returns the matrix page',
);
const rAllowlist = searchDocs('hostHttp allowlist');
ok(
    rAllowlist.some((r) => r.title.toLowerCase().includes('capability matrix')),
    'searchDocs("hostHttp allowlist") returns the matrix page',
);
const rTerminal = searchDocs('terminal capability');
ok(
    rTerminal.some((r) => r.excerpt.toLowerCase().includes('terminal')),
    'searchDocs("terminal capability") returns an excerpt mentioning terminal',
);

if (failures > 0) {
    console.log(`\n${failures} capabilitiesMatrix assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll capabilitiesMatrix tests passed.');