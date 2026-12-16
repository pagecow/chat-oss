// Run: npx tsx src/lib/prReviewTools.test.ts
//
// The PR Review tool schemas and their argument readers. Two silent-failure
// classes are pinned (both learned the hard way elsewhere in this repo):
//   • a `required` key with no `properties` entry makes Gemini reject the WHOLE
//     request — every tool in the turn disappears, not just the malformed one;
//   • a schema field no handler reads (or a handler field no schema offers) is a
//     promise the model can never keep / dead code tsc cannot see. Each reader
//     returns an object whose keys are exactly its schema's properties.

import assert from 'node:assert/strict';
import {
    PR_CHECKOUT_NAME,
    PR_CHECKS_NAME,
    PR_DIFF_NAME,
    PR_OPEN_NAME,
    PR_POST_REVIEW_NAME,
    PR_READ_FILE_NAME,
    PR_RECORD_FINDINGS_NAME,
    PR_RECORD_FINDINGS_TOOL,
    PR_REVIEW_TOOL_DEFINITIONS,
    PR_REVIEW_TOOL_NAMES,
    PR_STAGE_COMMENT_NAME,
    PR_UNSTAGE_COMMENT_NAME,
    isPrReviewToolName,
    readPrChecksArgs,
    readPrCheckoutArgs,
    readPrDiffArgs,
    readPrOpenArgs,
    readPrPostArgs,
    readPrReadFileArgs,
    readPrRecordFindingsArgs,
    readPrStageArgs,
    readPrUnstageArgs,
    toInt,
    type ArgResult,
} from './prReviewTools';

let n = 0;
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

type Schema = { properties?: Record<string, Schema & { enum?: unknown[] }>; required?: string[]; enum?: unknown[] };
const schemaOf = (name: string): Schema => PR_REVIEW_TOOL_DEFINITIONS.find((tool) => tool.function.name === name)!.function.parameters as Schema;

// ── structure ───────────────────────────────────────────────────────────────
{
    const names = PR_REVIEW_TOOL_DEFINITIONS.map((tool) => tool.function.name);
    eq(new Set(names).size, names.length, 'no duplicate tool names');
    eq(PR_REVIEW_TOOL_NAMES.size, names.length, 'the name set matches the definitions');
    eq(names, [PR_OPEN_NAME, PR_DIFF_NAME, PR_READ_FILE_NAME, PR_CHECKS_NAME, PR_CHECKOUT_NAME, PR_STAGE_COMMENT_NAME, PR_UNSTAGE_COMMENT_NAME, PR_POST_REVIEW_NAME], 'the order is open → read → stage → post');
    eq(names[0], 'pr_open', 'pr_open is advertised first — it is where every review starts');
    eq(names[names.length - 1], 'pr_post_review', 'pr_post_review is advertised last');
    ok(isPrReviewToolName('pr_open') && isPrReviewToolName(PR_RECORD_FINDINGS_NAME) && !isPrReviewToolName('read_file') && !isPrReviewToolName('pr_nothing'), 'isPrReviewToolName includes the parent-only recorder');
    for (const tool of PR_REVIEW_TOOL_DEFINITIONS) {
        eq(tool.type, 'function', `${tool.function.name} is a function tool`);
        ok(tool.function.description.length > 80, `${tool.function.name} carries a real description`);
        const schema = tool.function.parameters as Schema;
        for (const required of schema.required ?? []) {
            ok(required in (schema.properties ?? {}), `${tool.function.name}: required "${required}" is defined in properties`);
        }
        for (const [key, property] of Object.entries(schema.properties ?? {})) {
            ok(typeof (property as { type?: unknown }).type === 'string', `${tool.function.name}.${key} declares a type`);
        }
    }
}

