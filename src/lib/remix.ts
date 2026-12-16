// Remix workspaces for .aip apps — "fork an app, keep pulling upstream updates,
// send your changes back as a GitHub PR".
//
// The model is deliberately GIT-FIRST, because git is the only thing that can
// honestly answer the user's two hard requirements at once:
//   1. "update my app to the latest version WHILE KEEPING my remix" — that is a
//      three-way merge (base = the version the remix started from, theirs =
//      upstream, ours = the remix), and git already does that correctly.
//   2. "send my remix as a PR to the app's repo" — a branch + a push + gh.
//
// So a remix is a REAL git clone of the app's source repo (when the app is
// update-tracked), checked out on its own branch AT THE COMMIT MATCHING THE
// INSTALLED VERSION, with the installed version's files imported on top as the
// starting point. From there:
//   • the remix agent edits files in the workspace like any Code project;
//   • "Pull upstream update" runs git fetch + merge (conflicts surface as real
//     conflict markers the agent can resolve IN the workspace);
//   • "Apply to my ChatOSS" rebuilds a .aip from the workspace and installs it
//     in place, so the dock runs the remix;
//   • "Restore original app" reinstalls the version the remix started from;
//   • "Submit PR" commits, forks when needed, pushes, and opens a PR with gh.
//
// 🔴 Three rules this module exists to hold (each shipped as a real bug in
// v1.27/v1.28 — see AGENTS.md "REMIX"):
//   • NEVER commit, install, or push conflict markers. Every write path checks
//     for an unfinished merge first (readMergeState / assertResolved) — a second
//     "Update" click once committed `<<<<<<<` lines and installed a broken app.
//   • The remix branch starts from the commit that MATCHES the installed
//     version (findRemixBase), never blindly from upstream HEAD — importing old
//     files over a newer HEAD recorded a revert of the upstream update, so
//     every later pull said "up to date" and a PR would have sent the author a
//     revert of their own work.
//   • Only what git tracks (plus untracked, non-ignored files) is packaged
//     (packageRemixFiles) — the folder walk alone shipped agent scratch files
//     the workspace's own .gitignore excluded.
//
// This module is the PURE core: record store + command builders + operations
// with all I/O injected (see RemixDeps). The real wiring lives in
// lib/remixApp.ts so this file unit-tests without desktop/external-app imports.
// See remix.test.ts.

import { useSyncExternalStore } from 'react';
import { bytesToBase64, buildAipBytes, parseAipBytes, type ParsedAip } from './aip';
import { compareVersions, parseGithubRepo } from './aipUpdateCheck';

// ── Records ──────────────────────────────────────────────────────────────────

/** What the dock is running for a remixed app. */
export type RemixDock = 'remix' | 'original';

/** One remix workspace. Persisted in localStorage (chatoss.remixes.v1) AND
 *  mirrored into <folder>/.git/chatoss-remix.json so the workspace is
 *  self-describing — recoverRemixRecords re-adopts it if the registry is lost. */
export interface RemixRecord {
    /** The .aip app id this workspace remixes. */
    appId: string;
    /** The app's display name (from its manifest at remix time). */
    appName: string;
    /** Absolute path of the workspace (a git repo). */
    folder: string;
    /** The installed manifest version the remix was imported from. */
    baseVersion: string;
    /** The git commit of the imported base state (what "Restore original" reinstalls). */
    baseCommit: string | null;
    /** Canonical github.com URL of the app's source repo; null for a local-only
     *  remix (dropped .aip with no repo, or a failed clone). */
    upstreamUrl: string | null;
    /** The upstream default branch the clone checked out (null for local-only). */
    upstreamBranch: string | null;
    /** The remix branch inside the workspace. */
    branch: string;
    /** Directory containing app.json, relative to `folder` ('.' at the root).
     *  A repo that keeps the app in a subfolder ("app/") remixes in place. */
    subdir: string;
    /** Set when the upstream clone failed — the workspace is local-only and the
     *  message explains why (private repo, offline, no git…). */
    upstreamError: string | null;
    createdAt: number;
    updatedAt: number;
    /** What the dock runs for this app. Absent on records written before this
     *  field existed — see inferLegacyDock. Update-with-merge only applies when
     *  the dock runs the remix. */
    dock?: RemixDock;
    /** HEAD when the remix was last applied to the dock (null = never). */
    appliedCommit?: string | null;
    /** When the remix was last applied (epoch ms). */
    appliedAt?: number | null;
    /** The manifest version that was last applied. */
    appliedVersion?: string | null;
    /** The last upstream ref merged into the remix ("v1.2.0", "upstream/main"). */
    lastMergedRef?: string | null;
    /** How the base commit was chosen ("tag v1.0.0", "app.json 1.0.0",
     *  "upstream tip", "local") — shown in the panel so a surprising base is
     *  explainable. */
    baseSource?: string | null;
}

const REMIXES_KEY = 'chatoss.remixes.v1';
const ACTIVE_KEY = 'chatoss.remix.active.v1';
/** The localStorage key the records live under (the cross-window `storage`
 *  listener in lib/remixApp.ts watches it). */
export const REMIXES_STORAGE_KEY = REMIXES_KEY;
/** The folder name under the ChatOSS app-data dir (Application Support on
 *  macOS, %APPDATA% on Windows, ~/.local/share on Linux) that holds every
 *  remix workspace. */
export const REMIX_DIR = 'Remixes';
/** The remix branch inside every workspace. */
export const REMIX_BRANCH = 'chatoss/remix';
/** Where the gh PR body file lands (inside .git — never committed, never
 *  packaged into a .aip because the folder walk skips dot-directories). */
export const PR_BODY_REL = '.git/chatoss-pr-body.md';
/** The workspace metadata mirror (inside .git — never committed). */
export const REMIX_METADATA_REL = '.git/chatoss-remix.json';

// ── Record store (localStorage-backed, subscribable) ─────────────────────────

const isRecordShape = (r: unknown): r is RemixRecord =>
    !!r &&
    typeof r === 'object' &&
    typeof (r as RemixRecord).appId === 'string' &&
    typeof (r as RemixRecord).folder === 'string';

const parseRecords = (raw: string | null): RemixRecord[] => {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isRecordShape);
    } catch {
        return [];
    }
};

let cache: RemixRecord[] | null = null;
const listeners = new Set<() => void>();

const notify = (): void => {
    for (const listener of listeners) listener();
};

const readStorage = (): string | null => {
    try {
        return localStorage.getItem(REMIXES_KEY);
    } catch {
        return null;
    }
};

const load = (): RemixRecord[] => {
    if (cache) return cache;
    cache = parseRecords(readStorage());
    return cache;
};

const persist = (): void => {
    try {
        localStorage.setItem(REMIXES_KEY, JSON.stringify(load()));
    } catch {
        // preview quota — the workspace on disk is still the source of truth
    }
};

/** Hooks the app wiring installs (lib/remixApp.ts): `onChange` fires after THIS
 *  window persisted a change, so other windows can be told to reload. Kept as
 *  an injection so this module never imports the Tauri event bus. */
