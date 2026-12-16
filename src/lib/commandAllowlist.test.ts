// Unit tests for the command allowlist helpers, focused on the sub-agent
// default allowlist added to give background sub-agents a broader set of safe
// commands without a human to approve each one.
//
// Run: npx tsx src/lib/commandAllowlist.test.ts

import { isSubagentDefaultAllowed, isCommandAllowed, commandSegments } from './commandAllowlist';
import { mutativeCommandReason } from './commandSafety';
import { createAsserts } from '../code/turn/testContext';

const { eq, done } = createAsserts();

console.log('isSubagentDefaultAllowed — read-only inspection commands');
{
    eq(isSubagentDefaultAllowed('ls -la'), true, 'ls');
    eq(isSubagentDefaultAllowed('cat src/index.ts'), true, 'cat');
    eq(isSubagentDefaultAllowed('grep -rn "foo" src/'), true, 'grep');
    eq(isSubagentDefaultAllowed('find . -name "*.ts"'), true, 'find');
    eq(isSubagentDefaultAllowed('wc -l file.txt'), true, 'wc');
    eq(isSubagentDefaultAllowed('head -n 20 file'), true, 'head');
    eq(isSubagentDefaultAllowed('tail -n 20 file'), true, 'tail');
    eq(isSubagentDefaultAllowed('sed -n "1,10p" file'), true, 'sed (read-only use)');
    eq(isSubagentDefaultAllowed('awk "{print $1}" file'), true, 'awk');
    eq(isSubagentDefaultAllowed('which node'), true, 'which');
    eq(isSubagentDefaultAllowed('file src/main.ts'), true, 'file');
    eq(isSubagentDefaultAllowed('stat src/main.ts'), true, 'stat');
    eq(isSubagentDefaultAllowed('diff a.txt b.txt'), true, 'diff');
    eq(isSubagentDefaultAllowed('echo hello'), true, 'echo');
    eq(isSubagentDefaultAllowed('pwd'), true, 'pwd');
    eq(isSubagentDefaultAllowed('env'), true, 'env');
    eq(isSubagentDefaultAllowed('whoami'), true, 'whoami');
    eq(isSubagentDefaultAllowed('date'), true, 'date');
    eq(isSubagentDefaultAllowed('uname -a'), true, 'uname');
}

console.log('isSubagentDefaultAllowed — common project tooling');
{
    eq(isSubagentDefaultAllowed('npm test'), true, 'npm');
    eq(isSubagentDefaultAllowed('npx tsc --noEmit'), true, 'npx');
    eq(isSubagentDefaultAllowed('cargo build'), true, 'cargo');
    eq(isSubagentDefaultAllowed('rustc --version'), true, 'rustc');
    eq(isSubagentDefaultAllowed('python script.py'), true, 'python');
    eq(isSubagentDefaultAllowed('python3 -c "print(1)"'), true, 'python3');
    eq(isSubagentDefaultAllowed('node -e "console.log(1)"'), true, 'node');
    eq(isSubagentDefaultAllowed('pip --version'), true, 'pip');
    eq(isSubagentDefaultAllowed('pip3 --version'), true, 'pip3');
    eq(isSubagentDefaultAllowed('make all'), true, 'make');
    eq(isSubagentDefaultAllowed('cmake .'), true, 'cmake');
    eq(isSubagentDefaultAllowed('go build ./...'), true, 'go');
}

console.log('isSubagentDefaultAllowed — not in the set');
{
    eq(isSubagentDefaultAllowed('rm -rf build'), false, 'rm is not in the set (and is caught later by the risky gate)');
    eq(isSubagentDefaultAllowed('sudo ls'), false, 'sudo is not in the set');
    eq(isSubagentDefaultAllowed('brew install ripgrep'), false, 'brew is not in the set');
    eq(isSubagentDefaultAllowed(''), false, 'empty');
    eq(isSubagentDefaultAllowed('   '), false, 'whitespace only');
}

console.log('isSubagentDefaultAllowed — compound commands need every segment allowlisted');
{
    eq(isSubagentDefaultAllowed('grep foo && ls'), true, 'two safe segments');
    eq(isSubagentDefaultAllowed('cd src && grep foo'), true, 'a trivial cd rides along');
    eq(isSubagentDefaultAllowed('grep foo && rm -rf /'), false, 'one unsafe segment taints the whole command');
    // This asserted `false` with the label "wait, npm IS in the set" — the author
    // spotted the conflict mid-write and left a failing assertion behind. `npm` is
    // in the set, so a first-token check passes it; the note below is the contract.
    eq(isSubagentDefaultAllowed('ls ; npm install'), true, 'every first token is in the set (npm included)');
    eq(mutativeCommandReason('npm install'), 'installs or removes packages', 'the mutative gate is what refuses it');
}
// Note on the last case: `npm` IS in the default set, so `npm install` passes
// isSubagentDefaultAllowed. The mutative gate in shellHandler.ts (not this
// function) is what denies `npm install`. This function only checks the
// first-token membership; the risky/mutative classification is a separate,
// later gate. Verify that contract directly:
{
    eq(isSubagentDefaultAllowed('npm install lodash'), true, 'npm install passes the first-token allowlist check');
    eq(isSubagentDefaultAllowed('rm -rf / && ls'), false, 'rm taints the compound even though ls is safe');
}

console.log('commandSegments + isCommandAllowed — unchanged behavior');
{
    eq(commandSegments('cd x && git diff').length, 2, 'splits on &&');
    eq(isCommandAllowed('git status', ['git *']), true, 'git * still matches');
    eq(isCommandAllowed('npm install', ['git *']), false, 'npm is not covered by git *');
}

done('commandAllowlist');