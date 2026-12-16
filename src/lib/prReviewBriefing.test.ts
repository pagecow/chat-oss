// Run: npx tsx src/lib/prReviewBriefing.test.ts
//
// The PR Review briefing format. The owner ran PR Review and got "6 unformatted giant paragraphs"; the
// report is now a contract — a title heading, a verdict line, sections of short bullets — stated in the
// prompt and CHECKED here, so a weak model that falls back to prose gets one rewrite request.
//
// Both directions matter: the check must catch the wall of text, and it must leave every good report,
// every short reply and every follow-up answer alone (a false positive costs a second generation).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BRIEFING_EXAMPLE, BRIEFING_LIMITS, BRIEFING_TEMPLATE, briefingNudge, homeworkHeading, lintBriefing } from './prReviewBriefing';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};
const rules = (text: string): string[] => lintBriefing(text).map((p) => p.rule);

// ── the shapes that must pass ───────────────────────────────────────────────
eq(lintBriefing(BRIEFING_EXAMPLE), [], 'the worked example in the prompt passes its own check');
eq(lintBriefing(BRIEFING_TEMPLATE), [], 'and so does the template itself');
eq(lintBriefing('Posted. Read-back confirmed 2 comments.'), [], 'a short reply is never a briefing');
eq(lintBriefing(''), [], 'empty text has nothing to check');
eq(
    lintBriefing('## PR Review — acme/api#9: Fix typo\n**Verdict: Approve** — nothing blocking.\n\nWant me to approve it?'),
    [],
    'a clean PR is three lines',
);
{
    const prose = 'The lock is released before the write finishes, and a second instance can claim the same job because the row is read without locking it first, so please look at that closely before this ships to production.';
    eq(lintBriefing(prose.slice(0, 120)), [], 'under the length threshold a prose answer is left alone');
    ok(lintBriefing(`${prose} ${prose}`).length > 0, 'the same prose, long enough to be a report, is not');
}
{
    const eight = Array.from({ length: BRIEFING_LIMITS.maxBullets }, (_, i) => `- **\`src/a${i}.ts:${i + 1}\`** — the second read in \`load${i}\` races with the write → take the lock first.`).join('\n');
    eq(lintBriefing(`## PR Review — o/r#1: T\n**Verdict: Comment** — eight small notes.\n\n### Non-blocking\n${eight}\n\nWant me to stage these?`), [], 'eight findings in one section is fine');
}
{
    const glyphs = '## PR Review — o/r#2: Add retry\n**Verdict: Comment** — two notes.\n\n### Non-blocking\n• **`src/a.ts:4`** — the retry never backs off, so a flapping dependency is hammered → add jitter.\n• **`src/b.ts:9`** — the timeout is shared across calls, so one slow call starves the next → give each its own.\n\nWant me to stage these as inline comments for you to review before posting?';
    eq(lintBriefing(glyphs), [], 'a • bullet glyph counts as a bullet');
}

// ── the wall of text that started this ──────────────────────────────────────
const PARAGRAPH = 'The change introduces a new endpoint that reads the order row and returns it to the caller, and while the overall approach is reasonable there are several things worth discussing before it merges, because the handler does not take a lock when it claims the job and two instances running at the same time can therefore pick up the same work item. Separately, the retry loop never backs off between attempts, which means a flapping dependency gets hammered by every caller at once, and the timeout is shared across all of the calls in the batch.';
const WALL = Array.from({ length: 6 }, () => PARAGRAPH).join('\n\n');
{
    const found = rules(WALL);
    ok(found.includes('no-title'), 'six paragraphs: no title heading');
    ok(found.includes('no-verdict'), '…no verdict line');
    ok(found.includes('long-paragraph'), '…and giant paragraphs');
    ok(found.includes('too-long'), '…and far too many words');
    ok(found.includes('no-sections'), '…and no sections');
}
ok(rules('## PR Review — o/r#3: T\n**Verdict: Comment** — notes.\n\n' + PARAGRAPH + '\n\n' + PARAGRAPH).includes('long-paragraph'), 'a title and a verdict do not excuse a paragraph');
ok(rules('**PR Review** o/r#3\n\n' + PARAGRAPH).includes('no-title'), 'a bold line is not a title heading');
ok(rules('## PR Review — o/r#3: T\n\n' + PARAGRAPH + '\n\n### Blocking\n- a `x.ts:1` problem here').includes('no-verdict'), 'no verdict line in the first lines');

