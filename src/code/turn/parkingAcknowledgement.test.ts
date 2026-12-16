// Unit tests for `parkingAcknowledgement` — the visible acknowledgement an
// orchestrator emits into its transcript when it parks waiting on sub-agents.
//
// Run: npx tsx src/code/turn/parkingAcknowledgement.test.ts
//
// 🎼 THE BUG THIS LOCKS IN A FIX FOR. When the orchestrator spawns sub-agents
// its turn ENDS (parkOnSubagents breaks out of the streaming loop) and an
// auto-resume effect re-fires it once every sub-agent has settled. During that
// wait the only transcript content is the spawn `⚙ gear` line; the
// "Waiting for N sub-agents…" text is a UI INDICATOR (the WorkingIndicator
// label), never a message in the transcript. So the user saw the orchestrator
// "thinking" with no acknowledgement it had delegated and was waiting — the
// "hangs silently until the user re-prompts" report. parkOnSubagents now appends
// `parkingAcknowledgement(N)` to the assistant message's visible accumulator so
// the wait is always explicit.
//
// The React turn loop that EMITS the note cannot be exercised outside a live
// hook + Tauri bridge, but the note it must produce (the pure function of the
// pending count) can — that is what these tests pin down. The wiring
// (parkOnSubagents → appendBlock(acc, parkingAcknowledgement(N)) → flush) is
// verified by inspection in useChat.ts.

import { parkingAcknowledgement, waitingLabel } from './pendingSubagents';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );
const includes = (haystack: string, needle: string, label: string) =>
    assert(haystack.includes(needle), `${label} (note was: ${JSON.stringify(haystack)})`);

console.log('parkingAcknowledgement — produces a non-empty, user-visible note');
{
    const note = parkingAcknowledgement(2);
    assert(note.length > 0, 'the note is never empty');
    assert(note.startsWith('_') && note.endsWith('_'), 'wrapped in italic markdown like the other system notes');
}

console.log('parkingAcknowledgement — states the count + pluralises correctly');
{
    includes(parkingAcknowledgement(1), '1 sub-agent', 'singular: "1 sub-agent"');
    includes(parkingAcknowledgement(2), '2 sub-agents', 'plural: "2 sub-agents"');
    includes(parkingAcknowledgement(5), '5 sub-agents', 'plural: "5 sub-agents"');
}

console.log('parkingAcknowledgement — tells the user it will resume automatically');
{
    const note = parkingAcknowledgement(3);
    // The whole point: the wait is NOT silent and the user is told the
    // orchestrator reviews the results itself when the sub-agents finish.
    includes(note, 'review their results', 'promises to review the sub-agents’ results');
    includes(note, 'automatically', 'the resume is automatic, not user-prompted');
}

console.log('parkingAcknowledgement — invites interim questions (the fix for "hangs until re-prompt")');
{
    const note = parkingAcknowledgement(1);
    // The user must be told the orchestrator is STILL AVAILABLE mid-wait — the
    // intermission-turn mechanism answers interim questions, but only if the
    // user knows to ask. The note is what stops the "silent until re-prompt".
    includes(note, 'still here', 'the orchestrator is present, not gone');
    includes(note, 'ask me anything', 'the user is invited to ask interim questions');
}

console.log('parkingAcknowledgement — distinct from the UI indicator label');
{
    // waitingLabel is the WorkingIndicator's text ("Waiting for N sub-agents…").
    // The transcript note must be a SEPARATE, richer message — re-using the
    // indicator string would still leave the transcript silent on the substance
    // (automatic resume + availability for questions).
    const one = parkingAcknowledgement(1);
    assert(one !== waitingLabel(1), 'the note is not just the indicator label');
    assert(one.length > waitingLabel(1).length, 'the note carries more than the indicator does');
}

console.log('parkingAcknowledgement — deterministic (same count ⇒ identical note)');
{
    // A pure function of the count: two calls with the same argument must
    // produce the exact same string, so the transcript is stable across re-parks
    // (an intermission turn that re-parks re-emits the same acknowledgement).
    eq(parkingAcknowledgement(2), parkingAcknowledgement(2), 'same count ⇒ identical note');
    eq(parkingAcknowledgement(1), parkingAcknowledgement(1), 'stable for the singular case too');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll parkingAcknowledgement tests passed.');