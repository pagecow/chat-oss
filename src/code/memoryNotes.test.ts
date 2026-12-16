// Unit tests for the memory-notes and scratchpad helpers
// (src/code/memoryNotes.ts, src/code/scratchpad.ts).
//
// Run: npx tsx src/code/memoryNotes.test.ts
//
// These are the two "durable investigation state" affordances from the
// postmortem's gap 4: MEMORY.md (the engine surfaces it at session start and
// agents append to it) and tmp/scratch/ (the engine ensures it exists and
// advertises it). The invariants that matter: appends are timestamped and
// idempotent in shape, the context block is capped so a runaway file can't
// grow every turn's prompt, and scratch creation is idempotent + never throws.

import assert from 'node:assert/strict';
import {
    MEMORY_CONTEXT_MAX_CHARS,
    MEMORY_FILE_NAME,
    describeMemoryFile,
    formatMemoryAppend,
    memoryContextBlock,
    memoryFilePath,
    splitMemorySections,
    trimMemoryForContext,
} from './memoryNotes';
import { SCRATCH_DIR, SCRATCH_MAX_AGE_DAYS, SCRATCH_OVER_CAP_AGE_DAYS, SCRATCHPAD_HINT, ensureScratchDir, scratchDirPath } from './scratchpad';

console.log('memoryNotes — append formatting');
{
    const now = new Date('2026-09-03T10:30:00Z');
    const fresh = formatMemoryAppend('', 'Lesson one: the build needs es2022.', now);
    assert.ok(fresh.startsWith('# Project memory'), 'a first append creates the file header');
    assert.ok(fresh.includes('## 2026-09-03 10:30:00'), 'the section is timestamped');
    assert.ok(fresh.includes('Lesson one: the build needs es2022.'), 'the lesson is in the section');

    const second = formatMemoryAppend(fresh, 'Lesson two: never trust the error string.', now);
    assert.ok(second.startsWith('# Project memory'), 'the header survives a second append');
    assert.equal(second.split('## ').length - 1, 2, 'exactly two timestamped sections');
    assert.ok(second.includes('Lesson two: never trust the error string.'), 'the second lesson is appended');
    assert.ok(second.indexOf('Lesson one') < second.indexOf('Lesson two'), 'sections stay in append order');
}

console.log('memoryNotes — context capping');
{
    // A curated file with NO dated entries is a document, not a log: its TOP is what matters,
    // so it is head-truncated exactly as before.
    const big = 'x'.repeat(MEMORY_CONTEXT_MAX_CHARS + 500);
    const trimmed = trimMemoryForContext(big);
    assert.ok(trimmed.length <= MEMORY_CONTEXT_MAX_CHARS + 60, 'the surfaced memory is capped');
    assert.ok(trimmed.includes('truncated'), 'the truncation is marked');
    assert.equal(trimMemoryForContext('  short  '), 'short', 'small content is trimmed, not capped');
    const curated = `# Rules\n\nALWAYS-FIRST-RULE\n\n${'filler line\n'.repeat(1200)}\nLAST-LINE`;
    const curatedOut = trimMemoryForContext(curated);
    assert.ok(curatedOut.includes('ALWAYS-FIRST-RULE'), 'a curated file keeps its top');
    assert.ok(!curatedOut.includes('LAST-LINE'), 'and drops its bottom, as before');

    const block = memoryContextBlock('some lesson');
    assert.ok(block.includes(MEMORY_FILE_NAME), 'the context block names the file');
    assert.ok(block.includes('some lesson'), 'the context block carries the content');
    assert.ok(block.includes('append_memory'), 'the context block advertises the append tool');
    assert.equal(memoryFilePath('/repo'), `/repo/${MEMORY_FILE_NAME}`, 'the path joins the root');
    assert.equal(memoryFilePath('/repo/'), `/repo/${MEMORY_FILE_NAME}`, 'a trailing slash is normalized');
}

