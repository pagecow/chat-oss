// Run: npx tsx src/code/ideEditorOwnership.test.ts
//
// 🎯 THE EDITOR COLUMN BELONGS TO ONE CHAT.
//
// The Code app runs EVERY code chat from ONE engine over ONE session: the chat
// on screen, every background chat, and every sub-agent of both. `reflectEdits`
// therefore fires `noteAgentEdits` for all of them, and before v1.32.14 the
// un-gated call opened a BACKGROUND chat's files as tabs in the strip the user
// was actually reading — with Follow on it even pulled the editor away while
// they were typing in another chat.
//
// The rule lives in two places and this file pins both:
//   • ideModel.agentEditOwnsEditor — the pure decision (covered by ideModel.test.ts;
//     the cases below are the ones the wiring must consume);
//   • the wiring: useChat answers "is the column showing this chat?" from LIVE
//     refs and passes it down, and useCodeSession drops a `shown: false` edit
//     BEFORE it can touch a tab, a Follow, an unviewed dot or the toast.
//
// The hook bodies cannot run outside React, so — like the rest of this section's
// wiring tests — the assertions read the source. `check('regression control…')`
// at the end proves this file fails on the un-gated shape it replaced.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentEditOwnsEditor } from './ideModel';

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const ROOT = process.cwd();
const engine = readFileSync(join(ROOT, 'src/code/useChat.ts'), 'utf8');
const session = readFileSync(join(ROOT, 'src/code/useCodeSession.ts'), 'utf8');

const slice = (src: string, from: string, to: string): string => {
    const at = src.indexOf(from);
    assert.notEqual(at, -1, `missing source marker: ${from}`);
    const end = src.indexOf(to, at + from.length);
    assert.notEqual(end, -1, `missing source marker after ${from}: ${to}`);
    return src.slice(at, end);
};

// ── the decision the wiring must use ─────────────────────────────────────────
check('the shown chat owns the column; a background chat does not', () => {
    assert.equal(agentEditOwnsEditor({ chatId: 'a' }, 'a'), true);
    assert.equal(agentEditOwnsEditor({ chatId: 'b' }, 'a'), false);
    // The confusing form of the leak: another chat's sub-agent is a THIRD chat id.
    assert.equal(agentEditOwnsEditor({ chatId: 'sub-b', orchestratorId: 'b' }, 'a'), false);
    // …while the shown chat's own sub-agents are its hands on the files.
    assert.equal(agentEditOwnsEditor({ chatId: 'sub-a', orchestratorId: 'a' }, 'a'), true);
});

// ── useChat: who answers "whose editor is this?" ─────────────────────────────
const reflect = slice(engine, 'const openFileAbs = () =>', 'const modelContext = await resolveModelContextLength');

