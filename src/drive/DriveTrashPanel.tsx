import React from 'react';
import { TRASH_RETENTION_DAYS } from './driveLogic';

// The Trash scope's main-column content (design doc §5: "restore or purge,
// stating the retention window").
//
// 🔴 HONEST GAP, not a placeholder-by-laziness: driveApi.ts (docs/drive-design.md
// §4) has no call that LISTS or RESTORES soft-deleted files — drive.rs moves a
// removed file into drive/.trash/<containerId>/<deletedAtMillis>/… and
// tombstones its drive_files row (deleted_at set, row kept — see drive.rs's
// module doc), but nothing reads that back out yet. Rather than fabricate a
// fake listing against a nonexistent endpoint, this states the retention
// window truthfully (driveLogic.TRASH_RETENTION_DAYS, the same constant
// DriveDetail's delete confirmation uses) and says plainly what's missing.
// Restore/purge only need drive_list_trash + drive_restore + drive_purge
// commands mirroring the existing 11 — no storage-shape change.
const DriveTrashPanel: React.FC = () => (
    <main className="drive-main drive-main--trash">
        <div className="drive-main-drag" data-tauri-drag-region />
        <div className="drive-trash-empty">
            <h2>Trash</h2>
            <p>
                Deleted files are kept for <strong>{TRASH_RETENTION_DAYS} days</strong> before being eligible for
                permanent deletion, and can be restored until then.
            </p>
            <p className="drive-trash-note">
                Browsing and restoring trashed files isn't wired up in this build yet — it needs a couple more
                backend calls (listing and restoring what's in <code>drive/.trash/</code>) alongside the ones Drive
                already has. Nothing you delete is lost in the meantime: it's moved to disk under
                <code> drive/.trash/</code> and its record is kept, not erased.
            </p>
        </div>
    </main>
);

export default DriveTrashPanel;