console.log('memoryNotes — a LOG is trimmed from its OLD end (the 220 KB bug)');
{
    // The real shape: a header, then ~170 dated entries of a few KB each, appended over ten weeks.
    // The cap used to be slice(0, 6000) — the first weeks of notes — so no agent ever saw the
    // newest lesson, and the append tool's "the next session will see this" was false.
    const t0 = new Date('2026-09-11T19:07:03Z').getTime();
    let file = '';
    for (let i = 1; i <= 170; i++) {
        file = formatMemoryAppend(file, `ENTRY-${String(i).padStart(3, '0')} — ${'detail '.repeat(180)}`, new Date(t0 + i * 3_600_000));
    }
    assert.ok(file.length > 150_000, 'the fixture really is a runaway file');
    const out = trimMemoryForContext(file);
    assert.ok(out.length <= MEMORY_CONTEXT_MAX_CHARS, `capped (${out.length} chars)`);
    assert.ok(out.startsWith('# Project memory'), 'the header survives');
    assert.ok(out.includes('ENTRY-170'), 'THE NEWEST entry reaches the agent');
    assert.ok(!out.includes('ENTRY-001'), 'the oldest does not');
    const shown = (out.match(/ENTRY-\d{3}/g) ?? []).map((tag) => Number(tag.slice(6)));
    assert.ok(shown.length >= 2, 'more than one recent entry fits');
    assert.deepEqual(shown, Array.from({ length: shown.length }, (_, i) => 170 - shown.length + 1 + i), 'the shown entries are the contiguous newest run, oldest first');
    const marker = /(\d+) older entries omitted/.exec(out);
    assert.ok(marker, 'the cut is announced');
    assert.equal(Number(marker?.[1]) + shown.length, 170, 'the omitted count is exact');
    assert.ok(out.indexOf('older entries omitted') < out.indexOf(`ENTRY-${String(shown[0]).padStart(3, '0')}`), 'the marker sits where the gap is');

    // A single newest entry bigger than the whole budget keeps its opening rather than nothing.
    const huge = formatMemoryAppend(formatMemoryAppend('', 'SMALL-OLD-ENTRY', new Date(t0)), `HUGE-NEWEST ${'line of detail\n'.repeat(1500)}`, new Date(t0 + 1));
    const hugeOut = trimMemoryForContext(huge);
    assert.ok(hugeOut.length <= MEMORY_CONTEXT_MAX_CHARS + 120, 'still bounded');
    assert.ok(hugeOut.includes('HUGE-NEWEST'), 'the newest entry is shown even though it alone overflows');
    assert.ok(hugeOut.includes('longer than the context budget'), 'and says it was cut');
    assert.ok(!hugeOut.includes('SMALL-OLD-ENTRY'), 'older entries make way for it');
    assert.ok(/1 older entry omitted/.test(hugeOut), 'singular wording for one omitted entry');

    // Hand-written rules above the log survive (capped) and the newest entry still makes it.
    const withRules = `# Project memory\n\nRULE-ONE: never push on Fridays.\n\n${Array.from({ length: 40 }, (_, i) => `## 2026-10-${String((i % 28) + 1).padStart(2, '0')} 10:00:00\n\nHYBRID-${i} ${'pad '.repeat(150)}`).join('\n\n')}`;
    const withRulesOut = trimMemoryForContext(withRules);
    assert.ok(withRulesOut.includes('RULE-ONE'), 'a hand-written header is kept');
    assert.ok(withRulesOut.includes('HYBRID-39'), 'and the newest entry follows it');
    assert.ok(!withRulesOut.includes('HYBRID-0 '), 'while the oldest is dropped');

    // An enormous header cannot crowd the newest entries out.
    const hugeHeader = `${'RULES '.repeat(2000)}\n\n## 2026-11-01 09:00:00\n\nNEWEST-AFTER-HUGE-HEADER\n`;
    const hugeHeaderOut = trimMemoryForContext(hugeHeader);
    assert.ok(hugeHeaderOut.includes('header truncated'), 'the header is capped');
    assert.ok(hugeHeaderOut.includes('NEWEST-AFTER-HUGE-HEADER'), 'the newest entry is still there');
    assert.ok(hugeHeaderOut.length <= MEMORY_CONTEXT_MAX_CHARS, 'and the whole stays in budget');

    // ORDER IS POSITION, not the date in the heading — appends go last, whatever the stamp says.
    const outOfOrder = `# Project memory\n\n## 2026-12-31 00:00:00\n\nDATED-LATE-BUT-FIRST ${'z '.repeat(2500)}\n\n## 2026-04-01 00:00:00\n\nDATED-EARLY-BUT-LAST ${'z '.repeat(2500)}\n\n## 2026-04-02 00:00:00\n\nTHE-LAST-APPEND ${'z '.repeat(1000)}\n`;
    const orderOut = trimMemoryForContext(outOfOrder);
    assert.ok(orderOut.includes('THE-LAST-APPEND'), 'the last entry in the file is treated as the newest');
    assert.ok(!orderOut.includes('DATED-LATE-BUT-FIRST'), 'the first entry in the file is treated as the oldest');
}

