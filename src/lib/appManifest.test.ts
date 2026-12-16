// Run: npx tsx src/lib/appManifest.test.ts
//
// Locks the "sqlite" capability end to end on the JS side: the manifest union
// accepts it, validateManifest/normalizeManifest handle it, the capability
// registry (capabilities.ts — the SSOT) describes it as declare-only, and the
// update capability-diff (manifestAdditions) flags it as an addition when an
// app update introduces it.

import assert from 'node:assert/strict';
import {
    API_WILDCARD,
    apiRequestAllows,
    apiRequestFor,
    compareAppVersions,
    describeApiRequest,
    hasCapability,
    isSupersedableModule,
    normalizeManifest,
    satisfiesMinVersion,
    supersedeClaimsOf,
    supersedeDisclosureLines,
    validateManifest,
    type AppManifest,
} from './appManifest';
import { ALL_CAPABILITIES, CAPABILITIES, capabilityLabel, installDisclosureLines, isAppCapability } from './capabilities';
import { manifestAdditions } from './externalApps';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const baseManifest = (): AppManifest => ({
    id: 'com.example.sqliteapp',
    name: 'SQLite App',
    version: '1.0.0',
    description: 'A test app.',
    entry: 'index.html',
    capabilities: ['sqlite'],
    dataStoreRequests: [],
    toolsStoreRequests: [],
    scopedDataKeys: [],
    scopedTools: [],
});

console.log('sqlite capability — manifest validation + normalization');
{
    const result = validateManifest(baseManifest());
    eq(result.valid, true, 'a manifest declaring "sqlite" validates');
    eq(result.errors.length, 0, 'no validation errors');

    // The union grew, not loosened — unknown capabilities are still rejected.
    const bad = validateManifest({ ...baseManifest(), capabilities: ['sqlite', 'madeUp'] });
    eq(bad.valid, false, 'an unknown capability alongside sqlite still fails');
    ok(
        bad.errors.some((e) => e.includes('Unknown capability "madeUp"')),
        'the error names the unknown capability',
    );

    // normalizeManifest fills defaults and keeps sqlite.
    const normalized = normalizeManifest({ ...baseManifest(), capabilities: undefined } as unknown as AppManifest);
    eq(normalized.capabilities.length, 0, 'missing capabilities normalize to []');
    const withCap = normalizeManifest(baseManifest());
    ok(
        Array.isArray(withCap.capabilities) && withCap.capabilities.includes('sqlite'),
        'sqlite survives normalization',
    );
    eq(hasCapability(withCap, 'sqlite'), true, 'hasCapability sees sqlite');
    eq(hasCapability(withCap, 'terminal'), false, 'hasCapability is negative for undeclared capabilities');
}

console.log('sqlite capability — registry (capabilities.ts SSOT)');
{
    ok(isAppCapability('sqlite'), 'isAppCapability accepts sqlite');
    ok(ALL_CAPABILITIES.includes('sqlite'), 'ALL_CAPABILITIES includes sqlite');
    eq(CAPABILITIES.sqlite.label, 'SQLite database', 'registry label');
    eq(CAPABILITIES.sqlite.gating, 'declare', 'declare-only (no approval prompt)');
    eq(CAPABILITIES.sqlite.risk, 'low', 'low risk');
    eq(capabilityLabel('sqlite'), 'SQLite database', 'capabilityLabel resolves from the registry');
    ok(CAPABILITIES.sqlite.blurb.length > 0, 'registry has a blurb');
}

console.log('sqlite capability — update capability-diff (manifestAdditions)');
{
    const installed: AppManifest = { ...baseManifest(), capabilities: ['chatApi'] };
    const incoming: AppManifest = { ...baseManifest(), capabilities: ['chatApi', 'sqlite'] };
    const added = manifestAdditions(installed, incoming);
    ok(added.capabilities.includes('sqlite'), 'an update adding sqlite flags it as an addition');
    eq(added.capabilities.length, 1, 'only sqlite is new');
    const same = manifestAdditions(incoming, incoming);
    eq(same.capabilities.length, 0, 'no additions when both versions declare sqlite');
}

