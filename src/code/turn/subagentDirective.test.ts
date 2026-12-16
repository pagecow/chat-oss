// Unit tests for the sub-agent spawn directive (src/code/turn/subagentDirective.ts).
//
// Run: npx tsx src/code/turn/subagentDirective.test.ts
//
// The directive replaced a heavy "🔴 MANDATORY — READ THIS FIRST" block that
// assumed the worst of the agent (every task unfinished, an edit required no
// matter what). These tests pin down BOTH halves of the replacement:
//
//   1. The heavy-handed framing is GONE — no MANDATORY, no "You were spawned",
//      no "assume the task is NOT done". A regression to that framing is a real
//      bug: it forbids the honest "already satisfied" finish that the minimal
//      guidance explicitly sanctions, and that forbidden-finish is exactly what
//      sent sub-agents round the respawn loop (told they MUST edit, they edited).
//   2. The essential invariants are PRESERVED, as natural guidance:
//      - deliver the task by editing the files yourself (a background sub-agent's
//        only channel for delivering work);
//      - one continuous pass — never restart yourself or re-run the whole task;
//      - honest completion is allowed (verify + say so when the fix already exists);
//      - stop and report when done — no re-reading loops.
//
// Keep this dependency-free like stuckLoop.test.ts so it runs in a bare tsx
// process.

import {
    SUBAGENT_DIRECTIVE,
    directivePreservesInvariants,
    isHeavyHandedDirective,
    DIRECTIVE_INVARIANTS,
} from './subagentDirective';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

console.log('SUBAGENT_DIRECTIVE — the heavy-handed framing is gone');
{
    assert(
        !isHeavyHandedDirective(SUBAGENT_DIRECTIVE),
        'no MANDATORY / READ-THIS-FIRST / spawned / assume-not-done language',
    );
    // Pin the specific phrases the old block used, so a rewrite that smuggles
    // one back in fails loudly.
    for (const banned of ['MANDATORY', '🔴', 'READ THIS FIRST', 'You were spawned', 'assume the task', 'NOT done']) {
        assert(!SUBAGENT_DIRECTIVE.includes(banned), `banned phrase absent: ${JSON.stringify(banned)}`);
    }
}

console.log('SUBAGENT_DIRECTIVE — the essential invariants are preserved');
{
    assert(directivePreservesInvariants(SUBAGENT_DIRECTIVE), 'all four invariant groups present');
    for (const [group, phrases] of Object.entries(DIRECTIVE_INVARIANTS)) {
        assert(
            phrases.some((phrase) => SUBAGENT_DIRECTIVE.includes(phrase)),
            `invariant "${group}" present in the shipped directive`,
        );
    }
}

console.log('SUBAGENT_DIRECTIVE — still a working preamble (structure)');
{
    assert(SUBAGENT_DIRECTIVE.startsWith('Working notes for your task:'), 'opens as plain working notes');
    assert(SUBAGENT_DIRECTIVE.includes('Your task:'), 'hands off to the real task');
    assert(SUBAGENT_DIRECTIVE.length < 2000, 'kept minimal (under 2,000 chars), not a heavy block');
}

console.log('isHeavyHandedDirective — catches a regression to the old framing');
{
    assert(isHeavyHandedDirective('🔴 MANDATORY — READ THIS FIRST'), 'flags the old title');
    assert(
        isHeavyHandedDirective('You were spawned to make specific code changes. Assume the task is NOT done.'),
        'flags the old spawned/not-done opening',
    );
    assert(!isHeavyHandedDirective('Working notes: read files to make the change.'), 'plain guidance passes');
}

console.log('directivePreservesInvariants — detects a dropped guarantee');
{
    // Every one of the four groups maps to a historical sub-agent failure mode;
    // dropping any of them must fail the test.
    const allFour = [
        SUBAGENT_DIRECTIVE.includes('edit_file / write_file'),
        SUBAGENT_DIRECTIVE.includes('Do not restart yourself'),
        SUBAGENT_DIRECTIVE.includes('if a fix genuinely is already present'),
        SUBAGENT_DIRECTIVE.includes('stop and report'),
    ];
    assert(allFour.every(Boolean), 'shipped directive carries all four guarantees');
    assert(
        !directivePreservesInvariants('Do the work and stop.'),
        'a directive missing the edit-delivery guarantee is flagged',
    );
    assert(
        !directivePreservesInvariants('Make the edits yourself with edit_file.'),
        'a directive missing the no-restart guarantee is flagged',
    );
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll sub-agent directive tests passed.');
