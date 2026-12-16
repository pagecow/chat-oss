// Run: npx tsx src/lib/prReviewConstitution.test.ts
//
// The PR Review constitution — "Never make the user look stupid" — as DATA: one list the prompt, the
// Settings panel and the lint tests all read. These pin the list's own invariants (the master rule first,
// unique ids, every rule has its sentence) and the user's-own-rules plumbing (sanitized, capped, bulleted).
// That the prompt carries every rule, and that every rule the app claims to enforce names a lint rule that
// really exists, are asserted in prReviewModePrompt.test.ts and prReviewLint.test.ts.

import assert from 'node:assert/strict';
import {
    EXTRA_RULES_MAX_CHARS,
    EXTRA_RULES_MAX_LINES,
    PR_REVIEW_CONSTITUTION,
    PR_REVIEW_CONSTITUTION_TITLE,
    constitutionPromptBlock,
    countExtraRuleLines,
    enforcementOf,
    sanitizeExtraRules,
    userRulesPromptBlock,
} from './prReviewConstitution';
import { LINT_WARN_ONLY_IDS } from './prReviewLint';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── the list ────────────────────────────────────────────────────────────────
eq(PR_REVIEW_CONSTITUTION_TITLE, 'Never make the user look stupid', 'it carries the name the owner gave it');
eq(PR_REVIEW_CONSTITUTION[0].id, 'never-look-stupid', 'the master rule comes first');
ok(/reviewer look stupid/.test(PR_REVIEW_CONSTITUTION[0].rule), 'and says it in the owner\'s words');
ok(/WITHOUT reading them/.test(PR_REVIEW_CONSTITUTION[0].detail), 'including that the user may post the findings unread');
ok(/read everything and written it themselves/.test(PR_REVIEW_CONSTITUTION[0].detail), 'so each finding must sound like the user wrote it');
eq(new Set(PR_REVIEW_CONSTITUTION.map((r) => r.id)).size, PR_REVIEW_CONSTITUTION.length, 'ids are unique');
for (const rule of PR_REVIEW_CONSTITUTION) {
    ok(rule.rule.length >= 10 && rule.rule.length <= 60, `"${rule.id}": the rule fits in one breath (${rule.rule.length} chars)`);
    ok(rule.detail.length >= 40 && rule.detail.length <= 520, `"${rule.id}": its sentence is concrete but short (${rule.detail.length} chars)`);
    ok(/[.!?]$/.test(rule.rule) && /[.!?]$/.test(rule.detail), `"${rule.id}": both end as sentences`);
}
// The owner's five, by their meaning — each must be somewhere in the list.
const text = PR_REVIEW_CONSTITUTION.map((r) => `${r.rule} ${r.detail}`).join('\n');
for (const [what, re] of [
    ['do not repeat what the PR does or that tests pass', /not what the PR does, not "the tests pass"/],
    ['do not repeat yourself', /Say every point once/],
    ['get to the point', /Start with the point/],
    ['inline for code problems; never the same thing in the parent comment', /A point that is inline stays out of the body/],
    ['no unnecessary comments', /Every comment must earn its place/],
    ['research before questions', /Look for the answer before asking\./, 'questions require investigation'],
    ['findings, not lazy questions', /State verified defects as findings\./],
    ['sound human', /Sound like a person/],
] as const) {
    ok(re.test(text), `the owner's rule is in the constitution: ${what}`);
}
ok(PR_REVIEW_CONSTITUTION.some((r) => r.enforcedBy.length === 0) && PR_REVIEW_CONSTITUTION.some((r) => r.enforcedBy.length > 0), 'some rules are enforced by the app, some are held by the model — and the list says which');

// ── how the app holds each rule (the Settings badges) — derived from the lint, never claimed by hand ──
{
    eq(enforcementOf({ enforcedBy: [] }), 'model', 'no lint rule behind it: the model holds it alone');
    eq(enforcementOf({ enforcedBy: ['open-question'] }), 'blocks', 'a check that can turn a comment down');
    eq(enforcementOf({ enforcedBy: ['hedge', 'tone'] }), 'flags', 'only warnings behind it: the app flags, nothing is refused');
    eq(enforcementOf({ enforcedBy: ['open-question', 'hedge'] }), 'partial', 'some of each');
    ok(LINT_WARN_ONLY_IDS.length >= 5 && LINT_WARN_ONLY_IDS.includes('hedge') && !LINT_WARN_ONLY_IDS.includes('open-question'), 'control: the warn-only list is real and does not hold a blocking rule');
    for (const rule of PR_REVIEW_CONSTITUTION) {
        const kind = enforcementOf(rule);
        const warnOnly = rule.enforcedBy.filter((id) => LINT_WARN_ONLY_IDS.includes(id)).length;
        const consistent =
            kind === 'model' ? rule.enforcedBy.length === 0
            : kind === 'blocks' ? warnOnly === 0
            : kind === 'flags' ? warnOnly === rule.enforcedBy.length
            : warnOnly > 0 && warnOnly < rule.enforcedBy.length;
        ok(consistent, `"${rule.id}" is classified consistently with its lint rules (${kind})`);
    }
    const kinds = Object.fromEntries(PR_REVIEW_CONSTITUTION.map((r) => [r.id, enforcementOf(r)]));
    eq(kinds['findings-not-questions'], 'blocks', 'the owner\'s "findings, not questions" is turned down by the app');
    eq(kinds['say-it-once'], 'blocks', 'so is "say it once"');
    eq(kinds['comments-earn-their-place'], 'partial', '"earn their place" is only partly mechanical: the empty comment is refused, hedges and nits are flagged');
    eq(kinds['when-in-doubt-cut'], 'flags', 'the comment-count rule is a warning only');
    eq(kinds['never-look-stupid'], 'model', 'and the master rule is the model\'s own judgment');
    eq(new Set(Object.values(kinds)).size, 4, 'control: the real list exercises all four states');
}

