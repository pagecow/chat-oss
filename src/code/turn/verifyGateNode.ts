// Node-only companion to verifyGate.ts. This module is NOT imported by the
// browser bundle (useChat.ts imports only from verifyGate.ts) — it holds
// the FS-dependent resolveNodeDir that the gate's test uses to assert a node
// install actually resolves on this machine. Keeping it separate lets
// verifyGate.ts stay dependency-free (no node:fs / node:path) so Vite can
// bundle it for the browser.

import { accessSync, constants, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GLOB_NODE_DIRS, STANDARD_NODE_DIRS } from './verifyGate';

const isExecutable = (path: string): boolean => {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
};

/**
 * JS-side probe of the SAME resolution the shell preamble performs (PATH
 * first, then the standard dirs, then the glob dirs keeping the newest
 * match). Used by the gate's test to assert a node actually resolves on this
 * machine, and as a diagnostic.
 */
export const resolveNodeDir = (env: { HOME?: string; PATH?: string }): string | null => {
    for (const dir of (env.PATH ?? '').split(':')) {
        if (dir && isExecutable(join(dir, 'node'))) return dir;
    }
    const home = env.HOME ?? '';
    for (const raw of STANDARD_NODE_DIRS) {
        if (isExecutable(join(raw, 'node'))) return raw;
    }
    for (const raw of GLOB_NODE_DIRS) {
        const dir = raw.replace('$HOME', home);
        const star = dir.indexOf('*');
        if (star === -1) {
            if (isExecutable(join(dir, 'node'))) return dir;
            continue;
        }
        // Glob: keep the LAST (lexicographically newest) match, mirroring the
        // shell's keep-last loop.
        const head = dir.slice(0, star);
        const tail = dir.slice(star + 1);
        let entries: string[] = [];
        try {
            entries = readdirSync(head).sort();
        } catch {
            continue;
        }
        let found: string | null = null;
        for (const entry of entries) {
            const candidate = join(head, entry, tail);
            if (isExecutable(join(candidate, 'node'))) found = candidate;
        }
        if (found) return found;
    }
    return null;
};
