// Loads one directory's listing for the Files app's main list, and keeps it
// current: re-fetches when the (container, path) target changes, when
// driveApi.ts's onChanged fires for this container (another write from
// anywhere in this window — see driveApi's in-process-only note), and on a
// manual refresh() the Files app calls after its own mutations.

import { useCallback, useEffect, useRef, useState } from 'react';
import { driveList, subscribeDriveChanged, type DriveEntry } from '../lib/driveApi';

export interface DriveEntriesState {
    entries: DriveEntry[];
    loading: boolean;
    /** Set only when the listing call itself failed (bad container, desktop
     *  bridge missing, …) — never set for "empty folder", which is just
     *  `entries: []`. */
    error: string | null;
    refresh: () => void;
}

/** `containerId` null means "nothing selected yet" (e.g. before the sidebar's
 *  first fetch resolves) — renders an empty, non-loading state rather than
 *  calling driveList with a bogus id. */
export const useDriveEntries = (containerId: string | null, path: string): DriveEntriesState => {
    const [entries, setEntries] = useState<DriveEntry[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const generation = useRef(0);

    useEffect(() => {
        if (!containerId) {
            setEntries([]);
            setLoading(false);
            setError(null);
            return;
        }
        let cancelled = false;
        const myGeneration = ++generation.current;
        setLoading(true);
        setError(null);
        void driveList(containerId, path)
            .then((list) => {
                if (cancelled || generation.current !== myGeneration) return;
                setEntries(list);
                setLoading(false);
            })
            .catch((err: unknown) => {
                if (cancelled || generation.current !== myGeneration) return;
                setEntries([]);
                setError(err instanceof Error ? err.message : String(err));
                setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [containerId, path, tick]);

    // Auto-refresh when THIS container changes from anywhere else in the
    // window (e.g. a rename/move triggered from the Detail pane while this
    // hook is showing the destination folder).
    useEffect(() => {
        if (!containerId) return undefined;
        return subscribeDriveChanged(containerId, () => setTick((value) => value + 1));
    }, [containerId]);

    const refresh = useCallback(() => setTick((value) => value + 1), []);

    return { entries, loading, error, refresh };
};