let storeHooks: { onChange?: () => void } = {};
export const setRemixStoreHooks = (hooks: { onChange?: () => void }): void => {
    storeHooks = hooks;
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

/**
 * The sorted list useRemixes hands to useSyncExternalStore — built once per
 * change of the records, and the SAME array until the next change.
 *
 * 🔴 v1.27.0 CRASHED ON EVERY LAUNCH because of this function. It returned
 * `[...load()].sort(…)` — a NEW array on every call — and it is
 * useSyncExternalStore's `getSnapshot`. React compares snapshots with
 * Object.is, so every read looked like a store change: render → commit → the
 * store-consistency check reads a "different" snapshot → forced re-render →
 * again, until React gives up with error #185 ("Maximum update depth
 * exceeded"). useRemixes is called by useRemixWorkspace at the APP ROOT, so the
 * whole UI was replaced by the error screen for every user on every start —
 * Reload and "Reset view" could not escape it, and the dock's Update button
 * never rendered, so the broken build could not even update itself.
 * getSnapshot must return a cached value; every writer below clears this.
 */
let sortedSnapshot: RemixRecord[] | null = null;

/** Every remix workspace, newest first. Stable between changes (see above) —
 *  and SHARED: callers must not mutate it. */
export const listRemixes = (): RemixRecord[] => {
    if (!sortedSnapshot) sortedSnapshot = [...load()].sort((a, b) => b.updatedAt - a.updatedAt);
    return sortedSnapshot;
};

export const getRemixForApp = (appId: string): RemixRecord | undefined =>
    load().find((record) => record.appId === appId);

export const saveRemix = (record: RemixRecord): void => {
    // A NEW array, never an in-place edit of the cached one: the old array may
    // be what a component rendered from.
    const records = [...load()];
    const idx = records.findIndex((r) => r.appId === record.appId);
    if (idx >= 0) records[idx] = record;
    else records.push(record);
    cache = records;
    sortedSnapshot = null;
    persist();
    notify();
    storeHooks.onChange?.();
};

export const removeRemix = (appId: string): void => {
    const records = load();
    const next = records.filter((r) => r.appId !== appId);
    if (next.length === records.length) return;
    cache = next;
    sortedSnapshot = null;
    persist();
    if (getActiveRemixAppId() === appId) setActiveRemixAppId(null);
    notify();
    storeHooks.onChange?.();
};

/**
 * Re-read the records from storage — ANOTHER window wrote them (the
 * singleton-changed bus or a `storage` event told us). Before this existed a
 * second window kept its stale in-memory list forever: its Update button did a
 * plain overwrite of a remixed app, and its Remix button failed with "folder
 * already exists". Keeps the snapshot identity when nothing changed.
 */
export const reloadRemixRecords = (): void => {
    const next = parseRecords(readStorage());
    const prev = cache ?? [];
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    cache = next;
    sortedSnapshot = null;
    notify();
};

let activeCache: string | null | undefined;
export const getActiveRemixAppId = (): string | null => {
    if (activeCache !== undefined) return activeCache;
    try {
        activeCache = localStorage.getItem(ACTIVE_KEY) || null;
    } catch {
        activeCache = null;
    }
    return activeCache;
};

export const setActiveRemixAppId = (appId: string | null): void => {
    if (activeCache === appId) return;
    activeCache = appId;
    try {
        if (appId) localStorage.setItem(ACTIVE_KEY, appId);
        else localStorage.removeItem(ACTIVE_KEY);
    } catch {
        // non-essential UI state — ignore.
    }
    notify();
};

/** React hook: all remixes (re-renders on save/remove/active change). */
export const useRemixes = (): RemixRecord[] => useSyncExternalStore(subscribe, listRemixes, listRemixes);
export const useActiveRemixAppId = (): string | null =>
    useSyncExternalStore(subscribe, getActiveRemixAppId, getActiveRemixAppId);

// ── Dock state ───────────────────────────────────────────────────────────────

/** What the dock runs for a record. Records from before the `dock` field are
 *  treated as the remix (the old behavior) until the controller migrates them
 *  with inferLegacyDock. */
export const remixDock = (record: Pick<RemixRecord, 'dock'>): RemixDock => record.dock ?? 'remix';

/** Best guess for a record written before `dock` existed: in those builds the
 *  only things that installed an app after its remix was created were Apply and
 *  the remix-merging Update — both of which installed the REMIX. So "installed
 *  after the remix was created" means the dock runs the remix. */
export const inferLegacyDock = (record: Pick<RemixRecord, 'createdAt'>, installedAt: number | null | undefined): RemixDock =>
    typeof installedAt === 'number' && installedAt > record.createdAt + 1000 ? 'remix' : 'original';

// ── Pure helpers (unit-tested) ───────────────────────────────────────────────

export type RemixPlatform = 'macos' | 'windows' | 'linux';

/** The separator a folder path already uses ('\\' for a pure Windows path). */
const sepOf = (path: string): string => (path.includes('\\') && !path.includes('/') ? '\\' : '/');

/** The folder holding every workspace: <contentDir>/Remixes. */
export const remixesRoot = (contentDir: string): string => {
    const sep = sepOf(contentDir);
    return `${contentDir.replace(/[\\/]+$/, '')}${sep}${REMIX_DIR}`;
};

/** The workspace path for an app: <contentDir>/Remixes/<appId>. */
export const remixFolderForApp = (contentDir: string, appId: string): string =>
    `${remixesRoot(contentDir)}${sepOf(contentDir)}${appId}`;

/** Join an absolute folder and a POSIX-style relative path (written with the
 *  folder's own separator, so a Windows workspace never gets mixed slashes). */
export const joinPath = (folder: string, rel: string): string => {
    const clean = rel.replace(/^\.\//, '');
    if (!clean || clean === '.') return folder;
    const sep = sepOf(folder);
    return `${folder.replace(/[\\/]+$/, '')}${sep}${sep === '\\' ? clean.replace(/\//g, '\\') : clean}`;
};

/** The parent directory of an absolute path ('' when there is none). */
export const dirName = (path: string): string => {
    const norm = path.replace(/[\\/]+$/, '');
    const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
    return idx > 0 ? norm.slice(0, idx) : '';
};

/** The last path segment. */
export const baseNameOf = (path: string): string => {
    const norm = path.replace(/[\\/]+$/, '');
    const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
    return idx >= 0 ? norm.slice(idx + 1) : norm;
};

/** Shell-quote for the platform exec_command actually uses: sh -c (single
 *  quotes, embedded ' becomes '\'') or cmd /C (double quotes). */
export const shellQuote = (value: string, platform: RemixPlatform): string => {
    if (platform === 'windows') return `"${value.replace(/"/g, '""')}"`;
    return `'${value.replace(/'/g, `'\\''`)}'`;
};

/**
 * Prefix a command with the tool directories a GUI app's PATH is missing.
 *
 * 🔴 exec_command runs `sh -c` with the PATH the app was launched with — for a
 * macOS app opened from the Dock that is `/usr/bin:/bin:/usr/sbin:/sbin`, so a
 * Homebrew `gh` (/opt/homebrew/bin or /usr/local/bin) was invisible and Submit
 * PR reported "not signed in" to users who were signed in. Same prefix
 * codeTools.ts's search uses. cmd.exe inherits the user's full PATH, so
 * Windows needs none.
 */
export const withToolPath = (command: string, platform: RemixPlatform): string => {
    if (platform === 'windows') return command;
    const dirs = platform === 'macos' ? '/opt/homebrew/bin:/usr/local/bin' : '/usr/local/bin:/home/linuxbrew/.linuxbrew/bin';
    return `export PATH="${dirs}:$PATH"; ${command}`;
};

/** True when a command failed because the program itself is missing (sh: 127,
 *  cmd.exe: 9009 / "is not recognized"). */
export const isCommandNotFound = (result: RemixExecResult): boolean =>
    result.exit_code === 127 ||
    result.exit_code === 9009 ||
    /command not found|is not recognized as an internal or external command|not found$/im.test(result.stderr);

/** What to tell a user whose machine has no git. */
export const gitMissingMessage = (platform: RemixPlatform): string =>
    platform === 'windows'
        ? 'Remix needs git, and it is not installed. Install Git for Windows from https://git-scm.com/download/win, restart ChatOSS, then try again.'
        : platform === 'macos'
          ? 'Remix needs git, and it is not installed. Open Terminal and run `xcode-select --install` (or install Git from https://git-scm.com), then try again.'
          : 'Remix needs git, and it is not installed. Install it with your package manager (for example `sudo apt install git`), then try again.';

/** What to tell a user whose machine has no GitHub CLI (or ChatOSS can't see it). */
export const ghMissingMessage = (platform: RemixPlatform): string =>
    platform === 'windows'
        ? 'Submit PR needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it from https://cli.github.com (or run `winget install GitHub.cli`), run `gh auth login` once, restart ChatOSS, then click Submit PR again.'
        : platform === 'macos'
          ? 'Submit PR needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it with `brew install gh` (or from https://cli.github.com), run `gh auth login` once in Terminal, then click Submit PR again.'
          : 'Submit PR needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it from https://cli.github.com (your package manager has it too), run `gh auth login` once, then click Submit PR again.';

/** `git clone` into the workspace — creates missing parent directories. The
 *  upstream remote is named `upstream` so a later fork can own `origin`-ish
 *  names without collision (we push to a `chatoss-fork` remote instead). */
export const cloneCommand = (url: string, folder: string, platform: RemixPlatform): string =>
    `git clone --origin upstream ${shellQuote(url, platform)} ${shellQuote(folder, platform)}`;

/** `git init` into the workspace (local-only remix) — also creates parents.
 *  `-b main` per AGENTS.md rule 10 (the remix branch is created right after). */
export const initCommand = (folder: string, platform: RemixPlatform): string =>
    `git init -b main ${shellQuote(folder, platform)}`;

/** Create the remix branch — at `startPoint` (the base commit) when given. */
export const checkoutNewBranchCommand = (branch: string, startPoint?: string | null): string =>
    startPoint ? `git checkout -b ${branch} ${startPoint}` : `git checkout -b ${branch}`;
export const currentBranchCommand = 'git rev-parse --abbrev-ref HEAD';
export const gitVersionCommand = 'git --version';
export const fetchUpstreamCommand = 'git fetch upstream --prune --tags';
/** `ref` is a full ref ("upstream/main", "refs/tags/v1.2.0"). */
export const countBehindCommand = (ref: string): string => `git rev-list --count HEAD..${ref}`;
export const countAheadCommand = (ref: string): string => `git rev-list --count ${ref}..HEAD`;
export const mergeUpstreamCommand = (ref: string, label: string = ref): string =>
    `git merge --no-ff ${ref} -m "Merge upstream ${label.replace(/"/g, '')} into the remix"`;
export const mergeInProgressCommand = 'git rev-parse -q --verify MERGE_HEAD';
export const finishMergeCommand = 'git commit --no-edit';
export const conflictedFilesCommand = 'git diff --name-only --diff-filter=U';
/** Files that differ from `base` (a sha or HEAD) in the index or working tree. */
export const diffNamesCommand = (base: string): string => `git diff --name-only ${base}`;
export const diffNameStatusCommand = (base: string): string => `git diff --name-status -z -M ${base}`;
export const statusCommand = 'git status --porcelain';
export const statusZCommand = 'git status --porcelain -z -uall';
/** Every file git considers part of the project: tracked + untracked-but-not-ignored. */
export const lsFilesCommand = 'git ls-files -z --cached --others --exclude-standard';
export const tagListCommand = 'git tag --list';
export const addAllCommand = 'git add -A';
export const commitCommand = (message: string, platform: RemixPlatform): string =>
    `git commit -m ${shellQuote(message, platform)}`;
export const headShaCommand = 'git rev-parse HEAD';
/** Resolve a ref to its commit sha ("" + exit 1 when it doesn't exist). */
export const revParseCommitCommand = (ref: string): string => `git rev-parse -q --verify "${ref}^{commit}"`;
export const mergeBaseCommand = (ref: string): string => `git merge-base HEAD ${ref}`;
/** The app.json history with just the changed lines — findVersionIntroCommit
 *  reads it. `--pretty=oneline` (not a %-format): cmd.exe expands `%…%`. */
export const appJsonHistoryCommand = (appJsonPath: string): string =>
    `git log --pretty=oneline --no-color -p --unified=0 -n 400 -- "${appJsonPath}"`;
export const worktreeAddCommand = (path: string, sha: string, platform: RemixPlatform): string =>
    `git worktree add --detach ${shellQuote(path, platform)} ${sha}`;
export const worktreeRemoveCommand = (path: string, platform: RemixPlatform): string =>
    `git worktree remove --force ${shellQuote(path, platform)}`;
export const worktreePruneCommand = 'git worktree prune';
export const makeDirCommand = (absPath: string, platform: RemixPlatform): string =>
    platform === 'windows' ? `mkdir ${shellQuote(absPath, platform)}` : `mkdir -p ${shellQuote(absPath, platform)}`;
export const gitConfigGetCommand = (key: string): string => `git config ${key}`;
export const gitConfigSetCommand = (key: string, value: string, platform: RemixPlatform): string =>
    `git config ${key} ${shellQuote(value, platform)}`;

/** Agent note files that live beside an app's code but are never app assets. */
const AGENT_NOTE_FILES = new Set(['AGENTS.md', 'MEMORY.md', 'CLAUDE.md']);

/** Paths never packaged into a rebuilt .aip from a remix workspace: anything
 *  hidden (.git/, .github/, .gitignore, .claude/, .DS_Store, ._resource forks),
 *  node_modules, stray .aip archives, macOS zip debris, root-level agent notes,
 *  and the remix metadata itself. */
export const isRemixJunkPath = (path: string): boolean =>
    path === 'chatoss-remix.json' ||
    AGENT_NOTE_FILES.has(path) ||
    path.endsWith('.aip') ||
    path.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules' || seg === '__MACOSX');

/** Parse NUL-separated git output (`-z`) into its entries. */
export const parseLsFiles = (stdout: string): string[] => stdout.split('\0').map((line) => line.trim()).filter(Boolean);

/** Parse a newline list (`git diff --name-only`, `git tag --list`, …). */
export const parseConflictedFiles = (stdout: string): string[] =>
    stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

/** Parse `git status --porcelain` output into changed file paths. The status
 *  columns are FIXED-WIDTH ("XY PATH" — the first column is a space for
 *  worktree-only changes), so the line is NOT trim()med before slicing: doing
 *  that shifted every path by a character. Only trailing whitespace goes. */
export const parseStatusFiles = (stdout: string): string[] =>
    stdout
        .split('\n')
        .map((line) => line.replace(/\s+$/, ''))
        .filter((line) => line.length > 3)
        .map((line) => line.slice(3).trim());

/** One changed file in a workspace, for the Changes view and PR review. */
export interface RemixChange {
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
    /** The previous path of a rename. */
    oldPath?: string;
}

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/** Parse `git status --porcelain -z -uall`: entries are "XY path\0", and a
 *  rename/copy is followed by an extra "\0origPath". Returns untracked and
 *  unmerged entries (the name-status diff covers everything else). */
export const parseStatusZ = (stdout: string): RemixChange[] => {
    const out: RemixChange[] = [];
    const parts = stdout.split('\0');
    for (let i = 0; i < parts.length; i += 1) {
        const entry = parts[i];
        if (entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const path = entry.slice(3);
        if (code[0] === 'R' || code[0] === 'C') i += 1; // skip the original path
        if (code === '??') out.push({ path, status: 'untracked' });
        else if (UNMERGED_CODES.has(code)) out.push({ path, status: 'conflicted' });
    }
    return out;
};

/** Parse `git diff --name-status -z -M <base>`. */
export const parseNameStatusZ = (stdout: string): RemixChange[] => {
    const out: RemixChange[] = [];
    const parts = stdout.split('\0').filter((part) => part.length > 0);
    for (let i = 0; i < parts.length; i += 1) {
        const status = parts[i];
        const kind = status[0];
        if (kind === 'R' || kind === 'C') {
            const oldPath = parts[i + 1];
            const path = parts[i + 2];
            i += 2;
            if (path) out.push({ path, oldPath, status: kind === 'R' ? 'renamed' : 'added' });
            continue;
        }
        const path = parts[i + 1];
        i += 1;
        if (!path) continue;
        out.push({
            path,
            status: kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : kind === 'U' ? 'conflicted' : 'modified',
        });
    }
    return out;
};

/** True when text still holds a git conflict block: a `<<<<<<<`/`>>>>>>>` line
 *  AND a `=======` separator (both, so a lone Markdown rule never trips it). */
export const hasConflictMarkers = (text: string): boolean =>
    /^(?:<{7}|>{7})(?: |$)/m.test(text) && /^={7}\r?$/m.test(text);

/** Pick the tag that marks an installed version: the release tag it was
 *  installed from, then `v<version>` / `<version>`, then a single unambiguous
 *  prefixed tag (`notes-v1.2.0`, `notes@1.2.0` — multi-app repos). */
export const pickVersionTag = (tags: string[], version: string, releaseTag?: string | null): string | null => {
    const set = new Set(tags);
    if (releaseTag && set.has(releaseTag)) return releaseTag;
    const v = version.trim();
    if (!v) return null;
    for (const candidate of [`v${v}`, v, `V${v}`]) if (set.has(candidate)) return candidate;
    const suffixed = tags.filter((tag) => tag.endsWith(`-v${v}`) || tag.endsWith(`-${v}`) || tag.endsWith(`@${v}`) || tag.endsWith(`/v${v}`));
    return suffixed.length === 1 ? suffixed[0] : null;
};

/** From `git log --pretty=oneline -p --unified=0 -- app.json` output (newest
 *  first), the NEWEST commit whose diff sets `"version"` to `version` — the
 *  commit that introduced the installed version. Starting the remix there (and
 *  importing the installed files on top) can never revert later upstream work:
 *  anything newer merges in on the next pull. */
export const findVersionIntroCommit = (log: string, version: string): string | null => {
    let current: string | null = null;
    for (const line of log.split('\n')) {
        const head = /^([0-9a-f]{40,64})(?: |$)/.exec(line);
        if (head) {
            current = head[1];
            continue;
        }
        if (!current || !line.startsWith('+') || line.startsWith('+++')) continue;
        const match = /"version"\s*:\s*"([^"]+)"/.exec(line);
        if (match && match[1].trim() === version.trim()) return current;
    }
    return null;
};

