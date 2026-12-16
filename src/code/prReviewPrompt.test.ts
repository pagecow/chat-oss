// Run: npx tsx src/code/prReviewPrompt.test.ts
//
// Scoped invariant test for the PR-review protocol prompt rules (the
// engine-side half of the 2026-09 "the AI embarrassed me on a teammate's PR"
// work; the story + the reviewer checklist are in docs/pr-review-runbook.md).
//
// This is a PROMPT-ONLY behavior: there is no runtime path to exercise — the
// "behavior" IS the text the Code-engine model reads (PR_REVIEW_HINT /
// PR_REVIEW_HINT_READONLY in src/code/projectContext.ts, pushed inside
// buildCodeSystemContent). So the testable invariants are:
//   (a) every load-bearing rule is present in the ASSEMBLED system prompt the
//       model actually receives — not just in the source const;
//   (b) the full protocol is there for EVERY tools-enabled non-read-only mode
//       (Agent, an auto sub-agent, Orchestrate, Launch) — a delegating mode
//       hands the review to an agent and must pass the rules on;
//   (c) Plan/Ask get the READ-ONLY variant: findings-first + CI-truth, none of
//       the posting mechanics, and request_agent_mode for the post switch;
//   (d) the protocol is ABSENT from Create/Remix (they build .aip apps, not
//       code reviews) and from a toolless model;
//   (e) the block sits after the git-worktree hint it builds on and appears
//       exactly once — a duplicate means the prompt teaches the rules twice.
//
// Loading: buildCodeSystemContent is imported for REAL (the same asset-stub
// loader + fake desktop bridge the sibling prompt tests use) — projectContext.ts
// transitively pulls CSS/asset specifiers and Tauri globals Node cannot load
// outside Vite. The assembled prompt under test is the real artifact.

import { register } from 'node:module';
import { strict as assert } from 'node:assert';

// ── Stub Vite-only asset specifiers (same hook as debugTriagePrompt.test.ts) ─
const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

// A fake desktop bridge, installed before the modules under test load —
// projectContext's transitive dependencies read `window`/__TAURI_INTERNALS__
// at module-load time.
const fakeInvoke = async (cmd: string): Promise<unknown> =>
    cmd === 'plugin:app|version' ? '0.0.0-test' : [];
