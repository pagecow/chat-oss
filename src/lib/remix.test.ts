// Unit tests for the remix workspace core (lib/remix.ts).
//
// Run: npx tsx src/lib/remix.test.ts
//
// remix.ts is the git-first core behind the Remix surfaces: the Code tab's
// Remix mode, the per-app "Remix" header button, "pull upstream while keeping
// my remix", and "submit my remix as a PR". These tests lock:
//
//  1. the pure command builders — the exact git/gh commands are the contract
//     with the real repo (a drifted `git merge` line silently breaks the pull;
//     a drifted `gh pr create` line breaks PR submission);
//  2. the shell-quoting (spaces/quotes in folder paths and PR titles must not
//     break the command) and the tool PATH prefix (gh was invisible);
//  3. createRemixWorkspace — clone → base at the INSTALLED version → import →
//     commit, the multi-app repo rule, the local-only fallback, re-adopting a
//     folder whose record was lost;
//  4. pullUpstreamIntoRemix — up-to-date, merged, conflicts, and the
//     second-click regression (an unfinished merge is NEVER committed);
//  5. submitRemixPr — fork-and-push, direct push, existing PR, and "gh missing"
//     vs "not signed in";
//  6. applyRemixToInstalledApp / restoreOriginalApp — packaging honours git's
//     file list, conflict markers are refused, the dock state is recorded;
//  7. the record store (snapshot stability — the v1.27.0 launch crash —,
//     cross-window reload, recovery from the .git mirror).
//
// The store functions touch localStorage, which does not exist under plain
// node — a Map shim stands in. Workspace operations run against an in-memory
// fake of RemixDeps that records the commands each operation ran; the REAL git
// behaviour is covered by the scratch integration harness (see AGENTS.md).

import {
    FORK_REMOTE,
    REMIX_BRANCH,
    RemixConflictError,
    addAllCommand,
    applyRemixToInstalledApp,
    checkoutNewBranchCommand,
    cloneCommand,
    commitRemixChanges,
    conflictedFilesCommand,
    countBehindCommand,
    createRemixWorkspace,
    defaultPrTitle,
    deleteRemixWorkspace,
    dirName,
    fetchUpstreamCommand,
    filesWithConflictMarkers,
    findVersionIntroCommit,
    getActiveRemixAppId,
    getRemixForApp,
    hasConflictMarkers,
    inferLegacyDock,
    isCommandNotFound,
    isDecodableText,
    isRemixConflictError,
    isRemixJunkPath,
    joinPath,
    listRemixChanges,
    listRemixes,
    lsFilesCommand,
    makeDirCommand,
    mergeInProgressCommand,
    mergeUpstreamCommand,
    packageRemixFiles,
    parseConflictedFiles,
    parseLsFiles,
    parseNameStatusZ,
    parseRemoteList,
    parseStatusFiles,
    parseStatusZ,
    pickAppJsonCandidate,
    pickVersionTag,
    pullUpstreamIntoRemix,
    recoverRemixRecords,
    reloadRemixRecords,
    remixDock,
    remixFolderForApp,
    remixWorkspaceStatus,
    removeRemix,
    restoreOriginalApp,
    saveRemix,
    setRemixStoreHooks,
    shellQuote,
    submitRemixPr,
    upstreamTargetFor,
    withToolPath,
    type RemixDeps,
    type RemixExecResult,
    type RemixRecord,
} from './remix';
import type { ParsedAip } from './aip';

// ── Tiny test harness (same shape as the other standalone tests) ─────────────
let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );
const throwsMessage = async (fn: () => Promise<unknown>): Promise<{ message: string; error: unknown }> => {
    try {
        await fn();
    } catch (err) {
        return { message: err instanceof Error ? err.message : String(err), error: err };
    }
    return { message: '', error: null };
};

// localStorage shim for the record store (the module reads it lazily).
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
};

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const manifestJson = (patch: Record<string, unknown> = {}) =>
    JSON.stringify({
        id: 'com.test.remixable',
        name: 'Remixable',
        version: '1.2.0',
        description: 'A test app for remix tests.',
        entry: 'index.html',
        ...patch,
    });

/** A manifest + entry pair that parses cleanly through parseAipBytes. */
const appFileBytes = (extra: Record<string, Uint8Array> = {}): Record<string, Uint8Array> => ({
    'app.json': encode(manifestJson()),
    'index.html': encode('<!doctype html><html><body><h1>v1.2.0</h1></body></html>'),
    'assets/icon.svg': encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    'assets/pixel.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    ...extra,
});

const CONFLICTED = '<<<<<<< HEAD\nconst title = "Mine";\n=======\nconst title = "Theirs";\n>>>>>>> upstream/main\n';

// ── Fake deps ─────────────────────────────────────────────────────────────────

interface FakeCall {
    command: string;
    cwd?: string | null;
}

interface FakeOptions {
    /** A non-default result for a command (checked before stdoutFor). */
    fail?: (command: string) => RemixExecResult | null;
    /** stdout by command. */
    stdoutFor?: (command: string) => string | null;
    /** When set, the clone command fails with this stderr. */
    cloneFails?: string;
    /** Paths that already exist on disk (pathExists). */
    existingPaths?: Set<string>;
    /** readFolder result. */
    folderFiles?: Record<string, Uint8Array>;
    /** readTextIn answers: `${root}|${rel}` → text (missing → throws). */
    texts?: Record<string, string>;
    /** listDirs result. */
    dirs?: string[];
    /** install() result name/version. */
    installResult?: { name: string; version: string };
    /** Make pathExists throw (a failed probe). */
    probeThrows?: boolean;
}

const makeDeps = (opts: FakeOptions = {}) => {
    const calls: FakeCall[] = [];
    const writes: Array<{ kind: 'text' | 'binary' | 'mkdir' | 'in-root'; path: string; content?: string }> = [];
    const removed: string[] = [];
    let installed: ParsedAip | null = null;
    let installSource: { repoUrl?: string } | undefined;

    const deps: RemixDeps = {
        platform: 'macos',
        exec: async (command: string, cwd?: string | null): Promise<RemixExecResult> => {
            calls.push({ command, cwd });
            if (opts.cloneFails !== undefined && command.startsWith('git clone')) {
                return { exit_code: 128, stdout: '', stderr: opts.cloneFails };
            }
            const failure = opts.fail?.(command);
            if (failure) return failure;
            const stdout = opts.stdoutFor?.(command);
            if (stdout !== null && stdout !== undefined) return { exit_code: 0, stdout, stderr: '' };
            // The fake's default git/gh answers:
            if (command === 'git --version') return { exit_code: 0, stdout: 'git version 2.39.5\n', stderr: '' };
            if (command === 'gh --version') return { exit_code: 0, stdout: 'gh version 2.60.0\n', stderr: '' };
            if (command === 'git rev-parse --abbrev-ref HEAD') return { exit_code: 0, stdout: 'main\n', stderr: '' };
            if (command === 'git rev-parse HEAD') return { exit_code: 0, stdout: 'abc123def456\n', stderr: '' };
            if (command === mergeInProgressCommand) return { exit_code: 1, stdout: '', stderr: '' };
            if (command.startsWith('git rev-parse -q --verify "')) return { exit_code: 0, stdout: 'feedfacecafe\n', stderr: '' };
            if (command === lsFilesCommand) return { exit_code: 0, stdout: 'app.json\0index.html\0assets/icon.svg\0assets/pixel.png\0', stderr: '' };
            if (command.startsWith('git merge-base')) return { exit_code: 0, stdout: 'mergebase123\n', stderr: '' };
            return { exit_code: 0, stdout: '', stderr: '' };
        },
        writeTextIn: async (root, relPath, content) => {
            writes.push({ kind: 'in-root', path: joinPath(root, relPath), content });
        },
        readTextIn: async (root, relPath) => {
            const key = `${root}|${relPath}`;
            if (opts.texts && key in opts.texts) return opts.texts[key];
            throw new Error(`ENOENT ${key}`);
        },
        writeBinaryAbs: async (absPath, contentB64) => {
            writes.push({ kind: 'binary', path: absPath, content: contentB64 });
        },
        makeDirAbs: async (absPath) => {
            writes.push({ kind: 'mkdir', path: absPath });
        },
        pathExists: async (absPath) => {
            if (opts.probeThrows) throw new Error('probe failed');
            return opts.existingPaths?.has(absPath) ?? false;
        },
        removeDir: async (absPath) => {
            removed.push(absPath);
            opts.existingPaths?.delete(absPath);
        },
        listDirs: async () => opts.dirs ?? [],
        contentDir: async () => '/Users/me/Library/Application Support/com.chatoss.desktop/ChatOSS',
        readFolder: async () => opts.folderFiles ?? appFileBytes(),
        install: async (parsed: ParsedAip, source) => {
            installed = parsed;
            installSource = source;
            return opts.installResult ?? { name: parsed.manifest.name, version: parsed.manifest.version };
        },
    };
    return {
        deps,
        calls,
        writes,
        removed,
        get installed() {
            return installed;
        },
        get installSource() {
            return installSource;
        },
    };
};