check('reflectEdits asks the pure rule, with the editing chat and its orchestrator', () => {
    assert.match(
        reflect,
        /agentEditOwnsEditor\(\s*\{\s*chatId: conversationId,[\s\S]*?orchestratorId:[\s\S]*?conversationsRef\.current\.find\(/,
        'the ownership decision must read the editing chat’s orchestratorId from conversationsRef',
    );
});

check('the verdict is re-read per edit batch, not frozen per stream round', () => {
    // A user can switch chats mid-turn; a value captured once for the whole
    // streamAssistantReply call would keep granting the old chat the column.
    assert.match(reflect, /const editorOwner = \(\): boolean =>/, 'ownership must be a live function, not a captured boolean');
    const batch = reflect.indexOf('const reflectEdits = (executor:');
    assert.ok(batch !== -1);
    assert.ok(
        reflect.indexOf('const shown = editorOwner();', batch) > batch,
        'every batch must take a fresh verdict inside reflectEdits',
    );
});

check('the shown chat is read through the LIVE ref, never the turn closure', () => {
    assert.match(reflect, /activeIdRef\.current/, 'the shown chat must come from activeIdRef (live)');
    assert.doesNotMatch(
        reflect,
        /activeConversationId\b/,
        'a captured activeConversationId would freeze at the first render (AGENTS.md defect class #1)',
    );
});

check('both agent-edit channels carry the ownership verdict', () => {
    assert.match(reflect, /noteAgentEdits\(fresh, \{ shown \}\)/, 'tabs/follow must be gated');
    assert.match(reflect, /noteAgentChanges\([\s\S]*?\{ request, shown \},/, 'per-edit highlights must be gated too');
    assert.match(reflect, /const shown = editorOwner\(\);/, 'one verdict per batch, taken from the live rule');
});

check('the verdict is taken before either channel is called', () => {
    const decided = reflect.indexOf('const shown = editorOwner();');
    const tabs = reflect.indexOf('noteAgentEdits(');
    const marks = reflect.indexOf('noteAgentChanges(');
    assert.ok(decided !== -1);
    assert.ok(decided < tabs && decided < marks, 'the verdict must exist before it is passed');
});

// ── useCodeSession: where a foreign edit dies ────────────────────────────────
const noteEdits = slice(session, 'const noteAgentEdits = useCallback(', 'const setFollow = useCallback');
const noteChanges = slice(session, 'const noteAgentChanges = useCallback(', 'const noteAgentEdits = useCallback(');

check('a `shown: false` edit returns before ANY editor state changes', () => {
    const gate = noteEdits.indexOf('context?.shown === false');
    assert.notEqual(gate, -1, 'noteAgentEdits must honour context.shown');
    const firstTouch = Math.min(
        ...[
            'setUnviewedByRoot(',
            'setOpenTabs(',
            'upsertTab(',
            'setActiveTabPath(',
            'setAgentEditSeq(',
        ].map((needle) => {
            const at = noteEdits.indexOf(needle);
            assert.notEqual(at, -1, `noteAgentEdits lost ${needle}`);
            return at;
        }),
    );
    assert.ok(gate < firstTouch, 'the gate must precede the unviewed dot, the tab and the toast');
});

check('the IDE-only tab rule survives the ownership gate (both gates, in order)', () => {
    const shownGate = noteEdits.indexOf('context?.shown === false');
    const ideGate = noteEdits.indexOf('agentEditsOpenTabs(layoutModeRef.current)');
    assert.ok(shownGate !== -1 && ideGate !== -1, 'both gates must be present');
    assert.ok(shownGate < ideGate, 'ownership is answered first — a background edit never even reaches the IDE test');
});

check('per-edit highlights are dropped for a foreign chat too', () => {
    const gate = noteChanges.indexOf('context?.shown === false');
    assert.notEqual(gate, -1, 'noteAgentChanges must honour context.shown');
    const seq = noteChanges.indexOf('agentChangeSeqRef.current += 1');
    assert.ok(seq !== -1 && gate < seq, 'no decoration may be minted for a chat the column is not showing');
});

// ── the contract stays optional (every other caller is unchanged) ────────────
check('context is optional, so Agent view / Create / Remix callers keep their behaviour', () => {
    assert.match(session, /noteAgentEdits: \(\s*edits: \{ path: string; content: string \| null \}\[\],\s*context\?: AgentEditContext,/, 'noteAgentEdits context must stay optional');
    assert.match(session, /noteAgentChanges: \(\s*edits: [\s\S]*?context\?: AgentEditContext,/, 'noteAgentChanges context must stay optional');
});

// ── regression control: the un-gated shape THIS file exists to catch ─────────
check('regression control: an un-gated noteAgentEdits call is detected', () => {
    const ungated = 'void codeRef.current.noteAgentEdits(fresh);';
    assert.doesNotMatch(reflect, /noteAgentEdits\(fresh\);/, `the pre-v1.32.14 call shape (${ungated}) must be gone`);
    // And the detector itself is not vacuous: the same regex DOES match that shape.
    assert.match(ungated, /noteAgentEdits\(fresh\);/);
});

console.log(`\nideEditorOwnership.test.ts: ${passed} checks passed`);
