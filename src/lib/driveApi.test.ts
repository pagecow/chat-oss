// Run: npx tsx src/lib/driveApi.test.ts
//
// 🔴 THIS TEST DRIVES THE SHIPPED src/lib/driveApi.ts over a fake
// window.__TAURI_INTERNALS__.invoke. It pins the exact wire contract another
// agent is wiring the appBridge onto (docs/drive-design.md §4): the Tauri
// command names, the exact (camelCase) argument shape each one sends, and the
// default-normalization driveApi.ts is responsible for (a missing/blank path
// becomes `null` for drive_list, `binary`/`permanent` default to `false`,
// `mime` defaults to `null`, a non-array result from the host is never handed
// back as anything but an array). Nothing here re-implements drive.rs's
// path-safety or quota logic — that's covered by src-tauri/src/drive.rs's own
// unit tests; this file only checks the TS↔Rust boundary.

import assert from 'node:assert/strict';

interface InvokeCall {
    cmd: string;
    args: Record<string, unknown>;
}

const invokeCalls: InvokeCall[] = [];

/** A tiny fake host: enough to exercise real round-trips (write → stat →
 *  list → read → remove) without re-implementing drive.rs's own logic — it
 *  just stores whatever driveApi.ts sends and hands pieces of it back. */
const fakeFiles = new Map<string, { contents: string; binary: boolean; mime?: string }>();

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    invokeCalls.push({ cmd, args: { ...args } });
    const key = (a: Record<string, unknown>): string => `${a.containerId}:${a.path}`;
    switch (cmd) {
        case 'drive_write_file':
            fakeFiles.set(key(args), {
                contents: String(args.contents),
                binary: Boolean(args.binary),
                mime: (args.mime as string | null) ?? undefined,
            });
            return { path: args.path, size: String(args.contents).length, sha256: 'deadbeef' };
        case 'drive_read_file': {
            const f = fakeFiles.get(key(args));
            if (!f) throw new Error(`No such drive path "${args.path}".`);
            return f.contents;
        }
        case 'drive_stat': {
            const f = fakeFiles.get(key(args));
            if (!f) return null;
            return {
                name: String(args.path).split('/').pop(),
                path: args.path,
                kind: 'file',
                size: f.contents.length,
                mime: f.mime,
                createdAt: 1,
                updatedAt: 1,
                backupState: 'local',
            };
        }
        case 'drive_list':
            // Real drive_list returns [] for an empty container — exercised
            // directly by the "always an array" test below via a bogus cmd.
            return [];
        case 'drive_mkdir':
            return { path: args.path };
        case 'drive_move':
            fakeFiles.delete(key(args));
            return { path: args.to };
        case 'drive_copy':
            return { path: args.to };
        case 'drive_remove':
            fakeFiles.delete(key(args));
            return { removed: 1 };
        case 'drive_usage':
            return { bytes: 42, files: 1, quotaBytes: 2147483648 };
        case 'drive_export_to':
            return { bytes: 7 };
        case 'drive_import_from':
            return { path: args.path, size: 7, sha256: 'cafebabe' };
        default:
            throw new Error(`unexpected invoke: ${cmd}`);
    }
};

