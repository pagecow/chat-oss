// Run: npx tsx src/code/ideChatLayout.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const section = readFileSync(join(process.cwd(), 'src/code/CodeSection.tsx'), 'utf8');
const pane = readFileSync(join(process.cwd(), 'src/code/CodeChatPane.tsx'), 'utf8');
const css = readFileSync(join(process.cwd(), 'src/code/ide.css'), 'utf8');
let passed = 0;
const ok = (name: string, condition: boolean) => {
    assert.ok(condition, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};

// The narrow IDE chat must not host large floating work cards. These are render
// gates (not visibility CSS), so hidden cards cannot intercept pointer events.
ok('Background work is not mounted in IDE view', /view === 'chat' && !fullScreen && !ideMode && bgTaskCount > 0/.test(section));
ok('Orchestrator is not mounted in IDE view', /!effectiveCreateMode && !ideMode && view === 'chat' && engine\.mode === 'orchestrate'/.test(section));
ok('suggested-task corner cards are not mounted in IDE view', /activeEngine\.proposedTasks\.length > 0 && !ideMode && !rightOpen/.test(section));
ok('Agent view keeps all three floating surfaces', !/\.code-shell--ide[^{]*\.code-task-chips\s*\{[^}]*display:\s*none/.test(css));

// No information is lost: the transcript already renders the run state and names
// background work inline, without any additional overlay container.
ok('the chat keeps its inline Working indicator', pane.includes('<WorkingIndicator'));
ok('the chat keeps named background-task waiting rows', pane.includes('<BackgroundTasksWait'));

// Earlier prompts are ordinary rows in IDE; Agent view's sticky reading prompt is
// deliberately left alone. The harness also checks the computed position.
ok('IDE user prompts have static positioning', /\.code-shell--ide \.code-chat-messages \.turn \.msg\.user\s*\{[^}]*position:\s*static/.test(css));
ok('the static rule also clears sticky stacking', /\.code-shell--ide \.code-chat-messages \.turn \.msg\.user\s*\{[^}]*z-index:\s*auto/.test(css));

console.log(`\nideChatLayout: ${passed} checks passed`);
