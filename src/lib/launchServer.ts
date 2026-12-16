// The `chatoss launch` local model-redirect server (frontend side).
//
// `chatoss launch opencode|claude|codex` points one of the supported
// coding CLIs at a LOCAL HTTP server owned by the ChatOSS desktop app
// (see src-tauri/src/launch.rs for the Rust side: it binds 127.0.0.1 only,
// discovers a free port, and serves an OpenAI-compatible
// POST /v1/chat/completions plus an Anthropic-compatible POST /v1/messages,
// both streaming, routing to whichever backing model the user picked —
// local Ollama, a ChatOSS cloud model, or one of the user's own
// API-key providers from Settings → API Keys).
//
// The server RE-READS its tiny config files (launch-server.json port file,
// launch-model.json model override, the exported default model + Ollama host,
// custom-providers.json, cloud-session.json) on every request, so a Settings
// or picker change mid-session is picked up with no push wiring. This module
// is therefore just the UI surface: a status probe for Settings → Launch
// and the file-export effects App.tsx runs (default model + Ollama host).
//
// Off-desktop (browser preview / npx tsx tests) everything no-ops or stubs.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';
import { ABORTED, raceTimeout, TIMED_OUT } from './launchSubmit';
import type { LaunchCatalogModel } from './launchCatalog';

export interface LaunchServerStatus {
    running: boolean;
    port: number | null;
    modelOverride: string | null;
    model: string | null;
    ollamaHost: string;
}

// The names of the app-data files the Rust launch server reads. Exported for
// App.tsx's export effects (which write them via writeAppData) and for tests.
export const LAUNCH_DEFAULT_MODEL_FILE = 'launch-default-model.json';
export const LAUNCH_OLLAMA_HOST_FILE = 'launch-ollama-host.json';
// The model list the `chatoss launch` picker shows (MODELS_FILE in launch.rs).
export const LAUNCH_MODELS_FILE = 'launch-models.json';

// What the server should treat as the default model when no --model override
// is active: the raw id exactly as the picker stores it (a local Ollama tag
// like "gemma4:12b", an OpenRouter id like "anthropic/claude-sonnet-4-5", or
// a namespaced userkey::<providerId>::<model> id). Written as a bare string.
export const exportLaunchDefaultModel = async (model: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const { writeAppData } = await import('./desktop');
    await writeAppData(LAUNCH_DEFAULT_MODEL_FILE, JSON.stringify(model));
};

// The user's ChatOSS models, recent-first — the list `chatoss launch <cli>`
// shows as its model picker, and the set of models registered in the generated
// opencode/codex config so the coding CLI's own /models browser lists them by
// real name. Built by lib/launchCatalog.ts from the same three sources the
// ModelSelector intermixes; exported here because Rust cannot read
// localStorage. Written as { version, models } so the reader can evolve.
export const exportLaunchModelCatalog = async (models: LaunchCatalogModel[]): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const { writeAppData } = await import('./desktop');
    await writeAppData(LAUNCH_MODELS_FILE, JSON.stringify({ version: 1, models }));
};

// 🚀 Reasoning effort per MODEL, for terminal agents started by Launch mode.
//
// 🔴 Why keyed by MODEL and not by session. The launch server is ONE server shared
// by every `chatoss launch` session (and by a user running the command by hand),
// and the only per-request identity it has is the model the CLI asks for. A
// per-session setting would need session state the CLI protocol does not carry, and
// a single global "current effort" file would just be last-writer-wins across
// concurrent agents. Keying off the model makes it deterministic AND matches how
// the setting is presented: Settings → Launch maps each complexity tier to a model
// AND an effort, so the pair travels together. Two tiers on the same model share one
// effort — the later tier wins, which is why the map is built low → medium → high.
//
// Written from the three tier mappings; the server re-reads it per request.
export const LAUNCH_EFFORT_FILE = 'launch-effort.json';

