// Unit tests for the sub-agent spawn dedupe key + the persisted cross-session
// in-flight registry — the fix for duplicate sub-agent spawning.
//
// Run: npx tsx src/code/lib/subagentNameKey.test.ts
//
// The bug: two sessions spawned the SAME task at the same time
// ("Settings → Local Servers: Ollama download link" and
// "Settings Local Servers: Ollama download link" — the second missing the "→").
// The session-local dedupe compared raw titles (exact string) and only saw its
// own window's refs, so both gaps let the duplicate through. These tests lock:
//   1. normalizeSubagentTaskTitle — arrows/emoji/accents stripped, whitespace
//      collapsed, so near-identical titles are the SAME task.
//   2. subagentRegistryKey — the card id is the strongest identity; without a
//      card the key is normalized title + project root.
//   3. isStaleSpawnEntry / isActiveSpawnStatus — a stale entry (crashed
//      session) never blocks, and a settled entry (done/failed/stopped) never
//      blocks; only running/awaiting is "in flight".
//   4. The registry round-trip (write-on-spawn → read → clear-on-settle) over
//      the localStorage fallback (the browser-preview backing; the desktop
//      path is the same code over the SQLite kv table).

import {
    isActiveSpawnStatus,
    isStaleSpawnEntry,
    normalizeSubagentTaskTitle,
    SPAWN_REGISTRY_STALE_MS,
    subagentRegistryKey,
} from './subagentNameKey';
import {
    clearInflightSpawn,
    INFLIGHT_LS_PREFIX,
    parseInflightSpawnEntry,
    readInflightSpawn,
    writeInflightSpawn,
    type InFlightSpawnEntry,
} from './subagentSpawnRegistry';
import { createAsserts } from '../turn/testContext';

const { eq, includes, done } = createAsserts();

// A minimal localStorage stand-in so the registry's browser-preview fallback
// can be exercised in a bare tsx process (same pattern as sectionState.test.ts).
const lsStore = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
        getItem: (key: string) => lsStore.get(key) ?? null,
        setItem: (key: string, value: string) => void lsStore.set(key, value),
        removeItem: (key: string) => void lsStore.delete(key),
    },
});

console.log('normalizeSubagentTaskTitle — the two titles from the duplicate-spawn incident collide');
{
    const a = normalizeSubagentTaskTitle('Settings → Local Servers: Ollama download link');
    const b = normalizeSubagentTaskTitle('Settings Local Servers: Ollama download link');
    eq(a, 'settings local servers ollama download link', 'the arrow and colon are stripped');
    eq(b, a, 'the near-identical re-issue normalizes to the SAME task');
}

console.log('normalizeSubagentTaskTitle — emoji, accents, case, and whitespace');
{
    eq(normalizeSubagentTaskTitle('Fix 🐛 the Parser'), 'fix the parser', 'emoji stripped, lowercased');
    eq(normalizeSubagentTaskTitle('  Café   task\tlist  '), 'cafe task list', 'accent decomposed, whitespace collapsed');
    eq(normalizeSubagentTaskTitle('FIX—PARSER!'), 'fix parser', 'punctuation becomes a separator');
    eq(normalizeSubagentTaskTitle(''), '', 'empty stays empty');
    eq(normalizeSubagentTaskTitle('→→→'), '', 'a title of only arrows normalizes to nothing');
}

console.log('subagentRegistryKey — the card id is the strongest identity');
{
    const withCard = subagentRegistryKey({ cardId: 'card-1', task: 'Fix parser', projectRoot: '/repo' });
    eq(withCard, 'card:card-1', 'a card id IS the key');
    eq(
        subagentRegistryKey({ cardId: 'card-1', task: 'Completely different task', projectRoot: '/other' }),
        withCard,
        'the same card is the same key regardless of title/root',
    );
    eq(
        subagentRegistryKey({ cardId: 'card-2', task: 'Fix parser', projectRoot: '/repo' }),
        'card:card-2',
        'a different card is different work even with the same title',
    );
}

console.log('subagentRegistryKey — without a card, normalized title + project root');
{
    const a = subagentRegistryKey({ task: 'Settings → Local Servers: Ollama download link', projectRoot: '/repo' });
    const b = subagentRegistryKey({ task: 'Settings Local Servers: Ollama download link', projectRoot: '/repo' });
    eq(a, 'task:settings local servers ollama download link|/repo', 'the key is normalized title | root');
    eq(b, a, 'near-identical titles from different sessions collide on the same key');
    eq(
        subagentRegistryKey({ task: 'Settings → Local Servers: Ollama download link', projectRoot: '/other-repo' }),
        'task:settings local servers ollama download link|/other-repo',
        'the same title on a different project is a different key',
    );
    eq(
        subagentRegistryKey({ task: 'Settings → Local Servers: Ollama download link', projectRoot: null }),
        'task:settings local servers ollama download link|',
        'a missing root still keys by the normalized title',
    );
}

