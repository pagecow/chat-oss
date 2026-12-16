// Unit tests for the Code agent's pure turn helpers.
//
// Run: npx tsx src/code/codeTurnHelpers.test.ts
//
// These rules used to live inside useChat.ts, which imports the whole
// Tauri/Vite module graph — so they were untestable in a bare node process and
// AGENTS.md's claim that endsWithOpenQuestion was "exported + tsx-unit-tested" was
// aspirational rather than true. codeTurnHelpers.ts is dependency-free (one
// type-only import), so it loads standalone and these now actually run.

import {
    createTitle,
    endsWithOpenQuestion,
    execTimeoutMs,
    optInt,
    readCallArgs,
    resolveProjectRoot,
} from './codeTurnHelpers';
import type { ToolCall } from '../lib/ollama';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('endsWithOpenQuestion — a Plan answer that still asks something is NOT a finished plan');
{
    // The Plan card's Approve button must not appear while questions are outstanding.
    assert(endsWithOpenQuestion('Here is the plan.\n\nWhich database should I use?'), 'trailing question mark');
    assert(
        endsWithOpenQuestion('Step 1.\n\nDo you want tests?\n\nI will start after that.'),
        'question in the second-to-last paragraph',
    );
    assert(endsWithOpenQuestion('The plan.\n\n**Questions:**\n- which port?'), 'explicit Questions: marker');
    assert(endsWithOpenQuestion('All set.\n\nDecisions for you: pick one.'), '"decisions for you" marker');
    // Negatives — these ARE finished plans and must get the Approve card.
    assert(!endsWithOpenQuestion('1. Add the route.\n\n2. Wire the handler.\n\n3. Ship it.'), 'plain numbered plan');
    assert(!endsWithOpenQuestion(''), 'empty string');
    assert(!endsWithOpenQuestion('   \n  '), 'whitespace only');
    assert(
        !endsWithOpenQuestion('Why this matters?\n\n' + 'Because.\n\n'.repeat(40) + 'Done. No more asks.'),
        'a question far from the tail does not count',
    );
}

console.log('resolveProjectRoot — a chip/chat belongs to the MAIN checkout, never a worktree folder');
{
    eq(resolveProjectRoot(null), null, 'null passes through');
    eq(resolveProjectRoot(undefined), null, 'undefined → null');
    eq(resolveProjectRoot(''), null, 'empty → null');
    eq(resolveProjectRoot('/Users/me/code/chat-oss'), '/Users/me/code/chat-oss', 'normal root unchanged');
    // The real bug this guards: a worktree path vanishes on merge, and starting a
    // chat bound to it let createWorktree build a worktree-of-a-worktree.
    eq(
        resolveProjectRoot('/Users/me/code/chat-oss/.chatoss/worktrees/chat-oss-a1b2c3d4'),
        '/Users/me/code/chat-oss',
        'worktree path walks back to the main checkout',
    );
    eq(
        resolveProjectRoot('/Users/me/code/chat-oss/.chatoss/worktrees/deep/nested'),
        '/Users/me/code/chat-oss',
        'extra segments below worktrees/ still resolve to the checkout',
    );
    // "worktrees" that is NOT preceded by .chatoss is an ordinary folder name.
    eq(
        resolveProjectRoot('/Users/me/worktrees/project'),
        '/Users/me/worktrees/project',
        'a plain "worktrees" folder is not treated as ours',
    );
    // Windows spellings — both arrive in practice: Rust/dialogs mint backslash
    // paths, git reports forward slashes. The '/'-only split used to make this
    // an identity on backslash paths and emit "/C:/proj" on forward-slash ones.
    eq(
        resolveProjectRoot('C:\\Users\\me\\code\\chat-oss\\.chatoss\\worktrees\\chat-oss-a1b2c3d4'),
        'C:/Users/me/code/chat-oss',
        'Windows backslash worktree path walks back to the main checkout',
    );
    eq(
        resolveProjectRoot('C:/Users/me/code/chat-oss/.chatoss/worktrees/chat-oss-a1b2c3d4'),
        'C:/Users/me/code/chat-oss',
        'Windows forward-slash worktree path keeps its drive (no bogus leading /)',
    );
    eq(
        resolveProjectRoot('C:\\Users\\me\\code\\chat-oss'),
        'C:\\Users\\me\\code\\chat-oss',
        'Windows normal root unchanged',
    );
}