// ── the prompt block ────────────────────────────────────────────────────────
{
    const block = constitutionPromptBlock();
    ok(/outrank every other instruction in this prompt, and the engine enforces many of them/.test(block), 'the constitution outranks every other instruction');
    ok(!/except the user's own explicit words/.test(block), 'it does not exempt "the user\'s own words" — the engine refuses non-compliant text even when the user dictated it');
    ok(/even when the user dictated that text/.test(block) && /say which rule in chat and offer the version that complies/.test(block) && /never promise to post words the rules would refuse/.test(block), 'and tells the model what to do when the user asks for something a rule forbids');
    ok(block.startsWith(`THE CONSTITUTION — ${PR_REVIEW_CONSTITUTION_TITLE}.`), 'titled');
    PR_REVIEW_CONSTITUTION.forEach((rule, index) => ok(block.includes(`${index + 1}. ${rule.rule} ${rule.detail}`), `rule ${index + 1} is numbered and in full`));
    ok(/run it past EVERY rule above, starting with the first/.test(block), 'it ends by telling the model to apply all of them');
    ok(block.length < 5200, `and it is not an essay (${block.length} chars)`);
}

// ── the user's own rules ────────────────────────────────────────────────────
eq(sanitizeExtraRules(undefined), '', 'a missing value is empty');
eq(sanitizeExtraRules(42), '', 'a non-string is empty');
eq(sanitizeExtraRules('   \n \r\n  '), '', 'blank lines are nothing');
eq(sanitizeExtraRules('  Never mention tickets.  \r\n\r\n  Keep it short.  '), 'Never mention tickets.\nKeep it short.', 'trimmed, CRLF normalised, blank lines dropped');
eq(sanitizeExtraRules('bell\u0007 and\u0000 nul'), 'bell and nul', 'control characters are stripped');
eq(countExtraRuleLines(undefined), 0, 'no value, no rules');
eq(countExtraRuleLines('a\n\n  \nb\r\nc'), 3, 'the count is the non-empty lines');
eq(countExtraRuleLines('bell\u0007\n\u0000\nx'), 2, 'a line that is only control characters is not a rule (the same normalisation as sanitize)');
{
    const twentyFive = Array.from({ length: EXTRA_RULES_MAX_LINES + 5 }, (_, i) => `rule ${i}`).join('\n');
    eq(countExtraRuleLines(twentyFive), EXTRA_RULES_MAX_LINES + 5, 'the count is taken BEFORE the cap — that is what the panel warns about');
    eq(sanitizeExtraRules(twentyFive).split('\n').length, EXTRA_RULES_MAX_LINES, 'control: the cap itself still applies when the prompt is built');
}
eq(sanitizeExtraRules(Array.from({ length: 60 }, (_, i) => `rule ${i}`).join('\n')).split('\n').length, EXTRA_RULES_MAX_LINES, 'at most the allowed number of lines');
ok(sanitizeExtraRules('word '.repeat(2000)).length <= EXTRA_RULES_MAX_CHARS, 'at most the allowed number of characters');
ok(!sanitizeExtraRules('word '.repeat(2000)).endsWith(' w'), 'and never cut mid-word');

eq(userRulesPromptBlock(''), '', 'no rules, no block');
eq(userRulesPromptBlock('   '), '', 'a blank box, no block');
{
    const block = userRulesPromptBlock('Never mention tickets.\n- Keep it short.\n2) No jargon.');
    ok(block.startsWith("THE USER'S OWN PR REVIEW RULES"), 'headed as the user\'s own');
    ok(/never loosen it/.test(block), 'with the promise that they cannot loosen the constitution');
    ok(block.includes('\n- Never mention tickets.') && block.includes('\n- Keep it short.') && block.includes('\n2) No jargon.'), 'plain lines become bullets; an existing bullet or number is kept as written');
    ok(!block.includes('- - Keep it short.'), 'and is not doubled');
}

console.log(`prReviewConstitution: ${n} assertions passed.`);