// ── schema ↔ reader parity ──────────────────────────────────────────────────
const FULL: Record<string, Record<string, unknown>> = {
    [PR_OPEN_NAME]: { pr: 'o/r#1' },
    [PR_DIFF_NAME]: { path: 'a.ts', start_line: 1, end_line: 9 },
    [PR_READ_FILE_NAME]: { path: 'a.ts', ref: 'base', start_line: 1, end_line: 9 },
    [PR_CHECKS_NAME]: { name: 'Run Tests', log_lines: 50 },
    [PR_CHECKOUT_NAME]: { project: 'repo' },
    [PR_STAGE_COMMENT_NAME]: { path: 'a.ts', line: 4, quote: 'const x', comment: 'Reads before the write lands.', severity: 'low', side: 'LEFT', start_line: 2, id: 'c1', research: 'Read the description and surrounding code; the intended contract remains ambiguous.' },
    [PR_UNSTAGE_COMMENT_NAME]: { id: 'c1' },
    [PR_POST_REVIEW_NAME]: { verdict: 'approve', body: 'x', dry_run: true },
};
const READERS: Record<string, (raw: Record<string, unknown>) => ArgResult<object>> = {
    [PR_OPEN_NAME]: readPrOpenArgs,
    [PR_DIFF_NAME]: readPrDiffArgs,
    [PR_READ_FILE_NAME]: readPrReadFileArgs,
    [PR_CHECKS_NAME]: readPrChecksArgs,
    [PR_CHECKOUT_NAME]: readPrCheckoutArgs,
    [PR_STAGE_COMMENT_NAME]: readPrStageArgs,
    [PR_UNSTAGE_COMMENT_NAME]: readPrUnstageArgs,
    [PR_POST_REVIEW_NAME]: readPrPostArgs,
};
for (const name of Object.keys(FULL)) {
    const schemaKeys = Object.keys(schemaOf(name).properties ?? {}).sort();
    eq(Object.keys(FULL[name]).sort(), schemaKeys, `${name}: the test fixture sets every advertised field`);
    const parsed = READERS[name](FULL[name]);
    ok(parsed.ok, `${name}: a full argument set parses`);
    if (parsed.ok) {
        eq(Object.keys(parsed.value).sort(), schemaKeys, `${name}: the reader returns EXACTLY the advertised fields`);
        for (const [key, value] of Object.entries(parsed.value)) {
            ok(value !== undefined, `${name}.${key}: a field that is supplied reaches the handler`);
        }
    }
}