/** `{ "<model id>": "low" | "medium" | "high" | "max", "*": <default> }`. */
export type LaunchEffortMap = Record<string, string>;

/** The map key holding the user's DEFAULT effort (Settings → Agents → "Default
 *  effort level") — DEFAULT_EFFORT_KEY in launch.rs. No model id can be "*". */
export const LAUNCH_DEFAULT_EFFORT_KEY = '*';

export const exportLaunchEffortMap = async (map: LaunchEffortMap): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const { writeAppData } = await import('./desktop');
    await writeAppData(LAUNCH_EFFORT_FILE, JSON.stringify(map));
};

/** Build the model→effort map from the three tiers, skipping unset pairs. Ordered
 *  low → medium → high so a model used on several tiers keeps the HIGHEST tier's
 *  effort — the safer direction to round when the mapping is ambiguous.
 *
 *  `defaultEffort` is the user's Settings → Agents default, exported under
 *  LAUNCH_DEFAULT_EFFORT_KEY: the server's fallback for a request that carries no
 *  per-launch effort and whose model has no tier entry (a hand-typed `chatoss
 *  launch`, an agent whose handle was lost). Launch mode's own agents always pass
 *  an explicit per-launch effort, so this only fills the gaps — with a value the
 *  user chose, never an invented one. */
export const buildLaunchEffortMap = (
    tiers: {
        low: { model: string | null; effort: string | null };
        medium: { model: string | null; effort: string | null };
        high: { model: string | null; effort: string | null };
    },
    defaultEffort?: string | null,
): LaunchEffortMap => {
    const map: LaunchEffortMap = {};
    for (const tier of [tiers.low, tiers.medium, tiers.high]) {
        const model = (tier.model ?? '').trim();
        const effort = (tier.effort ?? '').trim();
        if (model && effort) map[model] = effort;
    }
    const fallback = (defaultEffort ?? '').trim();
    if (fallback) map[LAUNCH_DEFAULT_EFFORT_KEY] = fallback;
    return map;
};

// The Ollama daemon URL from Settings → Local Servers (the same value
// lib/ollama.ts's setOllamaHost uses), so the launch server proxies to the
// same daemon the Chat app talks to.
export const exportLaunchOllamaHost = async (host: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const { writeAppData } = await import('./desktop');
    await writeAppData(LAUNCH_OLLAMA_HOST_FILE, JSON.stringify(host));
};

// Live status for the Settings panel. Off-desktop it answers a static stub so
// callers can render without desktop bridges. Bounded (the v1.14.3 hang class —
// see scripts/check-unraced-invokes.mjs): a wedged status invoke resolves the
// stub, exactly like the existing error path, instead of parking the panel.
export const launchServerStatus = async (): Promise<LaunchServerStatus> => {
    if (!hasDesktopBridge()) {
        return { running: false, port: null, modelOverride: null, model: null, ollamaHost: '' };
    }
    const STATUS_TIMEOUT_MS = 5_000;
    try {
        const status = await raceTimeout(invoke<LaunchServerStatus>('launch_server_status'), STATUS_TIMEOUT_MS);
        if (status === TIMED_OUT || status === ABORTED) {
            return { running: false, port: null, modelOverride: null, model: null, ollamaHost: '' };
        }
        return status;
    } catch {
        return { running: false, port: null, modelOverride: null, model: null, ollamaHost: '' };
    }
};

// Install the `chatoss` command so `chatoss launch …` works from any terminal:
// on macOS/Linux a /usr/local/bin/chatoss (or ~/.local/bin fallback) symlink
// to the bundled CLI; on Windows a chatoss.cmd shim in the user's PATH
// directory. Returns a human-readable message. See launch.rs
// `launch_install_cli`.
export const installChatossCli = async (): Promise<string> => {
    if (!hasDesktopBridge()) {
        return 'Not available in this build.';
    }
    return invoke<string>('launch_install_cli');
};