/** Where app.json sits for `appId` among a repo's app.json files: the one whose
 *  id matches (shallowest first), else the only one, else the root one. null =
 *  the repo holds several apps and none is this one. */
export const pickAppJsonCandidate = (candidates: Array<{ path: string; id: string | null }>, appId: string): string | null => {
    const dirOf = (path: string): string => (path === 'app.json' ? '.' : path.slice(0, -'/app.json'.length));
    const byDepth = (a: { path: string }, b: { path: string }) =>
        a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path);
    const matches = candidates.filter((c) => c.id === appId).sort(byDepth);
    if (matches.length > 0) return dirOf(matches[0].path);
    if (candidates.length === 1) return dirOf(candidates[0].path);
    if (candidates.some((c) => c.path === 'app.json')) return '.';
    return null;
};

/** The PR title's fallback when the caller gives none. */
export const defaultPrTitle = (record: Pick<RemixRecord, 'appName'>): string => `Remix: ${record.appName} changes`;

/** The default commit message for remix edits. */
export const defaultCommitMessage = (record: Pick<RemixRecord, 'appName'>): string => `Remix: update ${record.appName}`;

/** True when every byte of `bytes` round-trips as UTF-8 text, i.e. the file
 *  can be written through the text write path instead of the binary one. */
export const isDecodableText = (bytes: Uint8Array): boolean => {
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
};

// ── Injected I/O ─────────────────────────────────────────────────────────────

export interface RemixExecResult {
    exit_code: number;
    stdout: string;
    stderr: string;
}

/** Everything the operations below need from the app, injected so the module
 *  stays import-light and unit-testable (see lib/remixApp.ts for the real
 *  wiring). */