console.log('execTimeoutMs — long builds get the generous cap, everything else 2 min');
{
    const TWO_MIN = 120_000;
    const THIRTY_MIN = 30 * 60 * 1000;
    eq(execTimeoutMs('git status'), TWO_MIN, 'git status');
    eq(execTimeoutMs('ls -la'), TWO_MIN, 'ls');
    eq(execTimeoutMs('npm run tauri build'), THIRTY_MIN, 'tauri build');
    eq(execTimeoutMs('cargo build --release'), THIRTY_MIN, 'cargo build');
    eq(execTimeoutMs('xcodebuild -scheme App'), THIRTY_MIN, 'xcodebuild');
    eq(execTimeoutMs('gh run watch'), THIRTY_MIN, 'gh run watch');
    eq(execTimeoutMs('npm ci'), THIRTY_MIN, 'npm ci');
    eq(execTimeoutMs('xcrun notarytool submit x.zip'), THIRTY_MIN, 'notarytool');
    // Case-insensitive, and must not fire on a mere substring of another word.
    eq(execTimeoutMs('CARGO_TEST=1 echo hi'), TWO_MIN, 'env var mentioning cargo is not a cargo build');
}

console.log('readCallArgs — providers send tool args as an object OR a JSON string');
{
    const call = (args: unknown): ToolCall => ({ function: { name: 'x', arguments: args } }) as unknown as ToolCall;
    eq(JSON.stringify(readCallArgs(call({ path: 'a.ts' }))), '{"path":"a.ts"}', 'object passes through');
    eq(JSON.stringify(readCallArgs(call('{"path":"a.ts"}'))), '{"path":"a.ts"}', 'JSON string is parsed');
    // Never throw on a malformed payload — a model WILL send broken JSON.
    eq(JSON.stringify(readCallArgs(call('{not json'))), '{}', 'bad JSON → {}');
    eq(JSON.stringify(readCallArgs(call(undefined))), '{}', 'missing → {}');
    eq(JSON.stringify(readCallArgs(call(42))), '{}', 'non-object non-string → {}');
}

console.log('optInt — a model may send a number as a string');
{
    eq(optInt({ n: 5 }, 'n'), 5, 'number');
    eq(optInt({ n: '5' }, 'n'), 5, 'numeric string');
    eq(optInt({ n: ' 7 ' }, 'n'), 7, 'padded numeric string');
    eq(optInt({ n: 5.9 }, 'n'), 5, 'truncates a float');
    eq(optInt({ n: 'abc' }, 'n'), undefined, 'non-numeric string');
    eq(optInt({ n: NaN }, 'n'), undefined, 'NaN');
    eq(optInt({ n: Infinity }, 'n'), undefined, 'Infinity');
    eq(optInt({}, 'n'), undefined, 'absent key');
}

console.log('createTitle — first-message chat titles');
{
    eq(createTitle(''), 'New chat', 'empty falls back');
    eq(createTitle('   '), 'New chat', 'whitespace falls back');
    eq(createTitle('Fix the login bug'), 'Fix the login bug', 'short title kept');
    eq(createTitle('a\n\nb   c'), 'a b c', 'whitespace collapsed');
    const long = createTitle('x'.repeat(100));
    eq(long.length, 48, 'long title capped at 48 chars');
    eq(long.endsWith('...'), true, 'long title ellipsized');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll codeTurnHelpers tests passed.');
