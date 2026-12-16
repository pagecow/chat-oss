// Run: npx tsx src/drive/driveLogic.test.ts
//
// Unit tests for the Files app's pure logic (src/drive/driveLogic.ts) — byte
// formatting, breadcrumb/path parsing, the sort comparator, the backup-state
// → chip mapping, the per-app container roll-up, and the trash retention
// calculation. Same dependency-free tsx-loadable pattern as
// src/lib/dockSections.test.ts — every assertion calls the SHIPPED function,
// never a re-implementation of it (AGENTS.md's "three regression tests that
// passed against fatally broken code" warning).

import assert from 'node:assert/strict';
import type { DriveEntry } from '../lib/driveApi';
import {
    backupChipFor,
    breadcrumbSegments,
    buildAppContainerRows,
    daysUntilPurge,
    describeRetention,
    driveAbsolutePath,
    driveContainerId,
    extensionOf,
    formatBytes,
    isDrivePathInside,
    joinDrivePath,
    kindLabel,
    parentPathOf,
    previewKindFor,
    sortDriveEntries,
    summarizeBackupStates,
    usagePercent,
    TRASH_RETENTION_DAYS,
} from './driveLogic';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.deepEqual(actual, expected, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const entry = (over: Partial<DriveEntry> = {}): DriveEntry => ({
    name: 'file.txt',
    path: 'file.txt',
    kind: 'file',
    size: 0,
    createdAt: 0,
    updatedAt: 0,
    backupState: 'local',
    ...over,
});

console.log('formatBytes — binary units, sane rounding');
{
    eq(formatBytes(0), '0 B', 'zero bytes');
    eq(formatBytes(-5), '0 B', 'negative degrades to 0 B, never throws/negatives');
    eq(formatBytes(NaN), '0 B', 'NaN degrades to 0 B');
    eq(formatBytes(512), '512 B', 'sub-KB stays in bytes, no decimals');
    eq(formatBytes(1024), '1.00 KB', 'exactly 1 KB');
    eq(formatBytes(1536), '1.50 KB', 'fractional KB gets 2 decimals under 10');
    eq(formatBytes(1024 * 1024 * 42), '42.0 MB', '10–100 range gets 1 decimal');
    eq(formatBytes(1024 * 1024 * 1024 * 250), '250 GB', '>=100 range gets 0 decimals');
}

console.log('extensionOf — dotfiles and trailing dots are not extensions');
{
    eq(extensionOf('report.PDF'), 'pdf', 'lowercased');
    eq(extensionOf('README'), '', 'no dot → no extension');
    eq(extensionOf('.env'), '', 'leading dot (dotfile) → no extension');
    eq(extensionOf('archive.tar.gz'), 'gz', 'last segment only');
    eq(extensionOf('trailing.'), '', 'trailing dot → no extension');
}

console.log('breadcrumbSegments — deepest last, root excluded');
{
    eq(breadcrumbSegments(''), [], 'root path has no segments');
    eq(breadcrumbSegments('reports'), [{ name: 'reports', path: 'reports' }], 'single segment');
    eq(
        breadcrumbSegments('reports/2026/aug'),
        [
            { name: 'reports', path: 'reports' },
            { name: '2026', path: 'reports/2026' },
            { name: 'aug', path: 'reports/2026/aug' },
        ],
        'nested path builds cumulative crumb paths',
    );
    eq(breadcrumbSegments('/reports/'), [{ name: 'reports', path: 'reports' }], 'tolerates stray leading/trailing slashes');
}

console.log('joinDrivePath / parentPathOf — round-trip');
{
    eq(joinDrivePath('', 'notes'), 'notes', 'root + name → name');
    eq(joinDrivePath('notes', 'todo.md'), 'notes/todo.md', 'dir + name joins with one slash');
    eq(parentPathOf('notes/todo.md'), 'notes', 'parent of a nested file');
    eq(parentPathOf('notes'), '', 'parent of a top-level entry is root');
    eq(parentPathOf(''), '', 'parent of root is root');
}

console.log('isDrivePathInside — refuses moving a folder into itself/its own child');
{
    ok(isDrivePathInside('a/b', ''), 'everything is inside the root');
    ok(isDrivePathInside('a', 'a'), 'a path is inside itself (equal)');
    ok(isDrivePathInside('a/b', 'a'), 'a child is inside its parent');
    ok(!isDrivePathInside('a', 'a/b'), 'a parent is NOT inside its child');
    ok(!isDrivePathInside('ab', 'a'), 'prefix-but-not-a-real-child is not inside (no false positive on "ab" vs "a")');
}

console.log('driveAbsolutePath — matches drive.rs\'s <app-data-dir>/drive/<containerId>/<path> layout');
{
    eq(
        driveAbsolutePath('/Users/x/Library/Application Support/com.chatoss.desktop', 'com.chatoss.code', 'notes/todo.md'),
        '/Users/x/Library/Application Support/com.chatoss.desktop/drive/com.chatoss.code/notes/todo.md',
        'joins data dir + drive + container + path with single slashes',
    );
    eq(
        driveAbsolutePath('/data/', '_shared', 'report.pdf'),
        '/data/drive/_shared/report.pdf',
        'trailing slash on the data dir does not double up',
    );
    eq(
        driveAbsolutePath('/data', 'com.chatoss.code', ''),
        '/data/drive/com.chatoss.code',
        'empty path (container root) has no trailing slash',
    );
}

console.log('driveContainerId — built-ins get the com.chatoss.<module> id used everywhere else in the platform');
{
    eq(driveContainerId({ module: 'code' }), 'com.chatoss.code', 'built-in (no origin) → com.chatoss.<module>');
    eq(driveContainerId({ module: 'code', origin: 'builtin' }), 'com.chatoss.code', 'explicit builtin origin → same');
    eq(
        driveContainerId({ module: 'com.example.notepad', origin: 'external' }),
        'com.example.notepad',
        'external app → its own id, unchanged',
    );
}

console.log('buildAppContainerRows — only apps that HAVE a container get a row; sorted by name');
{
    const apps = [
        { module: 'code' },
        { module: 'kanban' },
        { module: 'com.example.empty', origin: 'external' as const },
    ];
    const usage = new Map([
        ['com.chatoss.code', { bytes: 4096, files: 3 }],
        ['com.chatoss.kanban', { bytes: 0, files: 0 }], // installed but never written to
        // com.example.empty has no entry at all (never heard of) — also skipped
    ]);
    const rows = buildAppContainerRows(
        apps,
        (id) => usage.get(id),
        (app) => app.module,
        () => undefined,
    );
    eq(rows.map((r) => r.containerId), ['com.chatoss.code'], 'zero-file and unknown containers produce no row');
    eq(rows[0].bytes, 4096, 'usage bytes carried through');

    const multi = buildAppContainerRows(
        [{ module: 'zeta' }, { module: 'alpha' }],
        () => ({ bytes: 1, files: 1 }),
        (app) => app.module,
        () => undefined,
    );
    eq(multi.map((r) => r.name), ['alpha', 'zeta'], 'rows sort by name, not install/registry order');
}

console.log('usagePercent — null quota is "unknown", never rendered as a bar value');
{
    eq(usagePercent(500, 1000), 50, 'straightforward percentage');
    eq(usagePercent(500, null), null, 'no quota tracked → null, not 0 or 100');
    eq(usagePercent(500, 0), null, 'a zero/invalid quota is also treated as unknown');
    eq(usagePercent(2000, 1000), 100, 'over-quota usage clamps to 100, never exceeds it');
}

console.log('sortDriveEntries — folders always first regardless of the chosen column');
{
    const entries = [
        entry({ name: 'b.txt', kind: 'file', size: 100, updatedAt: 5 }),
        entry({ name: 'A-folder', kind: 'dir', size: 0, updatedAt: 1 }),
        entry({ name: 'a.txt', kind: 'file', size: 50, updatedAt: 10 }),
    ];
    const byUpdated = sortDriveEntries(entries, 'updatedAt', 'asc');
    eq(byUpdated[0].name, 'A-folder', 'the folder leads even though it has the OLDEST updatedAt');
    eq(byUpdated.slice(1).map((e) => e.name), ['b.txt', 'a.txt'], 'files after it are ordered by updatedAt asc');

    const byName = sortDriveEntries(entries, 'name', 'asc');
    eq(byName.map((e) => e.name), ['A-folder', 'a.txt', 'b.txt'], 'name asc within the file group, folder still first');

    const bySizeDesc = sortDriveEntries(entries, 'size', 'desc');
    eq(bySizeDesc.map((e) => e.name), ['A-folder', 'b.txt', 'a.txt'], 'size desc among files, folder still first');

    ok(sortDriveEntries(entries, 'name', 'asc') !== entries, 'does not mutate/return the same array reference');
    eq(entries.map((e) => e.name), ['b.txt', 'A-folder', 'a.txt'], 'the input array is left untouched');
}

console.log('backupChipFor — every DriveBackupState maps to a distinct, sensible chip');
{
    eq(backupChipFor('local'), { label: 'Not backed up', tone: 'neutral' }, 'local (never backed up)');
    eq(backupChipFor('queued'), { label: 'Queued', tone: 'info' }, 'queued');
    eq(backupChipFor('syncing'), { label: 'Syncing…', tone: 'info' }, 'syncing');
    eq(backupChipFor('synced'), { label: 'Backed up', tone: 'success' }, 'synced is the only "success" tone');
    eq(backupChipFor('excluded'), { label: 'Excluded', tone: 'warning' }, 'user opt-out reads as a warning, not an error');
    eq(backupChipFor('failed'), { label: 'Backup failed', tone: 'danger' }, 'failed is the only "danger" tone');
    const tones = new Set(
        (['local', 'queued', 'syncing', 'synced', 'excluded', 'failed'] as const).map((s) => backupChipFor(s).label),
    );
    eq(tones.size, 6, 'all six states render distinct labels (no accidental collapse)');
}

console.log('summarizeBackupStates — counts FILES only, per state');
{
    const entries = [
        entry({ name: 'a', backupState: 'local' }),
        entry({ name: 'b', backupState: 'local' }),
        entry({ name: 'c', backupState: 'synced' }),
        entry({ name: 'sub', kind: 'dir', backupState: 'local' }), // directories don't carry a real backup state
    ];
    eq(
        summarizeBackupStates(entries),
        { local: 2, queued: 0, syncing: 0, synced: 1, excluded: 0, failed: 0 },
        'directories are excluded from the roll-up; only files are counted',
    );
}

console.log('kindLabel — Folder, "<EXT> File", or plain File');
{
    eq(kindLabel({ kind: 'dir', name: 'notes' }), 'Folder', 'directory');
    eq(kindLabel({ kind: 'file', name: 'report.pdf' }), 'PDF File', 'known extension, uppercased');
    eq(kindLabel({ kind: 'file', name: 'README' }), 'File', 'no extension');
}

console.log('previewKindFor — mime wins, extension is the fallback; directories never preview');
{
    eq(previewKindFor({ kind: 'dir', name: 'x', mime: 'image/png' }), 'none', 'a directory never previews, even with a mime');
    eq(previewKindFor({ kind: 'file', name: 'x', mime: 'image/png' }), 'image', 'mime-driven image');
    eq(previewKindFor({ kind: 'file', name: 'scan.jpg' }), 'image', 'extension-driven image when mime is absent');
    eq(previewKindFor({ kind: 'file', name: 'report.pdf' }), 'pdf', 'pdf by extension');
    eq(previewKindFor({ kind: 'file', name: 'notes.md' }), 'markdown', 'markdown by extension');
    eq(previewKindFor({ kind: 'file', name: 'data.json' }), 'json', 'json by extension');
    eq(previewKindFor({ kind: 'file', name: 'log.txt' }), 'text', 'plain text');
    eq(previewKindFor({ kind: 'file', name: 'archive.zip' }), 'none', 'unrecognized binary → no preview');
}

console.log('daysUntilPurge / describeRetention — clamped, never negative');
{
    const now = Date.parse('2026-08-21T00:00:00Z');
    const deletedToday = now;
    const deleted10DaysAgo = now - 10 * 24 * 60 * 60 * 1000;
    const deleted40DaysAgo = now - 40 * 24 * 60 * 60 * 1000;
    eq(daysUntilPurge(deletedToday, now), TRASH_RETENTION_DAYS, 'freshly deleted → the full retention window');
    eq(daysUntilPurge(deleted10DaysAgo, now), TRASH_RETENTION_DAYS - 10, 'partway through the window');
    eq(daysUntilPurge(deleted40DaysAgo, now), 0, 'past the window clamps to 0, never negative');
    eq(describeRetention(0), 'Eligible for purge', 'zero days left reads as eligible, not "in 0 days"');
    eq(describeRetention(1), 'Purges in 1 day', 'singular day');
    eq(describeRetention(5), 'Purges in 5 days', 'plural days');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll driveLogic tests passed.');