export interface RemixDeps {
    /** exec_command (runs `sh -c` on macOS/Linux, `cmd /C` on Windows). */
    exec: (command: string, cwd?: string | null) => Promise<RemixExecResult>;
    /** Text write rooted at the workspace (write_file_in_project — the root
     *  must exist). Creates parent dirs. */
    writeTextIn: (root: string, relPath: string, content: string) => Promise<void>;
    /** Text read rooted at a folder (read_file_in_project). Throws on a missing
     *  or non-UTF-8 file. */
    readTextIn: (root: string, relPath: string) => Promise<string>;
    /** Base64 binary write to an absolute path (parent dir must exist). */
    writeBinaryAbs: (absPath: string, contentB64: string) => Promise<void>;
    /** mkdir -p. */
    makeDirAbs: (absPath: string) => Promise<void>;
    /** Does a path exist on disk? THROWS when the check itself fails — a failed
     *  probe must never be read as "gone" (that deleted live remix records). */
    pathExists: (absPath: string) => Promise<boolean>;
    /** Recursively delete a folder. */
    removeDir: (absPath: string) => Promise<void>;
    /** The names of the sub-folders of a folder. */
    listDirs: (absPath: string) => Promise<string[]>;
    /** The ChatOSS app-data dir. */
    contentDir: () => Promise<string | null>;
    /** Recursively read files under (root, path) → rel path → bytes. */
    readFolder: (root: string, path: string) => Promise<Record<string, Uint8Array>>;
    /** Install a parsed .aip (lib/externalApps.installExternalApp), returning
     *  the installed manifest identity so callers can report it. */
    install: (
        parsed: ParsedAip,
        source: { repoUrl?: string } | undefined,
    ) => Promise<{ name: string; version: string }>;
    platform: RemixPlatform;
}

/** The app files to import for a remix: every file of the installed .aip. */
export interface RemixAppSource {
    id: string;
    name: string;
    version: string;
    sourceRepoUrl?: string | null;
    /** The GitHub release tag the installed version came from (install
     *  snapshot), when known — the most reliable remix base. */
    releaseTag?: string | null;
    files: Record<string, Uint8Array>;
}

/** Thrown when an operation would commit, install, or push unresolved merge
 *  conflicts. `files` feeds the UI and the conflict prompt for the agent. */
export class RemixConflictError extends Error {
    readonly files: string[];
    constructor(message: string, files: string[]) {
        super(message);
        this.name = 'RemixConflictError';
        this.files = files;
    }
}

export const isRemixConflictError = (err: unknown): err is RemixConflictError =>
    err instanceof Error && err.name === 'RemixConflictError' && Array.isArray((err as RemixConflictError).files);

const outputTail = (result: RemixExecResult, lines = 4): string =>
    (result.stderr || result.stdout).trim().split('\n').slice(-lines).join(' ').trim();

const runOk = async (
    deps: RemixDeps,
    command: string,
    cwd: string | null,
    errorLabel: string,
): Promise<RemixExecResult> => {
    const result = await deps.exec(command, cwd);
    if (result.exit_code !== 0) {
        const detail = outputTail(result);
        throw new Error(`${errorLabel}${detail ? `: ${detail}` : ` (exit ${result.exit_code})`}`);
    }
    return result;
};

const revParse = async (deps: RemixDeps, folder: string, ref: string): Promise<string | null> => {
    const result = await deps.exec(revParseCommitCommand(ref), folder);
    const sha = result.stdout.trim();
    return result.exit_code === 0 && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
};

const headSha = async (deps: RemixDeps, folder: string): Promise<string | null> => {
    const head = await deps.exec(headShaCommand, folder);
    return head.exit_code === 0 ? head.stdout.trim() || null : null;
};

const countRef = async (deps: RemixDeps, folder: string, command: string): Promise<number | null> => {
    const result = await deps.exec(command, folder);
    if (result.exit_code !== 0) return null;
    const n = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(n) ? n : null;
};

/** Commit a clean identity ONCE per workspace when the user's git has none —
 *  otherwise the very first import commit dies with "Please tell me who you
 *  are", which reads as a broken remix rather than a missing git config. The
 *  config is LOCAL to the remix repo (never global). */
const ensureGitIdentity = async (deps: RemixDeps, folder: string): Promise<void> => {
    const email = await deps.exec(gitConfigGetCommand('user.email'), folder);
    if (email.exit_code === 0 && email.stdout.trim()) return;
    await deps.exec(gitConfigSetCommand('user.email', 'remix@chatoss.local', deps.platform), folder);
    await deps.exec(gitConfigSetCommand('user.name', 'ChatOSS Remix', deps.platform), folder);
};

/** Fail fast (and readably) when git itself is missing. */
const ensureGitAvailable = async (deps: RemixDeps): Promise<void> => {
    let result: RemixExecResult;
    try {
        result = await deps.exec(gitVersionCommand, null);
    } catch {
        throw new Error(gitMissingMessage(deps.platform));
    }
    if (result.exit_code !== 0 || !/git version/i.test(result.stdout)) throw new Error(gitMissingMessage(deps.platform));
};

/** Write one app file into the workspace: text files go through the text path
 *  (parent dirs auto-created); anything else gets a mkdir + binary write. */
const writeWorkspaceFile = async (
    deps: RemixDeps,
    folder: string,
    subdir: string,
    relPath: string,
    bytes: Uint8Array,
): Promise<void> => {
    const rel = subdir === '.' || !subdir ? relPath : `${subdir.replace(/\/+$/, '')}/${relPath}`;
    if (isDecodableText(bytes)) {
        await deps.writeTextIn(folder, rel, new TextDecoder().decode(bytes));
        return;
    }
    const abs = joinPath(folder, rel);
    const parent = dirName(abs);
    if (parent) await deps.makeDirAbs(parent);
    await deps.writeBinaryAbs(abs, bytesToBase64(bytes));
};

const writeRemixMetadata = async (deps: RemixDeps, record: RemixRecord): Promise<void> => {
    try {
        await deps.writeTextIn(record.folder, REMIX_METADATA_REL, JSON.stringify(record, null, 2));
    } catch {
        // metadata is a convenience copy — the registry is authoritative.
    }
};

/** Save a changed record AND refresh its on-disk mirror (what recovery reads). */
const persistRecord = async (deps: RemixDeps, record: RemixRecord): Promise<RemixRecord> => {
    saveRemix(record);
    await writeRemixMetadata(deps, record);
    return record;
};

/** Find the directory containing THIS app's app.json inside a cloned repo.
 *  Lists files with `git ls-files -z` and filters in JS (single-quoted
 *  pathspecs are literal under cmd.exe), then reads each candidate's id: a
 *  repo holding several apps must import into the matching one — taking the
 *  first alphabetically wrote the installed files over a DIFFERENT app. */
const detectSubdir = async (deps: RemixDeps, folder: string, appId: string): Promise<string | null> => {
    const listing = await deps.exec(lsFilesCommand, folder);
    if (listing.exit_code !== 0) return '.';
    const paths = parseLsFiles(listing.stdout).filter(
        (path) =>
            (path === 'app.json' || path.endsWith('/app.json')) &&
            !path.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules'),
    );
    if (paths.length === 0) return '.';
    const candidates: Array<{ path: string; id: string | null }> = [];
    for (const path of paths.slice(0, 60)) {
        let id: string | null = null;
        try {
            const parsed = JSON.parse(await deps.readTextIn(folder, path)) as { id?: unknown };
            id = typeof parsed?.id === 'string' ? parsed.id : null;
        } catch {
            id = null;
        }
        candidates.push({ path, id });
    }
    return pickAppJsonCandidate(candidates, appId);
};

/** How the remix base was chosen. `sha` null = stay on the clone's HEAD. */
export interface RemixBase {
    sha: string | null;
    source: string;
    /** false = start from upstream as-is, WITHOUT importing the installed files
     *  (the installed version is older and was not found in the history). */
    importInstalled: boolean;
    /** The version the remix starts from (the installed one, or upstream's). */
    version: string;
}

/** The upstream commit matching the INSTALLED version: its release tag, else
 *  the commit that set app.json's version to it. When neither exists and the
 *  upstream tip is NEWER than the installed version, the remix starts from the
 *  tip without importing the older files — importing them would record a revert
 *  of the upstream update (see the file header). */
