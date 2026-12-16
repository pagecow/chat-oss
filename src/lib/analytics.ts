// Product analytics for the ChatOSS desktop app.
//
// Reports to the sibling web app's ingestion endpoint
// (POST https://chatoss.ai/api/analytics/event), which writes into the
// analytics_events Supabase table and renders on /admin?tab=analytics
// (unique devices, app opens/uses, 30-day activity).
//
// Design rules:
//   - ANONYMOUS by default: a random per-device UUID, no PII. When a cloud
//     session exists we attach its access token as a Bearer so the server can
//     link the event to the signed-in user; without one the event still lands.
//   - BEST-EFFORT + SILENT: every public helper swallows its own errors and
//     never throws, never blocks startup, never breaks a user action.
//   - FIRE-AND-FORGET: the server always responds 202; we don't await or retry.

import { hasDesktopBridge } from './desktop';
import { getWebUrl, isCloudConfigured, ensureAccessToken } from './cloud';
import { getDeviceId, readDeviceState, writeDeviceState } from './deviceId';

// Re-exported for back-compat: the device id now lives in lib/deviceId.ts
// (shared with cloud account status, which must not import analytics.ts).
export { getDeviceId };

// ── Anonymous device id ─────────────────────────────────────────────────────
// Lives in lib/deviceId.ts (shared with cloud account status). Re-exported
// above for back-compat.

// ── Context (platform + app version) ────────────────────────────────────────

export type DesktopPlatform = 'macos' | 'linux' | 'windows' | 'unknown';

// No @tauri-apps/plugin-os dependency in this app, so detect from the
// user-agent string (reliable inside WKWebView / the Tauri webview).
const detectPlatform = (): DesktopPlatform => {
    if (typeof navigator === 'undefined') return 'unknown';
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes('mac os') || ua.includes('macintosh')) return 'macos';
    if (ua.includes('windows')) return 'windows';
    if (ua.includes('linux')) return 'linux';
    return 'unknown';
};

// App version comes from the Tauri bridge when running in the shell; in the
// browser preview there is no native version, so we omit it (undefined).
const getAppVersion = async (): Promise<string | undefined> => {
    if (!hasDesktopBridge()) return undefined;
    try {
        const { getVersion } = await import('@tauri-apps/api/app');
        return await getVersion();
    } catch {
        return undefined;
    }
};

// ── Track helper ────────────────────────────────────────────────────────────

/**
 * Fire-and-forget POST to the web app's analytics ingestion endpoint.
 * Attaches the cloud access token (when a session exists) so the event links
 * to the signed-in user; otherwise it lands anonymously. Never throws.
 */
export const trackDesktopEvent = async (
    event: string,
    properties?: Record<string, unknown>,
): Promise<void> => {
    try {
        // Cloud config gates the NETWORK PATH to the ingestion endpoint, not
        // sign-in: app_opened / app_used must still fire when signed OUT.
        if (!isCloudConfigured()) return;
        const deviceId = await getDeviceId();
        const token = await ensureAccessToken().catch(() => null);
        await fetch(`${getWebUrl()}/api/analytics/event`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ event, source: 'desktop', deviceId, properties }),
            keepalive: true,
        });
    } catch {
        // Analytics must never break the app — swallow everything.
    }
};

// ── Semantic events ─────────────────────────────────────────────────────────

const todayLocal = (): string => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// Guards against React StrictMode's double-invoked mount effect firing twice.
let appOpenedFired = false;

/** Fire once per app launch, early in startup. Includes platform + app version. */
export const trackAppOpened = (): void => {
    if (appOpenedFired) return;
    appOpenedFired = true;
    void (async () => {
        const appVersion = await getAppVersion();
        await trackDesktopEvent('app_opened', {
            platform: detectPlatform(),
            ...(appVersion ? { appVersion } : {}),
        });
    })();
};

/**
 * Fire on meaningful usage — the first user-initiated action of each calendar
 * day (a Chat message sent, a Code task run, a Kanban card created). Lightweight:
 * persists lastUsedDate locally so it fires at most once/day, no matter how
 * many actions happen. `action` identifies which surface triggered it.
 */
export const trackAppUsed = (action: string): void => {
    void (async () => {
        const today = todayLocal();
        const state = await readDeviceState();
        if (state.lastUsedDate === today) return;
        // Persist BEFORE firing so a fired-but-failed event doesn't retry on
        // every action (once/day cap is the goal, not guaranteed delivery).
        await writeDeviceState({ ...state, lastUsedDate: today });
        const appVersion = await getAppVersion();
        await trackDesktopEvent('app_used', {
            action,
            platform: detectPlatform(),
            ...(appVersion ? { appVersion } : {}),
        });
    })();
};
