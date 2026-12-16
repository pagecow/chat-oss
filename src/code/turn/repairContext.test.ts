// Pins the repair-context builder (src/code/turn/repairContext.ts) — the block
// a repair sub-agent receives so it can see what the previous attempt already
// did instead of starting blind.
//
// Run: npx tsx src/code/turn/repairContext.test.ts

import assert from 'node:assert/strict';
import { buildRepairContext, MAX_REPAIR_REPORT_CHARS } from './repairContext';

console.log('buildRepairContext — carries the previous attempt\'s evidence');
{
    const ctx = buildRepairContext({
        prevId: 'sub-123',
        lastReport: 'I fixed the parser and added a test.',
        filesChanged: ['src/parser.ts', 'src/parser.test.ts'],
    });
    assert(ctx.includes('Previous sub-agent id: sub-123'), 'names the previous sub-agent');
    assert(ctx.includes('src/parser.ts'), 'lists the changed files');
    assert(ctx.includes('src/parser.test.ts'), 'lists the test file');
    assert(ctx.includes('I fixed the parser and added a test.'), 'carries the final report');
    assert(ctx.includes('Do not blindly redo work that already landed.'), 'tells the repair not to redo landed work');
}

console.log('buildRepairContext — handles an empty report and no files');
{
    const ctx = buildRepairContext({ prevId: 'sub-456', lastReport: '', filesChanged: [] });
    assert(ctx.includes('(no final report)'), 'falls back to a no-report marker');
    assert(ctx.includes('(none recorded)'), 'falls back to a no-files marker');
}

console.log('buildRepairContext — truncates a huge report so it cannot bloat the repair');
{
    const huge = 'x'.repeat(MAX_REPAIR_REPORT_CHARS + 500);
    const ctx = buildRepairContext({ prevId: 'sub-789', lastReport: huge, filesChanged: [] });
    assert(ctx.includes('…(truncated)'), 'marks the truncation');
    assert(!ctx.includes('x'.repeat(MAX_REPAIR_REPORT_CHARS + 100)), 'the full report is not carried');
    assert(ctx.length < MAX_REPAIR_REPORT_CHARS + 2000, 'the block stays bounded');
}

console.log('repairContext.test.ts — all assertions passed');