const findRemixBase = async (
    deps: RemixDeps,
    folder: string,
    subdir: string,
    version: string,
    releaseTag: string | null | undefined,
): Promise<RemixBase> => {
    const tags = await deps.exec(tagListCommand, folder);
    if (tags.exit_code === 0) {
        const tag = pickVersionTag(parseConflictedFiles(tags.stdout), version, releaseTag);
        if (tag) {
            const sha = await revParse(deps, folder, `refs/tags/${tag}`);
            if (sha) return { sha, source: `tag ${tag}`, importInstalled: true, version };
        }
    }
    const appJsonPath = subdir === '.' ? 'app.json' : `${subdir}/app.json`;
    const history = await deps.exec(appJsonHistoryCommand(appJsonPath), folder);
    if (history.exit_code === 0) {
        const sha = findVersionIntroCommit(history.stdout, version);
        if (sha) return { sha, source: `app.json ${version}`, importInstalled: true, version };
    }
    let tipVersion: string | null = null;
    try {
        const manifest = JSON.parse(await deps.readTextIn(folder, appJsonPath)) as { version?: unknown };
        tipVersion = typeof manifest?.version === 'string' ? manifest.version : null;
    } catch {
        tipVersion = null;
    }
    if (tipVersion && compareVersions(tipVersion, version) > 0) {
        return {
            sha: null,
            source: `upstream ${tipVersion} (installed ${version} is not in the repo's history)`,
            importInstalled: false,
            version: tipVersion,
        };
    }
    return { sha: null, source: 'upstream tip', importInstalled: true, version };
};

// ── Create ───────────────────────────────────────────────────────────────────

export interface CreateRemixOptions {
    /** 'fresh' (default) throws when a live workspace record already exists;
     *  'reuse' opens the existing one instead. */
    onExisting?: 'fresh' | 'reuse';
}

/** Re-adopt a workspace folder whose record was lost, from its metadata
 *  mirror. null when the folder is not a remix of `appId`. */
const adoptWorkspaceFolder = async (deps: RemixDeps, folder: string, appId: string): Promise<RemixRecord | null> => {
    try {
        const meta = JSON.parse(await deps.readTextIn(folder, REMIX_METADATA_REL)) as unknown;
        if (!isRecordShape(meta) || meta.appId !== appId) return null;
        return await persistRecord(deps, { ...meta, folder, updatedAt: Date.now() });
    } catch {
        return null;
    }
};

/**
 * Create (or open) the remix workspace for an installed app:
 *   1. clone the app's source repo (update-tracked apps) or git init (local),
 *   2. branch at the commit matching the installed version (findRemixBase),
 *   3. import the INSTALLED version's files on top,
 *   4. commit the import when it changed anything, on branch chatoss/remix.
 *
 * The workspace path is <contentDir>/Remixes/<appId>. A folder already there
 * with no record (the record was lost — cleared WebKit storage, another
 * window) is RE-ADOPTED from its .git/chatoss-remix.json instead of refused.
 */
export const createRemixWorkspace = async (
    app: RemixAppSource,
    deps: RemixDeps,
    opts: CreateRemixOptions = {},
): Promise<RemixRecord> => {
    const contentDir = await deps.contentDir();
    if (!contentDir) throw new Error('Remix workspaces need the ChatOSS desktop app — the browser preview has no disk access.');
    const folder = remixFolderForApp(contentDir, app.id);

    const existing = getRemixForApp(app.id);
    if (existing) {
        // A record whose folder was deleted outside the app is stale — drop it
        // and rebuild rather than dead-ending the user on a missing folder.
        // pathExists THROWS when it cannot tell (never "gone" by accident).
        if (await deps.pathExists(existing.folder)) {
            if (opts.onExisting === 'reuse') return existing;
            throw new Error(`A remix workspace for this app already exists at ${existing.folder}.`);
        }
        removeRemix(app.id);
    }

    if (await deps.pathExists(folder)) {
        const adopted = await adoptWorkspaceFolder(deps, folder, app.id);
        if (adopted) return adopted;
        throw new Error(
            `There is already a folder at ${folder}, but it is not a ChatOSS remix of ${app.name}. Move or delete that folder, then try again.`,
        );
    }

    await ensureGitAvailable(deps);

    const branch = REMIX_BRANCH;
    let upstreamUrl = app.sourceRepoUrl?.trim() || null;
    let upstreamBranch: string | null = null;
    let upstreamError: string | null = null;
    let subdir = '.';
    let base: RemixBase = { sha: null, source: 'local', importInstalled: true, version: app.version };

    const initLocal = async () => {
        const parent = dirName(folder);
        if (parent) await deps.exec(makeDirCommand(parent, deps.platform), null);
        await runOk(deps, initCommand(folder, deps.platform), null, 'Could not create the remix workspace');
        await deps.exec(checkoutNewBranchCommand(branch), folder);
    };

    if (upstreamUrl) {
        const parent = dirName(folder);
        if (parent) await deps.exec(makeDirCommand(parent, deps.platform), null);
        const clone = await deps.exec(cloneCommand(upstreamUrl, folder, deps.platform), null);
        if (clone.exit_code !== 0) {
            // git removes the folder it created on a failed clone; a leftover
            // (a partial checkout) is cleared before the local fallback.
            upstreamError = outputTail(clone, 3) || `git clone exited ${clone.exit_code}`;
            if (await deps.pathExists(folder).catch(() => false)) await deps.removeDir(folder);
            upstreamUrl = null;
            await initLocal();
        } else {
            const detected = await detectSubdir(deps, folder, app.id);
            if (detected === null) {
                // Several apps in the repo and none is this one — importing
                // into a guessed folder would overwrite a different app.
                const repoUrl = upstreamUrl;
                upstreamError = `${repoUrl} holds several apps and none has the id ${app.id}, so this remix stays on this computer.`;
                await deps.removeDir(folder);
                upstreamUrl = null;
                await initLocal();
            } else {
                subdir = detected;
                const head = await deps.exec(currentBranchCommand, folder);
                upstreamBranch = head.stdout.trim() || 'main';
                base = await findRemixBase(deps, folder, subdir, app.version, app.releaseTag);
                // Branch BEFORE importing: the import commit then lives on the
                // remix branch, on top of the matching upstream commit.
                await runOk(deps, checkoutNewBranchCommand(branch, base.sha), folder, 'Could not create the remix branch');
            }
        }
    } else {
        await initLocal();
    }

    await ensureGitIdentity(deps, folder);

    if (base.importInstalled) {
        for (const [path, bytes] of Object.entries(app.files)) {
            await writeWorkspaceFile(deps, folder, subdir, path, bytes);
        }
    }

    // Commit the import only when something actually changed (a clone at the
    // SAME version stages nothing — the base commit IS the upstream one).
    const status = await deps.exec(statusCommand, folder);
    if (status.stdout.trim()) {
        await deps.exec(addAllCommand, folder);
        await deps.exec(commitCommand(`Import ${app.name} v${app.version} as the remix base`, deps.platform), folder);
    }
    const baseCommit = await headSha(deps, folder);

    const now = Date.now();
    const record: RemixRecord = {
        appId: app.id,
        appName: app.name,
        folder,
        baseVersion: base.version,
        baseCommit,
        upstreamUrl,
        upstreamBranch,
        branch,
        subdir,
        upstreamError,
        createdAt: now,
        updatedAt: now,
        // A new remix is not in the dock until the user applies it.
        dock: 'original',
        appliedCommit: null,
        appliedAt: null,
        appliedVersion: null,
        lastMergedRef: null,
        baseSource: base.source,
    };
    return persistRecord(deps, record);
};

// ── Merge state (the conflict guard every write path runs) ───────────────────

export interface RemixMergeState {
    /** An upstream merge was started and not committed (MERGE_HEAD exists). */
    inProgress: boolean;
    /** Files git still lists as unmerged. */
    unmerged: string[];
    /** Changed files that still contain conflict markers (resolved in git's
     *  eyes — `git add`ed — but not actually fixed). */
    markers: string[];
}

/** Read which of `paths` still hold conflict markers (binary/missing skipped). */
const findMarkerFiles = async (deps: RemixDeps, folder: string, paths: string[]): Promise<string[]> => {
    const found: string[] = [];
    for (const path of paths.slice(0, 300)) {
        try {
            if (hasConflictMarkers(await deps.readTextIn(folder, path))) found.push(path);
        } catch {
            // binary, deleted, or unreadable — cannot hold a text marker
        }
    }
    return found;
};

/** The workspace's merge/conflict state. Cheap: three git calls plus a read of
 *  the files that differ from HEAD. */
export const readMergeState = async (record: Pick<RemixRecord, 'folder'>, deps: RemixDeps): Promise<RemixMergeState> => {
    const merging = await deps.exec(mergeInProgressCommand, record.folder);
    const inProgress = merging.exit_code === 0 && merging.stdout.trim().length > 0;
    const unmergedResult = await deps.exec(conflictedFilesCommand, record.folder);
    const unmerged = unmergedResult.exit_code === 0 ? parseConflictedFiles(unmergedResult.stdout) : [];
    const changed = await deps.exec(diffNamesCommand('HEAD'), record.folder);
    const candidates = changed.exit_code === 0 ? parseConflictedFiles(changed.stdout).filter((f) => !unmerged.includes(f)) : [];
    const markers = await findMarkerFiles(deps, record.folder, candidates);
    return { inProgress, unmerged, markers };
};

const conflictFiles = (state: RemixMergeState): string[] => [...new Set([...state.unmerged, ...state.markers])];

/** Throw a RemixConflictError when the workspace holds unresolved conflicts. */
const assertResolved = (state: RemixMergeState, action: string): void => {
    const files = conflictFiles(state);
    if (files.length > 0) {
        throw new RemixConflictError(
            `Resolve the upstream merge before you ${action} — ${files.length} file(s) still have conflicts: ${files.join(', ')}. The remix agent can resolve them for you.`,
            files,
        );
    }
};