console.log('isStaleSpawnEntry — the freshness window');
{
    const now = 1_000_000_000;
    eq(isStaleSpawnEntry({ startedAt: now }, now), false, 'a just-written entry is fresh');
    eq(isStaleSpawnEntry({ startedAt: now - SPAWN_REGISTRY_STALE_MS }, now), false, 'exactly at the window edge is still fresh');
    eq(isStaleSpawnEntry({ startedAt: now - SPAWN_REGISTRY_STALE_MS - 1 }, now), true, 'past the window is stale');
}

console.log('isActiveSpawnStatus — only running/awaiting is in flight');
{
    eq(isActiveSpawnStatus('running'), true, 'running is active');
    eq(isActiveSpawnStatus('awaiting'), true, 'awaiting is active');
    eq(isActiveSpawnStatus('done'), false, 'done never blocks a fresh spawn');
    eq(isActiveSpawnStatus('failed'), false, 'failed never blocks a fresh spawn');
    eq(isActiveSpawnStatus('stopped'), false, 'stopped never blocks a fresh spawn');
    eq(isActiveSpawnStatus(undefined), false, 'a missing status never blocks');
}

console.log('parseInflightSpawnEntry — validation');
{
    const entry: InFlightSpawnEntry = {
        subAgentId: 'sub-1',
        orchestratorConversationId: 'orch-1',
        task: 'Fix parser',
        startedAt: 123,
        status: 'running',
    };
    const parsed = parseInflightSpawnEntry(JSON.stringify(entry));
    eq(parsed?.subAgentId, 'sub-1', 'a well-formed entry round-trips');
    eq(parsed?.status, 'running', 'status survives');
    eq(parseInflightSpawnEntry(null), null, 'no row reads as nothing in flight');
    eq(parseInflightSpawnEntry('not json'), null, 'a corrupt row reads as nothing in flight');
    eq(parseInflightSpawnEntry('{"task":"x"}'), null, 'a row without a subAgentId is rejected');
    eq(parseInflightSpawnEntry('{"subAgentId":"s","startedAt":"yesterday"}'), null, 'a non-numeric startedAt is rejected');
}

console.log('subagentSpawnRegistry — write-on-spawn → read → clear-on-settle (localStorage fallback)');
{
    const key = subagentRegistryKey({ task: 'Settings → Local Servers: Ollama download link', projectRoot: '/repo' });
    await writeInflightSpawn(key, {
        subAgentId: 'sub-1',
        orchestratorConversationId: 'orch-1',
        task: 'Settings → Local Servers: Ollama download link',
        startedAt: Date.now(),
        status: 'running',
    });
    const read = await readInflightSpawn(key);
    eq(read?.subAgentId, 'sub-1', 'the entry is visible to a read (another session would see it)');
    eq(read?.orchestratorConversationId, 'orch-1', 'the orchestrator link survives');
    await clearInflightSpawn(key);
    eq(await readInflightSpawn(key), null, 'cleared on settle — a settled sub-agent never blocks');
    await clearInflightSpawn(key); // idempotent — must not throw
    eq(await readInflightSpawn(key), null, 'a repeated clear is a no-op');
}

console.log('subagentSpawnRegistry — a stale entry is ignored AND cleaned up');
{
    const key = subagentRegistryKey({ task: 'Old task', projectRoot: '/repo' });
    await writeInflightSpawn(key, {
        subAgentId: 'sub-crashed',
        orchestratorConversationId: 'orch-1',
        task: 'Old task',
        startedAt: Date.now() - SPAWN_REGISTRY_STALE_MS - 60_000,
        status: 'running',
    });
    eq(await readInflightSpawn(key), null, 'a stale entry (crashed session) never blocks a new spawn');
    eq(lsStore.get(INFLIGHT_LS_PREFIX + key), undefined, 'the stale row was cleaned up, not just ignored');
}

console.log('subagentSpawnRegistry — a settled-status entry is visible but the engine treats it as inactive');
{
    const key = subagentRegistryKey({ task: 'Settled task', projectRoot: '/repo' });
    await writeInflightSpawn(key, {
        subAgentId: 'sub-done',
        orchestratorConversationId: 'orch-1',
        task: 'Settled task',
        startedAt: Date.now(),
        status: 'done',
    });
    const read = await readInflightSpawn(key);
    eq(read?.subAgentId, 'sub-done', 'the row is read back');
    eq(isActiveSpawnStatus(read?.status), false, 'and the active-state check refuses to block on it');
    await clearInflightSpawn(key);
}

console.log('subagentSpawnRegistry — the key prefix keeps registry rows namespaced');
{
    const key = subagentRegistryKey({ task: 'Namespaced', projectRoot: '/repo' });
    await writeInflightSpawn(key, { subAgentId: 's', orchestratorConversationId: 'o', task: 'Namespaced', startedAt: Date.now(), status: 'running' });
    includes(lsStore.get(INFLIGHT_LS_PREFIX + key) ?? '', '"subAgentId":"s"', 'the row is stored under the registry prefix');
    await clearInflightSpawn(key);
}

done('subagentNameKey + subagentSpawnRegistry');
