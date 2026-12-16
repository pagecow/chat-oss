// The dispatch loop's history-placeholder guard (v1.28.5) — the policy and its wiring.
//
// Run: npx tsx src/code/turn/historyPlaceholderGuard.test.ts
//
// historyPlaceholderRefusal decides; useChat.ts's tool loop calls it. The loop itself has no
// harness, so the last check pins the wiring by reading the source: WIP merges have silently
// dropped shipped code from main before (AGENTS.md golden rule 1), and a guard that is no
// longer called fails nothing else.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    historyPlaceholderRefusal,
    HISTORY_PLACEHOLDER_ESCALATE_AT,
    HISTORY_PLACEHOLDER_STOP_NOTICE,
} from './historyPlaceholderGuard';
import { ORCHESTRATOR_READ_ONLY_TOOLS } from './orchestratorGuard';
import { agedArgPlaceholder } from '../../lib/historyPlaceholder';

let failures = 0;
let count = 0;
const check = (name: string, fn: () => void): void => {
    count += 1;
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
};

const LEGACY = '…[elided stale content]';
const head = 'export function setupWorkspace(repo) {\n  const files = listFiles(repo);\n'.repeat(4);

console.log('historyPlaceholderGuard — refuse calls that would save a truncated copy');

check('a write that ends with the legacy marker is refused, with a result that says why', () => {
    const refused = historyPlaceholderRefusal('write_file', { path: 'a.js', content: `${head}${LEGACY}` });
    assert.ok(refused, 'refused');
    assert.match(refused.result, /^Error: write_file was NOT run — its "content" argument ends with "\[elided stale content\]"/);
    assert.match(refused.result, /Resend it with the complete text/);
    assert.match(refused.result, /what it saved is truncated/);
    assert.equal(refused.note, 'not run — its "content" argument ended with a history placeholder');
});

check('every kind of tool is covered, not just the file tools', () => {
    for (const [tool, key] of [
        ['edit_file', 'new_string'],
        ['append_memory', 'content'],
        ['run_command', 'command'],
        ['add_card', 'description'],
        ['add_comment', 'text'],
        ['spawn_subagent', 'instructions'],
        ['mcp_github_create_issue', 'body'],
    ]) {
        assert.ok(historyPlaceholderRefusal(tool, { [key]: `${head}${LEGACY}` }), `${tool} refused`);
    }
});

check('an imitation of the NEW placeholder is refused too', () => {
    const refused = historyPlaceholderRefusal('write_file', { path: 'a.js', content: agedArgPlaceholder(4000) });
    assert.ok(refused);
    assert.match(refused.result, /ends with "⟨omitted from history replay: 4,000 chars/);
});

check('nested arguments name the exact field', () => {
    const refused = historyPlaceholderRefusal('plan_board', {
        columns: [{ name: 'Todo', cards: [{ title: 't', description: `${head}${LEGACY}` }] }],
    });
    assert.match(refused?.result ?? '', /its "columns\[0\]\.cards\[0\]\.description" argument/);
});

check('every read-only tool is exempt — searching FOR the marker must keep working', () => {
    for (const tool of ORCHESTRATOR_READ_ONLY_TOOLS) {
        assert.equal(historyPlaceholderRefusal(tool, { query: '[elided stale content]', path: 'x' }), null, tool);
    }
    assert.ok(ORCHESTRATOR_READ_ONLY_TOOLS.has('search'), 'the exemption set still includes search');
});

check('controls: clean calls and mid-text mentions run', () => {
    assert.equal(historyPlaceholderRefusal('write_file', { path: 'a.js', content: head }), null);
    assert.equal(
        historyPlaceholderRefusal('edit_file', {
            path: 'src/lib/history.ts',
            old_string: 'aged[key] = `${value.slice(0, keepChars)}…[elided stale content]`;',
            new_string: 'aged[key] = agedArgPlaceholder(value.length);',
        }),
        null,
    );
    assert.equal(historyPlaceholderRefusal('run_command', { command: 'grep -rn "\\[elided stale content\\]" .' }), null);
});

check('the escalation fires once, on the third refusal, with a firm notice', () => {
    assert.equal(HISTORY_PLACEHOLDER_ESCALATE_AT, 3);
    assert.match(HISTORY_PLACEHOLDER_STOP_NOTICE, /Stop abbreviating/);
    assert.match(HISTORY_PLACEHOLDER_STOP_NOTICE, /split the work into several complete calls/);
});

check('wiring: useChat.ts refuses before every mode gate and handler, pairs one result, then skips', () => {
    const source = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const loopStart = source.indexOf('for (const [callIndex, call] of toolCalls.entries())');
    const decide = source.indexOf('historyPlaceholderRefusal(toolName, args)', loopStart);
    const firstModeGate = source.indexOf('if (isLaunchMode(run.mode) && !LAUNCH_ALLOWED_TOOLS.has(toolName))', loopStart);
    const firstHandler = source.indexOf('outcome = handleUpdatePlan(callContext)', loopStart);
    assert.ok(loopStart > 0, 'found the tool loop');
    assert.ok(decide > loopStart, 'the guard is called inside the tool loop');
    assert.ok(firstModeGate > decide && firstHandler > decide, 'it runs before the first mode gate and the first handler');
    const block = source.slice(decide, firstModeGate);
    assert.match(block, /toolResult\(placeholderRefused\.result, toolName\);/);
    assert.match(block, /editBreakMessages\.push\(HISTORY_PLACEHOLDER_STOP_NOTICE\)/);
    assert.match(block, /continue;/);
});

if (failures > 0) {
    console.error(`\n${failures} of ${count} historyPlaceholderGuard check(s) failed`);
    process.exit(1);
}
console.log(`\nall ${count} historyPlaceholderGuard checks passed`);
