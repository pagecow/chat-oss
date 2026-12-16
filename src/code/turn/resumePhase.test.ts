// 🎼 Tests for the Orchestrate auto-resume PROGRESS PHASES (turn/resumePhase.ts).
//
// THE UX BUG THESE PIN (user report, Kanban card 10):
//
//   "When all the orchestrator sub agents are finished in Orchestrate mode, it
//    takes what seems like 5 minutes for the report to go to the orchestrator,
//    so the user may think it is broken."
//
// The auto-resume effect clears the "Waiting for N sub-agents…" indicator the
// INSTANT it decides to resume, then runs minutes of invisible work in the same
// IIFE (stuck-index recovery → checkSubagent probes → serialized worktree
// merges → the post-merge verify gate, which can additionally block on the
// shared verify slot) before the orchestrator's LLM round even starts. The
// transcript showed only the generic "Working…" for all of it.
//
// WHAT THESE TESTS PIN:
//   (1) Every phase has a label that names the actual work, and the verify
//       phases NAME THE COMMAND (the long phase must say what it is waiting on).
//   (2) The progress counter reads as "N of M", is clamped, and is suppressed
//       for a single-agent batch where "(1/1)" would be noise.
//   (3) 🔴 THE ONE-INDICATOR RULE — resumePhase and waitingForSubagents are
//       sequential phases of the same wait, so exactly one label ever paints,
//       waitingForSubagents wins, and neither leaks into another conversation's
//       transcript. This is the invariant that keeps the re-park case (a resume
//       turn that spawns repair sub-agents) from showing the stale
//       "…reviewing their work…" over a live "Waiting for 2 sub-agents…".
//   (4) The verify gate is skipped only when nothing landed on the parent
//       branch, and an UNKNOWN merge count errs toward RUNNING the gate (a
//       false skip would hide a broken merge from the orchestrator).

import {
    RESUME_PHASE_ORDER,
    mergeLandedWork,
    pickWorkingLabel,
    planVerifyGate,
    resumePhaseIndex,
    resumePhaseLabel,
    resumeProgressSuffix,
    type ResumePhase,
    type ResumePhaseName,
} from './resumePhase';
import { createAsserts } from './testContext';
import { readFileSync } from 'node:fs';

const { assert, eq, includes, done } = createAsserts();

console.log('the phase sequence is the order the resume IIFE runs');
{
    eq(RESUME_PHASE_ORDER.length, 6, 'six phases');
    eq(RESUME_PHASE_ORDER[0], 'recovering', 'stuck-index recovery runs first');
    eq(RESUME_PHASE_ORDER[1], 'checking', 'then the checkSubagent probes');
    eq(RESUME_PHASE_ORDER[2], 'merging', 'then the serialized worktree merges');
    eq(RESUME_PHASE_ORDER[3], 'verify-queued', 'then the wait for a verify slot');
    eq(RESUME_PHASE_ORDER[4], 'verifying', 'then the verify command itself');
    eq(RESUME_PHASE_ORDER[5], 'synthesizing', 'and last the orchestrator LLM round');
    // Monotonic: the engine only ever moves FORWARD through these, so a
    // regression that (say) put verifying before merging fails here.
    assert(
        resumePhaseIndex('merging') < resumePhaseIndex('verifying'),
        'merges precede the post-merge verification',
    );
    assert(
        resumePhaseIndex('verify-queued') < resumePhaseIndex('verifying'),
        'the slot wait precedes the run',
    );
    assert(
        resumePhaseIndex('verifying') < resumePhaseIndex('synthesizing'),
        'verification precedes the orchestrator review',
    );
    eq(resumePhaseIndex('nope' as ResumePhaseName), -1, 'an unknown phase has no position');
}