// ── bullets ─────────────────────────────────────────────────────────────────
{
    const long = `- **\`src/a.ts:4\`** — ${'the handler reads the row and then writes it back without a lock so two instances can interleave '.repeat(4)}→ lock it.`;
    const found = rules(`## PR Review — o/r#4: T\n**Verdict: Comment** — one note.\n\n### Non-blocking\n${long}\n\nWant me to stage it?`);
    ok(found.includes('long-bullet'), 'a bullet that is itself a paragraph is refused');
    const fine = '- **`src/a.ts:4`** — the handler reads the row and writes it back without a lock, so two instances can interleave → lock it.';
    eq(lintBriefing(`## PR Review — o/r#4: T\n**Verdict: Comment** — one note.\n\n### Non-blocking\n${fine}\n\nWant me to stage it? Say "post it" and I will.`), [], 'a 35-word bullet is fine');
}
{
    const many = Array.from({ length: BRIEFING_LIMITS.maxBulletsHard + 1 }, (_, i) => `- \`src/f${i}.ts:1\` — note ${i} about the retry loop → fix it.`).join('\n');
    ok(rules(`## PR Review — o/r#5: T\n**Verdict: Comment** — many notes.\n\n### Non-blocking\n${many}\n\nStage?`).includes('too-many-bullets'), 'more than twelve bullets is refused');
}
ok(
    rules('## PR Review — o/r#6: T\n**Verdict: Comment** — two notes.\n\n### Non-blocking\n- the retry never backs off so a flapping dependency gets hammered by every caller at once\n- the timeout is shared across calls so one slow call starves the next one in the queue\n\nWant me to stage them as inline comments for you to read first?').includes('no-code-refs'),
    'findings with no code reference at all are asked to add one',
);
{
    const noSections = '## PR Review — o/r#7: T\n**Verdict: Comment** — notes.\n\n' + Array.from({ length: 5 }, (_, i) => `- **\`src/f${i}.ts:${i + 1}\`** — the retry loop in \`f${i}\` never backs off, so a flapping dependency is hammered → add jitter to every attempt.`).join('\n') + '\n\nWant me to stage these?';
    ok(rules(noSections).includes('no-sections'), 'a report of any length without section headings is asked for them');
}

// ── fenced code never counts ────────────────────────────────────────────────
eq(
    lintBriefing('## PR Review — o/r#8: T\n**Verdict: Comment** — one note.\n\n### Blocking\n- **`src/a.ts:4`** — the guard is inverted → flip it:\n```ts\nif (!user) throw new Error("missing user while the request is still being authenticated by the gateway upstream");\n```\n\nWant me to stage it?'),
    [],
    'a code block under a bullet is not prose',
);

