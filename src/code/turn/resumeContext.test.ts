// Pins the resume-context builder (src/code/turn/resumeContext.ts) — the block a
// RESUMED sub-agent receives so it can CONTINUE where the previous (failed)
// attempt left off instead of starting over. Where repairContext.ts hands a
// repair a SUMMARY (last report + files changed), resumeContext hands a resume
// the FULL recent transcript (the task, the files it had changed, and what it
// was doing when it died), capped so a runaway transcript cannot bloat the
// resumed sub-agent's context.
//
// Run: npx tsx src/code/turn/resumeContext.test.ts

import assert from 'node:assert/strict';
import { buildResumeContext, MAX_RESUME_CONTEXT_CHARS } from './resumeContext';

console.log('buildResumeContext — carries the task, the files changed, and the in-progress transcript');
{
    const ctx = buildResumeContext({
        prevId: 'sub-123',
        entries: [
            { role: 'user', content: 'Add jest tests for parser.ts' },
            { role: 'assistant', content: 'I will read the parser first.' },
            { role: 'tool', toolName: 'read_file', content: 'src/parser.ts (120 lines)' },
            { role: 'assistant', content: 'The off-by-one is on line 42. Starting the test file.' },
            { role: 'tool', toolName: 'write_file', content: 'Created src/parser.test.ts' },
        ],
        filesChanged: ['src/parser.test.ts'],
    });
    // The original task (first user turn) is surfaced as a header line.
    assert(ctx.includes('Add jest tests for parser.ts'), 'includes the original task');
    assert(ctx.includes('The original task:'), 'labels the task block');
    // The files changed so far are listed.
    assert(ctx.includes('src/parser.test.ts'), 'includes the files changed so far');
    assert(ctx.includes('Files it had changed so far:'), 'labels the files-changed line');
    // The in-progress transcript is present in order — the whole point vs repair.
    assert(ctx.includes('[user]\nAdd jest tests for parser.ts'), 'the user turn leads the transcript');
    assert(ctx.includes('[tool: read_file]\nsrc/parser.ts'), 'tool messages carry their tool name');
    assert(ctx.includes('The off-by-one is on line 42'), 'every assistant message is present, not just the last');
    assert(ctx.includes('[tool: write_file]\nCreated src/parser.test.ts'), 'the in-progress work (last action) is kept');
    // The header names this as a RESUME (stronger than repair) and tells it to continue.
    assert(ctx.includes('RESUME'), 'marks the block as a resume');
    assert(ctx.includes('CONTINUE where it left off'), 'tells the resumed sub-agent to continue, not restart');
    assert(ctx.includes('Previous sub-agent id: sub-123'), 'names the previous attempt');
}

console.log('buildResumeContext — handles no files changed and no user task gracefully');
{
    const ctx = buildResumeContext({
        prevId: 'sub-456',
        entries: [{ role: 'assistant', content: 'Working…' }],
        filesChanged: [],
    });
    assert(ctx.includes('(no task message found)'), 'falls back to a no-task marker when there is no user turn');
    assert(ctx.includes('(none recorded)'), 'falls back to a no-files marker');
}

console.log('buildResumeContext — serializes tool entries with their tool name, user/assistant with their role');
{
    const ctx = buildResumeContext({
        prevId: 'sub-789',
        entries: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: 'thinking' },
            { role: 'tool', content: 'result-body', toolName: 'edit_file' },
            { role: 'tool', content: 'no-name-result' },
        ],
        filesChanged: [],
    });
    assert(ctx.includes('[user]\ngo'), 'user entry is [user]\\n<content>');
    assert(ctx.includes('[assistant]\nthinking'), 'assistant entry is [assistant]\\n<content>');
    assert(ctx.includes('[tool: edit_file]\nresult-body'), 'named tool entry is [tool: <name>]\\n<content>');
    assert(ctx.includes('[tool: tool]\nno-name-result'), 'a tool entry with no name falls back to [tool: tool]');
}

console.log('buildResumeContext — a runaway transcript is capped, keeping the MOST RECENT (in-progress) state');
{
    // A failed agent's in-progress state is at the END (where it was working when
    // it died), so the cap must preserve the tail, not the head.
    const entries: { role: 'user' | 'assistant' | 'tool'; content: string; toolName?: string }[] = [
        { role: 'user', content: 'the original task (early — should be in the header even if trimmed from the tail)' },
    ];
    for (let i = 0; i < 2000; i += 1) {
        entries.push({ role: 'assistant', content: `old-step-${i}-${'x'.repeat(40)}` });
    }
    // The LAST entry is the in-progress state — it MUST survive the cap.
    entries.push({ role: 'assistant', content: 'IN-PROGRESS-MARKER-the-very-last-thing-it-was-doing' });
    const ctx = buildResumeContext({ prevId: 'sub-cap', entries, filesChanged: ['src/a.ts'] });
    assert(ctx.includes('earlier messages truncated'), 'marks the truncation');
    assert(ctx.includes('IN-PROGRESS-MARKER-the-very-last-thing-it-was-doing'), 'the MOST RECENT (in-progress) state is kept');
    // The original task is still surfaced in the HEADER even when the tail cap
    // dropped it from the transcript body — so a trimmed resume still names the goal.
    assert(ctx.includes('the original task (early'), 'the task header survives even when the transcript tail is trimmed');
    // The whole block stays bounded.
    assert(ctx.length < MAX_RESUME_CONTEXT_CHARS + 4000, 'the block stays bounded');
    // And the dropped early body is NOT in the transcript portion.
    assert(!ctx.includes('old-step-0-'), 'early body that exceeded the cap is dropped from the transcript');
}

console.log('buildResumeContext — a small transcript is carried in full (no truncation marker)');
{
    const ctx = buildResumeContext({
        prevId: 'sub-small',
        entries: [
            { role: 'user', content: 'tiny task' },
            { role: 'assistant', content: 'done' },
        ],
        filesChanged: [],
    });
    assert(!ctx.includes('earlier messages truncated'), 'no truncation marker for a small transcript');
    assert(ctx.includes('[user]\ntiny task'), 'the full small transcript is carried');
}

console.log('resumeContext.test.ts — all assertions passed');