(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

/** The load-bearing clauses of PR_REVIEW_HINT. Each one traces to a real
 *  failure in the 2026-09 review session or to a rule the owner asked for —
 *  a partial rewrite that drops one fails its own assertion, so the protocol
 *  cannot silently regress. */
const RULES: Array<[string, RegExp, string]> = [
    ['header', /PR review protocol — when the user asks/, 'the protocol gates on an explicit review request'],
    ['review at the head commit', /REVIEW AT THE PR'S HEAD COMMIT/, 'review targets the PR head, not main or a web page'],
    ['isolated checkout', /isolated checkout or worktree/, 'the user\'s working branch is never disturbed'],
    ['finding grounding', /ground every finding in file:line/, 'findings cite the real code at that commit'],
    ['CI before test claims', /CHECK THE CHECKS BEFORE YOU SPEAK ABOUT TESTS/, 'check runs are read before any testing claim'],
    ['green CI is truth', /never imply a branch is untested when CI is green/, 'no untested-branch claim over green CI'],
    ['setup is table stakes', /TABLE STAKES for reading any branch/, 'local setup is table stakes, not a discovery'],
    ['setup never surfaces', /NEVER becomes a finding, a comment, a review body, or a durable note/, 'environment stories never reach the author'],
    ['findings to the user first', /FINDINGS GO TO THE USER FIRST — ALWAYS/, 'the user sees findings before the PR does'],
    ['blocking defined', /Blocking \(must fix before merge/, 'blocking is defined, not vibes'],
    ['severity ranking', /ranked High \/ Medium \/ Low/, 'the High/Medium/Low taxonomy is named'],
    ['verified only', /settle every doubt yourself first.*each becomes a verified finding or is dropped/, 'every finding is verified: a doubt is settled, never reported half-checked (v1.36.0)'],
    ['no homework for the user', /never hand them a question, a "please confirm" or a "not verified" list/, 'the user does not read the code — they are never handed questions about it (v1.36.0)'],
    ['adjacent label', /adjacent — label them; they are never inline comments/, 'off-diff findings are labeled and not inlined'],
    ['post gate', /POST NOTHING UNTIL THE USER EXPLICITLY ASKS/, 'posting requires the user\'s explicit request'],
    ['approved findings only', /post exactly the findings the user approved/, 'no new findings at posting time'],
    ['reviewer voice', /POST LIKE THE USER'S OWN REVIEWER/, 'the post reads as the user\'s own review'],
    ['no process narration', /Never narrate your process, your tools, your environment/, 'no process/environment narration in comments'],
    ['no bot self-reference', /no assistant\/bot self-reference/, 'nothing outs the review as machine-written'],
    ['accuracy over volume', /a wrong public comment is worse than a missing one/, 'a wrong public comment is the worst outcome'],
    ['researched questions', /every claim verified and stated plainly, never a guess or a "maybe".*A question for the author may be posted inline only after trying to find the answer/, 'the shared protocol allows questions — for the AUTHOR — only after investigation'],
    ['comment markers', /"🛑 - " blocking, "⬆️ - " non-blocking, "❓ - " a question for the author/, 'every inline comment opens with what it is (v1.36.0)'],
    ['right-side anchors', /a right-side added\/changed line/, 'inline anchors must be right-side diff lines'],
    ['no status-line anchors', /never hang a comment on a planning-doc status line/, 'the exact anchor mistake from the incident'],
    ['no branch edits', /A review never edits or pushes the branch/, 'the review is read-only on the branch'],
    ['no-line findings', /A verified finding with no diff line of its own .* is anchored to the diff line that causes it, or left out — it is never padded into a review body/, 'nothing without a diff line ever reaches the PR (it used to feed the body)'],
    ['body empty by default', /THE REVIEW BODY IS EMPTY BY DEFAULT/, 'the 2026-10 incident: a wordy body restating the page'],
    ['never restate the page', /never restate or paraphrase the title, description, commits, file list, CI results, existing comments or your own comments/, "the teammate's complaint: restating what the PR UI already shows"],
    ['no SHA / CI status in the body', /never write the head SHA, "CI is green", a file inventory, "N notes inline"/, 'the exact body that embarrassed the owner'],
    ['no cross-PR gate in the body', /a merge gate for ANOTHER PR belongs on that PR or in chat, never in this review/, 'the note about PR #84 that did not belong on #85'],
    ['one review, one comment', /ONE REVIEW, ONE COMMENT PER FINDING — posted ONCE/, 'duplicate comments are a defect'],
    ['no repeats', /never repeat one \(anyone's\)/, 'existing reviews are read before posting'],
    ['merge lookalike comments', /if two comments would read as the same concern twice, merge them or drop one/, 'near-duplicates are merged or dropped'],
    ['pending + full SHA', /PENDING review pinned to the FULL 40-character head commit SHA/, 'the review pins the full head SHA'],
    ['attach then submit', /attach the inline comments to it, and only then submit/, 'comments cannot ride along with the create call'],
    ['verdict follows the user', /Submit the verdict the user chose/, 'the verdict is the user\'s call'],
    ['request-changes gate', /Request changes only when they asked for it/, 'no silent request-changes'],
    ['read back after posting', /read the review back/, 'posting is verified after the fact'],
    ['delegators pass it down', /DELEGATING MODES \(Orchestrate, Launch\)/, 'delegating modes hand the protocol to an agent'],
];

/** The read-only variant's clauses — and what it must route elsewhere. */
const READONLY_RULES: Array<[string, RegExp, string]> = [
    ['header', /PR review \(read-only mode\)/, 'the variant is visibly the read-only one'],
    ['public PR readable', /the GitHub API is public/, 'a public PR is reviewable from a read-only mode'],
    ['read tools named', /web_fetch and plain-GET agent_http_request calls/, 'only the read tools those modes advertise'],
    ['CI truth', /never imply a branch is untested when CI is green/, 'the CI-honesty rule survives in read-only'],
    ['findings first', /Deliver findings FIRST, in chat/, 'findings still go to the user first'],
    ['severity ranking', /High \/ Medium \/ Low rank/, 'the taxonomy is named'],
    ['verified only', /Report only what you verified: settle a doubt with the tools you have, or leave it out — the user does not read the code, so never hand them a question or a "not verified" list/, 'no homework in read-only modes either (v1.36.0)'],
    ['cannot post', /You CANNOT post reviews or comments from this mode/, 'posting is honestly impossible here'],
    ['agent-mode switch', /call request_agent_mode/, 'the post request routes to the one-click switch'],
    ['never imply posted', /Never imply a review was posted/, 'no phantom-post claims'],
    ['hygiene', /findings are about the PR's code, never about your environment or your process/, 'the hygiene rule survives in read-only'],
];

const main = async (): Promise<void> => {
    const { buildCodeSystemContent } = await import('./projectContext');

    // The real assemblies, the way the engine builds them (useChat calls
    // this with chat.systemPrompt + a project context + toolsEnabled).
    const agentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'agent',
    });
    const planPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'plan',
    });
    const askPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'ask',
    });
    const orchestratePrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'orchestrate',
    });
    const launchPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'launch',
        launchSnapshot: 'TERMINALS: (none)',
    });
    const subagentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'auto',
        subagent: true,
    });
    const createPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        isCreate: true,
    });
    const remixPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        isRemix: true,
    });
    const noToolsPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', false, '', {
        mode: 'agent',
    });

    console.log('prReviewPrompt — every rule is in the assembled Agent prompt');
    for (const [name, re, why] of RULES) {
        ok(re.test(agentPrompt), `${name} present (${why})`);
    }
    ok(!/phrased as a question/.test(agentPrompt), 'no instruction left that lets a posted comment be a question');

    console.log('prReviewPrompt — the full protocol reaches every tools-enabled non-read-only mode');
    for (const [mode, prompt] of [
        ['agent', agentPrompt],
        ['auto sub-agent (spawned to do the review autonomously)', subagentPrompt],
        ['orchestrate (the coordinator that hands it to a sub-agent)', orchestratePrompt],
        ['launch (drives real CLIs, where PR reviews are delegated)', launchPrompt],
    ] as const) {
        ok(RULES.every(([, re]) => re.test(prompt)), `${mode} prompt carries the full protocol`);
        ok(!prompt.includes('PR review (read-only mode)'), `${mode} prompt carries no read-only variant text`);
    }

    console.log('prReviewPrompt — read-only Plan/Ask get the variant that promises only their tools');
    for (const [mode, prompt] of [
        ['plan', planPrompt],
        ['ask', askPrompt],
    ] as const) {
        ok(READONLY_RULES.every(([, re]) => re.test(prompt)), `${mode} prompt carries the read-only variant`);
        ok(!prompt.includes('PR review protocol'), `${mode} prompt carries none of the full-protocol text`);
        ok(
            !prompt.includes('PENDING review') && !prompt.includes('gh pr checks'),
            `${mode} prompt promises no posting mechanics (it cannot post)`,
        );
        ok(
            !prompt.includes('POST LIKE THE USER') && !prompt.includes('DELEGATING MODES'),
            `${mode} prompt has no reviewer-voice or delegation rule (there is nothing to post)`,
        );
    }

    console.log('prReviewPrompt — Create/Remix/toolless prompts carry no protocol at all');
    for (const [name, prompt] of [
        ['create', createPrompt],
        ['remix', remixPrompt],
        ['no-tools', noToolsPrompt],
    ] as const) {
        ok(!prompt.includes('PR review protocol'), `${name} prompt omits the full protocol`);
        ok(!prompt.includes('PR review (read-only mode'), `${name} prompt omits the read-only variant`);
    }

    console.log('prReviewPrompt — placement: once, and after the hints it builds on');
    {
        const first = agentPrompt.indexOf('PR review protocol');
        ok(first !== -1 && first === agentPrompt.lastIndexOf('PR review protocol'), 'the protocol text appears exactly once');
        const gitIdx = agentPrompt.indexOf('Git worktrees');
        ok(gitIdx !== -1 && first > gitIdx, 'the protocol follows the git-worktree hint it builds on');
        const triageIdx = agentPrompt.indexOf('Bug-report triage & verification');
        ok(triageIdx !== -1 && first > triageIdx, 'the protocol follows the bug-report triage protocol');
    }

    if (failures > 0) {
        console.error(`\n${failures} prReviewPrompt assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll prReviewPrompt tests passed.');
};

main().catch((error) => {
    console.error(error);
    assert.fail(String(error));
    process.exit(1);
});
