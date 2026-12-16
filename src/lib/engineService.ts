// engineService — the built-in Agent Engine service (com.chatoss.engine).
//
// The platform agent engine, hosted as a built-in SERVICE app: the app-to-app
// runtime (lib/appToAppApi.ts) boots it HEADLESS whenever another app calls
// com.chatoss.engine.*, and its app.js registers the exported APIs (runTurn /
// status / cancel / answer / buildSystemPrompt / shouldCompact / compact).
// Code, Create, Term Coder, and any coding app plug into this ONE engine
// instead of each reimplementing ~5-8k lines of agent-loop code.
//
// The service app's files live in src/lib/engineService/ (app.json manifest,
// index.html entry, engine.js — the pure injectable engine module with the
// runAgentLoop(chat, executeTool, verify, askUser, updatePlan, spawnSubAgent)
// hook design — serviceTools.js, the default tool executor, and app.js, the
// API registration). This module bundles them as an AppFolder the runtime can
// mount, exactly like an installed .aip app.
//
// The files are bundled via Vite ?raw imports, loaded LAZILY (dynamic import)
// so plain-Node test runners (npx tsx) can import this module without
// resolving the ?raw assets — only the real app (Vite) and the app-to-app
// runtime ever call these.
//
// See docs/app-to-app-api-design.md and the "Agent Engine service" section of
// src/docs/aiGuide.ts.

import type { AppFolder } from './appRuntime';
import type { AppManifest } from './appManifest';
import { normalizeManifest, validateManifest } from './appManifest';

export const ENGINE_SERVICE_ID = 'com.chatoss.engine';

let manifestPromise: Promise<AppManifest> | null = null;
let folderPromise: Promise<AppFolder> | null = null;

const loadRaw = async (): Promise<{
    appJson: string;
    html: string;
    engineJs: string;
    serviceToolsJs: string;
    appJs: string;
}> => {
    const [appJson, html, engineJs, serviceToolsJs, appJs] = await Promise.all([
        import('./engineService/app.json?raw'),
        import('./engineService/index.html?raw'),
        import('./engineService/engine.js?raw'),
        import('./engineService/serviceTools.js?raw'),
        import('./engineService/app.js?raw'),
    ]);
    return {
        appJson: (appJson as { default: string }).default,
        html: (html as { default: string }).default,
        engineJs: (engineJs as { default: string }).default,
        serviceToolsJs: (serviceToolsJs as { default: string }).default,
        appJs: (appJs as { default: string }).default,
    };
};

/** Parse + validate the service's app.json (cached). */
export const engineServiceManifest = (): Promise<AppManifest> => {
    if (!manifestPromise) {
        manifestPromise = loadRaw().then(({ appJson }) => {
            let parsed: unknown;
            try {
                parsed = JSON.parse(appJson);
            } catch {
                throw new Error('The Agent Engine service app.json is not valid JSON.');
            }
            const result = validateManifest(parsed);
            if (!result.valid) {
                throw new Error(
                    `Invalid Agent Engine service app.json:\n${result.errors.map((e) => `  • ${e}`).join('\n')}`,
                );
            }
            const manifest = normalizeManifest(parsed as AppManifest);
            // The service is a BUILT-IN: pre-approved, permanent, never
            // installable as a .aip (com.chatoss.* is reserved) — the same
            // trust level as the dock's built-in apps. Force the flag so a
            // manifest edit can never drop it.
            manifest.builtIn = true;
            return manifest;
        });
    }
    return manifestPromise;
};

/** The service app's folder, in the AppFolder shape the sandbox runtime mounts
 *  (entry HTML + text assets). The runtime boots it with forceInline — the
 *  aip:// protocol serves INSTALLED apps from SQLite, and the service is
 *  bundled, not installed. */
export const engineServiceFolder = (): Promise<AppFolder> => {
    if (!folderPromise) {
        folderPromise = Promise.all([engineServiceManifest(), loadRaw()]).then(([manifest, raw]) => ({
            manifest,
            html: raw.html,
            assets: new Map<string, string>([
                ['engine.js', raw.engineJs],
                ['serviceTools.js', raw.serviceToolsJs],
                ['app.js', raw.appJs],
            ]),
        }));
    }
    return folderPromise;
};