// ── v1.36.0: the report never hands the user homework ───────────────────────
// The owner: "i don't read code anymore, i trust the ai to read the code". A review once ended with five
// "Questions for you (never posted)" that the model then answered itself in four tool calls when asked.
{
    const report = (section: string): string =>
        [
            '## PR Review — acme/api#9: Move the users list',
            '**Verdict: Comment** — one finding.',
            '',
            '### ⬆️ Non-blocking',
            '- **Medium · `src/users.ts:41`** — the cursor resets on a filter change → keep it.',
            '',
            section,
            '- Is `gideon-web` still reading `entitlements` from the old field?',
            '',
            'Want me to stage this as an inline comment?',
        ].join('\n');
    const caught: [string, string][] = [
        ['### Questions for you (never posted)', 'the old section, by its old name'],
        ['### Not verified', 'the old "Not verified" list'],
        ['### Needs your decision', 'a decision handed to the user'],
        ['### Open questions', 'open questions'],
        ['### ❓ Questions', 'a bare "Questions" section — for whom?'],
        ['**Questions for you (never posted)**', 'a section label written as a bold line'],
        ['Questions for you:', 'a section label written as a "Label:" line'],
        ['**Not verified:**', 'a bold "Not verified:" label'],
        ['### Things I couldn’t verify', 'a typographic apostrophe'],
        ['### What I did not check', '"did not check"'],
    ];
    for (const [section, why] of caught) {
        ok(rules(report(section)).includes('questions-for-the-user'), `homework is sent back: ${why}`);
    }
    ok(rules(report('**Questions for you**')).includes('questions-for-the-user'), 'even when the report is short (checked at any length)');
    eq(homeworkHeading(report('### Not verified')), 'Not verified', 'the problem names the label it found');
    ok(rules('- **Not verified:** whether `gideon-web` reads the old field.').includes('questions-for-the-user'), 'a bullet that hands over an unchecked claim is homework too');

    const passes: [string, string][] = [
        ['### ❓ Questions for the author', 'the one place a question belongs'],
        ['### Questions for the PR author', 'any heading that names the author'],
        ['**Question for the author:**', 'a bold label that names the author'],
        ['### 🛑 Blocking', 'a severity section'],
    ];
    for (const [section, why] of passes) {
        eq(homeworkHeading(report(section)), null, `left alone: ${why}`);
    }
    eq(homeworkHeading('## PR Review — acme/api#9: Add a questions-for-you endpoint\n**Verdict: Approve** — clean.'), null, 'the title heading carries the PR\'s own title, which may say anything');
    eq(homeworkHeading('**Verdict: Comment** — two findings for the author to weigh.'), null, 'the verdict line is not a section label');
    eq(homeworkHeading('- **High · `src/a.ts:10`** — not verified by any test → add one.'), null, 'a finding that SAYS "not verified" in its text is not a homework label');
    eq(homeworkHeading('Want me to stage these as inline comments?'), null, 'the closing offer is the one question the user is asked');

    // The independent review's false positive: a FINDING that says "unverified" about its subject. Sending it back as
    // homework would tell a weak model to "settle it or drop it" — and drop a verified security bug.
    const findingsSay = (bullet: string): string =>
        ['## PR Review — acme/api#9: Webhooks', '**Verdict: Request changes** — one blocking bug.', '', '### 🛑 Blocking', bullet, '', 'Want me to stage it?'].join('\n');
    for (const bullet of [
        '- **Unverified webhook signature** — `hooks.ts:4` accepts any body → verify the HMAC.',
        '- **Token not verified on refresh** — `auth.ts:88` trusts the old claims → re-check the signature.',
        '- **`hooks.ts:4`** — the signature is never checked, so any caller is trusted → verify the HMAC.',
        '- **Unverified webhook signature:** `hooks.ts:4` accepts any body → verify the HMAC.',
        '- **Fails to confirm the order** — `orders.ts:12` marks it paid first → confirm after the charge.',
    ]) {
        eq(homeworkHeading(findingsSay(bullet)), null, `a finding about something unverified is a finding, not homework: ${bullet.slice(0, 48)}…`);
    }
    eq(homeworkHeading('### Unverified webhook signature\n- `hooks.ts:4` accepts any body.'), null, 'a heading naming a specific unverified thing is a finding\'s title');
    eq(homeworkHeading('### Fails to confirm the order\n- `orders.ts:12`.'), null, '"to confirm" inside a title is not a to-do list');
    eq(homeworkHeading('### ❓ Questions for the author\n- Could you confirm the migration ran on staging?\n- Can you check whether the old column is still read?'), null, 'under the author\'s section, a "could you confirm" is for the author');

    // …and what the first version let through.
    for (const [section, why] of [
        ['### Caveats', 'a "Caveats" section'],
        ['### To confirm', 'a "To confirm" section'],
        ['### Things to verify', '"Things to verify"'],
        ['### Unverified items', '"Unverified items"'],
        ['**Unverified:**', 'a bold "Unverified:" label'],
    ] as const) {
        ok(rules(report(section)).includes('questions-for-the-user'), `homework is sent back: ${why}`);
    }
    for (const bullet of ['- Please confirm whether the migration ran on staging.', '- Can you check whether `gideon-web` still reads `entitlements`?', '- **Rollout:** could you confirm the flag is off in production?']) {
        ok(homeworkHeading(findingsSay(bullet)) !== null, `a bullet that asks the user to act is homework: ${bullet.slice(0, 40)}…`);
    }
    eq(homeworkHeading('## PR Review — acme/api#9: x\n**Verdict: Comment** — fine.\n\nPlease confirm you want these posted.'), null, 'a closing line about POSTING is the offer, not homework');

    // The delta review's under-flags (a second independent pass, 2026-12-11).
    ok(
        homeworkHeading('### ❓ Questions for the author\n- Does the job retry after a 429?\n\n**Not verified:** I could not run the tests.') !== null,
        'a "**Not verified:**" paragraph right AFTER the author section is still homework',
    );
    eq(homeworkHeading('### ❓ Questions for the author\n- **To confirm:** does the migration run before the deploy?'), null, 'while a labelled BULLET inside the author section is for the author');
    for (const heading of ['### Risks I did not verify', '### What’s still unconfirmed', "### What's still unconfirmed", '### Unable to verify', '### Not verified — I did not run it', '### Unconfirmed', '**Unable to verify:**']) {
        ok(rules(report(heading)).includes('questions-for-the-user'), `homework is sent back: ${heading}`);
    }
    for (const heading of ['### Unconfirmed payment state', '### 🛑 Unverified webhook signature', '### Unable to verify the HMAC before parsing']) {
        eq(homeworkHeading(`${heading}\n- \`hooks.ts:4\` accepts any body → verify it first.`), null, `a finding's own title is not homework: ${heading}`);
    }
    eq(homeworkHeading('## 🔎 PR Review — acme/api#9: Questions for you form\n**Verdict: Comment** — fine.'), null, 'a title heading with an emoji before "PR Review" is still the title, whatever the PR is called');
    eq(homeworkHeading(BRIEFING_TEMPLATE), null, 'the template has no homework');
    ok(!BRIEFING_TEMPLATE.includes('Questions for you') && !BRIEFING_TEMPLATE.includes('Not verified'), 'and the template no longer teaches the old sections');
    ok(BRIEFING_TEMPLATE.includes('### 🛑 Blocking') && BRIEFING_TEMPLATE.includes('### ⬆️ Non-blocking') && BRIEFING_TEMPLATE.includes('### ❓ Questions for the author'), 'its sections carry the markers the posted comments carry');

    // The nudge for homework says to do the work FIRST — the rewrite round may call tools.
    const nudge = briefingNudge(lintBriefing(report('### Questions for you (never posted)')));
    ok(/FIRST settle every item/.test(nudge) && /with your tools/.test(nudge), 'the homework nudge says: settle each item with your tools first');
    ok(nudge.indexOf('FIRST settle every item') < nudge.indexOf('ONLY the rewritten report'), 'before the rewrite');
    ok(!/FIRST settle every item/.test(briefingNudge(lintBriefing(WALL))), 'control: a formatting-only nudge does not ask for research');
}