console.log('every phase label names the real work (never a bare "Working…")');
{
    const at = (phase: ResumePhaseName, extra: Partial<ResumePhase> = {}): string =>
        resumePhaseLabel({ orchestratorId: 'orch', phase, ...extra });
    for (const phase of RESUME_PHASE_ORDER) {
        const label = at(phase);
        assert(label !== 'Working…', `${phase} does not fall back to the generic label`);
        assert(label.trim().length > 0, `${phase} has a label`);
    }
    includes(at('recovering'), 'Preparing the parent branch', 'recovering explains the git prep');
    includes(at('checking'), 'Checking sub-agent results', 'checking says what is being checked');
    includes(at('merging'), 'Merging sub-agent work', 'merging says what is being merged');
    // 🔴 The verify phases are the LONG ones — they must name the command, so the
    // user can see their own test suite is what is taking the time.
    includes(
        at('verifying', { detail: 'npm test' }),
        'npm test',
        'the verify label names the command',
    );
    includes(
        at('verifying', { detail: 'npm test' }),
        'Verifying the merge',
        'the verify label says what phase it is',
    );
    includes(
        at('verify-queued', { detail: 'npx tsc --noEmit' }),
        'npx tsc --noEmit',
        'the queued-verify label names the command too',
    );
    includes(
        at('verify-queued', { detail: 'npm test' }),
        'Merge verification queued',
        'the queued-verify label explains it has not started yet',
    );
    // A missing command must not render "(undefined)".
    assert(!at('verifying').includes('undefined'), 'a detail-less verify label is still clean');
    assert(!at('verify-queued').includes('undefined'), 'a detail-less queued label is still clean');
    // 🔴 synthesizing must state that the sub-agents are DONE — that sentence is
    // the whole point of the card: the remaining wait reads as review, not stall.
    includes(at('synthesizing'), 'Sub-agents finished', 'synthesizing says the sub-agents are done');
    includes(at('synthesizing'), 'reviewing their work', 'synthesizing says what is happening now');
    // Every label ends in an ellipsis: it is an in-progress status, not a result.
    for (const phase of RESUME_PHASE_ORDER) {
        assert(at(phase, { detail: 'npm test' }).endsWith('…'), `${phase} reads as in-progress`);
    }
    // 🔴 LAYOUT BUDGET. The WorkingIndicator paints
    // `label … elapsed | N tools | N tok` on ONE row, in a pane that is often only
    // ~500px wide. A label past ~45 chars wraps and shoves the live metrics onto a
    // second line — so the copy is capped here rather than discovered later. The
    // longest realistic detail is the tsc fallback command.
    for (const phase of RESUME_PHASE_ORDER) {
        const longest = at(phase, { detail: 'npx tsc --noEmit', done: 8, total: 12 });
        assert(
            longest.length <= 45,
            `${phase} fits the indicator row (${longest.length} chars: ${JSON.stringify(longest)})`,
        );
    }
}

console.log('the progress counter reads as "N of M", clamped, and suppressed at N=1');
{
    eq(resumeProgressSuffix(2, 3), ' (2/3)', 'a mid-batch counter');
    eq(resumeProgressSuffix(3, 3), ' (3/3)', 'a finished counter');
    eq(resumeProgressSuffix(0, 3), ' (0/3)', 'a not-started counter');
    // "(1/1)" is noise, not progress.
    eq(resumeProgressSuffix(1, 1), '', 'a single-sub-agent batch shows no counter');
    eq(resumeProgressSuffix(0, 1), '', 'nor before it starts');
    // A mis-set counter must never render nonsense.
    eq(resumeProgressSuffix(9, 3), ' (3/3)', 'done is clamped to total');
    eq(resumeProgressSuffix(-2, 3), ' (0/3)', 'done is clamped at zero');
    eq(resumeProgressSuffix(undefined, 3), '', 'no counter without a done value');
    eq(resumeProgressSuffix(2, undefined), '', 'no counter without a total');
    eq(resumeProgressSuffix(Number.NaN, 3), '', 'NaN never renders');
    eq(
        resumePhaseLabel({ orchestratorId: 'o', phase: 'merging', done: 2, total: 3 }),
        'Merging sub-agent work (2/3)…',
        'the merge label composes the counter',
    );
    eq(
        resumePhaseLabel({ orchestratorId: 'o', phase: 'checking', done: 1, total: 3 }),
        'Checking sub-agent results (1/3)…',
        'the check label composes the counter',
    );
}