// ── Status ───────────────────────────────────────────────────────────────────

/** The workspace's changed (uncommitted) files — [] when clean. */
export const remixChangedFiles = async (record: RemixRecord, deps: RemixDeps): Promise<string[]> => {
    const status = await deps.exec(statusCommand, record.folder);
    if (status.exit_code !== 0) return [];
    return parseStatusFiles(status.stdout);
};

/** What upstream is compared against: a release tag, or the default branch. */
export interface RemixUpstreamTarget {
    kind: 'tag' | 'branch';
    /** The ref git resolves ("refs/tags/v1.2.0", "upstream/main"). */
    ref: string;
    /** What the UI shows ("v1.2.0", "main"). */
    label: string;
}

export const upstreamTargetFor = (record: Pick<RemixRecord, 'upstreamBranch'>, tag?: string | null): RemixUpstreamTarget | null => {
    if (tag) return { kind: 'tag', ref: `refs/tags/${tag}`, label: tag };
    if (!record.upstreamBranch) return null;
    return { kind: 'branch', ref: `upstream/${record.upstreamBranch}`, label: record.upstreamBranch };
};

/** Everything the Remix panel shows about a workspace. */
export interface RemixWorkspaceStatus {
    merge: RemixMergeState;
    /** Uncommitted files. */
    changedFiles: string[];
    head: string | null;
    /** The upstream target counted against (null = local-only). */
    target: RemixUpstreamTarget | null;
    /** Upstream commits not in the remix yet (null = unknown). */
    behind: number | null;
    /** Remix commits not in upstream (null = unknown). */
    ahead: number | null;
    /** Why the fetch failed, when it did (offline, private repo…). */
    fetchError: string | null;
    checkedAt: number;
}

/** Read the workspace state; `fetch` refreshes upstream first (network).
 *  `tag` compares against a release tag instead of the default branch. */
export const remixWorkspaceStatus = async (
    record: RemixRecord,
    deps: RemixDeps,
    opts: { fetch?: boolean; tag?: string | null } = {},
): Promise<RemixWorkspaceStatus> => {
    const merge = await readMergeState(record, deps);
    const changedFiles = await remixChangedFiles(record, deps);
    const head = await headSha(deps, record.folder);
    let fetchError: string | null = null;
    let target: RemixUpstreamTarget | null = null;
    let behind: number | null = null;
    let ahead: number | null = null;
    if (record.upstreamUrl && record.upstreamBranch) {
        if (opts.fetch) {
            const fetched = await deps.exec(fetchUpstreamCommand, record.folder);
            if (fetched.exit_code !== 0) fetchError = outputTail(fetched, 2) || 'git fetch failed';
        }
        target = upstreamTargetFor(record, opts.tag);
        // A tag the fetch didn't bring (or no fetch yet) falls back to the branch.
        if (target?.kind === 'tag' && !(await revParse(deps, record.folder, target.ref))) target = upstreamTargetFor(record);
        if (target) {
            behind = await countRef(deps, record.folder, countBehindCommand(target.ref));
            ahead = await countRef(deps, record.folder, countAheadCommand(target.ref));
        }
    }
    return { merge, changedFiles, head, target, behind, ahead, fetchError, checkedAt: Date.now() };
};

// ── Pull upstream ────────────────────────────────────────────────────────────

export type RemixPullResult =
    | { status: 'no-upstream'; detail: string }
    | { status: 'up-to-date'; detail: string; target: RemixUpstreamTarget }
    | { status: 'merged'; detail: string; target: RemixUpstreamTarget }
    | { status: 'conflicts'; conflicts: string[]; detail: string; unresolved: boolean };

/**
 * Fetch upstream and merge it (the default branch, or a release `tag`) into
 * the remix branch:
 *   • an unfinished merge with conflicts → 'conflicts' again, NOTHING committed
 *     (🔴 the second-click bug: this used to `git add -A && git commit` the
 *     markers as the merge and report "up to date");
 *   • a resolved-but-uncommitted merge is finished first;
 *   • other uncommitted work is committed first (git refuses to merge over a
 *     dirty tree) — unless it holds conflict markers;
 *   • nothing new upstream → 'up-to-date'; a clean merge → 'merged';
 *   • a conflicted merge → 'conflicts', left in the merging state so the remix
 *     agent can resolve the markers and commit.
 */
export const pullUpstreamIntoRemix = async (
    record: RemixRecord,
    deps: RemixDeps,
    opts: { tag?: string | null } = {},
): Promise<RemixPullResult> => {
    if (!record.upstreamUrl || !record.upstreamBranch) {
        return { status: 'no-upstream', detail: 'This remix has no source repo to pull from — it was created from a local .aip.' };
    }
    const merge = await readMergeState(record, deps);
    const unresolved = conflictFiles(merge);
    if (unresolved.length > 0) {
        return {
            status: 'conflicts',
            conflicts: unresolved,
            unresolved: true,
            detail: `The last upstream merge is not finished — ${unresolved.length} file(s) still have conflicts: ${unresolved.join(', ')}.`,
        };
    }
    await ensureGitIdentity(deps, record.folder);
    if (merge.inProgress) {
        await runOk(deps, finishMergeCommand, record.folder, 'Could not finish the upstream merge');
    } else {
        const dirty = await remixChangedFiles(record, deps);
        if (dirty.length > 0) {
            await deps.exec(addAllCommand, record.folder);
            const message = `Remix: work in progress before pulling upstream (${new Date().toISOString().slice(0, 10)})`;
            await runOk(deps, commitCommand(message, deps.platform), record.folder, 'Could not commit your remix changes before pulling');
        }
    }

    await runOk(deps, fetchUpstreamCommand, record.folder, `Could not fetch from ${record.upstreamUrl}`);

    const target = upstreamTargetFor(record, opts.tag);
    if (!target) return { status: 'no-upstream', detail: 'This remix has no upstream branch to pull from.' };
    if (!(await revParse(deps, record.folder, target.ref))) {
        throw new Error(
            target.kind === 'tag'
                ? `Upstream has no tag ${target.label} yet — try again in a minute, or pull ${record.upstreamBranch} from the Remix panel.`
                : `Upstream has no branch ${target.label}.`,
        );
    }

    const behind = await countRef(deps, record.folder, countBehindCommand(target.ref));
    if (behind === 0) {
        if (target.kind === 'tag' && record.lastMergedRef !== target.label) {
            await persistRecord(deps, { ...record, lastMergedRef: target.label, updatedAt: Date.now() });
        }
        return { status: 'up-to-date', detail: `Already up to date with ${target.label}.`, target };
    }

    const result = await deps.exec(mergeUpstreamCommand(target.ref, target.label), record.folder);
    if (result.exit_code === 0) {
        await persistRecord(deps, { ...record, lastMergedRef: target.label, updatedAt: Date.now() });
        return { status: 'merged', detail: result.stdout.trim().split('\n').slice(-1)[0] || `Merged ${target.label}.`, target };
    }
    const conflicts = await deps.exec(conflictedFilesCommand, record.folder);
    const files = parseConflictedFiles(conflicts.stdout);
    if (files.length > 0) {
        await persistRecord(deps, { ...record, lastMergedRef: target.label, updatedAt: Date.now() });
        return {
            status: 'conflicts',
            conflicts: files,
            unresolved: false,
            detail: `${target.label} conflicts with your remix in ${files.length} file(s): ${files.join(', ')}`,
        };
    }
    const detail = outputTail(result);
    throw new Error(`Could not merge ${target.label}${detail ? `: ${detail}` : ''}`);
};

// ── Commits ──────────────────────────────────────────────────────────────────

export interface RemixCommitResult {
    committed: boolean;
    sha: string | null;
    files: string[];
}

/** Commit any pending workspace changes (no-op when clean). Refuses — with a
 *  RemixConflictError — while conflicts are unresolved. */
export const commitRemixChanges = async (
    record: RemixRecord,
    message: string,
    deps: RemixDeps,
): Promise<RemixCommitResult> => {
    const merge = await readMergeState(record, deps);
    assertResolved(merge, 'commit');
    const files = await remixChangedFiles(record, deps);
    if (files.length === 0 && !merge.inProgress) return { committed: false, sha: null, files: [] };
    await ensureGitIdentity(deps, record.folder);
    await deps.exec(addAllCommand, record.folder);
    await runOk(deps, commitCommand(message, deps.platform), record.folder, 'Could not commit the remix');
    const sha = await headSha(deps, record.folder);
    await persistRecord(deps, { ...record, updatedAt: Date.now() });
    return { committed: true, sha, files };
};

// ── Packaging (what Apply / Restore install) ─────────────────────────────────

/**
 * The app files of a workspace (or a worktree of it), exactly as they would
 * ship: the folder walk intersected with what git considers part of the
 * project (`git ls-files --cached --others --exclude-standard`), minus
 * isRemixJunkPath. 🔴 The walk alone ignored .gitignore — a real remix would
 * have shipped 3 MB of agent test harnesses its own .gitignore excluded.
 * Without git (ls-files fails) the walk + junk filter is the fallback.
 */