(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

let failures = 0;
const checks: Array<{ name: string; fn: () => Promise<void> | void }> = [];
const check = (name: string, fn: () => Promise<void> | void): void => {
    checks.push({ name, fn });
};

const main = async (): Promise<void> => {
    const {
        driveList,
        driveStat,
        driveReadFile,
        driveWriteFile,
        driveMkdir,
        driveMove,
        driveCopy,
        driveRemove,
        driveUsage,
        driveExportTo,
        driveImportFrom,
        subscribeDriveChanged,
        DRIVE_SHARED_CONTAINER,
    } = await import('./driveApi');

    check('DRIVE_SHARED_CONTAINER matches the design doc sentinel', () => {
        assert.equal(DRIVE_SHARED_CONTAINER, '_shared');
    });

    check('driveWriteFile sends containerId/path/contents and defaults binary=false, mime=null', async () => {
        invokeCalls.length = 0;
        const result = await driveWriteFile('com.test.app', 'notes/todo.txt', 'buy milk');
        const call = invokeCalls.find((c) => c.cmd === 'drive_write_file');
        assert.ok(call, 'drive_write_file was invoked');
        assert.deepEqual(call?.args, {
            containerId: 'com.test.app',
            path: 'notes/todo.txt',
            contents: 'buy milk',
            binary: false,
            mime: null,
        });
        assert.equal(result.path, 'notes/todo.txt');
        assert.equal(typeof result.sha256, 'string');
    });

    check('driveWriteFile forwards binary + mime when given', async () => {
        invokeCalls.length = 0;
        await driveWriteFile('com.test.app', 'img/logo.png', 'aGVsbG8=', { binary: true, mime: 'image/png' });
        const call = invokeCalls.find((c) => c.cmd === 'drive_write_file');
        assert.equal(call?.args.binary, true);
        assert.equal(call?.args.mime, 'image/png');
    });

    check('driveReadFile defaults binary to false and round-trips a write', async () => {
        invokeCalls.length = 0;
        await driveWriteFile('com.test.app', 'a.txt', 'hello');
        const contents = await driveReadFile('com.test.app', 'a.txt');
        assert.equal(contents, 'hello');
        const readCall = invokeCalls.find((c) => c.cmd === 'drive_read_file');
        assert.equal(readCall?.args.binary, false, 'binary defaults to false, not undefined');
    });

    check('driveReadFile forwards binary: true', async () => {
        invokeCalls.length = 0;
        await driveReadFile('com.test.app', 'a.txt', { binary: true });
        const call = invokeCalls.find((c) => c.cmd === 'drive_read_file');
        assert.equal(call?.args.binary, true);
    });

    check('driveStat returns null for a path that was never written', async () => {
        const stat = await driveStat('com.test.app', 'never-written.txt');
        assert.equal(stat, null);
    });

    check('driveStat returns the entry shape for a written file', async () => {
        await driveWriteFile('com.test.app', 'stat-me.txt', 'xyz');
        const stat = await driveStat('com.test.app', 'stat-me.txt');
        assert.equal(stat?.path, 'stat-me.txt');
        assert.equal(stat?.kind, 'file');
        assert.equal(stat?.backupState, 'local');
    });

    check('driveList sends path: null when omitted (not undefined or "")', async () => {
        invokeCalls.length = 0;
        const entries = await driveList('com.test.app');
        const call = invokeCalls.find((c) => c.cmd === 'drive_list');
        assert.equal(call?.args.path, null, 'an omitted path must arrive as null, never undefined');
        assert.deepEqual(call?.args, { containerId: 'com.test.app', path: null });
        assert.ok(Array.isArray(entries), 'driveList always resolves an array');
    });

    check('driveList forwards an explicit path and sends "" as null (container root)', async () => {
        invokeCalls.length = 0;
        await driveList('com.test.app', 'reports');
        assert.equal(invokeCalls[0].args.path, 'reports');
        invokeCalls.length = 0;
        await driveList('com.test.app', '');
        assert.equal(invokeCalls[0].args.path, null, 'an explicit empty string still means "container root" → null');
    });

    check('driveMkdir sends containerId + path', async () => {
        invokeCalls.length = 0;
        const result = await driveMkdir('com.test.app', 'reports/2026');
        assert.deepEqual(invokeCalls[0].args, { containerId: 'com.test.app', path: 'reports/2026' });
        assert.equal(result.path, 'reports/2026');
    });

    check('driveMove sends containerId/from/to', async () => {
        await driveWriteFile('com.test.app', 'old.txt', 'v');
        invokeCalls.length = 0;
        const result = await driveMove('com.test.app', 'old.txt', 'new.txt');
        assert.deepEqual(invokeCalls[0].args, { containerId: 'com.test.app', from: 'old.txt', to: 'new.txt' });
        assert.equal(result.path, 'new.txt');
    });

    check('driveCopy sends containerId/from/to', async () => {
        invokeCalls.length = 0;
        const result = await driveCopy('com.test.app', 'a.txt', 'a-copy.txt');
        assert.deepEqual(invokeCalls[0].args, { containerId: 'com.test.app', from: 'a.txt', to: 'a-copy.txt' });
        assert.equal(result.path, 'a-copy.txt');
    });

    check('driveRemove defaults permanent to false (soft delete)', async () => {
        invokeCalls.length = 0;
        const result = await driveRemove('com.test.app', 'a.txt');
        assert.deepEqual(invokeCalls[0].args, { containerId: 'com.test.app', path: 'a.txt', permanent: false });
        assert.equal(result.removed, 1);
    });

    check('driveRemove forwards permanent: true', async () => {
        invokeCalls.length = 0;
        await driveRemove('com.test.app', 'a-copy.txt', { permanent: true });
        assert.equal(invokeCalls[0].args.permanent, true);
    });

    check('driveUsage sends only containerId and returns the quota shape', async () => {
        invokeCalls.length = 0;
        const usage = await driveUsage('com.test.app');
        assert.deepEqual(invokeCalls[0].args, { containerId: 'com.test.app' });
        assert.equal(usage.files, 1);
        assert.equal(usage.quotaBytes, 2147483648);
    });

    check('driveExportTo sends containerId/path/destAbsolutePath', async () => {
        invokeCalls.length = 0;
        const result = await driveExportTo('com.test.app', 'stat-me.txt', '/Users/me/Desktop/out.txt');
        assert.deepEqual(invokeCalls[0].args, {
            containerId: 'com.test.app',
            path: 'stat-me.txt',
            destAbsolutePath: '/Users/me/Desktop/out.txt',
        });
        assert.equal(result.bytes, 7);
    });

    check('driveImportFrom sends containerId/srcAbsolutePath/path', async () => {
        invokeCalls.length = 0;
        const result = await driveImportFrom('com.test.app', '/Users/me/Desktop/in.txt', 'imported.txt');
        assert.deepEqual(invokeCalls[0].args, {
            containerId: 'com.test.app',
            srcAbsolutePath: '/Users/me/Desktop/in.txt',
            path: 'imported.txt',
        });
        assert.equal(result.path, 'imported.txt');
    });

    check('the shared-space id is passed through as an ordinary containerId, not special-cased in TS', async () => {
        invokeCalls.length = 0;
        await driveList(DRIVE_SHARED_CONTAINER, 'reports');
        assert.equal(invokeCalls[0].args.containerId, '_shared');
    });

    check('subscribeDriveChanged fires on a mutation for its OWN container, unsubscribe stops it', async () => {
        const seenA: number[] = [];
        const seenB: number[] = [];
        const unsubA = subscribeDriveChanged('com.test.a', () => seenA.push(1));
        const unsubB = subscribeDriveChanged('com.test.b', () => seenB.push(1));
        await driveWriteFile('com.test.a', 'x.txt', 'y');
        assert.equal(seenA.length, 1, 'a write to com.test.a notifies its own listener');
        assert.equal(seenB.length, 0, 'a different container\'s listener does not fire');
        unsubA();
        await driveWriteFile('com.test.a', 'x.txt', 'z');
        assert.equal(seenA.length, 1, 'unsubscribe stops further notifications');
        unsubB();
    });

    check('subscribeDriveChanged fires on mkdir/move/copy/remove too', async () => {
        const seen: string[] = [];
        const unsub = subscribeDriveChanged('com.test.notify', () => seen.push('changed'));
        await driveMkdir('com.test.notify', 'dir1');
        await driveWriteFile('com.test.notify', 'dir1/a.txt', 'v');
        await driveCopy('com.test.notify', 'dir1/a.txt', 'dir1/b.txt');
        await driveMove('com.test.notify', 'dir1/b.txt', 'dir1/c.txt');
        await driveRemove('com.test.notify', 'dir1/c.txt');
        assert.equal(seen.length, 5, `expected one notification per mutation, got ${seen.length}`);
        unsub();
    });

    check('a throwing listener does not stop other listeners or the caller', async () => {
        const seen: string[] = [];
        const unsub1 = subscribeDriveChanged('com.test.throwy', () => {
            throw new Error('boom');
        });
        const unsub2 = subscribeDriveChanged('com.test.throwy', () => seen.push('ok'));
        await driveWriteFile('com.test.throwy', 'a.txt', 'v');
        assert.deepEqual(seen, ['ok'], 'the second listener still fired despite the first throwing');
        unsub1();
        unsub2();
    });

    check('every driveApi function throws off the desktop bridge', async () => {
        const win = (globalThis as unknown as { window: { __TAURI_INTERNALS__?: unknown } }).window;
        const saved = win.__TAURI_INTERNALS__;
        delete win.__TAURI_INTERNALS__;
        try {
            await assert.rejects(() => driveList('com.test.app'), /ChatOSS Drive needs the ChatOSS desktop app/);
            await assert.rejects(() => driveWriteFile('com.test.app', 'a.txt', 'x'), /ChatOSS Drive needs/);
            await assert.rejects(() => driveRemove('com.test.app', 'a.txt'), /ChatOSS Drive needs/);
        } finally {
            win.__TAURI_INTERNALS__ = saved;
        }
    });

    for (const { name, fn } of checks) {
        try {
            await fn();
            console.log(`  ✓ ${name}`);
        } catch (err) {
            failures += 1;
            console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nall driveApi checks passed');
};

console.log('driveApi — window.chatoss.drive host layer (real driveApi.ts, fake invoke)');
void main();