const ROOT = '/Users/me/Library/Application Support/com.chatoss.desktop/ChatOSS';
const WS = `${ROOT}/Remixes/com.test.remixable`;

// ── Pure helpers ──────────────────────────────────────────────────────────────

console.log('command builders — the git/gh contract');
{
    eq(cloneCommand('https://github.com/me/app', '/tmp/x', 'macos'), "git clone --origin upstream 'https://github.com/me/app' '/tmp/x'", 'clone names the upstream remote');
    eq(checkoutNewBranchCommand(REMIX_BRANCH), 'git checkout -b chatoss/remix', 'remix branch is chatoss/remix');
    eq(checkoutNewBranchCommand(REMIX_BRANCH, 'abc123'), 'git checkout -b chatoss/remix abc123', 'the branch can start at the base commit');
    eq(fetchUpstreamCommand, 'git fetch upstream --prune --tags', 'fetch targets upstream and brings release tags');
    eq(mergeUpstreamCommand('upstream/main', 'main'), 'git merge --no-ff upstream/main -m "Merge upstream main into the remix"', 'merge is --no-ff');
    eq(mergeUpstreamCommand('refs/tags/v1.2.0', 'v1.2.0'), 'git merge --no-ff refs/tags/v1.2.0 -m "Merge upstream v1.2.0 into the remix"', 'a release tag can be merged');
    eq(countBehindCommand('upstream/main'), 'git rev-list --count HEAD..upstream/main', 'behind-count compares against a ref');
    eq(conflictedFilesCommand, 'git diff --name-only --diff-filter=U', 'conflicts come from the unmerged-only diff');
    eq(mergeInProgressCommand, 'git rev-parse -q --verify MERGE_HEAD', 'an unfinished merge is detected by MERGE_HEAD');
    eq(addAllCommand, 'git add -A', 'staging is git add -A');
    eq(makeDirCommand('/a/b', 'macos'), "mkdir -p '/a/b'", 'posix mkdir -p');
    eq(makeDirCommand('C:\\a\\b', 'windows'), 'mkdir "C:\\a\\b"', 'windows mkdir (cmd creates parents)');
    ok(!lsFilesCommand.includes("'"), 'ls-files uses no single quotes (literal under cmd.exe)');
}

console.log('shell quoting + the tool PATH (gh was invisible to a Dock-launched app)');
{
    eq(shellQuote("a b'c", 'macos'), `'a b'\\''c'`, "posix single-quote escaping (' → '\\'')");
    eq(shellQuote('say "hi"', 'windows'), '"say ""hi"""', 'windows double-quote escaping');
    ok(withToolPath('gh auth status', 'macos').startsWith('export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; '), 'macOS gets the Homebrew dirs');
    ok(withToolPath('gh auth status', 'linux').includes('/usr/local/bin'), 'Linux gets /usr/local/bin');
    eq(withToolPath('gh auth status', 'windows'), 'gh auth status', 'cmd.exe already inherits the full PATH');
    ok(isCommandNotFound({ exit_code: 127, stdout: '', stderr: 'sh: gh: command not found' }), 'sh 127 = not installed');
    ok(isCommandNotFound({ exit_code: 9009, stdout: '', stderr: "'gh' is not recognized as an internal or external command" }), 'cmd 9009 = not installed');
    ok(!isCommandNotFound({ exit_code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' }), 'signed-out is NOT "not installed"');
}

console.log('text/binary detection + conflict markers');
{
    eq(isDecodableText(encode('plain text')), true, 'utf-8 text is decodable');
    eq(isDecodableText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])), false, 'binary bytes are not decodable');
    eq(hasConflictMarkers(CONFLICTED), true, 'a git conflict block is detected');
    eq(hasConflictMarkers('Title\n=======\nA setext heading, no markers'), false, 'a Markdown rule alone is not a conflict');
    eq(hasConflictMarkers('<<<<<<< not really\n'), false, 'a lone opener without a separator is not a conflict');
    const marked = filesWithConflictMarkers({ 'a.js': encode(CONFLICTED), 'b.js': encode('ok'), 'c.png': new Uint8Array([0xff, 0xd8, 0xff]) });
    eq(marked.join(','), 'a.js', 'only the text file with markers is reported');
}

console.log('path helpers + junk filter');
{
    eq(joinPath('/ws', '.'), '/ws', 'joinPath with . stays at the root');
    eq(joinPath('/ws', 'assets/a.png'), '/ws/assets/a.png', 'joinPath appends rel');
    eq(joinPath('C:\\ws', 'assets/a.png'), 'C:\\ws\\assets\\a.png', 'a Windows folder keeps backslashes');
    eq(dirName('/ws/assets/a.png'), '/ws/assets', 'dirName strips the file');
    eq(dirName('/a.png'), '', 'dirName at the root is empty');
    eq(remixFolderForApp('/data/ChatOSS', 'com.x'), '/data/ChatOSS/Remixes/com.x', 'posix workspace path');
    eq(remixFolderForApp('C:\\Users\\me\\ChatOSS', 'com.x'), 'C:\\Users\\me\\ChatOSS\\Remixes\\com.x', 'windows workspace path has no mixed slashes');
    eq(isRemixJunkPath('.gitignore'), true, '.gitignore is junk');
    eq(isRemixJunkPath('.github/workflows/ci.yml'), true, '.github/ is junk');
    eq(isRemixJunkPath('.claude/settings.json'), true, 'any hidden folder is junk');
    eq(isRemixJunkPath('assets/.DS_Store'), true, '.DS_Store is junk');
    eq(isRemixJunkPath('node_modules/x/y.js'), true, 'node_modules is junk');
    eq(isRemixJunkPath('dist/app.aip'), true, 'a stray .aip is junk');
    eq(isRemixJunkPath('AGENTS.md'), true, 'root agent notes are not app assets');
    eq(isRemixJunkPath('MEMORY.md'), true, 'MEMORY.md is not an app asset');
    eq(isRemixJunkPath('docs/AGENTS.md'), false, '…but only at the root');
    eq(isRemixJunkPath('README.md'), false, 'README stays (apps may show it)');
    eq(isRemixJunkPath('LICENSE'), false, 'LICENSE stays (MIT requires it)');
    eq(isRemixJunkPath('index.html'), false, 'app files are kept');
    eq(isRemixJunkPath('assets/icon.svg'), false, 'asset files are kept');
}

