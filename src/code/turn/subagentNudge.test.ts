// 🎼 Regression test for the sub-agent TIME-BOX NUDGE (turn/subagentNudge.ts).
//
// THE INCIDENT (2026-09-10): a sub-agent spent a very long time in a
// grep/sed test-debugging loop — dozens of iterations chasing one failing
// assertion — while the user waited. The orchestrator eventually nudged it
// manually ("time-box this now") and it converged immediately. The engine
// now sends that nudge itself: a sub-agent running for over
// SUBAGENT_NUDGE_AFTER_MS gets ONE engine-sent time-box message, recorded in
// nudgedSubagentsRef so it never fires twice.
//
// WHAT THIS TEST PINS:
//   (1) The pure decision (shouldNudgeSubagent): only a RUNNING sub-agent
//       that is old enough AND not yet nudged gets the nudge.
//   (2) The wiring: useChat.ts imports the helper + nudge text, keeps the
//       nudged set in a ref, and sends the nudge through messageSubagent —
//       asserted against the SHIPPED source (the hook cannot be imported
//       here: React + Tauri bridge).
//
// Run: npx tsx src/code/turn/subagentNudge.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldNudgeSubagent, SUBAGENT_NUDGE_AFTER_MS, SUBAGENT_TIMEBOX_NUDGE } from './subagentNudge';
import { createAsserts } from './testContext';

const { assert, eq, includes, done } = createAsserts();

// ---------------------------------------------------------------------------
// (1) THE PURE DECISION.
// ---------------------------------------------------------------------------
console.log('shouldNudgeSubagent — only a running, old-enough, not-yet-nudged sub-agent');
{
    const now = 1_000_000;
    const old = now - SUBAGENT_NUDGE_AFTER_MS - 1;
    const young = now - SUBAGENT_NUDGE_AFTER_MS + 60_000;

    eq(
        shouldNudgeSubagent({ id: 'a', status: 'running', startedAt: old }, new Set(), now),
        true,
        'running + old + not nudged → nudge',
    );
    eq(
        shouldNudgeSubagent({ id: 'a', status: 'running', startedAt: young }, new Set(), now),
        false,
        'running but too young → no nudge',
    );
    eq(
        shouldNudgeSubagent({ id: 'a', status: 'running', startedAt: old }, new Set(['a']), now),
        false,
        'already nudged this session → no second nudge',
    );
    eq(
        shouldNudgeSubagent({ id: 'a', status: 'done', startedAt: old }, new Set(), now),
        false,
        'a settled sub-agent is never nudged',
    );
    eq(
        shouldNudgeSubagent({ id: 'a', status: 'failed', startedAt: old }, new Set(), now),
        false,
        'a failed sub-agent is never nudged',
    );
    eq(
        shouldNudgeSubagent({ id: 'a', status: 'running', startedAt: now - SUBAGENT_NUDGE_AFTER_MS }, new Set(), now),
        true,
        'exactly at the threshold counts as old enough',
    );
}

// ---------------------------------------------------------------------------
// (2) THE WIRING — asserted against the shipped useChat.ts source.
// ---------------------------------------------------------------------------
console.log('useChat wires the nudge: helper import, nudged ref, messageSubagent send');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

    includes(
        hook,
        "import { shouldNudgeSubagent, SUBAGENT_TIMEBOX_NUDGE } from './turn/subagentNudge';",
        'the engine imports the pure decision + nudge text',
    );
    includes(hook, 'const nudgedSubagentsRef = useRef<Set<string>>(new Set());', 'the nudged set lives in a ref (one nudge per sub-agent per session)');
    includes(hook, 'shouldNudgeSubagent(entry, nudgedSubagentsRef.current, now)', 'the effect consults the pure decision with the live registry entry');
    includes(hook, 'nudgedSubagentsRef.current.add(entry.id);', 'the nudge is recorded BEFORE sending (no double nudge)');
    includes(hook, 'void messageSubagent(orchId, entry.id, SUBAGENT_TIMEBOX_NUDGE);', 'the nudge goes through the same primitive message_subagent uses');
    includes(hook, 'has been running for over 20 minutes', 'the console warning says why the nudge fired');
    assert(SUBAGENT_TIMEBOX_NUDGE.includes('Time-box now'), 'the nudge text carries the time-box instruction');
    assert(SUBAGENT_TIMEBOX_NUDGE.includes('wrap up'), '…and the wrap-up instruction');
}

done('subagentNudge');