export const packageRemixFiles = async (
    record: Pick<RemixRecord, 'folder' | 'subdir'>,
    deps: RemixDeps,
): Promise<Record<string, Uint8Array>> => {
    const raw = await deps.readFolder(record.folder, record.subdir || '.');
    const listing = await deps.exec(lsFilesCommand, record.folder);
    let allowed: Set<string> | null = null;
    if (listing.exit_code === 0) {
        const prefix = !record.subdir || record.subdir === '.' ? '' : `${record.subdir.replace(/\/+$/, '')}/`;
        allowed = new Set(
            parseLsFiles(listing.stdout)
                .filter((path) => path.startsWith(prefix))
                .map((path) => path.slice(prefix.length).normalize('NFC')),
        );
    }
    const files: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(raw)) {
        if (isRemixJunkPath(path)) continue;
        if (allowed && !allowed.has(path.normalize('NFC'))) continue;
        files[path] = bytes;
    }
    return files;
};

/** Text files among `files` that still hold conflict markers. */
export const filesWithConflictMarkers = (files: Record<string, Uint8Array>): string[] =>
    Object.entries(files)
        .filter(([, bytes]) => isDecodableText(bytes) && hasConflictMarkers(new TextDecoder().decode(bytes)))
        .map(([path]) => path);

const buildCheckedAip = (record: Pick<RemixRecord, 'appId' | 'folder' | 'subdir'>, files: Record<string, Uint8Array>): ParsedAip => {
    if (Object.keys(files).length === 0) {
        throw new Error(`The remix folder is empty (${joinPath(record.folder, record.subdir || '.')}).`);
    }
    const markers = filesWithConflictMarkers(files);
    if (markers.length > 0) {
        throw new RemixConflictError(
            `These files still contain merge conflict markers, so installing them would break the app: ${markers.join(', ')}. Ask the remix agent to resolve them first.`,
            markers,
        );
    }
    const parsed = parseAipBytes(buildAipBytes(files));
    if (parsed.manifest.id !== record.appId) {
        throw new Error(
            `This remix's app.json now declares the id "${parsed.manifest.id}", but it remixes "${record.appId}". Change the id back to install it over the original app.`,
        );
    }
    return parsed;
};

// ── Apply the workspace back into the dock ───────────────────────────────────

export interface ApplyRemixResult {
    name: string;
    version: string;
    files: number;
    record: RemixRecord;
}

/**
 * Rebuild a .aip from the workspace's app folder and install it in place, so
 * the dock runs the remix. Pending edits are committed first so
 * `appliedCommit` names EXACTLY what was installed. Refuses unresolved
 * conflicts, conflict markers in any packaged file, and a changed app id.
 */
export const applyRemixToInstalledApp = async (record: RemixRecord, deps: RemixDeps): Promise<ApplyRemixResult> => {
    await commitRemixChanges(record, `Remix: ${record.appName} applied to the dock`, deps);
    const files = await packageRemixFiles(record, deps);
    const parsed = buildCheckedAip(record, files);
    const installed = await deps.install(parsed, record.upstreamUrl ? { repoUrl: record.upstreamUrl } : undefined);
    const now = Date.now();
    const next = await persistRecord(deps, {
        ...(getRemixForApp(record.appId) ?? record),
        appName: parsed.manifest.name,
        dock: 'remix',
        appliedCommit: await headSha(deps, record.folder),
        appliedAt: now,
        appliedVersion: parsed.manifest.version,
        updatedAt: now,
    });
    return { name: installed.name, version: installed.version, files: Object.keys(files).length, record: next };
};

// ── Restore the original / delete the remix ──────────────────────────────────

/**
 * Reinstall the version the remix started from (its base commit), and mark
 * the dock as running the original — so the titlebar Update goes back to plain
 * updates. The workspace and its history are untouched. Reads the base through
 * a temporary git worktree (binary-safe, no checkout of the workspace).
 */
export const restoreOriginalApp = async (record: RemixRecord, deps: RemixDeps): Promise<ApplyRemixResult> => {
    if (!record.baseCommit) {
        throw new Error('This remix has no saved copy of the original app to restore. Reinstall the app from the Store or its repo instead.');
    }
    const temp = joinPath(dirName(record.folder), `.restore-${record.appId}`);
    await deps.exec(worktreePruneCommand, record.folder);
    if (await deps.pathExists(temp).catch(() => false)) {
        await deps.exec(worktreeRemoveCommand(temp, deps.platform), record.folder);
        if (await deps.pathExists(temp).catch(() => false)) await deps.removeDir(temp);
    }
    await runOk(deps, worktreeAddCommand(temp, record.baseCommit, deps.platform), record.folder, 'Could not read the original version');
    try {
        const files = await packageRemixFiles({ folder: temp, subdir: record.subdir }, deps);
        const parsed = buildCheckedAip(record, files);
        const installed = await deps.install(parsed, record.upstreamUrl ? { repoUrl: record.upstreamUrl } : undefined);
        const next = await persistRecord(deps, {
            ...(getRemixForApp(record.appId) ?? record),
            dock: 'original',
            updatedAt: Date.now(),
        });
        return { name: installed.name, version: installed.version, files: Object.keys(files).length, record: next };
    } finally {
        await deps.exec(worktreeRemoveCommand(temp, deps.platform), record.folder);
        await deps.exec(worktreePruneCommand, record.folder);
    }
};

/** Delete a remix: its workspace folder (history included) and its record. The
 *  installed app is left exactly as it is. */
export const deleteRemixWorkspace = async (record: RemixRecord, deps: RemixDeps): Promise<void> => {
    await deps.removeDir(record.folder);
    removeRemix(record.appId);
};

// ── Recovery ─────────────────────────────────────────────────────────────────

/** Re-adopt workspaces whose records were lost (cleared WebKit storage, an
 *  older build): scan <contentDir>/Remixes/* for .git/chatoss-remix.json.
 *  Returns the records it restored. Never throws. */
export const recoverRemixRecords = async (deps: RemixDeps): Promise<RemixRecord[]> => {
    let contentDir: string | null = null;
    try {
        contentDir = await deps.contentDir();
    } catch {
        return [];
    }
    if (!contentDir) return [];
    const root = remixesRoot(contentDir);
    let names: string[] = [];
    try {
        names = await deps.listDirs(root);
    } catch {
        return [];
    }
    const recovered: RemixRecord[] = [];
    for (const name of names) {
        if (name.startsWith('.') || getRemixForApp(name)) continue;
        const folder = joinPath(root, name);
        try {
            const meta = JSON.parse(await deps.readTextIn(folder, REMIX_METADATA_REL)) as unknown;
            if (!isRecordShape(meta) || meta.appId !== name) continue;
            const record: RemixRecord = { ...meta, folder };
            saveRemix(record);
            recovered.push(record);
        } catch {
            // not a remix workspace (or unreadable) — leave it alone
        }
    }
    return recovered;
};

// ── Changes (the panel's Changes view + PR review) ───────────────────────────

export interface RemixChangeSet {
    /** The commit the changes are measured from (null = nothing to compare). */
    base: string | null;
    /** What that base is, for the UI ("the original app", "upstream main"…). */
    baseLabel: string;
    changes: RemixChange[];
}

/**
 * The files that differ from a base, working tree included:
 *   • 'upstream' — what a PR would carry (vs the merge-base with upstream);
 *   • 'applied'  — what Apply would change in the dock (vs the last applied
 *                  commit, or the original when nothing was applied);
 *   • 'original' — everything the remix changed (vs the base commit).
 */
export const listRemixChanges = async (
    record: RemixRecord,
    deps: RemixDeps,
    against: 'upstream' | 'applied' | 'original',
): Promise<RemixChangeSet> => {
    let base: string | null = null;
    let baseLabel = 'the original app';
    if (against === 'upstream' && record.upstreamBranch) {
        const mb = await deps.exec(mergeBaseCommand(`upstream/${record.upstreamBranch}`), record.folder);
        base = mb.exit_code === 0 ? mb.stdout.trim() || null : null;
        baseLabel = `upstream ${record.upstreamBranch}`;
    } else if (against === 'applied' && remixDock(record) === 'remix' && record.appliedCommit) {
        base = record.appliedCommit;
        baseLabel = 'what your dock runs';
    }
    if (!base) {
        base = record.baseCommit;
        baseLabel = 'the original app';
    }
    if (!base) return { base: null, baseLabel, changes: [] };
    const diff = await deps.exec(diffNameStatusCommand(base), record.folder);
    const status = await deps.exec(statusZCommand, record.folder);
    const byPath = new Map<string, RemixChange>();
    if (diff.exit_code === 0) for (const change of parseNameStatusZ(diff.stdout)) byPath.set(change.path, change);
    if (status.exit_code === 0) {
        for (const change of parseStatusZ(status.stdout)) {
            if (change.status === 'untracked' && byPath.has(change.path)) continue;
            byPath.set(change.path, change);
        }
    }
    const changes = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    return { base, baseLabel, changes };
};