console.log('memoryNotes — a cut never lands inside an emoji (a lone surrogate makes providers reject the request)');
{
    // High surrogate with no low one after it, or a low one with no high one before it.
    const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const RED = '🔴'; // U+1F534: two UTF-16 code units
    assert.equal(RED.length, 2, 'setup: the emoji is a surrogate pair');

    // 1. A file with no dated entries is head-truncated at the cap: put the emoji straddling it.
    const flat = `${'a'.repeat(MEMORY_CONTEXT_MAX_CHARS - 1)}${RED}${'tail '.repeat(100)}`;
    assert.ok(LONE.test(flat.slice(0, MEMORY_CONTEXT_MAX_CHARS)), 'setup: a naive slice WOULD leave a lone surrogate here');
    const flatOut = trimMemoryForContext(flat);
    assert.equal(LONE.test(flatOut), false, 'head truncation of a plain document');
    assert.ok(flatOut.startsWith('a'.repeat(100)) && flatOut.includes('MEMORY.md truncated'), 'and it is still the head of the file');

    // 2. A long header cut at its own cap.
    const header = `# Notes\n${'h'.repeat(2_400 - 9)}${RED}${'more '.repeat(50)}`;
    const entry = (n: number): string => `\n\n## 2026-09-0${n} 10:00:00\n\n${'lesson '.repeat(120)}`;
    const withLongHeader = header + [1, 2, 3, 4, 5, 6, 7, 8, 9].map(entry).join('');
    const sliced = header.slice(0, 2_400);
    assert.ok(LONE.test(sliced), `setup: a naive slice of the header WOULD leave a lone surrogate (${sliced.length})`);
    const headerOut = trimMemoryForContext(withLongHeader);
    assert.equal(LONE.test(headerOut), false, 'header truncation');
    assert.ok(headerOut.includes('[header truncated]'), 'setup: the header really was truncated');

    // 3. The newest entry alone is over budget: its opening is kept, cut on a code-point boundary.
    const heading = '## 2026-10-01 09:00:00\n'; // 23 characters, so the emoji's first half lands on index 5759 — the last one kept
    const big = `${heading}${'y'.repeat(5_759 - heading.length)}${RED}${'z'.repeat(500)}`;
    assert.ok(LONE.test(big.slice(0, 5_760)), 'setup: a naive slice of the entry WOULD leave a lone surrogate');
    const bigOut = trimMemoryForContext(big);
    assert.equal(LONE.test(bigOut), false, 'an over-budget newest entry');
    assert.ok(bigOut.includes('longer than the context budget'), 'setup: that branch ran');

    // An emoji that is whole (not straddling the cut) is never dropped.
    const whole = `${'a'.repeat(100)}${RED}${'b'.repeat(MEMORY_CONTEXT_MAX_CHARS)}`;
    assert.ok(trimMemoryForContext(whole).includes(RED), 'an emoji inside the kept part survives intact');
}

