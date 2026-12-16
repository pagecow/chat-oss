// Run: npx tsx src/lib/mcpGuard.test.ts
//
// Locks the headless-MCP grant rule: a headless run may make an MCP call without
// a prompt ONLY when the capability is declared AND the user has an ALWAYS
// grant for the scope. The consent already happened at install/first-use; a
// closed Connect app's headless calls reuse it. Visible runs prompt as usual
// (this rule only short-circuits the headless "cannot prompt" dead-end).

import assert from 'node:assert/strict';
import { headlessMcpAllowed } from './mcpGuard';

let failures = 0;
const eq = (got: boolean, want: boolean, msg: string) => {
    try {
        assert.equal(got, want, msg);
        console.log(`  ✓ ${msg}`);
    } catch (e) {
        console.log(`  ✗ ${msg}`);
        console.log(`    ${(e as Error).message}`);
        failures += 1;
    }
};

console.log('headlessMcpAllowed — the grant rule');
eq(headlessMcpAllowed(true, true), true, 'granted + declared → proceed (consent already happened)');
eq(headlessMcpAllowed(false, true), false, 'declared but no grant → refuse (cannot prompt headless)');
eq(headlessMcpAllowed(true, false), false, 'grant but capability not declared → refuse');
eq(headlessMcpAllowed(false, false), false, 'neither → refuse');

if (failures > 0) {
    console.log(`\n${failures} mcpGuard assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll mcpGuard tests passed.');