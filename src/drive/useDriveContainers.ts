// The Files app's sidebar data: one usage lookup per installed app, plus the
// always-present Shared space. Polls driveUsage() rather than subscribing per
// container (driveApi's onChanged is scoped to ONE container at a time and
// this hook needs the whole fleet — see driveApi.ts's onChanged doc comment
// on why it's in-process-only to begin with).
//
// Kept deliberately dumb: re-fetch on mount, on the installed-apps list
// changing, and on a manual refresh() (called after any mutation the Files
// app itself performs, so the sidebar sizes stay honest without a timer).

import { useCallback, useEffect, useRef, useState } from 'react';
import { useInstalledApps } from '../lib/appRegistry';
import { sectionLabel, type AppSection } from '../components/SectionSwitcher';
import { driveUsage, DRIVE_SHARED_CONTAINER, type DriveUsageResult } from '../lib/driveApi';
import { buildAppContainerRows, driveContainerId, type DriveSidebarAppRow } from './driveLogic';

export interface DriveSidebarState {
    /** Apps that have a non-empty container, sorted by name. */
    appRows: DriveSidebarAppRow[];
    /** The cross-app shared space's usage (design doc §5 — always shown). */
    shared: DriveUsageResult;
    loading: boolean;
    /** Re-fetch every container's usage (call after a write/move/delete so the
     *  sidebar sizes and the "has a container at all" set stay current). */
    refresh: () => void;
}

const EMPTY_USAGE: DriveUsageResult = { bytes: 0, files: 0, quotaBytes: null };

export const useDriveContainers = (): DriveSidebarState => {
    const installed = useInstalledApps();
    const [appRows, setAppRows] = useState<DriveSidebarAppRow[]>([]);
    const [shared, setShared] = useState<DriveUsageResult>(EMPTY_USAGE);
    const [loading, setLoading] = useState(true);
    // Bumping this re-runs the fetch effect below without needing `installed`
    // to have actually changed (a manual refresh after this app's own write).
    const [tick, setTick] = useState(0);
    const generation = useRef(0);

    useEffect(() => {
        let cancelled = false;
        const myGeneration = ++generation.current;
        setLoading(true);
        void (async () => {
            const apps = installed.map((app) => ({ module: app.module, origin: app.origin }));
            const names = new Map(installed.map((app) => [app.module, app] as const));
            const nameOf = (app: { module: string }): string => {
                const record = names.get(app.module);
                if (record?.origin === 'external') return record.name ?? record.module;
                // Built-ins have no `name` on the registry record — the display
                // label lives in SectionSwitcher's SECTION_CONFIG.
                return sectionLabel(app.module as AppSection);
            };
            const iconOf = (app: { module: string }): string | undefined => names.get(app.module)?.icon;

            const [usagePairs, sharedUsage] = await Promise.all([
                Promise.all(
                    apps.map(async (app) => {
                        const containerId = driveContainerId(app);
                        try {
                            const usage = await driveUsage(containerId);
                            return [containerId, usage] as const;
                        } catch {
                            // No desktop bridge, or the container genuinely doesn't
                            // exist yet — either way, "no container" for this app.
                            return [containerId, undefined] as const;
                        }
                    }),
                ),
                driveUsage(DRIVE_SHARED_CONTAINER).catch(() => EMPTY_USAGE),
            ]);
            if (cancelled || generation.current !== myGeneration) return;

            const usageById = new Map(usagePairs);
            const rows = buildAppContainerRows(apps, (id) => usageById.get(id) ?? undefined, nameOf, iconOf);
            setAppRows(rows);
            setShared(sharedUsage);
            setLoading(false);
        })();
        return () => {
            cancelled = true;
        };
        // `tick` is a deliberate manual-refresh trigger, not a real dependency.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [installed, tick]);

    const refresh = useCallback(() => setTick((value) => value + 1), []);

    return { appRows, shared, loading, refresh };
};