console.log('git output parsers');
{
    const files = parseConflictedFiles('index.html\nstyle.css\n\n');
    eq(files.length, 2, 'conflicted file list parses');
    eq(files[0], 'index.html', 'first conflict file');
    ok(parseStatusFiles(' M index.html\n').length === 1, 'status file list parses');
    eq(parseLsFiles('a.js\0dir/b.css\0\0').join('|'), 'a.js|dir/b.css', 'NUL-separated ls-files parses');
    const status = parseStatusZ('?? scratch.txt\0UU app.js\0R  new.js\0old.js\0 M keep.css\0');
    eq(status.length, 2, 'only untracked + unmerged come from porcelain');
    eq(status[0].status, 'untracked', 'untracked entry');
    eq(status[1].status, 'conflicted', 'UU is a conflict');
    const ns = parseNameStatusZ('M\0index.html\0A\0new.js\0D\0gone.css\0R087\0old.js\0renamed.js\0');
    eq(ns.map((c) => `${c.status}:${c.path}`).join(','), 'modified:index.html,added:new.js,deleted:gone.css,renamed:renamed.js', 'name-status parses every kind');
    eq(ns[3].oldPath, 'old.js', 'a rename keeps its old path');
}

console.log('base selection — tags, app.json history, and the multi-app rule');
{
    eq(pickVersionTag(['v1.0.0', 'v1.1.0'], '1.0.0'), 'v1.0.0', 'v<version> tag');
    eq(pickVersionTag(['1.0.0'], '1.0.0'), '1.0.0', 'bare version tag');
    eq(pickVersionTag(['v1.0.0', 'release-7'], '9.9.9', 'release-7'), 'release-7', 'the install snapshot tag wins');
    eq(pickVersionTag(['notes-v1.0.0', 'kanban-v2.0.0'], '1.0.0'), 'notes-v1.0.0', 'one unambiguous prefixed tag');
    eq(pickVersionTag(['a-v1.0.0', 'b-v1.0.0'], '1.0.0'), null, 'two prefixed tags are ambiguous');
    eq(pickVersionTag([], '1.0.0'), null, 'no tags');
    const sha110 = '1'.repeat(40);
    const sha100 = '2'.repeat(40);
    const log =
        `${sha110} Bump to 1.1.0\ndiff --git a/app.json b/app.json\n@@ -3 +3 @@\n-  "version": "1.0.0",\n+  "version": "1.1.0",\n` +
        `${sha100} First release\ndiff --git a/app.json b/app.json\nnew file mode 100644\n@@ -0,0 +1,5 @@\n+{\n+  "id": "com.x",\n+  "version": "1.0.0",\n+}\n`;
    eq(findVersionIntroCommit(log, '1.0.0'), sha100, 'the commit that introduced 1.0.0');
    eq(findVersionIntroCommit(log, '1.1.0'), sha110, 'the commit that introduced 1.1.0');
    eq(findVersionIntroCommit(log, '2.0.0'), null, 'an unknown version has no commit');
    eq(pickAppJsonCandidate([{ path: 'app.json', id: 'com.x' }], 'com.x'), '.', 'root app.json');
    eq(
        pickAppJsonCandidate([{ path: 'alpha/app.json', id: 'com.alpha' }, { path: 'beta/app.json', id: 'com.beta' }], 'com.beta'),
        'beta',
        'the app.json whose id matches — not the first alphabetically (the multi-app bug)',
    );
    eq(pickAppJsonCandidate([{ path: 'app/app.json', id: 'com.old' }], 'com.new'), 'app', 'a single app folder is used even if the id changed');
    eq(
        pickAppJsonCandidate([{ path: 'alpha/app.json', id: 'com.alpha' }, { path: 'beta/app.json', id: 'com.beta' }], 'com.gamma'),
        null,
        'several apps, none matching → ambiguous (never guess)',
    );
}

console.log('dock state');
{
    eq(remixDock({}), 'remix', 'a legacy record keeps the old merge behavior until migrated');
    eq(remixDock({ dock: 'original' }), 'original', 'explicit dock state wins');
    eq(inferLegacyDock({ createdAt: 1000 }, 50_000), 'remix', 'installed after the remix was created → it runs the remix');
    eq(inferLegacyDock({ createdAt: 50_000 }, 1000), 'original', 'installed before → the original');
    eq(inferLegacyDock({ createdAt: 50_000 }, null), 'original', 'unknown install time → the original');
    eq(upstreamTargetFor({ upstreamBranch: 'main' })?.ref, 'upstream/main', 'the default target is the branch');
    eq(upstreamTargetFor({ upstreamBranch: 'main' }, 'v2.0.0')?.ref, 'refs/tags/v2.0.0', 'a release tag target');
    eq(upstreamTargetFor({ upstreamBranch: null }), null, 'local-only has no target');
}

// ── createRemixWorkspace ─────────────────────────────────────────────────────

console.log('createRemixWorkspace — clone, base at the installed version, import, commit');
{
    const sha = 'c'.repeat(40);
    const { deps, calls, writes } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd === 'git status --porcelain') return ' M index.html\n';
            if (cmd === 'git tag --list') return 'v1.1.0\nv1.2.0\nv1.3.0\n';
            if (cmd === 'git rev-parse -q --verify "refs/tags/v1.2.0^{commit}"') return `${sha}\n`;
            return null;
        },
        texts: { [`${WS}|app.json`]: manifestJson() },
    });
    const files = appFileBytes();
    const record = await createRemixWorkspace(
        { id: 'com.test.remixable', name: 'Remixable', version: '1.2.0', sourceRepoUrl: 'https://github.com/acme/remixable', files },
        deps,
    );
    eq(record.folder, WS, 'workspace lives under <content>/Remixes/<appId>');
    eq(record.branch, REMIX_BRANCH, 'record carries the remix branch');
    eq(record.upstreamUrl, 'https://github.com/acme/remixable', 'upstream recorded');
    eq(record.upstreamBranch, 'main', 'upstream branch detected from the clone HEAD');
    eq(record.subdir, '.', 'root app.json → subdir .');
    eq(record.upstreamError, null, 'no clone error');
    eq(record.dock, 'original', 'a new remix is not in the dock yet');
    eq(record.baseSource, 'tag v1.2.0', 'the base is the installed version’s tag');
    ok(calls[0]?.command === 'git --version', 'git availability checked first');
    ok(calls.some((c) => c.command.startsWith('git clone --origin upstream')), 'cloned with upstream as the origin remote');
    ok(
        calls.some((c) => c.command === `git checkout -b chatoss/remix ${sha}` && c.cwd === record.folder),
        '🔴 branched at the INSTALLED version (v1.2.0), not upstream HEAD (v1.3.0)',
    );
    ok(calls.some((c) => c.command === 'git add -A'), 'import staged');
    ok(calls.some((c) => c.command.startsWith('git commit -m') && c.command.includes('Import Remixable v1.2.0')), 'import committed');
    ok(writes.some((w) => w.path === `${record.folder}/app.json` && w.content?.includes('com.test.remixable')), 'app.json written');
    ok(writes.some((w) => w.path === `${record.folder}/assets/pixel.png` && w.kind === 'binary'), 'the PNG went through the binary path');
    ok(writes.some((w) => w.path === `${record.folder}/assets/icon.svg` && w.kind === 'in-root'), 'the SVG went through the text path');
    ok(writes.some((w) => w.path === `${record.folder}/.git/chatoss-remix.json`), 'workspace metadata mirrored into .git/');
    eq(getRemixForApp('com.test.remixable')?.folder, record.folder, 'record persisted in the store');
    removeRemix('com.test.remixable');
}

console.log('createRemixWorkspace — no tag: the commit that introduced the installed version');
{
    const intro = 'd'.repeat(40);
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd.startsWith('git log --pretty=oneline')) {
                return `${'e'.repeat(40)} bump\n+  "version": "1.3.0",\n${intro} the 1.2.0 bump\n+  "version": "1.2.0",\n`;
            }
            return null;
        },
    });
    const record = await createRemixWorkspace(
        { id: 'com.test.remixable', name: 'Remixable', version: '1.2.0', sourceRepoUrl: 'https://github.com/acme/remixable', files: appFileBytes() },
        deps,
    );
    ok(calls.some((c) => c.command === `git checkout -b chatoss/remix ${intro}`), 'branched at the app.json version commit');
    eq(record.baseSource, 'app.json 1.2.0', 'base source explains the choice');
    removeRemix('com.test.remixable');
}