console.log('terminalCommandPrefixes — manifest validation');
{
    const withTerminal = (prefixes: unknown): AppManifest => ({
        ...baseManifest(),
        capabilities: ['terminal'],
        terminalCommandPrefixes: prefixes as string[],
    });

    const good = validateManifest(withTerminal(['git', 'ls', 'grep', 'npm']));
    eq(good.valid, true, 'clean single-token prefixes validate');
    eq(good.errors.length, 0, 'no errors for clean prefixes');

    const spaced = validateManifest(withTerminal(['git status']));
    eq(spaced.valid, false, 'a prefix with a space is rejected');
    ok(
        spaced.errors.some((e) => e.includes('terminalCommandPrefixes[0]')),
        'the error names the offending entry',
    );

    const chained = validateManifest(withTerminal(['git;rm']));
    eq(chained.valid, false, 'a prefix with shell metacharacters is rejected');

    const empty = validateManifest(withTerminal(['']));
    eq(empty.valid, false, 'an empty prefix is rejected');

    const notArray = validateManifest(withTerminal('git'));
    eq(notArray.valid, false, 'a non-array value is rejected');

    // Declaring prefixes WITHOUT the terminal capability is allowed (ignored),
    // and declaring terminal WITHOUT prefixes is allowed (prompts per prefix).
    const noCap = validateManifest({ ...baseManifest(), terminalCommandPrefixes: ['git'] });
    eq(noCap.valid, true, 'prefixes without the terminal capability still validate (ignored)');
    const noPrefixes = validateManifest(withTerminal(undefined));
    eq(noPrefixes.valid, true, 'terminal without declared prefixes still validates (prompts per prefix)');
}

console.log('terminalCommandPrefixes — install disclosure shows the declared set');
{
    const manifest: AppManifest = {
        ...baseManifest(),
        capabilities: ['terminal'],
        terminalCommandPrefixes: ['git', 'ls', 'grep'],
    };
    const lines = installDisclosureLines(manifest);
    const terminalLine = lines.find((l) => l.title.includes('Terminal'));
    ok(terminalLine, 'the terminal capability appears on the install screen');
    ok(
        terminalLine?.detail.includes('git, ls, grep'),
        'the declared prefixes are disclosed: ' + (terminalLine?.detail ?? ''),
    );
}

console.log('appInstall capability — manifest union + registry');
{
    const manifest: AppManifest = { ...baseManifest(), capabilities: ['appInstall'] };
    const result = validateManifest(manifest);
    eq(result.valid, true, 'a manifest declaring "appInstall" validates');
    ok(isAppCapability('appInstall'), 'isAppCapability accepts appInstall');
    ok(ALL_CAPABILITIES.includes('appInstall'), 'ALL_CAPABILITIES includes appInstall');
    eq(CAPABILITIES.appInstall.gating, 'prompt', 'prompt-gated escalation');
    eq(CAPABILITIES.appInstall.risk, 'high', 'high risk');
    // The escalation shows on the install screen (prompt-gated).
    const lines = installDisclosureLines(manifest);
    ok(
        lines.some((l) => l.title.includes('Install apps')),
        'the appInstall escalation is disclosed at install',
    );
}

console.log('apiExports / apiRequests — manifest validation');
{
    const withApi = (apiExports: unknown, apiRequests: unknown): AppManifest => ({
        ...baseManifest(),
        apiExports: apiExports as AppManifest['apiExports'],
        apiRequests: apiRequests as AppManifest['apiRequests'],
    });

    const good = validateManifest(
        withApi(
            [{ name: 'getBoards', description: 'List boards.', why: 'Other apps read boards.' }],
            [{ appId: 'com.chatoss.kanban', methods: ['getBoards'], why: 'Show boards.' }],
        ),
    );
    eq(good.valid, true, 'clean apiExports + apiRequests validate');
    eq(good.errors.length, 0, 'no errors for clean declarations');

    const badName = validateManifest(
        withApi([{ name: 'get-boards', description: 'x', why: 'y' }], undefined),
    );
    eq(badName.valid, false, 'a non-identifier export name is rejected');

    const dupName = validateManifest(
        withApi(
            [
                { name: 'getBoards', description: 'x', why: 'y' },
                { name: 'getBoards', description: 'z', why: 'w' },
            ],
            undefined,
        ),
    );
    eq(dupName.valid, false, 'duplicate export names are rejected');

    const missingWhy = validateManifest(
        withApi([{ name: 'getBoards', description: 'x' }], undefined),
    );
    eq(missingWhy.valid, false, 'a missing why is rejected');

    const badRequest = validateManifest(
        withApi(undefined, [{ methods: ['x'], why: 'y' }]),
    );
    eq(badRequest.valid, false, 'an apiRequest without appId is rejected');

    const notArrays = validateManifest(withApi('getBoards', 'kanban'));
    eq(notArrays.valid, false, 'non-array declarations are rejected');
}

