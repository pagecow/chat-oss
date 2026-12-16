// Publishing an app from a Code conversation: gather an app folder's files
// (binary-safe, via the Rust read_project_folder bridge), zip them into a real
// .aip, and run the SAME install pipeline a dropped .aip uses (parseAipBytes →
// installExternalApp). Reusing the pipeline means every validation rule —
// manifest shape, reserved com.chatoss.* / section ids, lowercase id, icon
// presence + image type, 20 MB unpacked cap, entry file existence — applies
// identically to a published app and a dropped one. There is deliberately no
// shortcut: a folder that wouldn't install via drag-drop won't install via
// publish_app either.
//
// The agent passes a folder path RELATIVE to the open project root, e.g.
// "sticky-notes" for a subfolder or "." if the whole project IS the app. The
// folder's CONTENTS become the zip root (app.json sits at the top), matching
// how a user zips an app folder. A shared-root strip is NOT needed here — the
// Rust command already roots relative paths at the folder's contents — so the
// files map straight through to buildAipBytes.
//
// UPDATE TRACKING (detectPublishSource): when the folder's git repo has a
// GitHub `origin`, the install records it as the app's source repo — the field
// a Store install sets — so a locally published app gets the host's
// Check-for-updates control and the Library's update checks too. Best-effort:
// no repo / no origin / no GitHub → the install is exactly as before.

import { buildAipBytes, parseAipBytes, aipFileName, dataUrlFor, isTextPath } from './aip';
import {
    checkLatestRelease,
    checkRepoAppJson,
    githubUrlFromRemote,
    makeAppJsonSnapshot,
    makeSnapshot,
    type InstallSnapshot,
} from './aipUpdateCheck';
import { installExternalApp, type InstallResult } from './externalApps';
import { gitRemoteUrl, readProjectFolder } from './desktop';
import type { AppFolder } from './appRuntime';

export interface PackageResult {
    /** The install result (fresh install or in-place update). */
    install: InstallResult;
    /** Suggested .aip file name (for an optional export, derived from the name). */
    fileName: string;
    /** The GitHub repo recorded for update tracking (from the folder's git
     *  origin), when one was detected. Absent when the folder is not a git repo,
     *  has no origin, or the origin is not github.com. */
    sourceRepoUrl?: string;
}

/**
 * Build a sandbox-launchable AppFolder from an on-disk app folder (the live
 * preview path for the Create app). Reads every file under the folder, parses
 * app.json, and assembles the entry HTML + text/binary assets the runtime
 * mounts — WITHOUT installing. Throws a readable error if the folder isn't a
 * valid app (so the preview can show the error instead of a blank frame).
 *
 * `folderPath` is an absolute path to the app folder (its CONTENTS become the
 * app root). Reuses the standard zip→parse pipeline so manifest validation +
 * the 20 MB cap apply identically to a previewed app and an installed one.
 */
export const appFolderFromPath = async (folderPath: string): Promise<AppFolder> => {
    const files = await readProjectFolder(folderPath, '.');
    if (Object.keys(files).length === 0) {
        throw new Error('That folder is empty — nothing to preview yet.');
    }
    const parsed = parseAipBytes(buildAipBytes(files));
    const decoder = new TextDecoder();
    const entryBytes = parsed.files[parsed.manifest.entry];
    const html = entryBytes ? decoder.decode(entryBytes) : '<!doctype html><body>Missing entry file.</body>';
    const assets = new Map<string, string>();
    const binaryAssets = new Map<string, string>();
    for (const [path, bytes] of Object.entries(parsed.files)) {
        if (path === parsed.manifest.entry || path === 'app.json') continue;
        if (isTextPath(path)) assets.set(path, decoder.decode(bytes));
        else binaryAssets.set(path, dataUrlFor(path, bytes));
    }
    return { manifest: parsed.manifest, html, assets, binaryAssets };
};

/**
 * Best-effort detection of the app's source repo for update tracking: the
 * folder's git `origin` remote, normalized to a canonical github.com URL, plus
 * a baseline install snapshot so a locally published app carries the same
 * record fields a Store install does. Returns undefined when there is nothing
 * to track, and NEVER throws — update tracking must never fail a publish.
 *
 * The snapshot fetch is best-effort too: the update CHECK is version-based
 * (checkAipUpdate compares the repo's latest release/app.json version to the
 * installed one) and only needs sourceRepoUrl, so a failed or rate-limited
 * fetch just leaves the snapshot off.
 */
export const detectPublishSource = async (
    projectRoot: string,
    folderPath: string,
): Promise<{ repoUrl: string; snapshot?: InstallSnapshot } | undefined> => {
    let repoUrl: string | null;
    try {
        const remote = await gitRemoteUrl(projectRoot, folderPath);
        repoUrl = remote ? githubUrlFromRemote(remote) : null;
    } catch {
        return undefined;
    }
    if (!repoUrl) return undefined;
    try {
        // Same primary/fallback order as the update checker: the latest release
        // is the primary baseline; a repo that never cuts releases falls back to
        // its app.json version on the default branch.
        const release = await checkLatestRelease(repoUrl);
        if (release.status === 'ok') return { repoUrl, snapshot: makeSnapshot(repoUrl, release.release) };
        const appJson = await checkRepoAppJson(repoUrl);
        if (appJson.status === 'ok') return { repoUrl, snapshot: makeAppJsonSnapshot(repoUrl, appJson.appJson) };
    } catch {
        // fall through — the repoUrl alone still enables the update check
    }
    return { repoUrl };
};

/**
 * Package a folder into a .aip and install it into ChatOSS.
 *
 * `folderPath` is relative to `projectRoot` (or "." for the whole root). Throws
 * a readable, user-facing error if the folder isn't a valid app (no app.json,
 * bad manifest, oversized, reserved id, …) so the caller can surface it to the
 * user and the model.
 */
export const packageAndInstallApp = async (projectRoot: string, folderPath: string): Promise<PackageResult> => {
    const files = await readProjectFolder(projectRoot, folderPath);
    if (Object.keys(files).length === 0) {
        const label = folderPath === '.' ? 'the project root' : `"${folderPath}"`;
        throw new Error(`That folder (${label}) is empty, so there's nothing to publish.`);
    }
    // Build the .aip (zip) from the gathered files, then validate + install via
    // the standard pipeline. parseAipBytes enforces the manifest rules and the
    // 20 MB cap; installExternalApp persists + registers the dock pill.
    const aipBytes = buildAipBytes(files);
    const parsed = parseAipBytes(aipBytes);
    // Record the folder's GitHub repo (when it has one) so this install is
    // update-tracked exactly like a Store install. Runs AFTER validation so an
    // invalid app never triggers network calls.
    const source = await detectPublishSource(projectRoot, folderPath);
    const install = await installExternalApp(parsed, source);
    return { install, fileName: aipFileName(parsed.manifest), sourceRepoUrl: source?.repoUrl };
};