console.log('createRemixWorkspace — installed version not in history, upstream newer: no reverting import');
{
    const { deps, calls, writes } = makeDeps({
        texts: { [`${WS}|app.json`]: manifestJson({ version: '2.0.0' }) },
    });
    const record = await createRemixWorkspace(
        { id: 'com.test.remixable', name: 'Remixable', version: '1.2.0', sourceRepoUrl: 'https://github.com/acme/remixable', files: appFileBytes() },
        deps,
    );
    ok(!writes.some((w) => w.path === `${record.folder}/index.html`), 'the older installed files were NOT imported over upstream');
    ok(calls.some((c) => c.command === 'git checkout -b chatoss/remix'), 'the remix starts at the upstream tip');
    eq(record.baseVersion, '2.0.0', 'the record says which version the remix starts from');
    ok((record.baseSource ?? '').includes('not in the repo'), 'and why');
    removeRemix('com.test.remixable');
}

console.log('createRemixWorkspace — a multi-app repo imports into the MATCHING app folder');
{
    const folder = `${ROOT}/Remixes/com.test.beta`;
    const { deps, writes } = makeDeps({
        stdoutFor: (cmd) => (cmd === lsFilesCommand ? 'alpha/app.json\0alpha/index.html\0beta/app.json\0beta/index.html\0' : null),
        texts: {
            [`${folder}|alpha/app.json`]: manifestJson({ id: 'com.test.alpha' }),
            [`${folder}|beta/app.json`]: manifestJson({ id: 'com.test.beta', version: '1.0.0' }),
        },
    });
    const record = await createRemixWorkspace(
        {
            id: 'com.test.beta',
            name: 'Beta',
            version: '1.0.0',
            sourceRepoUrl: 'https://github.com/acme/apps',
            files: { 'app.json': encode(manifestJson({ id: 'com.test.beta' })), 'index.html': encode('<p>beta</p>') },
        },
        deps,
    );
    eq(record.subdir, 'beta', 'subdir is the folder whose app.json id matches');
    ok(writes.some((w) => w.path === `${folder}/beta/index.html`), 'files imported into beta/');
    ok(!writes.some((w) => w.path.startsWith(`${folder}/alpha/`)), 'alpha/ untouched');
    removeRemix('com.test.beta');
}

console.log('createRemixWorkspace — several apps, none matching: local-only, never a guess');
{
    const folder = `${ROOT}/Remixes/com.test.gamma`;
    const { deps, calls, removed } = makeDeps({
        stdoutFor: (cmd) => (cmd === lsFilesCommand ? 'alpha/app.json\0beta/app.json\0' : null),
        texts: {
            [`${folder}|alpha/app.json`]: manifestJson({ id: 'com.test.alpha' }),
            [`${folder}|beta/app.json`]: manifestJson({ id: 'com.test.beta' }),
        },
    });
    const record = await createRemixWorkspace(
        { id: 'com.test.gamma', name: 'Gamma', version: '1.0.0', sourceRepoUrl: 'https://github.com/acme/apps', files: appFileBytes() },
        deps,
    );
    eq(record.upstreamUrl, null, 'no upstream');
    ok((record.upstreamError ?? '').includes('none has the id com.test.gamma'), 'the reason is kept for the UI');
    ok(removed.includes(folder), 'the unusable clone was removed');
    ok(calls.some((c) => c.command.startsWith('git init -b main ')), 'fell back to a local workspace');
    removeRemix('com.test.gamma');
}

console.log('createRemixWorkspace — fresh clone at the same version stages nothing (no empty commit)');
{
    const { deps, calls } = makeDeps({ stdoutFor: (cmd) => (cmd === 'git status --porcelain' ? '' : null) });
    await createRemixWorkspace(
        { id: 'com.test.same', name: 'Same', version: '2.0.0', sourceRepoUrl: 'https://github.com/acme/same', files: appFileBytes() },
        deps,
    );
    ok(!calls.some((c) => c.command.startsWith('git commit')), 'no commit when the import changed nothing');
    removeRemix('com.test.same');
}

console.log('createRemixWorkspace — clone failure falls back to a local-only workspace');
{
    const { deps, calls } = makeDeps({ cloneFails: 'fatal: repository not found' });
    const record = await createRemixWorkspace(
        { id: 'com.test.private', name: 'Private', version: '1.0.0', sourceRepoUrl: 'https://github.com/secret/private', files: appFileBytes() },
        deps,
    );
    eq(record.upstreamUrl, null, 'upstream cleared after the failed clone');
    ok(!!record.upstreamError && record.upstreamError.includes('repository not found'), 'the clone error is kept for the UI');
    ok(calls.some((c) => c.command.startsWith('git init -b main ')), 'fell back to git init (main)');
    removeRemix('com.test.private');
}

console.log('createRemixWorkspace — no upstream at all: plain init');
{
    const { deps, calls } = makeDeps();
    const record = await createRemixWorkspace({ id: 'com.test.local', name: 'Local', version: '0.1.0', files: appFileBytes() }, deps);
    eq(record.upstreamUrl, null, 'local-only record');
    eq(record.baseSource, 'local', 'base source is local');
    ok(calls.some((c) => c.command.startsWith('git init ')), 'git init ran');
    ok(!calls.some((c) => c.command.startsWith('git clone')), 'no clone attempted');
    removeRemix('com.test.local');
}

console.log('createRemixWorkspace — git missing is a readable error, not a half-made workspace');
{
    const { deps, calls } = makeDeps({
        fail: (cmd) => (cmd === 'git --version' ? { exit_code: 1, stdout: '', stderr: 'xcrun: error: invalid active developer path' } : null),
    });
    const { message } = await throwsMessage(() =>
        createRemixWorkspace({ id: 'com.test.nogit', name: 'NoGit', version: '1.0.0', files: appFileBytes() }, deps),
    );
    ok(message.includes('xcode-select --install'), 'macOS users are told how to install git');
    ok(!calls.some((c) => c.command.startsWith('git init') || c.command.startsWith('git clone')), 'nothing was created');
}

console.log('createRemixWorkspace — a live workspace is not overwritten; a stale record is rebuilt');
{
    const folder = `${ROOT}/Remixes/com.test.old`;
    const existingSet = new Set([folder]);
    saveRemix({
        appId: 'com.test.old',
        appName: 'Old',
        folder,
        baseVersion: '1.0.0',
        baseCommit: 'x',
        upstreamUrl: null,
        upstreamBranch: null,
        branch: REMIX_BRANCH,
        subdir: '.',
        upstreamError: null,
        createdAt: 1,
        updatedAt: 1,
    });
    const { deps } = makeDeps({ existingPaths: existingSet });
    const { message } = await throwsMessage(() =>
        createRemixWorkspace({ id: 'com.test.old', name: 'Old', version: '1.0.0', files: appFileBytes() }, deps),
    );
    ok(message.includes('already exists'), 'a live workspace is not overwritten');

    existingSet.clear();
    const again = await createRemixWorkspace({ id: 'com.test.old', name: 'Old', version: '1.0.0', files: appFileBytes() }, deps);
    eq(again.folder, folder, 'stale record dropped, workspace recreated');
    removeRemix('com.test.old');
}

console.log('createRemixWorkspace — a failed folder probe never deletes the record');
{
    const folder = `${ROOT}/Remixes/com.test.probe`;
    saveRemix({
        appId: 'com.test.probe',
        appName: 'Probe',
        folder,
        baseVersion: '1.0.0',
        baseCommit: 'x',
        upstreamUrl: null,
        upstreamBranch: null,
        branch: REMIX_BRANCH,
        subdir: '.',
        upstreamError: null,
        createdAt: 1,
        updatedAt: 1,
    });
    const { deps } = makeDeps({ probeThrows: true });
    const { message } = await throwsMessage(() =>
        createRemixWorkspace({ id: 'com.test.probe', name: 'Probe', version: '1.0.0', files: appFileBytes() }, deps),
    );
    ok(message.length > 0, 'the probe failure surfaces as an error');
    ok(!!getRemixForApp('com.test.probe'), '🔴 the record survives a failed probe');
    removeRemix('com.test.probe');
}