// ── the nudge ───────────────────────────────────────────────────────────────
{
    const problems = lintBriefing(WALL);
    const text = briefingNudge(problems);
    ok(text.startsWith('[chatoss]'), 'the nudge is marked as the engine speaking');
    ok(text.includes('## PR Review — owner/repo#123'), 'it carries the template');
    ok(text.includes(problems[0].message), 'and names what was wrong');
    ok(/ONLY the rewritten report/.test(text), 'and asks for nothing but the report');
    ok(!text.includes('<<<'), 'without a draft there is no draft block');
    const withDraft = briefingNudge(problems, 'MY DRAFT PARAGRAPH');
    ok(withDraft.includes('<<<\nMY DRAFT PARAGRAPH\n>>>'), 'with one, the draft is quoted so the model can rewrite it');
    ok(briefingNudge(problems, 'x'.repeat(20000)).length < 12000, 'a huge draft is cut');
    ok(text.includes(String(BRIEFING_LIMITS.bulletWords)) && text.includes(String(BRIEFING_LIMITS.maxBullets)), 'with the limits spelled out');
}

// ── the example and the template satisfy the limits they state ──────────────
for (const line of BRIEFING_EXAMPLE.split('\n').filter((l) => l.startsWith('- '))) {
    ok(line.split(/\s+/).length <= BRIEFING_LIMITS.bulletWords + 5, `an example bullet respects the limit it teaches: ${line.slice(0, 50)}…`);
}