console.log('🔴 the one-indicator rule: resumePhase and waitingForSubagents never both paint');
{
    const orch = 'orch-1';
    const waiting = { orchestratorId: orch, label: 'Waiting for 2 sub-agents…' };
    const phase: ResumePhase = { orchestratorId: orch, phase: 'merging', done: 1, total: 2 };

    // Neither → null, so the caller falls back to its own label.
    eq(
        pickWorkingLabel({ activeConversationId: orch, waitingForSubagents: null, resumePhase: null }),
        null,
        'no label when neither source applies',
    );
    // The wait phase.
    eq(
        pickWorkingLabel({ activeConversationId: orch, waitingForSubagents: waiting, resumePhase: null }),
        'Waiting for 2 sub-agents…',
        'while sub-agents run, the wait label paints',
    );
    // The resume phase — this is the previously-silent window.
    eq(
        pickWorkingLabel({ activeConversationId: orch, waitingForSubagents: null, resumePhase: phase }),
        'Merging sub-agent work (1/2)…',
        'once the wait clears, the resume phase paints',
    );
    // 🔴 BOTH set (the re-park case: a resume turn spawned repair sub-agents and
    // parked again while resumePhase still held 'synthesizing'). Exactly ONE
    // label, and it is the live wait — never the stale review label.
    const both = pickWorkingLabel({
        activeConversationId: orch,
        waitingForSubagents: waiting,
        resumePhase: { orchestratorId: orch, phase: 'synthesizing' },
    });
    eq(both, 'Waiting for 2 sub-agents…', 'a live wait beats a lingering resume phase');
    assert(
        typeof both === 'string' && !both.includes('reviewing their work'),
        'the stale review label is not concatenated in',
    );

    // Scoping: a phase belonging to ANOTHER orchestrator never leaks into this
    // conversation's transcript (same rule waitingForSubagents already follows).
    eq(
        pickWorkingLabel({
            activeConversationId: 'some-other-chat',
            waitingForSubagents: waiting,
            resumePhase: phase,
        }),
        null,
        'another orchestrator’s labels do not leak into this chat',
    );
    eq(
        pickWorkingLabel({
            activeConversationId: orch,
            waitingForSubagents: { orchestratorId: 'orch-2', label: 'Waiting for 1 sub-agent…' },
            resumePhase: phase,
        }),
        'Merging sub-agent work (1/2)…',
        'a second orchestrator’s wait does not shadow this one’s resume phase',
    );
    eq(
        pickWorkingLabel({ activeConversationId: null, waitingForSubagents: waiting, resumePhase: phase }),
        null,
        'no active conversation means no label',
    );
}

console.log('the full label story a user sees for a 3-sub-agent batch, in order');
{
    // 🔴 The whole point of the card, end to end. Each entry is one
    // setResumePhase(...) the engine makes, in the order the resume IIFE makes
    // them; the expected string is what the user actually reads in the
    // WorkingIndicator. If any of this copy drifts, this is the test that says so.
    const orch = 'orch-1';
    const story: [ResumePhase, string][] = [
        [{ orchestratorId: orch, phase: 'recovering' }, 'Preparing the parent branch for the merge…'],
        [{ orchestratorId: orch, phase: 'checking', done: 0, total: 3 }, 'Checking sub-agent results (0/3)…'],
        [{ orchestratorId: orch, phase: 'checking', done: 3, total: 3 }, 'Checking sub-agent results (3/3)…'],
        [{ orchestratorId: orch, phase: 'merging', done: 1, total: 3 }, 'Merging sub-agent work (1/3)…'],
        [{ orchestratorId: orch, phase: 'merging', done: 3, total: 3 }, 'Merging sub-agent work (3/3)…'],
        [
            { orchestratorId: orch, phase: 'verify-queued', detail: 'npm test' },
            'Merge verification queued (npm test)…',
        ],
        [{ orchestratorId: orch, phase: 'verifying', detail: 'npm test' }, 'Verifying the merge (npm test)…'],
        [{ orchestratorId: orch, phase: 'synthesizing' }, 'Sub-agents finished — reviewing their work…'],
    ];
    let previous = -1;
    for (const [phase, expected] of story) {
        eq(
            pickWorkingLabel({ activeConversationId: orch, waitingForSubagents: null, resumePhase: phase }),
            expected,
            `${phase.phase} paints "${expected}"`,
        );
        // The engine only moves FORWARD through the sequence — a story entry that
        // went backwards would mean the IIFE sets phases out of order.
        const index = resumePhaseIndex(phase.phase);
        assert(index >= previous, `${phase.phase} does not move backwards in the sequence`);
        previous = index;
    }
    // Every label in the story is distinct, so the indicator visibly CHANGES as
    // the work advances — a frozen label is what "looks broken" means.
    const seen = new Set(story.map(([, label]) => label));
    eq(seen.size, story.length, 'every step of the story reads differently');
}