console.log('apiExports / apiRequests — install disclosure shows both lists');
{
    const manifest: AppManifest = {
        ...baseManifest(),
        apiExports: [{ name: 'getBoards', description: 'List boards.', why: 'Other apps read boards.' }],
        apiRequests: [{ appId: 'com.chatoss.kanban', methods: ['getBoards'], why: 'Show boards.' }],
    };
    const lines = installDisclosureLines(manifest);
    ok(
        lines.some((l) => l.title.includes('Serve API "getBoards"')),
        'the exported API is disclosed at install',
    );
    ok(
        lines.some((l) => l.title.includes('Call the API of "com.chatoss.kanban"')),
        'the requested API is disclosed at install',
    );
}

console.log('apiRequests "*" wildcard — validation + the rule + the disclosure');
{
    const withRequests = (apiRequests: unknown): AppManifest => ({
        ...baseManifest(),
        apiRequests: apiRequests as AppManifest['apiRequests'],
    });

    const wildcard = withRequests([
        { appId: API_WILDCARD, methods: [API_WILDCARD], why: 'An API explorer documents and exercises every app API.' },
    ]);
    eq(validateManifest(wildcard).valid, true, 'a "*" apiRequest with a why validates');

    const noWhy = validateManifest(withRequests([{ appId: API_WILDCARD, methods: ['*'] }]));
    eq(noWhy.valid, false, 'a "*" apiRequest WITHOUT a why is rejected');
    ok(
        noWhy.errors.some((e) => e.includes('broadest grant')),
        'the error explains why the wildcard needs a justification: ' + noWhy.errors.join(' | '),
    );

    // A version pin against "every app on the machine" is meaningless.
    const pinnedWildcard = validateManifest(
        withRequests([{ appId: API_WILDCARD, minVersion: '2.0', why: 'Explores APIs.' }]),
    );
    eq(pinnedWildcard.valid, false, 'minVersion on a "*" request is rejected');

    // The rule itself (the ONE place it lives — appBridge + appToAppApi call it).
    eq(apiRequestAllows(wildcard, 'com.someone.unknown', 'anything'), true, '"*" allows an app that was never named');
    eq(
        apiRequestAllows(withRequests([]), 'com.someone.unknown', 'anything'),
        false,
        'no declaration allows nothing',
    );
    const scoped = withRequests([{ appId: API_WILDCARD, methods: ['listNotes'], why: 'Reads notes anywhere.' }]);
    eq(apiRequestAllows(scoped, 'com.a.b', 'listNotes'), true, '"*" with a method list allows the listed method');
    eq(apiRequestAllows(scoped, 'com.a.b', 'deleteEverything'), false, '"*" with a method list still bounds the method');

    // An exact entry wins over the wildcard (so a pin on a named app applies).
    const both = withRequests([
        { appId: API_WILDCARD, methods: [API_WILDCARD], why: 'Explores.' },
        { appId: 'com.chatoss.kanban', methods: ['getBoards'], minVersion: '2.0', why: 'Boards.' },
    ]);
    eq(apiRequestFor(both, 'com.chatoss.kanban')?.minVersion, '2.0', 'an exact entry wins over "*"');
    eq(apiRequestAllows(both, 'com.chatoss.kanban', 'deleteBoard'), false, 'the exact entry bounds its own methods');

    // 🔴 The disclosure has to be unmistakable — this is the broadest grant.
    const line = describeApiRequest({ appId: API_WILDCARD, methods: ['*'], why: 'Explores APIs.' });
    ok(line.title.includes('ANY installed app'), 'the wildcard disclosure says ANY installed app: ' + line.title);
    eq(line.risk, 'high', 'the wildcard is disclosed as high risk');
    const named = describeApiRequest({ appId: 'com.chatoss.kanban', methods: ['getBoards'], minVersion: '2.0', why: 'Boards.' });
    ok(named.title.includes('com.chatoss.kanban'), 'a named request still names its app');
    ok(named.detail.includes('v2.0'), 'a named request discloses its version pin: ' + named.detail);
}