console.log('createRemixWorkspace — a folder whose record was lost is RE-ADOPTED from .git/chatoss-remix.json');
{
    const folder = `${ROOT}/Remixes/com.test.lost`;
    const meta: RemixRecord = {
        appId: 'com.test.lost',
        appName: 'Lost',
        folder: '/old/machine/path',
        baseVersion: '1.0.0',
        baseCommit: 'basebase',
        upstreamUrl: 'https://github.com/acme/lost',
        upstreamBranch: 'main',
        branch: REMIX_BRANCH,
        subdir: '.',
        upstreamError: null,
        createdAt: 5,
        updatedAt: 5,
        dock: 'remix',
    };
    const { deps, calls } = makeDeps({
        existingPaths: new Set([folder]),
        texts: { [`${folder}|.git/chatoss-remix.json`]: JSON.stringify(meta) },
    });
    const adopted = await createRemixWorkspace({ id: 'com.test.lost', name: 'Lost', version: '1.0.0', files: appFileBytes() }, deps);
    eq(adopted.folder, folder, 'adopted with the REAL folder path');
    eq(adopted.dock, 'remix', 'the saved dock state comes back');
    ok(!calls.some((c) => c.command.startsWith('git clone')), 'no re-clone');
    removeRemix('com.test.lost');

    const other = makeDeps({ existingPaths: new Set([folder]) });
    const { message } = await throwsMessage(() =>
        createRemixWorkspace({ id: 'com.test.lost', name: 'Lost', version: '1.0.0', files: appFileBytes() }, other.deps),
    );
    ok(message.includes('not a ChatOSS remix'), 'a foreign folder is refused with a clear message');
}

// ── pullUpstreamIntoRemix ────────────────────────────────────────────────────

const recordFor = (patch: Partial<RemixRecord> = {}): RemixRecord => ({
    appId: 'com.test.remixable',
    appName: 'Remixable',
    folder: WS,
    baseVersion: '1.0.0',
    baseCommit: 'base',
    upstreamUrl: 'https://github.com/acme/remixable',
    upstreamBranch: 'main',
    branch: REMIX_BRANCH,
    subdir: '.',
    upstreamError: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
});

console.log('pullUpstreamIntoRemix — up to date');
{
    const { deps, calls } = makeDeps({ stdoutFor: (cmd) => (cmd === countBehindCommand('upstream/main') ? '0\n' : null) });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'up-to-date', 'zero behind → up-to-date');
    ok(calls.some((c) => c.command === fetchUpstreamCommand), 'fetched before comparing');
    ok(!calls.some((c) => c.command.startsWith('git merge')), 'no merge ran');
}

console.log('pullUpstreamIntoRemix — merged cleanly');
{
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd === countBehindCommand('upstream/main')) return '3\n';
            if (cmd.startsWith('git merge --no-ff')) return 'Merge made by the "ort" strategy.\n index.html | 2 +-\n';
            return null;
        },
    });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'merged', 'behind → merge → merged');
    ok(calls.some((c) => c.command.startsWith('git merge --no-ff upstream/main')), 'merge command ran');
    eq(getRemixForApp('com.test.remixable')?.lastMergedRef, 'main', 'the merged ref is recorded');
    removeRemix('com.test.remixable');
}

console.log('pullUpstreamIntoRemix — a release tag is merged when asked (Update offered from a release)');
{
    const { deps, calls } = makeDeps({ stdoutFor: (cmd) => (cmd === countBehindCommand('refs/tags/v1.3.0') ? '2\n' : null) });
    const result = await pullUpstreamIntoRemix(recordFor(), deps, { tag: 'v1.3.0' });
    eq(result.status, 'merged', 'merged the tag');
    ok(calls.some((c) => c.command.startsWith('git merge --no-ff refs/tags/v1.3.0')), 'the TAG was merged, not the branch head');
    eq(getRemixForApp('com.test.remixable')?.lastMergedRef, 'v1.3.0', 'the tag is recorded (suppresses re-offering it)');
    removeRemix('com.test.remixable');
}

console.log('pullUpstreamIntoRemix — conflicts leave the repo resolvable');
{
    const { deps } = makeDeps({
        fail: (cmd) => {
            if (cmd.startsWith('git merge --no-ff')) return { exit_code: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict in index.html' };
            return null;
        },
        stdoutFor: (cmd) => {
            if (cmd === countBehindCommand('upstream/main')) return '2\n';
            return null;
        },
    });
    // The unmerged list is empty before the merge and populated after it.
    let merged = false;
    const exec = deps.exec;
    deps.exec = async (command, cwd) => {
        if (command.startsWith('git merge --no-ff')) merged = true;
        if (command === conflictedFilesCommand && merged) return { exit_code: 0, stdout: 'index.html\nstyle.css\n', stderr: '' };
        return exec(command, cwd);
    };
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'conflicts', 'conflict exit → conflicts status');
    if (result.status === 'conflicts') {
        eq(result.conflicts.length, 2, 'both conflicted files reported');
        eq(result.conflicts[0], 'index.html', 'conflict file names come from git');
        eq(result.unresolved, false, 'a fresh conflict');
        ok(result.detail.includes('index.html'), 'detail names the files');
    }
    removeRemix('com.test.remixable');
}

console.log('🔴 pullUpstreamIntoRemix — a SECOND pull while conflicts are unresolved commits NOTHING');
{
    const { deps, calls } = makeDeps({
        fail: (cmd) => (cmd === mergeInProgressCommand ? { exit_code: 0, stdout: 'aaaaaaaa\n', stderr: '' } : null),
        stdoutFor: (cmd) => {
            if (cmd === conflictedFilesCommand) return 'app.js\n';
            if (cmd === 'git status --porcelain') return 'UU app.js\n';
            if (cmd === 'git diff --name-only HEAD') return 'app.js\n';
            return null;
        },
    });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'conflicts', 'still reports the conflicts');
    if (result.status === 'conflicts') eq(result.unresolved, true, 'marked as the SAME unfinished merge');
    ok(!calls.some((c) => c.command === 'git add -A'), 'nothing staged');
    ok(!calls.some((c) => c.command.startsWith('git commit')), 'nothing committed (this committed the markers before)');
    ok(!calls.some((c) => c.command.startsWith('git fetch')), 'no fetch/merge attempted');
}

console.log('🔴 pullUpstreamIntoRemix — markers that were `git add`ed still block the pull');
{
    const { deps, calls } = makeDeps({
        fail: (cmd) => (cmd === mergeInProgressCommand ? { exit_code: 0, stdout: 'aaaaaaaa\n', stderr: '' } : null),
        stdoutFor: (cmd) => (cmd === 'git diff --name-only HEAD' ? 'app.js\n' : null),
        texts: { [`${WS}|app.js`]: CONFLICTED },
    });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'conflicts', 'markers in a staged file are still conflicts');
    ok(!calls.some((c) => c.command.startsWith('git commit')), 'nothing committed');
}

console.log('pullUpstreamIntoRemix — a RESOLVED merge is finished before pulling again');
{
    const { deps, calls } = makeDeps({
        fail: (cmd) => (cmd === mergeInProgressCommand ? { exit_code: 0, stdout: 'aaaaaaaa\n', stderr: '' } : null),
        stdoutFor: (cmd) => {
            if (cmd === 'git diff --name-only HEAD') return 'app.js\n';
            if (cmd === countBehindCommand('upstream/main')) return '0\n';
            return null;
        },
        texts: { [`${WS}|app.js`]: 'const title = "Both";\n' },
    });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    ok(calls.some((c) => c.command === 'git commit --no-edit'), 'the resolved merge was committed with its own message');
    eq(result.status, 'up-to-date', 'then the pull continued');
}

