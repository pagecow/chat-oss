// What the saver compares a just-HYDRATED chat against (lib/db.ts rebaseHydratedEntry).
//
// A lazy stub's baseline is the stub itself (`messages: []`), so the first save after the chat was read from
// disk used to read as "N new messages" and re-uploaded the whole transcript. Re-baselining on the hydrated
// object fixes that — and, done naively, introduced a second bug an independent review caught: META the
// stub had accumulated but the (throttled) saver had not yet written — an unread dot cleared, a rename, a
// pin, `lastClickedAt` — was marked "already saved" and never written. These pin both halves:
//   • hydrating changes nothing the saver has to write (no message rows, no meta) when nothing moved;
//   • when META moved, the next diff writes the META — and still no message rows.
//
// Run: npx tsx src/lib/hydrateBaseline.test.ts

import assert from 'node:assert/strict';
import { baselineOf, diffMessages, rebaseHydratedEntry, reseedBaselineEntries } from './db';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const DOMAIN = 'hydrate-baseline-test';
const message = (id: string, role: 'user' | 'assistant' = 'user') => ({ id, role, content: `body ${id}` });
const read = [message('a'), message('b', 'assistant'), message('c'), message('d', 'assistant')];

// A conversation as the saver sees it: sidebar meta + the runtime lazy-loading fields.
interface TestConversation {
    id: string;
    title: string;
    unread?: boolean;
    lastClickedAt?: number;
    updatedAt: number;
    messages: unknown[];
    messagesLoaded: boolean;
    messageCount: number;
}

/** The stub exactly as the saver last persisted it. */
const stub = (meta: Partial<TestConversation> = {}): TestConversation => ({
    id: 'chat-1',
    title: 'My chat',
    unread: false,
    updatedAt: 100,
    ...meta,
    messages: [],
    messagesLoaded: false,
    messageCount: read.length,
});
/** The conversation after hydration: the (possibly newer) stub + the messages that were read. */
const hydrated = (from: TestConversation): TestConversation => ({ ...from, messages: read, messagesLoaded: true });

// ── nothing moved: the hydrated object IS the baseline ────────────────────────────────────────────────
{
    const persisted = stub();
    reseedBaselineEntries(DOMAIN, [persisted]);
    const item = hydrated(persisted);
    rebaseHydratedEntry(DOMAIN, item);
    ok(baselineOf(DOMAIN, 'chat-1') === item, 'with the META unchanged the hydrated object itself becomes the baseline — the saver finds nothing to write');
}

// ── META moved while the saver was throttled: the baseline keeps the persisted meta ───────────────────
{
    const persisted = stub({ unread: true });
    reseedBaselineEntries(DOMAIN, [persisted]);
    // the user clicked the unread chat: unread cleared + lastClickedAt stamped, state moved, saver did NOT write yet
    const item = hydrated(stub({ unread: false, lastClickedAt: 777 }));
    rebaseHydratedEntry(DOMAIN, item);
    const baseline = baselineOf(DOMAIN, 'chat-1') as TestConversation;
    ok(baseline !== item, 'the baseline is NOT the hydrated object (that would mark the unsaved meta as saved)');
    eq(baseline.unread, true, 'the baseline still says unread — as the disk does');
    eq(baseline.lastClickedAt, undefined, '…and has no lastClickedAt — as the disk does');
    ok(baseline.messages === item.messages, 'but its messages ARE the ones just read');
    ok(baseline.messagesLoaded === true, 'and it is a loaded object (it is diffed as one)');
    // The saver's diff of (baseline → item): no message row changed — only the meta needs writing.
    const diff = diffMessages(baseline, item);
    ok(diff !== null, 'the saver takes the INCREMENTAL path, not a whole-transcript upsert');
    eq(diff!.changed.length, 0, '…with NO message rows to write');
    eq(diff!.total, read.length, '…and the right total (a wrong one would trim rows)');
}

// ── a rename / pin counts as meta too ─────────────────────────────────────────────────────────────────
{
    const persisted = stub({ title: 'Old name' });
    reseedBaselineEntries(DOMAIN, [persisted]);
    const item = hydrated(stub({ title: 'New name' }));
    rebaseHydratedEntry(DOMAIN, item);
    ok(baselineOf(DOMAIN, 'chat-1') !== item, 'a rename made before hydration is still pending a write');
    eq((baselineOf(DOMAIN, 'chat-1') as { title: string }).title, 'Old name', '…the baseline keeps the persisted title');
}

// ── the runtime flags are not meta ────────────────────────────────────────────────────────────────────
{
    const persisted = stub();
    reseedBaselineEntries(DOMAIN, [persisted]);
    // messageCount differs (a stub's count vs the loaded object's) and messagesLoaded flips — neither is persisted data
    const item = { ...hydrated(persisted), messageCount: 999 };
    rebaseHydratedEntry(DOMAIN, item);
    ok(baselineOf(DOMAIN, 'chat-1') === item, 'messageCount / messagesLoaded never make a hydrated chat look "modified"');
}

// ── no baseline entry: leave it to the saver's normal (always safe) full path ─────────────────────────
{
    rebaseHydratedEntry(DOMAIN, hydrated({ ...stub(), id: 'never-persisted' }));
    eq(baselineOf(DOMAIN, 'never-persisted'), undefined, 'a chat this window never persisted gets no baseline invented for it');
    rebaseHydratedEntry('a-domain-nobody-seeded', hydrated(stub()));
    eq(baselineOf('a-domain-nobody-seeded', 'chat-1'), undefined, 'and an unseeded domain is ignored');
}

// ── a loaded baseline is re-based on what was just read ───────────────────────────────────────────────
{
    // e.g. the chat was reconciled from another window earlier: the baseline holds an OLDER loaded copy.
    const older = { ...stub(), messages: [message('x')], messagesLoaded: true };
    reseedBaselineEntries(DOMAIN, [older]);
    const item = hydrated(stub());
    rebaseHydratedEntry(DOMAIN, item);
    const baseline = baselineOf(DOMAIN, 'chat-1') as TestConversation;
    ok(baseline === item || baseline.messages === item.messages, 'the messages that were just read replace whatever the baseline held');
}

console.log(`hydrateBaseline: ${n} assertions passed.`);