console.log('memoryNotes — splitMemorySections + describeMemoryFile');
{
    const text = '# Title\n\nintro\n\n## 2026-05-01 — first\n\nbody one\n\n## Build notes\n\nnot an entry\n\n## 2026-05-02 08:00:00\n\nbody two\n';
    const parts = splitMemorySections(text);
    assert.equal(parts.header, '# Title\n\nintro', 'everything before the first dated heading is the header');
    assert.equal(parts.sections.length, 2, 'only dated headings start an entry');
    assert.ok(parts.sections[0]?.startsWith('## 2026-05-01 — first'), 'a hand-written dated heading counts');
    assert.ok(parts.sections[0]?.includes('## Build notes'), 'an undated ## heading stays inside its entry');
    assert.ok(parts.sections[1]?.endsWith('body two'), 'the last entry runs to the end of the file');
    assert.deepEqual(splitMemorySections(''), { header: '', sections: [] }, 'an empty file splits to nothing');
    assert.deepEqual(splitMemorySections('just prose'), { header: 'just prose', sections: [] }, 'prose with no dated heading is all header');

    assert.deepEqual(describeMemoryFile(text), { entries: 2, chars: text.trim().length, shownInContext: true }, 'a small file is shown whole');
    const huge = formatMemoryAppend('', 'q'.repeat(MEMORY_CONTEXT_MAX_CHARS * 2), new Date('2026-09-03T10:30:00Z'));
    const described = describeMemoryFile(huge);
    assert.equal(described.shownInContext, false, 'a file over the budget is flagged');
    assert.equal(described.entries, 1, 'and counted');
}

console.log('scratchpad — dir creation');
{
    const calls: Array<{ root: string; path: string }> = [];
    const createDir = async (root: string, path: string): Promise<void> => {
        calls.push({ root, path });
    };
    assert.equal(await ensureScratchDir('/repo', createDir), true, 'creation succeeds');
    assert.deepEqual(calls, [{ root: '/repo', path: SCRATCH_DIR }], 'the scratch dir is created under the root');
    assert.equal(SCRATCH_DIR, 'tmp/scratch', 'the scratch dir lives under tmp/');
    assert.equal(scratchDirPath('/repo'), '/repo/tmp/scratch', 'the path joins the root');

    assert.equal(await ensureScratchDir(null, createDir), false, 'no root → no creation, no throw');
    const throwing = async (): Promise<void> => {
        throw new Error('disk full');
    };
    assert.equal(await ensureScratchDir('/repo', throwing), false, 'a creation failure is swallowed, never thrown');
    assert.ok(SCRATCHPAD_HINT.includes('tmp/scratch'), 'the hint names the scratch dir');
    // The hint must not PROMISE tmp/ is ignored (true here, false in most user
    // projects, where a `git add -A` WIP commit would sweep the notes in); it
    // has to tell the agent to check .gitignore and never commit scratch files.
    assert.ok(!SCRATCHPAD_HINT.includes('gitignored'), 'the hint no longer asserts tmp/ is already gitignored');
    assert.ok(SCRATCHPAD_HINT.includes('.gitignore'), 'the hint tells the agent to check .gitignore for tmp/');
    assert.ok(/never commit/i.test(SCRATCHPAD_HINT), 'the hint says never to commit scratch files');
    // 🔴 Scratch is disposable: the hint must say what does NOT belong (build output — the 36 GB incident)
    // and that entries expire, with numbers that come from the same constants the pruner uses.
    for (const buildOutput of ['DerivedData', '.xcresult', 'node_modules', 'simulator']) {
        assert.ok(SCRATCHPAD_HINT.includes(buildOutput), `the hint names ${buildOutput} as not belonging in scratch`);
    }
    assert.ok(SCRATCHPAD_HINT.includes('-derivedDataPath'), 'and says where build output should go instead');
    assert.ok(SCRATCHPAD_HINT.includes(`${SCRATCH_MAX_AGE_DAYS} days`), 'the hint states the expiry the pruner enforces');
    assert.ok(SCRATCHPAD_HINT.includes(`${SCRATCH_OVER_CAP_AGE_DAYS} once it passes`), 'including the faster expiry for an oversized folder');
    assert.ok(SCRATCHPAD_HINT.includes('append_memory'), 'and points durable notes at append_memory, not scratch');
    assert.ok(SCRATCHPAD_HINT.length < 1_400, `the hint rides on every turn — keep it short (${SCRATCHPAD_HINT.length} chars)`);
}

console.log('\nAll memoryNotes tests passed.');