console.log('pullUpstreamIntoRemix — no upstream');
{
    const { deps, calls } = makeDeps();
    const result = await pullUpstreamIntoRemix(recordFor({ upstreamUrl: null, upstreamBranch: null }), deps);
    eq(result.status, 'no-upstream', 'local remix reports no-upstream');
    eq(calls.length, 0, 'nothing ran without an upstream');
}

console.log('pullUpstreamIntoRemix — dirty tree is committed before merging');
{
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd === 'git status --porcelain') return ' M index.html\n?? extra.js\n';
            if (cmd === countBehindCommand('upstream/main')) return '1\n';
            return null;
        },
    });
    const result = await pullUpstreamIntoRemix(recordFor(), deps);
    eq(result.status, 'merged', 'merged after committing');
    const addIdx = calls.findIndex((c) => c.command === 'git add -A');
    const mergeIdx = calls.findIndex((c) => c.command.startsWith('git merge --no-ff'));
    ok(addIdx >= 0 && mergeIdx > addIdx, 'work-in-progress committed before the merge');
    removeRemix('com.test.remixable');
}

// ── workspace status ─────────────────────────────────────────────────────────

console.log('remixWorkspaceStatus — changes, merge state, behind/ahead');
{
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd === 'git status --porcelain') return ' M index.html\n';
            if (cmd === countBehindCommand('upstream/main')) return '4\n';
            if (cmd === 'git rev-list --count upstream/main..HEAD') return '2\n';
            return null;
        },
    });
    const status = await remixWorkspaceStatus(recordFor(), deps, { fetch: true });
    eq(status.changedFiles.length, 1, 'one uncommitted file');
    eq(status.behind, 4, 'behind upstream');
    eq(status.ahead, 2, 'ahead of upstream');
    eq(status.merge.inProgress, false, 'no merge running');
    ok(calls.some((c) => c.command === fetchUpstreamCommand), 'fetched when asked');
    const local = await remixWorkspaceStatus(recordFor({ upstreamUrl: null, upstreamBranch: null }), makeDeps().deps);
    eq(local.behind, null, 'local-only: behind unknown');
}

// ── commitRemixChanges ───────────────────────────────────────────────────────

console.log('commitRemixChanges — clean tree is a no-op; dirty tree commits; conflicts refuse');
{
    const clean = makeDeps({ stdoutFor: (cmd) => (cmd === 'git status --porcelain' ? '' : null) });
    const none = await commitRemixChanges(recordFor(), 'msg', clean.deps);
    eq(none.committed, false, 'clean workspace → nothing to commit');

    const dirty = makeDeps({ stdoutFor: (cmd) => (cmd === 'git status --porcelain' ? ' M index.html\n' : null) });
    const done = await commitRemixChanges(recordFor(), 'Remix: my change', dirty.deps);
    eq(done.committed, true, 'dirty workspace committed');
    ok(done.sha === 'abc123def456', 'commit sha returned');
    ok(dirty.calls.some((c) => c.command.includes("'Remix: my change'")), 'the caller message is used verbatim');

    const conflicted = makeDeps({ stdoutFor: (cmd) => (cmd === conflictedFilesCommand ? 'app.js\n' : null) });
    const { error } = await throwsMessage(() => commitRemixChanges(recordFor(), 'msg', conflicted.deps));
    ok(isRemixConflictError(error), 'unresolved conflicts raise a RemixConflictError');
    ok(!conflicted.calls.some((c) => c.command.startsWith('git commit')), 'and nothing is committed');
    removeRemix('com.test.remixable');
}

// ── packaging + apply ────────────────────────────────────────────────────────

console.log('packageRemixFiles — git’s file list decides (a .gitignored tmp/ never ships)');
{
    const { deps } = makeDeps({
        folderFiles: {
            ...appFileBytes(),
            'tmp/scratch/harness.js': encode('scratch'),
            'AGENTS.md': encode('# notes'),
            'README.md': encode('# readme'),
        },
        stdoutFor: (cmd) => (cmd === lsFilesCommand ? 'app.json\0index.html\0assets/icon.svg\0assets/pixel.png\0AGENTS.md\0README.md\0' : null),
    });
    const files = await packageRemixFiles(recordFor(), deps);
    const keys = Object.keys(files).sort().join(',');
    ok(!keys.includes('tmp/'), 'ignored tmp/ is not packaged');
    ok(!keys.includes('AGENTS.md'), 'agent notes are not packaged');
    ok(keys.includes('README.md'), 'README is packaged');
    ok(keys.includes('assets/pixel.png'), 'binary assets are packaged');

    const subdirDeps = makeDeps({
        folderFiles: { 'app.json': encode(manifestJson()), 'index.html': encode('<p>x</p>') },
        stdoutFor: (cmd) => (cmd === lsFilesCommand ? 'README.md\0app/app.json\0app/index.html\0' : null),
    });
    const sub = await packageRemixFiles(recordFor({ subdir: 'app' }), subdirDeps.deps);
    eq(Object.keys(sub).sort().join(','), 'app.json,index.html', 'subdir paths are mapped relative to the app folder');

    const noGit = makeDeps({
        folderFiles: { ...appFileBytes(), '.gitignore': encode('x') },
        fail: (cmd) => (cmd === lsFilesCommand ? { exit_code: 127, stdout: '', stderr: 'git: not found' } : null),
    });
    const fallback = await packageRemixFiles(recordFor(), noGit.deps);
    ok(Object.keys(fallback).includes('index.html') && !Object.keys(fallback).includes('.gitignore'), 'without git: the walk + junk filter');
}

console.log('applyRemixToInstalledApp — rebuilds a real .aip, installs it, records the dock state');
{
    const fake = makeDeps({ stdoutFor: (cmd) => (cmd === 'git status --porcelain' ? ' M index.html\n' : null) });
    const result = await applyRemixToInstalledApp(recordFor(), fake.deps);
    eq(result.name, 'Remixable', 'installed name reported');
    eq(result.version, '1.2.0', 'installed version reported');
    eq(fake.installed?.manifest.id, 'com.test.remixable', 'parsed manifest carries the app id');
    eq(fake.installSource?.repoUrl, 'https://github.com/acme/remixable', 'update tracking re-recorded from upstream');
    ok(fake.calls.some((c) => c.command.startsWith('git commit -m') && c.command.includes('applied to the dock')), 'pending edits committed first');
    eq(result.record.dock, 'remix', 'the dock now runs the remix');
    eq(result.record.appliedCommit, 'abc123def456', 'the applied commit is recorded');
    eq(result.record.appliedVersion, '1.2.0', 'and the applied version');
    removeRemix('com.test.remixable');
}

console.log('🔴 applyRemixToInstalledApp — conflict markers are never installed');
{
    const marked = makeDeps({ folderFiles: { ...appFileBytes(), 'app.js': encode(CONFLICTED) } });
    marked.deps.exec = ((exec) => async (command: string, cwd?: string | null) =>
        command === lsFilesCommand
            ? { exit_code: 0, stdout: 'app.json\0index.html\0assets/icon.svg\0assets/pixel.png\0app.js\0', stderr: '' }
            : exec(command, cwd))(marked.deps.exec);
    const { error, message } = await throwsMessage(() => applyRemixToInstalledApp(recordFor(), marked.deps));
    ok(isRemixConflictError(error), 'refused with a RemixConflictError');
    ok(message.includes('app.js'), 'names the file');
    eq(marked.installed, null, 'install() never ran');

    const merging = makeDeps({ stdoutFor: (cmd) => (cmd === conflictedFilesCommand ? 'app.js\n' : null) });
    const second = await throwsMessage(() => applyRemixToInstalledApp(recordFor(), merging.deps));
    ok(isRemixConflictError(second.error), 'an unfinished merge is refused too');
    eq(merging.installed, null, 'install() never ran');
    removeRemix('com.test.remixable');
}

