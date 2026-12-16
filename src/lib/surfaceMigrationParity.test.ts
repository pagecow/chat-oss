// 🔴 THE MIGRATION PARITY LEDGER — behaviours the shared engine does NOT have by
// default, which each migrated surface must ask back for.
//
// Run: npx tsx src/lib/surfaceMigrationParity.test.ts
//
// Card 6 moves Chat, Kanban, Models and Connect onto `useChat`. The failure
// mode this file exists for is not a crash: it is a feature that quietly stops
// happening because the destination engine never had it. That already happened
// once during this migration — all four source engines fetched any URL in the
// user's message and folded the page into the turn, the Code engine does not,
// and three surfaces shipped without it before the gap was noticed.
//
// 🔴 WHY THIS IS A SOURCE READ. The wiring lives in React hooks that cannot load
// outside the desktop bridge, so there is nothing to import and call. The repo
// already uses this shape where the fact to pin is a REGISTRATION rather than a
// computation (engineServedByHost.test.ts reads App.tsx for the same reason):
// the alternative is not a better test, it is no test, and the failure being
// guarded against is silent.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = (relative: string): string => readFileSync(join(here, '..', relative), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

/**
 * Every surface adapter this repo has, and the old engine each one replaces.
 *
 * 🔴 WHICH OF THESE ARE LIVE IS DERIVED FROM App.tsx, never hardcoded here. A
 * hardcoded list goes stale the moment a surface is wired or unwired, and a
 * stale ledger is worse than none — it reports on a world that no longer exists.
 * So this table says what EXISTS, App.tsx says what is LIVE, and the checks below
 * only demand parity of the ones that are actually live.
 */
const ADAPTERS = [
    { surface: 'connect', file: 'connect/useConnectEngine.ts', live: 'useConnectEngine({', oldHook: 'useConnectChat' },
    { surface: 'models', file: 'models/useModelsEngine.ts', live: 'useModelsEngine({', oldHook: 'useModelsChat' },
    { surface: 'kanban', file: 'kanban/useKanbanEngine.ts', live: 'useKanbanEngine({', oldHook: 'useKanbanChat' },
    // 🔴 Chat has no adapter HOOK: its engine is mounted inline in App.tsx, because
    // the loop it replaced lived there and the sidebar machinery below it reads the
    // engine's state. So its liveness marker is the surface declaration itself, and
    // its "adapter file" is App.tsx. There is no old hook to guard against for the
    // same reason — the engine it replaced was not a hook.
    { surface: 'chat', file: 'App.tsx', live: "surface: 'chat'", oldHook: null },
] as const;

/** 🔴 Strip line comments before asking what App.tsx calls. Each migration leaves
 *  a rollback note naming the OLD hook ("swap this line back for useConnectChat({…})")
 *  — exactly the string these checks look for. Without the strip, the guard fires on
 *  the documentation of the rollback rather than on a real second engine. */
const appSource = src('App.tsx')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');

const LIVE = ADAPTERS.filter((entry) => appSource.includes(entry.live));

// ── 1. 🔴 URL FETCHING IS ASKED BACK FOR ───────────────────────────────────
for (const { surface, file } of LIVE) {
    const source = src(file);
    ok(
        /fetchMessageUrls:\s*true/.test(source),
        `🔴 "${surface}" does not opt into fetchMessageUrls. Its old engine called extractUrls / ` +
            'fetchUrls / buildUrlPreamble at the top of every turn, so a link the user pastes was ' +
            'read. The shared engine does NOT do this by default (a coding agent has web_fetch and ' +
            'its own doctrine), so a migrated surface loses it silently.',
    );
}

// ── 2. The engine really does gate it, and really does implement it ────────
{
    const engine = src('code/useChat.ts');
    ok(
        engine.includes('surfacePromptRef.current?.fetchMessageUrls'),
        'the engine must gate URL fetching on the surface flag, not on nothing',
    );
    ok(
        engine.includes('extractUrls(content)') && engine.includes('buildUrlPreamble('),
        'and must actually fetch + fold the page in',
    );
    const surfaces = src('lib/chatSurfaces.ts');
    ok(surfaces.includes('fetchMessageUrls?: boolean'), 'the flag is part of the surface contract');
}

// ── 3. 🔴 NO SURFACE IS SILENTLY LEFT ON THE OLD ENGINE ────────────────────
// App.tsx is where a migration is actually switched on. A surface whose adapter
// exists but is never wired is the quietest possible failure: everything
// compiles, every test passes, and the app runs the engine that was supposed to
// be retired.
{
    ok(LIVE.length > 0, 'at least one surface is wired to the shared engine');
    // 🔴 ONE ENGINE PER DOMAIN. The old engines stay in the repo ON PURPOSE — they
    // are the rollback path, exactly as engine.js was kept through Phase 2 — but a
    // surface whose NEW adapter is live must not also have its OLD engine mounted:
    // two engines on one storage domain would both load, both persist, and race
    // each other's writes over the user's chats.
    for (const { surface, live, oldHook } of LIVE) {
        if (!oldHook) continue;
        ok(
            !appSource.includes(`${oldHook}({`),
            `🔴 App.tsx mounts "${surface}" on the shared engine (${live}) AND still calls ${oldHook} — ` +
                "two engines on one storage domain, racing each other over the user's chats.",
        );
    }
}

// ── 4. 🔴 EVERY SURFACE THAT MIGRATED READS ITS OWN STORAGE DOMAIN ─────────
// The read migration is only safe because it points at the rows the user
// already has. An adapter that fell back to the Code engine's default storage
// would show the user an EMPTY app and then start overwriting code_chats.
{
    // Every storage module that exists, wired or not: a read migration pointed at
    // the wrong domain is a data bug whether or not it is switched on yet.
    const expected = [
        { file: 'connect/connectStorage.ts', domain: 'DOMAIN_CONNECT_CHATS', key: 'chatoss.connect.chats.v1' },
        { file: 'models/modelsStorage.ts', domain: 'DOMAIN_MODELS_CHATS', key: 'chatoss.models.chats.v1' },
        { file: 'kanban/kanbanStorage.ts', domain: 'DOMAIN_KANBAN_CHATS', key: 'CHAT_CONVERSATIONS_KEY' },
        { file: 'chat/chatStorage.ts', domain: 'DOMAIN_CHAT', key: 'chatoss.conversations.v1' },
    ];
    // 🔴 App.tsx must import each live surface's storage, or the engine falls back
    // to `code_chats` — the user would see an EMPTY app and then Code's chats would
    // start being overwritten. The per-adapter check below catches the hook-mounted
    // surfaces; Chat is mounted inline, so its import is checked here.
    ok(appSource.includes("from './chat/chatStorage'"), 'App.tsx imports the Chat section\'s storage');
    for (const { file, domain, key } of expected) {
        const source = src(file);
        ok(source.includes(domain), `${file} must persist to ${domain}, the domain its chats already live in`);
        ok(source.includes(key), `${file} must keep its existing localStorage key (${key})`);
    }
    for (const { file } of LIVE) {
        const source = src(file);
        ok(
            /storage:\s*\w+Storage/.test(source),
            `🔴 ${file} must pass its own storage to useChat — the default is code_chats, and a ` +
                'surface reading that would show the user an empty app and then overwrite Code\'s chats.',
        );
    }
}

console.log(
    `surfaceMigrationParity: ${n} assertions passed — ${LIVE.length}/${ADAPTERS.length} surfaces live ` +
        `(${LIVE.map((entry) => entry.surface).join(', ')}), each on its own domain with URL fetching ` +
        `asked back for.`,
);
