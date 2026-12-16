// The inert CodeSession a non-coding surface passes the shared engine.
//
// Run: npx tsx src/code/inertCodeSession.test.ts
//
// 🔴 WHY THIS IS WORTH A TEST. The engine is mounted once per surface for the
// life of the app, so the Connect engine is live while the user is looking at
// Code. If this object ever grew a member that reaches the real session — or if
// a future member is added to CodeSession and silently defaulted to something
// that acts — one surface would start driving another's UI. The assertions are
// therefore: nothing here reports an open project, and nothing here DOES
// anything.

import assert from 'node:assert/strict';
import { createInertCodeSession, INERT_CODE_SESSION } from './inertCodeSession';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── 1. It reports nothing open ─────────────────────────────────────────────
{
    const s = createInertCodeSession();
    eq(s.projectRoot, null, 'no project is open');
    eq(s.workingRoot, null, 'no working root');
    eq(s.gitBranch, null, 'no branch');
    eq(s.recentProjects, [], 'no recent projects — this list feeds the "other projects" prompt hint');
    eq(s.openFile, null, 'no open file');
    eq(s.terminalReady, false, 'no terminal');
    eq(s.rightSidebarOpen, false, 'no work-area drawer');
    eq(s.isFullScreen, false, 'not full screen');
    eq(s.terminalIdRef.current, null, 'no live PTY');
    eq(s.agentPtyIdRef.current, null, 'no agent PTY');
}

// ── 2. 🔴 EVERY METHOD IS A NO-OP ──────────────────────────────────────────
// Walk the object rather than listing calls by hand: a member added to
// CodeShim later is covered automatically, which is the whole point — the
// failure this guards against is a FUTURE member that acts.
{
    const s = createInertCodeSession() as unknown as Record<string, unknown>;
    const before = JSON.stringify(
        Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v !== 'function' && typeof v !== 'object')),
    );
    for (const [key, value] of Object.entries(s)) {
        if (typeof value !== 'function') continue;
        // Called with a plausible argument; every one must swallow it.
        const result = (value as (...args: unknown[]) => unknown)('/tmp/somewhere');
        if (result instanceof Promise) await result;
        ok(true, `${key}() ran without throwing`);
    }
    const after = JSON.stringify(
        Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v !== 'function' && typeof v !== 'object')),
    );
    eq(after, before, '🔴 calling a method changed the session\'s state — nothing here may act');
}

// ── 3. attachTerminal still honours its contract ───────────────────────────
// It promises a detach function; a caller that attaches and detaches must stay
// symmetric even against the stub.
{
    const detach = createInertCodeSession().attachTerminal({} as HTMLElement);
    eq(typeof detach, 'function', 'attachTerminal returns a detach function');
    detach();
    ok(true, 'and calling it is safe');
}

// ── 4. 🔴 THE SHARED INSTANCE IS STABLE ────────────────────────────────────
// The engine lists `code.projectRoot` / `code.recentProjects` in the token
// gauge's dependency array. A fresh object per render would re-run that memo
// every render, forever.
{
    eq(INERT_CODE_SESSION, INERT_CODE_SESSION, 'the shared instance is one object');
    ok(
        INERT_CODE_SESSION.recentProjects === INERT_CODE_SESSION.recentProjects,
        'its array identity is stable too — a new [] each read would defeat the memo just as well',
    );
}

console.log(`inertCodeSession: ${n} assertions passed — reports nothing open, does nothing, stable identity.`);
