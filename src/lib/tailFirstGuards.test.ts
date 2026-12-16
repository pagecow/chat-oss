// Run: npx tsx src/lib/tailFirstGuards.test.ts
//
// Source-level guards for "a long chat opens at once". The behaviour is pinned elsewhere
// (Rust tests for the tail read, transcriptWindow.test.ts for the arithmetic, tailPreview.test.ts
// for the parser, scripts/e2e-long-conversation.mjs against the built bundle). What none of those
// can see is a refactor that quietly UNWIRES it — each of these regresses without a type error:
//
//   A. Boot hydrates the newest chat again → the whole window is blank until a 20MB read lands.
//   B. The display-only TAIL leaks into the real conversation → a send builds its history from a
//      fragment, or a save overwrites the stored transcript with the tail. The worst failure here.
//   C. A pane stops windowing / loses its stick reset / lets the preview be copied or acted on.
//   D. A hydrated chat is written straight back to disk (the whole transcript, every time it opens).
//   E. Historic thinking blocks mount OPEN again (the biggest per-message cost, and a layout shift).
//
// Each guard states what it protects. Each was mutation-checked: revert the thing it names and it
// fails (see AGENTS.md "Opening a long chat").

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]): string => readFileSync(join(here, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');
const db = read('lib', 'db.ts');
const engine = read('code', 'useChat.ts');
const types = read('code', 'codeEngineTypes.ts');
const codePane = read('code', 'CodeChatPane.tsx');
const chatPane = read('components', 'ChatPanel.tsx');
const kanbanPane = read('kanban', 'KanbanChatPane.tsx');
const kanbanEngine = read('kanban', 'useKanbanEngine.ts');
const app = read('App.tsx');
const appCss = read('App.css');
const windowHook = read('lib', 'useTranscriptWindow.ts');
const stickHook = read('lib', 'useStickToBottom.ts');
const messageParts = read('code', 'pane', 'messageParts.tsx');
const mainRs = read('..', 'src-tauri', 'src', 'main.rs');
const dbRs = read('..', 'src-tauri', 'src', 'db.rs');

const bodyOf = (source: string, start: RegExp): string => {
    const match = start.exec(source);
    if (!match) return '';
    const from = match.index;
    // the function ends at the first line that is just "}" after the signature
    const end = source.indexOf('\n}\n', from);
    return source.slice(from, end === -1 ? undefined : end + 3);
};

console.log('A. boot paints a long chat without reading it whole');
{
    const preload = bodyOf(db, /async function preloadDomains\(\)/);
    ok(preload.length > 200, 'found preloadDomains');
    ok(!/loadFullItem\b/.test(preload), 'preloadDomains does NOT read any conversation whole (that read sat before first render and blanked the window for seconds)');
    ok(/loadTailItem\(domain, firstId\)/.test(preload), '…it reads the newest chat\'s TAIL instead');
    ok(/Promise\.all\(\s*CONVERSATION_DOMAINS\.map/.test(preload), '…for every conversation domain CONCURRENTLY (one round trip, not eight in a row)');
    ok(/preloadedTails\.set\(domain, new Map\(\[\[firstId, tail\]\]\)\)/.test(preload), '…and keeps it for the engines\' first render');
    ok(/messages: \[\], messagesLoaded: false/.test(preload), 'the newest chat stays a lazy STUB (messages: [] + messagesLoaded: false) — the tail is not its messages');
}

console.log('B. the tail is display-only: it never becomes the conversation');
{
    ok(/const sanitizeTail = /.test(engine), 'the engine sanitises tails through one helper (dead run-state is stripped before anything paints)');
    const uses = engine.split('\n').filter((line) => /sanitizeTail\(/.test(line) && !/const sanitizeTail/.test(line));
    ok(uses.length === 2, `sanitizeTail has exactly two callers: the boot seed and the open flow (${uses.length})`);
    ok(
        uses.every((line) => !/setConversations|conversationsRef/.test(line)),
        'neither caller touches `conversations` / `conversationsRef`',
    );
    const leaky = engine.split('\n').filter((line) => /tailPreview/i.test(line) && /setConversations|conversationsRef\.current\s*=|updateConversation\(/.test(line));
    ok(leaky.length === 0, `no line mixes the tail preview with a conversation write (${leaky.length})`);
    ok(/setTailPreviews\(\(prev\) => \(prev\[conversationId\] \? prev : \{ \.\.\.prev, \[conversationId\]: sanitizeTail\(tail\) \}\)\)/.test(engine), 'the open flow stores a tail ONLY in tailPreviews state');
    ok(/activeConversation\.messagesLoaded === false\s*\?\s*\(tailPreviews\[activeConversation\.id\] \?\? null\)\s*:\s*null/.test(engine), 'the pane is handed a tail ONLY while the chat is still a stub — never beside real messages');
    ok(/activeTailPreview,\s*\n\s*isStreaming,/.test(engine), 'the engine exposes it as `activeTailPreview`');
    ok(/activeTailPreview: TailSnapshot<ChatMessage> \| null;/.test(types) && /DISPLAY ONLY/.test(types), 'and the engine type documents it as DISPLAY ONLY');
    ok(/activeTailPreview: engine\.activeTailPreview,/.test(kanbanEngine), 'the Kanban adapter forwards it');
    // The tail module must stay out of every code path that builds a request or writes a row.
    for (const [name, source] of [['db.ts', db]] as const) {
        const importsTail = /from '\.\/tailPreview'/.test(source);
        ok(importsTail, `${name} imports only the parser/budgets from tailPreview`);
    }
    ok(!/tailPreview|activeTailPreview/.test(read('lib', 'context.ts')) && !/tailPreview|activeTailPreview/.test(read('lib', 'history.ts')), 'lib/context.ts + lib/history.ts (what a request is built from) never see a tail');
}

console.log('B2. a send/edit still reads the WHOLE transcript');
{
    ok(/const loaded = await loadFullItem<CodeConversation>\(STORAGE_DOMAIN, conversationId\);|const full = await loadFullItem<CodeConversation>\(STORAGE_DOMAIN, conversationId\);/.test(engine), 'ensureLoaded still hydrates via the FULL read');
    ok((engine.match(/const history = await ensureLoaded\(/g) ?? []).length >= 2, 'send / retry paths still `await ensureLoaded(...)` before building history');
    ok(/await ensureLoadedRef\.current\(conversationId\);/.test(bodyOf(engine, /const openConversation = useCallback/)), 'opening a chat finishes by running the full read (the tail is only a head start)');
}

console.log('A2. the tail goes FIRST and can never stall the transcript');
{
    const open = bodyOf(engine, /const openConversation = useCallback/);
    const tailAt = open.indexOf('loadTailItem(');
    const fullAt = open.indexOf('ensureLoadedRef.current(');
    ok(tailAt !== -1 && fullAt !== -1 && tailAt < fullAt, 'the tail read is issued BEFORE the full read (one connection, one lock: the other order makes the "instant" paint wait)');
    ok(/Promise\.race\(\[tailRead, new Promise<void>\(\(resolve\) => window\.setTimeout\(resolve, TAIL_WAIT_MS\)\)\]\)/.test(open), 'a slow tail read is raced against a timeout so the full read always starts');
    ok(/if \(!tail \|\| !stubbed\(\)\) return;/.test(open), 'a tail that lands AFTER the full read is dropped, not painted over real messages');
    ok(/if \(activeConversationId\) void openConversationRef\.current\(activeConversationId\);\n    \}, \[activeConversationId\]\);/.test(engine), 'the open effect (keyed on the active chat) runs openConversation');
    ok(/const kept = Object\.keys\(prev\)\.filter\(\(id\) => id === activeConversationId\)/.test(engine), 'only the chat on screen keeps a preview (no unbounded growth)');
    ok(/const \{ \[conversationId\]: _dropped, \.\.\.rest \} = prev;/.test(engine), 'the preview is dropped the moment the real transcript hydrates');
}

console.log('D. a chat that was just READ is not written straight back — and its unsaved META still is');
{
    ok(/if \(conversation\.id !== conversationId \|\| conversation\.messagesLoaded !== false\) return conversation;[\s\S]{0,1100}hydratedFromDiskRef\.current\.set\(conversationId, loadedMessages\);/.test(engine), 'ensureLoaded records EXACTLY what it read — inside the updater, only for the call whose hydration is applied (two overlapping reads parse two copies)');
    ok(!/ensureLoadedRef\.current\(activeConversationId\)/.test(app), 'App.tsx has NO second hydrate effect of its own (it read every opened Chat conversation twice, and would put a full read ahead of the tail)');
    ok(/useLayoutEffect\(\(\) => \{[\s\S]{0,1500}const pending = hydratedFromDiskRef\.current;[\s\S]{0,1700}rebaseHydratedEntry\(STORAGE_DOMAIN, conversation\);/.test(engine), 'a LAYOUT effect re-bases the saver on the hydrated chat (it must run before the saver\'s passive effect of the same commit)');
    ok(/conversation\.messages\.every\(\(message, index\) => message === read\[index\]\)/.test(engine) && /conversation\.messages\.length === read\.length/.test(engine), '…but ONLY when the conversation still holds precisely the messages that were read (a message that raced in, or an edit, must still be saved)');
    ok(!/reseedBaselineEntries\(STORAGE_DOMAIN/.test(engine), 'it does NOT baseline on the hydrated object itself (that marks unsaved META — an unread dot cleared, a rename, lastClickedAt — as saved: it never reached disk while another chat streamed)');
    ok(/import \{ getPreloadedTail, loadFullItem, loadTailItem, rebaseHydratedEntry \} from '\.\.\/lib\/db';/.test(engine), 'the engine imports the re-base helper');
    ok(/export function rebaseHydratedEntry\(/.test(db) && /baseline\.set\(item\.id, \{ \.\.\.persisted, messages: item\.messages, messagesLoaded: true \}\);/.test(db), 'and db.ts re-bases on "the meta as last persisted + the messages just read"');
    ok(/loadsInFlightRef\.current\.delete\(id\);\s*\/\/ committed/.test(engine), 'the settled shared read is dropped once the hydration has committed (conversationsRef lags a commit: dropping it sooner lets a caller in the gap start a second read)');
}

console.log('R1. a FAILED read never reads as an empty chat (it used to delete every stored row)');
{
    const ensure = bodyOf(engine, /const ensureLoaded = useCallback\(/);
    ok(ensure.length > 500, 'found ensureLoaded');
    const guardAt = ensure.indexOf('if ((current.messageCount ?? 0) > 0) {');
    const flipAt = ensure.indexOf('{ ...conversation, messagesLoaded: true }');
    ok(guardAt !== -1 && flipAt !== -1 && guardAt < flipAt, 'a non-empty stub whose read failed returns BEFORE the flip to "loaded, empty" can run');
    ok(/loadFailedRef\.current\.add\(conversationId\);[\s\S]{0,400}return current\.messages;/.test(ensure), '…it is marked failed and left a stub (the saver patches stubs by meta only: nothing on disk is touched)');
    ok(/const inFlight = loadsInFlightRef\.current\.get\(conversationId\);\s*if \(inFlight\) return inFlight;/.test(ensure) && /loadsInFlightRef\.current\.set\(conversationId, load\);/.test(ensure), 'overlapping callers JOIN one read (and one returned array) instead of parsing two copies');
    ok(/loadsInFlightRef\.current\.delete\(conversationId\); \/\/ a failed read is retryable/.test(ensure) && /load\.catch\(\(\) => loadsInFlightRef\.current\.delete\(conversationId\)\);/.test(ensure), 'a failed or rejected read is never replayed to a later caller');
    const open = bodyOf(engine, /const openConversation = useCallback/);
    ok(/for \(let attempt = 0; attempt < OPEN_READ_ATTEMPTS; attempt \+= 1\) \{[\s\S]{0,300}loadFailedRef\.current\.has\(conversationId\)/.test(open), 'the open flow RETRIES a failed read (a transient IPC / db-lock hiccup is the likely cause)');
}

console.log('R1b. a read that OUTLIVES its chat leaves nothing stale behind (an independent second review)');
{
    // Found by the second review: a chat deleted (here, or in another window) while its read was in flight has
    // nothing for the hydration to commit, so nothing dropped the settled promise from the in-flight map. If the
    // chat later came back as a stub, EVERY ensureLoaded was handed that stale promise — no new read, nothing
    // applied, "Loading this conversation…" until a reload. (scripts/e2e-long-conversation.mjs --only=outlived)
    ok(
        /useLayoutEffect\(\(\) => \{[\s\S]{0,1400}if \(loadsInFlightRef\.current\.size > 0\) \{\s*for \(const id of \[\.\.\.loadsInFlightRef\.current\.keys\(\)\]\) \{\s*const entry = conversations\.find\(\(conversation\) => conversation\.id === id\);\s*if \(!entry \|\| entry\.messagesLoaded !== false\) loadsInFlightRef\.current\.delete\(id\);\s*\}\s*\}\s*const pending = hydratedFromDiskRef\.current;/.test(engine),
        'every commit drops an in-flight read whose chat is gone (or no longer a stub) — before it can be replayed to a chat that returns as a stub',
    );
    // A flag left by an earlier failed read must not outlive the chat being flipped to "loaded, empty":
    // `send` refuses a chat that has the flag, so a healthy empty chat would never accept a message again.
    ok(
        /loadFailedRef\.current\.delete\(conversationId\);\s*setConversations\(\(prev\) =>\s*prev\.map\(\(conversation\) =>\s*conversation\.id === conversationId && conversation\.messagesLoaded === false\s*\? \{ \.\.\.conversation, messagesLoaded: true \}/.test(engine),
        'flipping a missing / empty stub to "loaded" clears its failed-read flag first (a stale flag made send refuse a healthy empty chat for good)',
    );
}

console.log('R2. a send in the loading window cannot start two turns, and nothing acts on an unloaded chat');
{
    const send = bodyOf(engine, /const send = useCallback\(/).slice(0, 12000);
    const claimAt = send.indexOf('drainInFlightRef.current.add(conversation.id);');
    const awaitAt = send.indexOf('history = await ensureLoaded(conversation.id);');
    ok(claimAt !== -1 && awaitAt !== -1 && claimAt < awaitAt, 'send CLAIMS the start before it waits for the history (every other starter then queues behind it)');
    ok(/catch \(error\) \{\s*drainInFlightRef\.current\.delete\(conversation\.id\);\s*throw error;/.test(send), '…and releases the claim if the wait throws');
    ok(/if \(loadFailedRef\.current\.has\(conversation\.id\)\) \{\s*drainInFlightRef\.current\.delete\(conversation\.id\);[\s\S]{0,300}return;/.test(send), '…and refuses to start a turn on a history that failed to load (releasing the claim)');
    ok(/wakeInFlightRef\.current\.delete\(conversationId\);\s*drainInFlightRef\.current\.delete\(conversationId\);\s*return; \/\/ Exit — the turn resumes when the user resolves\./.test(engine), 'runTurn\'s DEFERRED worktree-conflict exit releases the claims (answering "wait" never resumes the turn — a held claim would queue every later message forever)');
    ok((engine.match(/conversation: activeConversation\?\.messagesLoaded === false \? null : activeConversation,/g) ?? []).length === 2, 'approvePlan and approvePlanAuto refuse an unloaded chat (a Plan card on the preview would otherwise run on an EMPTY history)');
    ok(/if \(!conversation \|\| conversation\.messagesLoaded === false \|\| runsRef\.current\.has\(conversation\.id\)\) return;/.test(engine), 'retryInMode refuses an unloaded chat');
    ok(/const history = convo\.messagesLoaded === false \? null : \(convo\.messages \?\? \[\]\);/.test(engine) && /history \?\? \(await ensureLoadedRef\.current\(conversationId\)\)/.test(engine), 'the Launch wake hydrates a still-unloaded chat instead of waking the orchestrator on an empty history');
}

console.log('R3. the panes refuse to send while the history is pending, and the preview is inert');
const CAN_SEND: Record<string, RegExp> = {
    CodeChatPane: /const canSend =\s*\(input\.trim\(\)\.length > 0 \|\| attachments\.length > 0\) && \(!engine\.isStreaming \|\| isOrchestratorParked\) && !historyPending;/,
    KanbanChatPane: /const canSend = \(input\.trim\(\)\.length > 0 \|\| attachments\.length > 0\) && !engine\.isStreaming && !historyPending;/,
    ChatPanel: /const canSend = \(input\.trim\(\)\.length > 0 \|\| attachments\.length > 0\) && !isStreaming && !historyPending;/,
};
for (const [name, source] of [['CodeChatPane', codePane], ['KanbanChatPane', kanbanPane], ['ChatPanel', chatPane]] as const) {
    ok(CAN_SEND[name].test(source), `${name}: canSend includes !historyPending (Send is disabled while the history loads)`);
    ok(/Loading this conversation…/.test(source), `${name}: the composer says why`);
    ok(/inert=\{historyPending \|\| undefined\}/.test(source), `${name}: the preview is INERT (pointer-events:none does not stop Tab + Enter on a plan/retry card)`);
}
ok(/if \(historyPending\) return;\s*\n\s*\/\/ Allow submitting/.test(codePane), 'CodeChatPane.handleSend returns while the history is pending (Enter calls it unconditionally)');
ok(/onSubmit=\{historyPending \? ignoreSubmit : onSend\}/.test(chatPane) && /const ignoreSubmit = \(\): void => \{\};/.test(chatPane), 'ChatPanel ignores Enter while the history is pending');
ok(/if \(!canSend\) return;/.test(kanbanPane), 'KanbanChatPane.handleSend is gated by canSend');

console.log('C. every transcript windows, opens at the bottom, and treats the preview as read-only');
for (const [name, source, tail] of [
    ['CodeChatPane', codePane, /engine\.activeTailPreview/g],
    ['KanbanChatPane', kanbanPane, /engine\.activeTailPreview/g],
] as const) {
    ok(/useTranscriptWindow\(\{/.test(source) && /\.visible\.map\(/.test(source), `${name} mounts only the windowed units`);
    ok(/useStickToBottom<HTMLDivElement>\(\s*\[messages, engine\.isStreaming\],\s*activeConversation\?\.id,?\s*\)/.test(source), `${name} re-arms stick-to-bottom per conversation (a chat always opens at its END)`);
    ok(/<TranscriptEarlier/.test(source), `${name} renders the "earlier messages" row`);
    ok((source.match(tail) ?? []).length === 1, `${name} reads the preview in exactly one place`);
    ok(/&& !historyPending/.test(source), `${name} keeps Copy chat / the empty welcome off while history is pending`);
    ok(/transcript-preview/.test(source), `${name} marks the preview inert`);
}
{
    ok(/useTranscriptWindow\(\{/.test(chatPane) && /turnWindow\.visible\.map\(/.test(chatPane), 'ChatPanel mounts only the windowed turns');
    ok(/useStickToBottom<HTMLDivElement>\(\[messages, isStreaming\], conversationId\)/.test(chatPane), 'ChatPanel re-arms stick-to-bottom per conversation');
    ok(/<TranscriptEarlier/.test(chatPane) && /transcript-preview/.test(chatPane), 'ChatPanel renders the earlier row and marks the preview inert');
    ok(/messages\.length > 0 && !historyPending/.test(chatPane) && /const isEmpty = messages\.length === 0 && !historyPending;/.test(chatPane), 'ChatPanel: no Copy chat and no empty welcome while history is pending');
    ok((app.match(/chatEngine\.activeTailPreview/g) ?? []).length === 1, 'App.tsx reads the Chat preview in exactly one place');
    ok(/messages=\{chatHistoryPending \? \(chatTailPreview\?\.messages \?\? EMPTY_CHAT_MESSAGES\)/.test(app), 'and hands ChatPanel the tail ONLY while the chat is a stub (a stable empty array otherwise — a fresh [] each render re-runs stick-to-bottom)');
    ok(/codeEngine\.activeConversation\?\.messagesLoaded === false/.test(app), 'App.tsx: a lazy stub is NOT an empty Code chat (the Ollama setup screen would flash over a chat that is opening)');
}
{
    ok(/resetKey\?: string \| null[,)]/.test(stickHook) && /lastResetKey\.current !== resetKey/.test(stickHook), 'useStickToBottom re-arms when the conversation changes');
    ok(/\}, \[\.\.\.deps, resetKey\]\);/.test(stickHook), '…and its layout effect depends on it');
    ok(/\.transcript-preview button,/.test(appCss) && /pointer-events: none;/.test(appCss.slice(appCss.indexOf('.transcript-preview button,'), appCss.indexOf('.transcript-preview button,') + 400)), 'the inert-preview CSS exists (a card the engine cannot act on yet must not look clickable)');
}

console.log('C1. every pane stamps its units so scroll anchoring can find them');
for (const [name, source, expected] of [['CodeChatPane', codePane, 1], ['ChatPanel', chatPane, 1], ['KanbanChatPane', kanbanPane, 3]] as const) {
    const stamped = (source.match(/\{\.\.\.\{ \[UNIT_KEY_ATTR\]: /g) ?? []).length;
    ok(stamped === expected, `${name} stamps ${expected} unit root(s) with UNIT_KEY_ATTR (${stamped}) — without it the step falls back to "distance from the bottom", which a reply streaming in below skews`);
    ok(/import \{ UNIT_KEY_ATTR, useTranscriptWindow \}/.test(source), `${name} imports the shared attribute name (a typo'd literal would silently disable the exact anchor)`);
}
ok(/export const UNIT_KEY_ATTR = 'data-unit-key';/.test(windowHook) && /readFirstUnit\(scroller\)/.test(windowHook) && /findUnitTop\(scroller, before\.first\.key\)/.test(windowHook), 'the hook measures the first mounted unit before a step and finds it again after');

console.log('C2. the window is rendering-only');
{
    const specifiers = [...windowHook.matchAll(/^import[\s\S]*?from\s+'([^']+)';/gm)].map((match) => match[1]);
    ok(specifiers.length === 2 && specifiers.every((spec) => spec === 'react' || spec === './transcriptWindow'), `useTranscriptWindow imports only react + the pure arithmetic — it cannot reach the engine, the db or a request builder (${specifiers.join(', ')})`);
    ok(!/messages/.test(windowHook.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'and never mentions `messages` in code (it sees units, not the conversation)');
}

console.log('E. historic thinking blocks mount closed');
{
    for (const [name, source] of [['ChatPanel', chatPane], ['KanbanChatPane', kanbanPane], ['messageParts', messageParts]] as const) {
        ok(!/const \[open, setOpen\] = useState\(true\);/.test(source), `${name}: a thinking block no longer starts OPEN`);
        ok(/const \[open, setOpen\] = useState\(live\);/.test(source), `${name}: it starts open only while the trace is LIVE`);
    }
}

console.log('F. the Rust half is wired');
{
    ok(/db::db_get_tail,/.test(mainRs), 'db_get_tail is registered in generate_handler!');
    ok(/pub async fn db_get_tail\(/.test(dbRs) && /max_messages\.clamp\(1, 200\)/.test(dbRs) && /max_bytes\.clamp\(0, 8 \* 1024 \* 1024\)/.test(dbRs), 'the command clamps its budgets (a bad caller cannot turn it back into a full read)');
    ok(/export const dbGetTail = async/.test(read('lib', 'desktop.ts')) && /invoke<string \| null>\('db_get_tail', \{ domain, id, maxMessages, maxBytes \}\)/.test(read('lib', 'desktop.ts')), 'desktop.ts wraps it (camelCase args → Rust snake_case)');
}

if (failures > 0) {
    console.error(`\n${failures} tailFirstGuards assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll tailFirstGuards tests passed.');
