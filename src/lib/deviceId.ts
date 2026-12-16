// The stable anonymous device id, shared by analytics and cloud account status.
//
// Extracted from lib/analytics.ts (2026-09) so lib/cloud.ts can read the device
// id WITHOUT importing analytics.ts — analytics.ts imports cloud.ts, so a
// cloud → analytics import would be a module cycle. The storage file and key
// are UNCHANGED from analytics.ts: the device id already persisted on existing
// installs keeps its value (the web app's BYOK lifetime-unlock device registry
// keys off it).
//
// The id is a random UUID generated once and persisted locally, reused on every
// launch. No PII — just a random id.

import { readAppData, writeAppData, hasDesktopBridge } from './desktop';

// Local persistence file, next to cloud-session.json in the app-data dir.
// Holds the anonymous device id and the last calendar day app_used fired
// (the latter is analytics-only; see lib/analytics.ts).
const ANALYTICS_FILE = 'analytics-device.json';
const LOCAL_STORAGE_KEY = 'chatoss.analytics.v1';

export interface DeviceState {
    deviceId?: string;
    /** YYYY-MM-DD (local) of the last app_used event — caps it at once/day. */
    lastUsedDate?: string;
}

// In-memory cache so we only hit the file once per launch.
let cachedState: DeviceState | null = null;

export const readDeviceState = async (): Promise<DeviceState> => {
    if (cachedState) return cachedState;
    try {
        const raw = hasDesktopBridge()
            ? await readAppData(ANALYTICS_FILE)
            : localStorage.getItem(LOCAL_STORAGE_KEY);
        cachedState = raw ? (JSON.parse(raw) as DeviceState) : {};
    } catch {
        cachedState = {};
    }
    return cachedState;
};

export const writeDeviceState = async (state: DeviceState): Promise<void> => {
    cachedState = state;
    try {
        const json = JSON.stringify(state);
        if (hasDesktopBridge()) {
            await writeAppData(ANALYTICS_FILE, json);
        } else {
            localStorage.setItem(LOCAL_STORAGE_KEY, json);
        }
    } catch {
        // Best-effort: a failed write just means we regenerate/re-fire next launch.
    }
};

/**
 * The stable anonymous id for this device: a random UUID generated once and
 * persisted locally, reused on every launch. No PII — just a random id.
 */
export const getDeviceId = async (): Promise<string> => {
    const state = await readDeviceState();
    if (state.deviceId) return state.deviceId;
    const deviceId = crypto.randomUUID();
    await writeDeviceState({ ...state, deviceId });
    return deviceId;
};