console.log('the verify gate is skipped only when nothing landed on the parent branch');
{
    const skipped = planVerifyGate({ projectRoot: '/repo', anyWorkLanded: false });
    eq(skipped.run, false, 'nothing landed → the gate is skipped');
    includes(skipped.report, 'skipped', 'the skip is REPORTED to the orchestrator, never silent');
    includes(skipped.report, 'nothing new to verify', 'the report explains why');

    const ran = planVerifyGate({ projectRoot: '/repo', anyWorkLanded: true });
    eq(ran.run, true, 'work landed → the gate runs');
    eq(ran.report, '', 'a running gate has no pre-baked report');

    const noRoot = planVerifyGate({ projectRoot: null, anyWorkLanded: true });
    eq(noRoot.run, false, 'no project root → nothing to run in');
    includes(noRoot.report, 'no project root', 'and that is reported too');
}

console.log('mergeLandedWork errs toward "landed" whenever the count is unknown');
{
    eq(mergeLandedWork({ mergedFileCount: 3 }), true, 'a 3-file merge landed work');
    eq(mergeLandedWork({ mergedFileCount: 0 }), false, 'a verifiably empty merge landed nothing');
    // 🔴 The conservative cases: a conflict handoff HAS work (there was something
    // to conflict over), and an unreadable diff must never produce a false skip.
    eq(mergeLandedWork({ handoff: true, mergedFileCount: 0 }), true, 'a conflict handoff counts as landed');
    eq(mergeLandedWork({}), true, 'an unknown count counts as landed (never a false skip)');
    eq(mergeLandedWork({ mergedFileCount: undefined }), true, 'an explicit undefined counts as landed');
}

// ── WIRING GUARDS ────────────────────────────────────────────────────────────
// The pure helpers above can be perfect and the user still see "Working…" for
// five minutes, because the two ways this feature breaks are both in the WIRING:
// the render side reading `waitingForSubagents.label` directly again (so
// resumePhase never paints, and two sources could both paint), or the resume
// IIFE losing its cleanup guard (so a failed batch strands a phase label
// forever). Neither is reachable from a pure test and neither is visible to tsc,
// so they are pinned as source guards — the same trick as
// `launch::tests::main_rs_manages_launch_server_state`. Read through import.meta
// URLs so this works on Windows too (no '/'-joined paths).
console.log('wiring guards: the engine + render side actually use these helpers');
{
    const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

    const paneMessage = read('../pane/PaneMessage.tsx');
    // `assert`, not `includes` — these haystacks are whole source files and
    // dumping an excerpt on every pass makes the output unreadable.
    assert(
        paneMessage.includes('pickWorkingLabel('),
        'PaneMessage resolves the label through pickWorkingLabel',
    );
    assert(
        paneMessage.includes('resumePhase: engine.resumePhase'),
        'PaneMessage passes the engine resumePhase in',
    );
    // 🔴 The regression that would silently kill this feature: going back to
    // reading the wait label directly, which both hides resumePhase and reopens
    // the two-indicators-at-once hole.
    assert(
        !paneMessage.includes('engine.waitingForSubagents.label'),
        'PaneMessage does NOT read waitingForSubagents.label directly any more',
    );

    const engine = read('../useChat.ts');
    // The phase must be its own state — never stored in waitingForSubagents,
    // which a separate effect re-derives and would clobber on the next render.
    assert(
        engine.includes('setResumePhase({ orchestratorId: orchId'),
        'the resume IIFE paints the phase',
    );
    assert(engine.includes('clearResumePhase(orchId)'), 'and releases it again');
    assert(
        engine.includes('phaseHandedOff'),
        'the resumed turn takes ownership of the label explicitly',
    );
    // 🔴 THE CLEANUP GUARD. Without it an early return or a throw strands the
    // indicator on screen — this engine's known recurring defect.
    assert(
        engine.includes('.finally(() => {'),
        'the resume batch has a finally that releases the indicator',
    );
    assert(engine.includes('resumePhase,'), 'resumePhase is exposed on the engine object');
    // Every phase name the engine sets must be one the label switch knows about,
    // or it renders the generic "Working…" — the very thing this replaces.
    for (const match of engine.matchAll(/phase: '([a-z-]+)'/g)) {
        const name = match[1] as ResumePhaseName;
        assert(
            RESUME_PHASE_ORDER.includes(name),
            `the engine only sets known phases (found ${JSON.stringify(name)})`,
        );
    }
}

done('resumePhase');
