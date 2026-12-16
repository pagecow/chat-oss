// The REAL wiring for remix workspaces — lib/remix.ts stays I/O-free (its
// operations take injected deps so they unit-test under plain node); this
// module supplies the actual desktop/external-app implementations and the
// small app-facing helpers the Remix UI calls.
//
// Import this ONLY from UI code that runs in the app (never from remix.ts).

import {
    appDataDir,
    deletePathInProject,
    detectPlatform,
    execCommand,
    exportDataB64,
    hasDesktopBridge,
    listDirectory,
    readFileInProject,
    readProjectFolder,
    writeFileInProject,
} from './desktop';
import { filesOf, getExternalApp, installExternalApp } from './externalApps';
import { toWindowsSep } from './paths';
import {
    REMIXES_STORAGE_KEY,
    REMIX_DIR,
    baseNameOf,
    dirName,
    makeDirCommand,
    recoverRemixRecords,
    reloadRemixRecords,
    setRemixStoreHooks,
    shellQuote,
    withToolPath,
    type RemixAppSource,
    type RemixDeps,
    type RemixExecResult,
    type RemixRecord,
} from './remix';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';

/** Whether remix workspaces can run at all (they need real disk + git). */
export const remixAvailable = (): boolean => hasDesktopBridge();

const platform = () => detectPlatform();

/** exec_command with the tool directories a Dock-launched app's PATH lacks
 *  (see withToolPath — this is what made a Homebrew `gh` invisible). */
const exec = (command: string, cwd?: string | null): Promise<RemixExecResult> =>
    execCommand(withToolPath(command, platform()), cwd ?? null);

/** `test -e` / `if exist` — does the path exist? 🔴 THROWS when the probe
 *  itself cannot run: the old version returned false on any failure, and the
 *  caller then deleted a live remix record as "folder gone". */
const pathExists = async (absPath: string): Promise<boolean> => {
    const p = platform();
    const command =
        p === 'windows'
            ? `if exist ${shellQuote(toWindowsSep(absPath), 'windows')} (exit 0) else (exit 1)`
            : `test -e ${shellQuote(absPath, p)}`;
    let result: RemixExecResult;
    try {
        result = await execCommand(command, null);
    } catch (err) {
        throw new Error(`Could not check ${absPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (result.exit_code === 0) return true;
    if (result.exit_code === 1) return false;
    throw new Error(`Could not check ${absPath} (exit ${result.exit_code}).`);
};

/** Recursively delete a remix folder. Refuses anything that is not a direct
 *  child of the Remixes folder (a corrupted record must never aim this at a
 *  real project). Windows falls back to `rmdir /s /q` for git's read-only
 *  pack files. */
const removeDir = async (absPath: string): Promise<void> => {
    const parent = dirName(absPath);
    const name = baseNameOf(absPath);
    if (!parent || !name || baseNameOf(parent) !== REMIX_DIR) {
        throw new Error(`Refusing to delete ${absPath}: it is not a remix workspace folder.`);
    }
    try {
        await deletePathInProject(parent, name);
    } catch (err) {
        if (platform() !== 'windows') throw err;
        const result = await execCommand(`rmdir /s /q ${shellQuote(toWindowsSep(absPath), 'windows')}`, null);
        if (result.exit_code !== 0) throw err;
    }
};

const listDirs = async (absPath: string): Promise<string[]> => {
    const listing = await listDirectory(absPath);
    return listing.entries.filter((entry) => entry.isDirectory).map((entry) => entry.name);
};

/** The real RemixDeps: desktop exec + project-rooted writes + the .aip install
 *  pipeline. Mirrors the interface documentation in lib/remix.ts. */
export const remixDeps = (): RemixDeps => ({
    platform: platform(),
    exec,
    writeTextIn: (root, relPath, content) => writeFileInProject(root, relPath, content),
    readTextIn: (root, relPath) => readFileInProject(root, relPath),
    writeBinaryAbs: (absPath, contentB64) => exportDataB64(absPath, contentB64),
    makeDirAbs: async (absPath) => {
        // mkdir -p (sh) / mkdir (cmd, which creates parents itself). A failure
        // here (path exists as a FILE, permissions) surfaces on the next write.
        await execCommand(makeDirCommand(absPath, platform()), null);
    },
    pathExists,
    removeDir,
    listDirs,
    contentDir: () => appDataDir(),
    readFolder: (root, path) => readProjectFolder(root, path),
    install: async (parsed, source) => {
        const result = await installExternalApp(parsed, source);
        return { name: result.record.manifest.name, version: result.record.manifest.version };
    },
});

/** Build the remix source (installed files + manifest identity) for an app id.
 *  Returns null when the app is not installed — the caller shows "install it
 *  first" instead of creating a phantom workspace. */
export const remixSourceForApp = (appId: string): RemixAppSource | null => {
    const record = getExternalApp(appId);
    if (!record) return null;
    return {
        id: record.id,
        name: record.manifest.name,
        version: record.manifest.version,
        sourceRepoUrl: record.sourceRepoUrl ?? null,
        releaseTag: record.installSnapshot?.releaseTag ?? null,
        files: filesOf(record),
    };
};

let syncStarted = false;

/**
 * Keep every window's remix records in step (idempotent; call once per window).
 * A local save broadcasts `singleton-changed {store:'remixes'}`; other windows
 * reload from localStorage (a `storage` event covers the same ground where the
 * webview delivers it). Before this, a second window never learned about a new
 * remix: its Update button overwrote the remixed app, and its Remix button
 * failed with "folder already exists".
 */
export const startRemixSync = (): void => {
    if (syncStarted) return;
    syncStarted = true;
    setRemixStoreHooks({ onChange: () => broadcastSingleton('remixes') });
    onSingletonChanged('remixes', () => reloadRemixRecords());
    if (typeof window !== 'undefined') {
        window.addEventListener('storage', (event) => {
            if (event.key === REMIXES_STORAGE_KEY || event.key === null) reloadRemixRecords();
        });
    }
};

/** Re-adopt remix workspaces whose records were lost (see recoverRemixRecords).
 *  No-op off-desktop. */
export const recoverRemixes = async (): Promise<RemixRecord[]> =>
    hasDesktopBridge() ? recoverRemixRecords(remixDeps()) : [];