console.log('apiRequests minVersion — validation + comparison');
{
    const pinned = (minVersion: unknown): AppManifest => ({
        ...baseManifest(),
        apiRequests: [{ appId: 'com.chatoss.kanban', minVersion, why: 'Boards.' }] as AppManifest['apiRequests'],
    });
    eq(validateManifest(pinned('2.0')).valid, true, 'a dotted pin validates');
    eq(validateManifest(pinned('2.0.1')).valid, true, 'a three-part pin validates');
    eq(validateManifest(pinned('two')).valid, false, 'a non-numeric pin is rejected');
    eq(validateManifest(pinned(2)).valid, false, 'a numeric (non-string) pin is rejected');

    eq(compareAppVersions('1.0', '1.0.0'), 0, 'missing segments read as 0');
    ok(compareAppVersions('1.10.0', '1.9.0') > 0, 'segments compare numerically, not lexically');
    ok(compareAppVersions('v2.0', '2.1') < 0, 'a leading v is ignored');
    eq(satisfiesMinVersion('2.1.0', '2.0'), true, 'a newer target meets the pin');
    eq(satisfiesMinVersion('1.9.9', '2.0'), false, 'an older target fails the pin');
    eq(satisfiesMinVersion('1.0.0', undefined), true, 'no pin always passes');
}

console.log('supersedes — validation, claim extraction, install disclosure');
{
    const withSupersedes = (supersedes: unknown): AppManifest => ({
        ...baseManifest(),
        supersedes: supersedes as string[],
    });

    eq(validateManifest(withSupersedes(['code'])).valid, true, 'superseding a real built-in validates');
    eq(validateManifest(withSupersedes(['code', 'kanban'])).valid, true, 'superseding several built-ins validates');

    const unknown = validateManifest(withSupersedes(['notanapp']));
    eq(unknown.valid, false, 'superseding an unknown built-in is rejected');
    ok(
        unknown.errors.some((e) => e.includes('notanapp')),
        'the error names the offending id: ' + unknown.errors.join(' | '),
    );

    // 🔴 The Apps manager is the only way to remove/hide a superseding app —
    // letting an app replace IT could strand the user with no way back.
    eq(validateManifest(withSupersedes(['apps'])).valid, false, '"apps" (the OS control panel) can never be superseded');
    eq(isSupersedableModule('apps'), false, 'isSupersedableModule refuses "apps"');
    eq(isSupersedableModule('connect'), true, 'the pinned right-side utilities CAN be superseded');

    eq(validateManifest(withSupersedes(['code', 'code'])).valid, false, 'a duplicated claim is rejected');
    eq(validateManifest(withSupersedes('code')).valid, false, 'a non-array supersedes is rejected');

    // Never trust the record: an illegal id in a stored manifest degrades to
    // "supersedes nothing" instead of breaking the dock.
    eq(supersedeClaimsOf(withSupersedes(['code', 'notanapp', 'apps'])).join(','), 'code', 'illegal claims are dropped');
    eq(supersedeClaimsOf(baseManifest()).length, 0, 'a manifest with no claims claims nothing');
    eq(normalizeManifest(withSupersedes(undefined)).supersedes?.length, 0, 'missing supersedes normalizes to []');
    eq(normalizeManifest(withSupersedes(['code', 'bogus'])).supersedes?.join(','), 'code', 'normalization drops illegal ids');

    const lines = supersedeDisclosureLines(withSupersedes(['code']), (module) => (module === 'code' ? 'Code' : module));
    eq(lines.length, 1, 'a supersede claim produces one install-disclosure line');
    ok(lines[0].title.includes('Replaces the built-in Code app'), 'the user is told what it replaces: ' + lines[0].title);
    ok(lines[0].detail.includes('brings the built-in back'), 'the disclosure says it is reversible: ' + lines[0].detail);
    eq(lines[0].risk, 'high', 'replacing a built-in app is disclosed as high risk');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nappManifest sqlite capability tests: all passed');