// ── the engine wiring (source pins; the turn loop lives inside a hook and cannot run in a bare process) ──
{
    const engine = readFileSync(fileURLToPath(new URL('../code/useChat.ts', import.meta.url)), 'utf8');
    ok(/let briefingRetriesLeft = isPrReviewMode\(run\.mode\) \? 1 : 0;/.test(engine), 'one rewrite request, and only on PR Review turns');
    ok(/result\.tool_name === 'pr_open' && !\/\^\\s\*Error\/i\.test\(result\.content\)\) \{\s*reviewedPrThisTurn = true;/.test(engine), 'a turn counts as a review once a PR actually LOADED (an errored pr_open, or a follow-up answer in prose, is left alone)');
    const lintAt = engine.indexOf('lintBriefing(roundContent)');
    const acceptedAt = engine.indexOf('finalProse = roundContent;', lintAt);
    ok(lintAt > 0 && acceptedAt > lintAt, 'the check runs BEFORE the final answer is accepted');
    ok(/messages\.push\(\{ role: 'system', content: briefingNudge\(briefingProblems, roundContent\) \}\);\s*continue;/.test(engine), 'the nudge is a system message and the round restarts');
    ok(!/role: 'assistant', content: roundContent \}\);\s*messages\.push\(\{ role: 'system', content: briefingNudge/.test(engine), 'the draft is NOT pushed as an assistant turn (replayTurns would persist the paragraph version)');
    ok(/!finalAnswerEmitted &&\s*briefingRetriesLeft > 0 &&\s*!run\.signal\.aborted/.test(engine), 'a de-duplicated answer is never re-streamed and Stop is honoured');
    ok(/discardedAcc = acc;\s*verified = true;\s*briefingRewritePending = true;\s*acc = accAtRoundStart;\s*thinking = thinkingAtRoundStart;\s*flush\(\);\s*messages\.push\(\{ role: 'system', content: briefingNudge/.test(engine), 'the draft is SAVED before the visible copy is cut (an empty or stub rewrite restores it)');
    ok(/if \(briefingRewritePending && discardedAcc && discardedAcc\.trim\(\)\) acc = discardedAcc;\s*if \(error\.name === 'AbortError'\)/.test(engine), 'an error or Stop during the rewrite shows the saved draft, not nothing');
    ok(/briefingRewritePending = false;\s*finalProse = roundContent;/.test(engine), 'and the flag clears when an answer is finally accepted');
    ok(/if \(verified && discardedAcc && discardedAcc\.trim\(\)\.length > 0\) \{\s*acc = discardedAcc;/.test(engine), 'control: the empty-reply guard that restores a saved draft is the existing one the rewrite relies on');
    ok(/briefingOwedRef\.current\.take\(conversationId\)/.test(engine) && /briefingOwedRef\.current\.owe\(conversationId\)/.test(engine), 'a review the budget cut off still gets its "brief me" report checked (the debt is paid in turn/reviewBudget.test.ts)');
    // control: the pins can fail — the sibling stub-reply retry is found by the same kind of pattern
    ok(/messages\.push\(\{ role: 'system', content: STUB_REPLY_NUDGE \}\);\s*continue;/.test(engine), 'control: the sibling stub-reply retry has the same shape');
    const promptSource = readFileSync(fileURLToPath(new URL('../code/prReviewPrompt.ts', import.meta.url)), 'utf8');
    ok(/BRIEFING_TEMPLATE/.test(promptSource) && /BRIEFING_EXAMPLE/.test(promptSource), 'the prompt is built from the same template the check uses');
}

console.log(`prReviewBriefing: ${n} assertions passed.`);
