import { useCallback, useEffect, useState } from 'react';
import { PLATFORM_API_REGISTRY } from '../lib/platformApi';
import { listAppApis } from '../lib/appToAppApi';
import { getGlobalTools } from '../lib/globalToolsStore';
import { detectPlatform, hasDesktopBridge } from '../lib/desktop';
import { buildIndex, type ApiEntry, type MachineInfo } from './apiExplorerIndex';

// Loads the API Explorer's four sources and builds the index.
//
// 🔴 As a BUILT-IN this reads every source DIRECTLY. The .aip version of this app
// had to go through window.chatoss.platform.apis() / apps.listApis() / tools, and
// needed a wildcard `apiRequests` grant to describe other apps — the broadest
// permission in the system, requested by a documentation browser. A system app
// that inspects the OS should not have to ask the OS for permission to do it.
// (See the header of apiExplorerIndex.ts for the built-in-vs-.aip rule.)

export interface ApiExplorerSources {
    entries: ApiEntry[];
    machine: MachineInfo | null;
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

export const useApiExplorerSources = (): ApiExplorerSources => {
    const [entries, setEntries] = useState<ApiEntry[]>([]);
    const [machine, setMachine] = useState<MachineInfo | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);

    const refresh = useCallback(() => setNonce((n) => n + 1), []);

    useEffect(() => {
        let cancelled = false;
        const run = async () => {
            setLoading(true);
            setError(null);
            try {
                // The app version is only knowable through Tauri; in a browser
                // preview report the OS and leave the version blank rather than
                // inventing one.
                let version = '';
                if (hasDesktopBridge()) {
                    try {
                        const { getVersion } = await import('@tauri-apps/api/app');
                        version = await getVersion();
                    } catch {
                        version = '';
                    }
                }
                const info: MachineInfo = { name: 'ChatOSS', version, os: detectPlatform() };

                // listAppApis reads manifests, so it can fail per-app; a failure
                // there must not take the other three sources down with it.
                let appListings: Awaited<ReturnType<typeof listAppApis>> = [];
                try {
                    appListings = await listAppApis();
                } catch (err) {
                    console.warn('[api-explorer] could not list app APIs:', err);
                }

                if (cancelled) return;
                setMachine(info);
                setEntries(
                    buildIndex({
                        platformNamespaces: PLATFORM_API_REGISTRY,
                        appListings,
                        globalTools: getGlobalTools(),
                        machineInfo: info,
                    }),
                );
            } catch (err) {
                if (!cancelled) setError(err instanceof Error ? err.message : String(err));
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void run();
        return () => {
            cancelled = true;
        };
    }, [nonce]);

    return { entries, machine, loading, error, refresh };
};