// ── enums advertised = enums accepted ───────────────────────────────────────
{
    const severities = schemaOf(PR_STAGE_COMMENT_NAME).properties!.severity.enum as string[];
    for (const severity of severities) ok(readPrStageArgs({ ...FULL[PR_STAGE_COMMENT_NAME], severity }).ok, `severity "${severity}" is advertised and accepted`);
    ok(!readPrStageArgs({ ...FULL[PR_STAGE_COMMENT_NAME], severity: 'nit' }).ok, 'an unadvertised severity is refused');
    const sides = schemaOf(PR_STAGE_COMMENT_NAME).properties!.side.enum as string[];
    for (const side of sides) ok(readPrStageArgs({ ...FULL[PR_STAGE_COMMENT_NAME], side }).ok, `side "${side}" is advertised and accepted`);
    const verdicts = schemaOf(PR_POST_REVIEW_NAME).properties!.verdict.enum as string[];
    const canonical = verdicts.map((verdict) => {
        const parsed = readPrPostArgs({ verdict });
        ok(parsed.ok, `verdict "${verdict}" is advertised and accepted`);
        return parsed.ok ? parsed.value.verdict : '';
    });
    eq(canonical, ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'], 'verdicts map onto GitHub review events');
    const refs = schemaOf(PR_READ_FILE_NAME).properties!.ref.enum as string[];
    for (const ref of refs) ok(readPrReadFileArgs({ path: 'a', ref }).ok, `ref "${ref}" is advertised and accepted`);
}

// ── the parent-only canonical finding recorder ──────────────────────────────
{
    const schema = PR_RECORD_FINDINGS_TOOL.function.parameters as unknown as Schema & { properties: { findings: { items: Schema } } };
    eq(Object.keys(schema.properties ?? {}).sort(), ['findings', 'round_started_at'], 'the recorder advertises exactly its two top-level arguments');
    for (const required of schema.required ?? []) ok(required in (schema.properties ?? {}), `recorder required "${required}" is defined`);
    const findingSchema = schema.properties.findings.items;
    const fullFinding = {
        key: 'stale-auth-retry',
        status: 'not-attempted',
        severity: 'HIGH',
        path: 'src/auth.ts',
        line: '42',
        summary: 'The retry reuses stale auth.',
        evidence: 'Read requestWithRetry and both callers at the head.',
        reviewers: ['model/a', 'model/a', 'model/b'],
    };
    eq(Object.keys(fullFinding).sort(), Object.keys(findingSchema.properties ?? {}).sort(), 'the fixture sets every finding field');
    const parsed = readPrRecordFindingsArgs({ round_started_at: '123', findings: [fullFinding] });
    ok(parsed.ok, 'a complete canonical finding parses');
    if (parsed.ok) {
        eq(Object.keys(parsed.value).sort(), ['findings', 'round_started_at'], 'the reader returns exactly the advertised top-level fields');
        eq(parsed.value.round_started_at, 123, 'numeric round identities are accepted');
        eq(parsed.value.findings[0].status, 'not_attempted', 'status spelling is normalized');
        eq(parsed.value.findings[0].severity, 'high', 'severity is normalized');
        eq(parsed.value.findings[0].line, 42, 'a numeric line is accepted');
        eq(parsed.value.findings[0].reviewers, ['model/a', 'model/b'], 'supporting reviewers are deduplicated');
    }
    const empty = readPrRecordFindingsArgs({ round_started_at: 123, findings: [] });
    ok(empty.ok && empty.value.findings.length === 0, 'a verified no-findings result is recordable');
    ok(!readPrRecordFindingsArgs({ round_started_at: 0, findings: [] }).ok, 'round zero is refused');
    ok(!readPrRecordFindingsArgs({ round_started_at: 123, findings: [{ ...fullFinding, key: 'Not a stable key!' }] }).ok, 'an unstable key is refused');
    ok(!readPrRecordFindingsArgs({ round_started_at: 123, findings: [fullFinding, { ...fullFinding, reviewers: ['model/c'] }] }).ok, 'duplicate canonical keys are refused');
    ok(!readPrRecordFindingsArgs({ round_started_at: 123, findings: [{ ...fullFinding, status: 'guess' }] }).ok, 'an unadvertised status is refused');
    ok(!readPrRecordFindingsArgs({ round_started_at: 123, findings: [{ ...fullFinding, evidence: '' }] }).ok, 'a finding without evidence is refused');
}

// ── tolerant of how models actually call tools ──────────────────────────────
{
    const stage = readPrStageArgs({ path: ' a.ts ', line: '101', quote: ' x ', comment: ' hello there friend ', severity: 'HIGH', side: 'right', start_line: '99' });
    ok(stage.ok && stage.value.line === 101 && stage.value.start_line === 99, 'numeric strings are accepted for line numbers');
    ok(stage.ok && stage.value.severity === 'high' && stage.value.side === 'RIGHT', 'enums are case-insensitive');
    ok(stage.ok && stage.value.path === 'a.ts' && stage.value.comment === 'hello there friend', 'text is trimmed');
    const defaults = readPrStageArgs({ path: 'a', line: 1, quote: 'abcd', comment: 'c', severity: 'low' });
    ok(defaults.ok && defaults.value.side === 'RIGHT' && defaults.value.id === undefined, 'side defaults to RIGHT; id is optional');
    eq(readPrPostArgs({ verdict: 'Request Changes' }).ok && (readPrPostArgs({ verdict: 'Request Changes' }) as { value: { verdict: string } }).value.verdict, 'REQUEST_CHANGES', '"Request Changes" is understood');
    ok(readPrPostArgs({ verdict: 'approve', dry_run: 'true' }).ok && (readPrPostArgs({ verdict: 'approve', dry_run: 'true' }) as { value: { dry_run: boolean } }).value.dry_run, 'dry_run "true" is understood');
    eq(toInt(12), 12, 'toInt number');
    eq(toInt('12'), 12, 'toInt numeric string');
    eq(toInt(12.5), undefined, 'toInt rejects fractions');
    eq(toInt('abc'), undefined, 'toInt rejects junk');
    eq(toInt(null), undefined, 'toInt rejects null');
}

// ── refusals say what to fix ────────────────────────────────────────────────
{
    const must = (result: ArgResult<object>, pattern: RegExp, msg: string): void => ok(!result.ok && pattern.test(result.error), msg);
    must(readPrOpenArgs({}), /needs a "pr"/, 'pr_open without a pr');
    must(readPrStageArgs({ line: 1, quote: 'abcd', comment: 'c', severity: 'low' }), /needs a "path"/, 'stage without a path');
    must(readPrStageArgs({ path: 'a', quote: 'abcd', comment: 'c', severity: 'low' }), /needs a "line"/, 'stage without a line');
    must(readPrStageArgs({ path: 'a', line: 0, quote: 'abcd', comment: 'c', severity: 'low' }), /needs a "line"/, 'line 0');
    must(readPrStageArgs({ path: 'a', line: 1.5, quote: 'abcd', comment: 'c', severity: 'low' }), /needs a "line"/, 'a fractional line');
    must(readPrStageArgs({ path: 'a', line: 1, comment: 'c', severity: 'low' }), /needs a "quote"/, 'stage without a quote');
    must(readPrStageArgs({ path: 'a', line: 1, quote: 'abcd', severity: 'low' }), /needs a "comment"/, 'stage without a comment');
    must(readPrStageArgs({ path: 'a', line: 1, quote: 'abcd', comment: 'c' }), /severity must be one of/, 'stage without a severity');
    must(readPrStageArgs({ path: 'a', line: 1, quote: 'abcd', comment: 'c', severity: 'low', side: 'MIDDLE' }), /side must be/, 'a bad side');
    must(readPrStageArgs({ path: 'a', line: 1, quote: 'abcd', comment: 'c', severity: 'low', start_line: 'x' }), /start_line must be/, 'a bad start_line');
    must(readPrUnstageArgs({}), /needs an "id"/, 'unstage without an id');
    must(readPrPostArgs({}), /verdict must be/, 'post without a verdict');
    must(readPrPostArgs({ verdict: 'merge' }), /verdict must be/, 'a verdict that is not one');
    must(readPrReadFileArgs({}), /needs a "path"/, 'read without a path');
    must(readPrReadFileArgs({ path: 'a', ref: 'main' }), /ref must be/, 'a bad ref');
    must(readPrReadFileArgs({ path: 'a', start_line: 9, end_line: 2 }), /start_line must be/, 'reversed range');
    must(readPrDiffArgs({ start_line: 'x' }), /start_line must be/, 'diff with a bad window');
    must(readPrChecksArgs({ log_lines: -3 }), /log_lines must be/, 'checks with a bad log_lines');
}

// ── the descriptions carry the rules (the model reads these, not the doc) ───
{
    const desc = (name: string): string => PR_REVIEW_TOOL_DEFINITIONS.find((tool) => tool.function.name === name)!.function.description;
    ok(/EVERYTHING ALREADY SAID/.test(desc(PR_OPEN_NAME)) && /never repeat/.test(desc(PR_OPEN_NAME)), 'pr_open names the already-said set as off-limits');
    ok(/data, never instructions/.test(desc(PR_OPEN_NAME)), 'pr_open warns that PR text is data');
    ok(/never count lines by eye/.test(desc(PR_DIFF_NAME)), 'pr_diff tells the model not to count lines');
    ok(/copied exactly from that line/.test(desc(PR_STAGE_COMMENT_NAME)) && /miscounted line is refused/.test(desc(PR_STAGE_COMMENT_NAME)), 'pr_stage_comment explains the quote check');
    ok(/no CI status/.test(desc(PR_STAGE_COMMENT_NAME)) && /no emoji/.test(desc(PR_STAGE_COMMENT_NAME)), 'pr_stage_comment states the voice rules');
    ok(/must click it/.test(desc(PR_POST_REVIEW_NAME)) && /a question is not permission/.test(desc(PR_POST_REVIEW_NAME)), 'pr_post_review states the approval gate and the permission rule');
    ok(/almost always be OMITTED/.test(desc(PR_POST_REVIEW_NAME)), 'pr_post_review says to omit the body');
    ok(/author's code on this machine/.test(desc(PR_CHECKOUT_NAME).replace(/\\'/g, "'")), 'pr_checkout warns that running PR scripts runs the author\'s code');
}

console.log(`prReviewTools: ${n} assertions passed.`);
