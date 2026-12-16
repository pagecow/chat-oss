// Pure Ollama detection logic — the decision behind the onboarding screen.
//
// The onboarding flow must decide, from LIVE probe results only, whether
// Ollama is (a) running with models, (b) running with no models, (c) installed
// but not running, or (d) not installed at all. Nothing here reads persisted
// state: a stale "ollama active" flag (or a leftover daemon from an uninstall)
// must never produce "Ollama is running but has no models yet" when the user
// has no Ollama install.
//
// Everything in this module is synchronous and dependency-free so it can be
// unit-tested with plain node:assert (see ollamaSetupWatch.test.ts).

export type OllamaStatus = 'checking' | 'online' | 'not-running' | 'not-installed' | 'offline';

// The outcome of probing a host's /api/version endpoint.
export type VersionProbe = 'ok' | 'failed' | 'not-ollama';
// The outcome of listing /api/tags (only meaningful when the version probe
// verified the daemon is Ollama).
export type TagsProbe = 'ok' | 'failed' | 'skipped';

export interface OllamaProbeInput {
    // /api/version answered AND its JSON carried a `version` string.
    versionProbe: VersionProbe;
    // /api/tags answered 200 (only meaningful when versionProbe === 'ok').
    tagsProbe: TagsProbe;
    // Number of models /api/tags reported (0 when tagsProbe !== 'ok').
    modelCount: number;
    // Whether the ollama binary/app was found on this machine (desktop only).
    binaryFound: boolean;
    // Whether the probed host is the local machine (localhost/127.0.0.1/::1).
    // A REMOTE host is the source of truth for itself — the local binary is
    // irrelevant there, so the no-models gate only applies to local hosts.
    hostIsLocal: boolean;
    // Whether we're in the packaged desktop app (bridge available). In the
    // browser preview we can't check the binary, so the probe is trusted.
    hasDesktopBridge: boolean;
}

// Parse an /api/version response body. Returns the version string when the body
// is Ollama's version payload, null otherwise — a 2xx from ANY other service on
// the port must not count as "Ollama is running".
export const parseOllamaVersion = (body: string): string | null => {
    try {
        const data = JSON.parse(body) as { version?: unknown };
        return typeof data.version === 'string' && data.version.trim() ? data.version.trim() : null;
    } catch {
        return null;
    }
};

// Is this host the local machine? Only local hosts are gated on the local
// binary — a configured remote Ollama server answers for itself.
export const isLocalOllamaHost = (host: string): boolean => {
    try {
        const url = new URL(host);
        const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    } catch {
        // Unparseable host — treat as local (the default localhost:11434).
        return true;
    }
};

// The pure decision. Given live probe results, return the status the UI should
// show. The onboarding screen maps this to:
//   'online'        → normal chat (or the no-models screen when modelCount is 0)
//   'not-running'   → "Start Ollama" (installed, just stopped)
//   'not-installed' → "Install Ollama to get started" (the install walkthrough)
//   'offline'       → browser preview / no bridge (connect instructions)
export const decideOllamaStatus = (input: OllamaProbeInput): OllamaStatus => {
    if (input.versionProbe === 'ok' && input.tagsProbe === 'ok') {
        if (input.modelCount > 0) return 'online';
        // Daemon answers but has no models. Only report "online" (→ the
        // "Ollama is running but has no models yet" screen) when Ollama is
        // genuinely installed on this machine, or the host is remote, or we
        // can't check the binary (browser preview). A leftover daemon from an
        // uninstall — or any local daemon with no install behind it — must
        // fall through to the "Install Ollama" screen instead.
        if (!input.hasDesktopBridge || !input.hostIsLocal || input.binaryFound) return 'online';
        return 'not-installed';
    }
    if (!input.hasDesktopBridge) return 'offline';
    return input.binaryFound ? 'not-running' : 'not-installed';
};

// ── Onboarding auto-advance ────────────────────────────────────────────────
// While an Ollama setup screen is up, App.tsx quietly re-probes so onboarding
// moves on by itself once the user installs or starts Ollama. Each tick runs a
// CHEAP probe (an HTTP /api/version check of the configured host + the default
// port — no process spawns) and, on window focus, a binary check. This decides
// whether that cheap result warrants the full checkOllama (which flips the UI
// to 'checking' and spawns the port/binary probes). It fires only on a CHANGE,
// so a steady state never re-runs the full check every tick — in particular a
// leftover daemon with no install behind it (reachable, but decideOllamaStatus
// says 'not-installed') is re-checked once, not in a loop.
export interface SetupWatchInput {
    // The current status (only the three setup-screen statuses are watched).
    status: OllamaStatus;
    // This tick's cheap probe: did the configured host or the default port
    // answer as Ollama?
    reachable: boolean;
    // What the previous full check / tick saw (App.tsx keeps it in a ref).
    wasReachable: boolean;
    // The ollama binary/app probe, or null when this tick didn't run it
    // (interval ticks skip it; window-focus ticks on 'not-installed' run it).
    binaryFound: boolean | null;
}

export const isOllamaSetupStatus = (status: OllamaStatus): boolean =>
    status === 'not-installed' || status === 'not-running' || status === 'offline';

export const shouldRecheckOllama = ({ status, reachable, wasReachable, binaryFound }: SetupWatchInput): boolean => {
    if (!isOllamaSetupStatus(status)) return false;
    // Ollama just came up (installed + opened, started, or the server URL fixed).
    if (reachable && !wasReachable) return true;
    // Installed since the last check but not started yet → the full check
    // advances "Install Ollama" to "Start Ollama".
    if (status === 'not-installed' && binaryFound === true) return true;
    return false;
};