console.log('applyRemixToInstalledApp — junk is skipped, empty folders refused, a changed id refused');
{
    const withJunk = makeDeps({
        folderFiles: { ...appFileBytes(), '.gitignore': encode('node_modules'), '.github/workflows/ci.yml': encode('on: push') },
    });
    await applyRemixToInstalledApp(recordFor(), withJunk.deps);
    const rawOut = JSON.stringify(Object.keys(withJunk.installed?.files ?? {}));
    ok(!rawOut.includes('.gitignore'), '.gitignore not packaged');
    ok(!rawOut.includes('.github'), '.github/ not packaged');

    const empty = makeDeps({ folderFiles: { '.gitignore': encode('x') } });
    const { message } = await throwsMessage(() => applyRemixToInstalledApp(recordFor(), empty.deps));
    ok(message.includes('empty'), 'only-junk folder refused with a readable error');

    const other = makeDeps({
        folderFiles: {
            ...appFileBytes(),
            'app.json': encode(manifestJson({ id: 'com.other.thing', name: 'Other', version: '9.9.9' })),
        },
    });
    const idErr = await throwsMessage(() => applyRemixToInstalledApp(recordFor(), other.deps));
    ok(idErr.message.includes('com.other.thing') && idErr.message.includes('com.test.remixable'), 'id mismatch explains both ids');
    removeRemix('com.test.remixable');
}

// ── restore / delete / recovery / changes ────────────────────────────────────

console.log('restoreOriginalApp — reinstalls the base through a temp worktree and flips the dock');
{
    const fake = makeDeps();
    const result = await restoreOriginalApp(recordFor({ dock: 'remix', baseCommit: 'basesha1' }), fake.deps);
    const temp = `${ROOT}/Remixes/.restore-com.test.remixable`;
    ok(fake.calls.some((c) => c.command === `git worktree add --detach '${temp}' basesha1`), 'worktree at the base commit');
    ok(fake.calls.some((c) => c.command === `git worktree remove --force '${temp}'`), 'temp worktree removed afterwards');
    eq(fake.installed?.manifest.id, 'com.test.remixable', 'the original was installed');
    eq(result.record.dock, 'original', 'the dock now runs the original');
    const none = await throwsMessage(() => restoreOriginalApp(recordFor({ baseCommit: null }), makeDeps().deps));
    ok(none.message.includes('no saved copy'), 'no base commit → a readable error');
    removeRemix('com.test.remixable');
}

console.log('deleteRemixWorkspace — removes the folder, then the record');
{
    saveRemix(recordFor({ appId: 'com.test.gone', folder: `${ROOT}/Remixes/com.test.gone` }));
    const fake = makeDeps();
    await deleteRemixWorkspace(getRemixForApp('com.test.gone')!, fake.deps);
    ok(fake.removed.includes(`${ROOT}/Remixes/com.test.gone`), 'folder removed');
    eq(getRemixForApp('com.test.gone'), undefined, 'record removed');
}

console.log('recoverRemixRecords — lost records come back from each workspace’s .git mirror');
{
    const folder = `${ROOT}/Remixes/com.test.recover`;
    const meta = recordFor({ appId: 'com.test.recover', folder: '/elsewhere', dock: 'remix' });
    const fake = makeDeps({
        dirs: ['com.test.recover', '.restore-x', 'not-a-remix'],
        texts: { [`${folder}|.git/chatoss-remix.json`]: JSON.stringify(meta) },
    });
    const recovered = await recoverRemixRecords(fake.deps);
    eq(recovered.length, 1, 'one workspace recovered');
    eq(getRemixForApp('com.test.recover')?.folder, folder, 'with its real folder');
    const again = await recoverRemixRecords(fake.deps);
    eq(again.length, 0, 'existing records are left alone');
    removeRemix('com.test.recover');
}

console.log('listRemixChanges — PR review lists tracked + untracked changes against upstream');
{
    const fake = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd.startsWith('git diff --name-status -z -M mergebase123')) return 'M\0index.html\0D\0old.css\0';
            if (cmd === 'git status --porcelain -z -uall') return '?? notes.txt\0 M index.html\0';
            return null;
        },
    });
    const set = await listRemixChanges(recordFor(), fake.deps, 'upstream');
    eq(set.base, 'mergebase123', 'measured from the merge-base with upstream');
    eq(set.changes.map((c) => `${c.status}:${c.path}`).join(','), 'modified:index.html,untracked:notes.txt,deleted:old.css', 'tracked + untracked, sorted by path');
    const applied = await listRemixChanges(recordFor({ dock: 'remix', appliedCommit: 'appliedsha' }), makeDeps().deps, 'applied');
    eq(applied.base, 'appliedsha', '"applied" measures from what the dock runs');
}

// ── submitRemixPr ────────────────────────────────────────────────────────────

console.log('submitRemixPr — direct push when the user has write access');
{
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd.includes('viewerPermission')) return 'WRITE\n';
            if (cmd.startsWith('git status --porcelain')) return ' M index.html\n';
            if (cmd.startsWith('gh pr create')) return 'https://github.com/acme/remixable/pull/7\n';
            return null;
        },
    });
    const result = await submitRemixPr(recordFor(), { title: 'Fix the thing', body: 'Why: because.' }, deps);
    eq(result.url, 'https://github.com/acme/remixable/pull/7', 'PR URL returned');
    eq(result.forkOwner, null, 'no fork when the user can write');
    ok(calls.some((c) => c.command.startsWith('git push --set-upstream upstream chatoss/remix')), 'pushed to upstream');
    ok(!calls.some((c) => c.command.startsWith('gh repo fork')), 'no fork created');
    ok(
        calls.some((c) => c.command.includes('gh pr create') && c.command.includes('--repo acme/remixable') && c.command.includes('--base main')),
        'PR created against the upstream repo + branch',
    );
    ok(calls.some((c) => c.command.includes('--head chatoss/remix')), 'direct-push PR heads the local branch');
    removeRemix('com.test.remixable');
}

console.log('submitRemixPr — forks + pushes the fork when the user cannot write');
{
    const { deps, calls } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd.includes('viewerPermission')) return 'READ\n';
            if (cmd.startsWith('gh api user')) return 'octocat\n';
            if (cmd.startsWith('gh repo fork')) return 'Created fork acme/remixable → octocat/remixable\n';
            if (cmd.startsWith('gh pr create')) return 'https://github.com/acme/remixable/pull/9\n';
            return null;
        },
    });
    const result = await submitRemixPr(recordFor(), { title: 'Add dark mode', body: '' }, deps);
    eq(result.forkOwner, 'octocat', 'fork owner reported');
    ok(calls.some((c) => c.command.startsWith('gh repo fork acme/remixable')), 'fork created');
    ok(calls.some((c) => c.command === `git remote remove ${FORK_REMOTE}`), 'stale fork remote cleared first');
    ok(calls.some((c) => c.command === 'git remote add chatoss-fork https://github.com/octocat/remixable.git'), 'fork remote pointed at the user fork');
    ok(calls.some((c) => c.command.startsWith('git push --set-upstream chatoss-fork chatoss/remix')), 'pushed the branch to the fork');
    ok(calls.some((c) => c.command.includes('--head octocat:chatoss/remix')), 'PR head names the fork owner + branch');
    removeRemix('com.test.remixable');
}

console.log('submitRemixPr — an existing open PR is returned instead of failing');
{
    const { deps, calls } = makeDeps({
        fail: (cmd) => (cmd.startsWith('gh pr create') ? { exit_code: 1, stdout: '', stderr: 'a pull request for branch "chatoss/remix" already exists' } : null),
        stdoutFor: (cmd) => {
            if (cmd.includes('viewerPermission')) return 'ADMIN\n';
            if (cmd.startsWith('gh pr list')) return 'https://github.com/acme/remixable/pull/4\n';
            return null;
        },
    });
    const result = await submitRemixPr(recordFor(), { title: 't', body: 'b' }, deps);
    eq(result.url, 'https://github.com/acme/remixable/pull/4', 'fell back to the existing PR URL');
    const list = calls.find((c) => c.command.startsWith('gh pr list'));
    ok(!!list && list.command.includes('-q ".[0].url"') && !list.command.includes("'"), 'the jq filter is double-quoted (cmd.exe-safe)');
    removeRemix('com.test.remixable');
}