const DIFF_LIMIT = 160_000;

/** The unified diff of one changed file against `base` (an untracked file is
 *  shown whole, as added lines). */
export const remixFileDiff = async (
    record: RemixRecord,
    deps: RemixDeps,
    base: string,
    change: RemixChange,
): Promise<string> => {
    if (change.status === 'untracked') {
        let text = '';
        try {
            text = await deps.readTextIn(record.folder, change.path);
        } catch {
            return `(binary or unreadable file: ${change.path})`;
        }
        const body = text.split('\n').map((line) => `+${line}`).join('\n');
        return `--- /dev/null\n+++ b/${change.path}\n${body}`.slice(0, DIFF_LIMIT);
    }
    const paths = change.oldPath ? [change.oldPath, change.path] : [change.path];
    const quoted = paths.map((path) => shellQuote(path, deps.platform)).join(' ');
    const result = await deps.exec(`git diff --no-color -M ${base} -- ${quoted}`, record.folder);
    if (result.exit_code !== 0) return outputTail(result) || '(no diff)';
    const text = result.stdout.length > DIFF_LIMIT ? `${result.stdout.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : result.stdout;
    return text || '(no textual changes)';
};

// ── PR submission ────────────────────────────────────────────────────────────

export interface RemixPrRequest {
    title: string;
    body: string;
}

export interface RemixPrResult {
    url: string;
    branch: string;
    /** The fork owner when the PR came from a fork, null when pushed to the
     *  repo directly (the user has write access). */
    forkOwner: string | null;
}

/** The remote that holds the user's fork. Deliberately NOT `origin` — the
 *  clone keeps `upstream` as its source so pulls stay honest. */
export const FORK_REMOTE = 'chatoss-fork';

/** `gh` is the same binary on every platform — keep the helper bare. */
const ghCommand = (args: string): string => `gh ${args}`;

/**
 * Commit, fork if needed, push, and open a PR against the app's repo.
 *
 * Flow (all verified by exit codes; every failure carries the gh/git output):
 *   1. `gh --version` then `gh auth status` — "not installed / not on PATH" and
 *      "not signed in" are DIFFERENT messages (the first used to be reported as
 *      the second, a dead end for users who were signed in).
 *   2. refuse unresolved conflicts, and conflict markers anywhere in the PR's
 *      changes; commit pending changes on the remix branch.
 *   3. fork the repo when the user lacks write access; add/replace the fork
 *      remote; push the branch there (else push straight to upstream).
 *   4. `gh pr create` with the user's title/body; an existing PR for the branch
 *      is returned instead of failing the click.
 */
export const submitRemixPr = async (record: RemixRecord, req: RemixPrRequest, deps: RemixDeps): Promise<RemixPrResult> => {
    if (!record.upstreamUrl || !record.upstreamBranch) {
        throw new Error('This remix has no source repo, so there is nowhere to submit a PR. Remix an app published from GitHub to use this.');
    }
    const parsed = parseGithubRepo(record.upstreamUrl);
    if (!parsed) throw new Error(`"${record.upstreamUrl}" is not a GitHub repo URL.`);
    const { owner, repo } = parsed;

    // 1. gh must exist and be signed in.
    const version = await deps.exec(ghCommand('--version'), record.folder);
    if (version.exit_code !== 0) {
        if (isCommandNotFound(version)) throw new Error(ghMissingMessage(deps.platform));
        throw new Error(`The GitHub CLI failed to start: ${outputTail(version, 2) || `exit ${version.exit_code}`}`);
    }
    const auth = await deps.exec(ghCommand('auth status'), record.folder);
    if (auth.exit_code !== 0) {
        const detail = outputTail(auth, 2);
        throw new Error(
            `The GitHub CLI is not signed in. Run \`gh auth login\` in a terminal (once), then click Submit PR again.${detail ? ` (gh said: ${detail})` : ''}`,
        );
    }

    // 2. Never push conflicts: not the unfinished merge, and not markers that
    //    were `git add`ed or committed in any file the PR carries.
    const merge = await readMergeState(record, deps);
    assertResolved(merge, 'submit a PR');
    await deps.exec(fetchUpstreamCommand, record.folder);
    const mb = await deps.exec(mergeBaseCommand(`upstream/${record.upstreamBranch}`), record.folder);
    const prBase = (mb.exit_code === 0 ? mb.stdout.trim() : '') || record.baseCommit;
    if (prBase) {
        const names = await deps.exec(diffNamesCommand(prBase), record.folder);
        const markers = names.exit_code === 0 ? await findMarkerFiles(deps, record.folder, parseConflictedFiles(names.stdout)) : [];
        if (markers.length > 0) {
            throw new RemixConflictError(
                `These files still contain merge conflict markers, so they cannot go into a PR: ${markers.join(', ')}. Ask the remix agent to resolve them first.`,
                markers,
            );
        }
    }
    await commitRemixChanges(record, req.title || defaultCommitMessage(record), deps);

    // 3. Decide fork vs direct push. `gh repo view --json viewerPermission`
    //    reports WRITE/ADMIN when the signed-in user can push.
    const view = await deps.exec(ghCommand(`repo view ${owner}/${repo} --json viewerPermission -q .viewerPermission`), record.folder);
    const permission = view.exit_code === 0 ? view.stdout.trim().toUpperCase() : '';
    const canWrite = permission === 'WRITE' || permission === 'MAINTAIN' || permission === 'ADMIN';

    let pushRemote = 'upstream';
    let forkOwner: string | null = null;
    if (!canWrite) {
        const login = await deps.exec(ghCommand('api user -q .login'), record.folder);
        forkOwner = login.stdout.trim() || null;
        if (!forkOwner) throw new Error('Could not read your GitHub username from the GitHub CLI.');

        // Create the fork if it does not exist yet (idempotent enough: an
        // existing fork fails the create, which we ignore and verify below).
        const fork = await deps.exec(ghCommand(`repo fork ${owner}/${repo} --clone=false`), record.folder);
        if (fork.exit_code !== 0) {
            const check = await deps.exec(ghCommand(`repo view ${forkOwner}/${repo} --json name -q .name`), record.folder);
            if (check.exit_code !== 0) {
                throw new Error(`Could not create or find your fork of ${owner}/${repo}: ${(fork.stderr || fork.stdout).trim().slice(0, 300)}`);
            }
        }

        // Point a dedicated remote at the fork (replace whatever was there).
        await deps.exec(`git remote remove ${FORK_REMOTE}`, record.folder);
        await runOk(
            deps,
            `git remote add ${FORK_REMOTE} https://github.com/${forkOwner}/${repo}.git`,
            record.folder,
            'Could not add the fork remote',
        );
        pushRemote = FORK_REMOTE;
    }

    // 4. Push the branch (force-with-lease on a re-submit: the remix branch is
    //    ours, and a second PR update must land even after a rebase).
    let push = await deps.exec(`git push --set-upstream ${pushRemote} ${record.branch}`, record.folder);
    if (push.exit_code !== 0) {
        push = await deps.exec(`git push --force-with-lease --set-upstream ${pushRemote} ${record.branch}`, record.folder);
    }
    if (push.exit_code !== 0) {
        throw new Error(`Could not push the remix branch: ${outputTail(push, 3)}`);
    }

    // 5. The PR body goes through a file (multi-line + quotes stay intact).
    await deps.writeTextIn(record.folder, PR_BODY_REL, req.body || '');
    const head = forkOwner ? `${forkOwner}:${record.branch}` : record.branch;
    const title = req.title || defaultPrTitle(record);
    const create = await deps.exec(
        ghCommand(
            `pr create --repo ${owner}/${repo} --base ${record.upstreamBranch} --head ${head} --title ${shellQuote(title, deps.platform)} --body-file ${PR_BODY_REL}`,
        ),
        record.folder,
    );
    let url = '';
    if (create.exit_code === 0) {
        url = create.stdout
            .split('\n')
            .map((line) => line.trim())
            .find((line) => line.startsWith('http')) || '';
    }
    if (!url) {
        // Either a PR already exists for this branch (re-submit) or the create
        // failed — in both cases the existing/open PR's URL is what the user
        // wants; only throw when there is genuinely nothing to show. The jq
        // filter is DOUBLE-quoted: single quotes are literal under cmd.exe.
        const existing = await deps.exec(
            ghCommand(`pr list --repo ${owner}/${repo} --head ${head} --state open --json url -q ".[0].url"`),
            record.folder,
        );
        url = existing.stdout.trim();
        if (!url) {
            throw new Error(`Could not open the PR: ${outputTail(create, 3)}`);
        }
    }

    await persistRecord(deps, { ...(getRemixForApp(record.appId) ?? record), updatedAt: Date.now() });
    return { url, branch: record.branch, forkOwner };
};

/** Parse the fork/git remotes a workspace has (used for UI copy — "your fork
 *  chatoss-fork" — and tests). */
export const parseRemoteList = (stdout: string): Array<{ name: string; url: string }> =>
    stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            const [name, ...rest] = line.split(/\s+/);
            return { name, url: rest.join(' ') };
        });
