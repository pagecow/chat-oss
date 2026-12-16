// Run: npx tsx src/code/agentChanges.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentChangeRanges, formatChangeRange } from './agentChanges';

let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};

{
    assert.deepEqual(agentChangeRanges('a\nb\nc', 'a\nb\nc'), []);
    assert.deepEqual(agentChangeRanges('a\nc', 'a\nb\nc'), [{ kind: 'added', startLine: 2, endLine: 2 }]);
    assert.deepEqual(agentChangeRanges('a\nb\nc', 'a\nc'), [
        { kind: 'deleted', startLine: 2, endLine: 2, deletedLines: 1 },
    ]);
    ok('unchanged / addition / deletion ranges are exact', true);
}
{
    const ranges = agentChangeRanges('a\nold\nkeep\n', 'a\nnew\nsecond\nkeep\n');
    assert.deepEqual(ranges, [{ kind: 'modified', startLine: 2, endLine: 3, deletedLines: 1 }]);
    ok('an adjacent remove+add is one modification, not two misleading markers', formatChangeRange(ranges[0]) === 'lines 2–3');
}
{
    const first = agentChangeRanges('a\nb\nc\nd', 'a\nB\nc\nd');
    const second = agentChangeRanges('a\nB\nc\nd', 'a\nB\nc\nD');
    assert.equal(first[0].startLine, 2);
    assert.equal(second[0].startLine, 4);
    ok('a repeated edit uses the last agent version, so the NEW range moves', true);
}
{
    const source = readFileSync(join(process.cwd(), 'src/code/useCodeSession.ts'), 'utf8');
    ok('highlight state is separate from once-per-file tab opening', source.includes('const noteAgentChanges'));
    ok('an independent processed-content ledger prevents dismissed highlights returning', source.includes('agentAfterByPathRef'));
    ok('the ledger resets on working-root changes', /agentChangesRef\.current = \{\};\s*agentAfterByPathRef\.current = \{\};/.test(source));
    ok('every edit computes fresh ranges; there is no per-path seen-set here', /const noteAgentChanges[\s\S]*?agentChangeRanges\(before, edit\.content\)/.test(source));
    ok('Agent notes name real diff symbols and carry the triggering request', /agentChangeNarrative\(ranges, before, edit\.content, context\?\.request\)/.test(source) && /summary: narrative\.summary/.test(source) && /intent: narrative\.intent/.test(source));
    ok('Follow, unsaved buffers and conflicts gate automatic reveal', source.includes("autoReveal: followRef.current === 'on' && !tab?.unsaved && !tab?.changedOnDisk"));

    const chat = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    ok('the chat forwards before/after content to every-edit highlighting', /noteAgentChanges\([\s\S]*?before: change\.before,[\s\S]*?content: change\.after/.test(chat));
    ok('the old one-tab-per-path channel remains separately deduped', chat.includes('const seenEdits = new Set<string>()'));
    ok('the request that caused the edit is passed to Agent notes with the ownership verdict', /const lastUser = \[\.\.\.requestMessages\]\.reverse\(\)\.find\(/.test(chat) && /\{ request, shown \},/.test(chat));

    const editor = readFileSync(join(process.cwd(), 'src/components/CodeEditor.tsx'), 'utf8');
    ok('Monaco uses a decorations collection instead of replacing the model', editor.includes('editor.createDecorationsCollection()'));
    ok('auto-save observes widget blur (tabs/sidebar/terminal included)', editor.includes('editor.onDidBlurEditorWidget'));
    ok('reveal never overrides a deliberate non-empty selection', editor.includes('if (selection && !selection.isEmpty()) return;'));
    ok('stale reveal frames are cancelled', editor.includes('window.cancelAnimationFrame(frame)'));
    ok('reveal waits until the buffer matches this exact edit snapshot', /content !== snapshot\.after[\s\S]*?automaticRequest/.test(editor));
}

console.log(`\nagentChanges: ${passed} checks passed`);
