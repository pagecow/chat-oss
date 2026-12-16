// Run: npx tsx src/code/turn/mergeFocus.test.ts
//
// When does a worktree merge follow the user into a Merge agent's conversation, and
// when does it stay in the background? See turn/mergeFocus.ts for the 2026-10
// incident (a sub-agent's merge conflict yanked the user into another repo's project).

import { mergeStaysInBackground } from './mergeFocus';

let failures = 0;
const eq = (actual: unknown, expected: unknown, label: string): void => {
    if (actual === expected) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label} (got ${String(actual)}, want ${String(expected)})`);
    }
};

console.log('mergeFocus — the full truth table');
eq(mergeStaysInBackground({ isSubagent: false, isActiveChat: true }), false, 'the user asked, in the chat they are looking at → follow them to the Merge agent');
eq(mergeStaysInBackground({ isSubagent: false, isActiveChat: false }), true, 'a chat the user has navigated away from → background (do not yank them back)');
eq(mergeStaysInBackground({ isSubagent: true, isActiveChat: true }), true, 'an autonomous sub-agent → background even if its chat is open (there is no user behind it)');
eq(mergeStaysInBackground({ isSubagent: true, isActiveChat: false }), true, 'a sub-agent the user is not looking at → background');

if (failures > 0) {
    console.error(`\n${failures} mergeFocus assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll mergeFocus tests passed.');