console.log('🔴 submitRemixPr — "gh missing" and "not signed in" are different messages');
{
    const missing = makeDeps({ fail: (cmd) => (cmd === 'gh --version' ? { exit_code: 127, stdout: '', stderr: 'sh: gh: command not found' } : null) });
    const m = await throwsMessage(() => submitRemixPr(recordFor(), { title: 't', body: 'b' }, missing.deps));
    ok(m.message.includes('cannot find it') && m.message.includes('brew install gh'), 'missing gh → install instructions (not "sign in")');
    ok(!m.message.includes('not signed in'), 'and never claims the user is signed out');

    const signedOut = makeDeps({ fail: (cmd) => (cmd.startsWith('gh auth status') ? { exit_code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' } : null) });
    const s = await throwsMessage(() => submitRemixPr(recordFor(), { title: 't', body: 'b' }, signedOut.deps));
    ok(s.message.includes('gh auth login'), 'signed out → sign-in instructions');
    ok(s.message.includes('not logged into'), "gh's own words are included");

    const local = makeDeps();
    const l = await throwsMessage(() => submitRemixPr(recordFor({ upstreamUrl: null, upstreamBranch: null }), { title: 't', body: 'b' }, local.deps));
    ok(l.message.includes('no source repo'), 'a local-only remix explains there is nowhere to submit');
}

console.log('🔴 submitRemixPr — conflicts and committed markers are never pushed');
{
    const unresolved = makeDeps({ stdoutFor: (cmd) => (cmd === conflictedFilesCommand ? 'app.js\n' : null) });
    const u = await throwsMessage(() => submitRemixPr(recordFor(), { title: 't', body: 'b' }, unresolved.deps));
    ok(isRemixConflictError(u.error), 'an unfinished merge blocks the PR');
    ok(!unresolved.calls.some((c) => c.command.startsWith('git push')), 'nothing pushed');

    const committed = makeDeps({
        stdoutFor: (cmd) => (cmd === 'git diff --name-only mergebase123' ? 'app.js\n' : null),
        texts: { [`${WS}|app.js`]: CONFLICTED },
    });
    const c = await throwsMessage(() => submitRemixPr(recordFor(), { title: 't', body: 'b' }, committed.deps));
    ok(isRemixConflictError(c.error), 'markers already committed (the old second-click bug) block the PR');
    ok(!committed.calls.some((cmd) => cmd.command.startsWith('git push')), 'nothing pushed');
}

console.log('submitRemixPr — the PR body lands in a file (never on the git command line)');
{
    const { deps, writes } = makeDeps({
        stdoutFor: (cmd) => {
            if (cmd.includes('viewerPermission')) return 'WRITE\n';
            if (cmd.startsWith('gh pr create')) return 'https://github.com/acme/remixable/pull/1\n';
            return null;
        },
    });
    const body = 'Line one\nLine two with "quotes" and $dollars';
    await submitRemixPr(recordFor(), { title: 'Body test', body }, deps);
    ok(writes.some((w) => w.path.endsWith('.git/chatoss-pr-body.md') && w.content === body), 'body written verbatim to .git/chatoss-pr-body.md');
    removeRemix('com.test.remixable');
}

// ── store + misc ─────────────────────────────────────────────────────────────

console.log('record store — list/save/remove + title helpers');
{
    const later = Date.now() + 5000;
    saveRemix(recordFor({ appId: 'com.test.store', updatedAt: later + 100 }));
    saveRemix(recordFor({ appId: 'com.test.store2', updatedAt: later + 200 }));
    const all = listRemixes();
    eq(all[0]?.appId, 'com.test.store2', 'newest first');
    ok(listRemixes().length >= 2, 'both listed');
    removeRemix('com.test.store');
    eq(getRemixForApp('com.test.store'), undefined, 'removed record gone');
    removeRemix('com.test.store2');
    eq(defaultPrTitle({ appName: 'Remixable' }), 'Remix: Remixable changes', 'default PR title');
}

// 🔴 THE v1.27.0 LAUNCH CRASH. listRemixes is useSyncExternalStore's getSnapshot,
// and it returned a NEW array on every call — React read that as a store change
// after every render and re-rendered until error #185 ("Maximum update depth
// exceeded"), at the app root, on every start. getSnapshot must be referentially
// STABLE until the store actually changes.
console.log('record store — the snapshot is stable between changes (the v1.27.0 crash)');
{
    const first = listRemixes();
    ok(listRemixes() === first, 'two reads with nothing changed return the SAME array');
    saveRemix(recordFor({ appId: 'com.test.snapshot', updatedAt: Date.now() + 9000 }));
    const afterSave = listRemixes();
    ok(afterSave !== first, 'a save produces a new snapshot');
    ok(listRemixes() === afterSave, '…which is then stable again');
    eq(afterSave[0]?.appId, 'com.test.snapshot', 'still newest first');
    ok(!first.some((r) => r.appId === 'com.test.snapshot'), 'the previous snapshot was not mutated in place');
    saveRemix(recordFor({ appId: 'com.test.snapshot', updatedAt: Date.now() + 9500 }));
    const afterUpdate = listRemixes();
    ok(afterUpdate !== afterSave, 'updating an existing record produces a new snapshot');
    removeRemix('com.test.snapshot');
    const afterRemove = listRemixes();
    ok(afterRemove !== afterUpdate && listRemixes() === afterRemove, 'a remove produces a new, stable snapshot');
    ok(getActiveRemixAppId() === getActiveRemixAppId(), 'the active-id snapshot is stable too');
}

console.log('record store — another window’s write is picked up by reloadRemixRecords (and only then)');
{
    const before = listRemixes();
    reloadRemixRecords();
    ok(listRemixes() === before, 'a reload with nothing changed keeps the snapshot identity');
    // Simulate ANOTHER window persisting a record straight to storage.
    const other = recordFor({ appId: 'com.test.otherwindow', updatedAt: Date.now() + 20_000 });
    store.set('chatoss.remixes.v1', JSON.stringify([...before, other]));
    eq(getRemixForApp('com.test.otherwindow'), undefined, 'this window does not see it yet (in-memory cache)');
    reloadRemixRecords();
    ok(!!getRemixForApp('com.test.otherwindow'), 'after the reload it does');
    ok(listRemixes() !== before, 'and the snapshot changed');
    removeRemix('com.test.otherwindow');
}

console.log('record store — local writes fire the cross-window hook');
{
    let fired = 0;
    setRemixStoreHooks({ onChange: () => (fired += 1) });
    saveRemix(recordFor({ appId: 'com.test.hook' }));
    removeRemix('com.test.hook');
    eq(fired, 2, 'save and remove both broadcast');
    setRemixStoreHooks({});
}

console.log('parseRemoteList + parseStatusFiles');
{
    eq(parseRemoteList('upstream\thttps://github.com/acme/remixable.git (fetch)\nupstream\thttps://github.com/acme/remixable.git (push)\n').length, 2, 'remotes parsed');
    eq(parseRemoteList('chatoss-fork\thttps://github.com/octocat/remixable.git (push)')[0]?.name, 'chatoss-fork', 'fork remote name');
    const files = parseStatusFiles(' M index.html\nA  new.js\n?? scratch.txt\n');
    ok(files.includes('index.html') && files.includes('new.js') && files.includes('scratch.txt'), 'status files parsed');
}

console.log('RemixConflictError carries its files');
{
    const err = new RemixConflictError('x', ['a.js']);
    ok(isRemixConflictError(err) && err.files[0] === 'a.js', 'files are attached');
    ok(!isRemixConflictError(new Error('x')), 'a plain error is not a conflict error');
}

// ── Summary ──────────────────────────────────────────────────────────────────
if (failures > 0) {
    console.error(`\n${failures} remix test assertion(s) failed.`);
    process.exit(1);
}
console.log('\nremix.test.ts — all assertions passed.');
