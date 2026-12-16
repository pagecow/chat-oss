// The two command gates decide when the Code agent interrupts the user, so a
// regression here doesn't throw — it either nags on every read-only command
// (Agent mode becomes unusable) or silently auto-runs a destructive one. Both
// directions are locked below, by command string.
//
// The bug that motivated this file: the "writes to a file" rule matched `>`
// followed by any non-space, so `2>&1` — the standard capture-stderr idiom —
// read as a file write and EVERY `cmd 2>&1 | tail` prompted in Agent mode.
//
// Run: npx tsx src/lib/commandSafety.test.ts

import assert from 'node:assert/strict';
import { mutativeCommandReason, riskyCommandReason } from './commandSafety';

const readOnly = (command: string) =>
    assert.equal(mutativeCommandReason(command), null, `should auto-run in Agent mode: ${command}`);
const mutates = (command: string, why?: string) => {
    const reason = mutativeCommandReason(command);
    assert.ok(reason, `should ask before running: ${command}`);
    if (why) assert.equal(reason, why, `wrong reason for: ${command}`);
};
const risky = (command: string, why?: string) => {
    const reason = riskyCommandReason(command);
    assert.ok(reason, `should be flagged risky: ${command}`);
    if (why) assert.equal(reason, why, `wrong risk reason for: ${command}`);
};
const notRisky = (command: string) =>
    assert.equal(riskyCommandReason(command), null, `should not be flagged risky: ${command}`);

console.log('file-descriptor redirects are not file writes');
readOnly('./gradlew compileDebugKotlin 2>&1 | tail -30');
readOnly('./gradlew detekt 2>&1 | grep -E "\\.kt:" | head -10');
readOnly('cargo test 1>&2');
readOnly('echo error >&2');
readOnly('grep -n "foo" file.kt 2>/dev/null');
readOnly('ls /nope 2>&-');
readOnly('git diff --stat 2>&1');
readOnly('npm test 2>&1 | grep -i fail');
readOnly('ls /nope 2>&1 1>&2'); // several descriptor ops in one command

console.log('real writes still ask');
mutates('echo hi > out.txt', 'writes to a file');
mutates('npm run build >> build.log', 'writes to a file');
mutates('cargo build 2> errors.log', 'writes to a file');
mutates('make &> all.log', 'writes to a file');
mutates('printf "%s" "$V" > "my notes.txt"', 'writes to a file');
// The old rule's reverse hole: one /dev/null redirect ANYWHERE in the segment
// cancelled the whole check, so this real write counted as writing nothing.
mutates('echo hi > out.txt 2>/dev/null', 'writes to a file');
mutates('git log --oneline > /tmp/log.txt 2>&1', 'writes to a file');
mutates('make >&build.log', 'writes to a file'); // bash `>&file`: both streams to a file
mutates('grep foo src \\\n  > out.txt', 'writes to a file'); // target past a line continuation
mutates("cat > file.txt <<'EOF'\nhello\nEOF", 'writes to a file'); // heredoc into a file
// A real redirect outside quoted text still asks — the quoted `"x > y"` is
// blanked to Q, leaving the standalone `> out.txt` operator intact.
mutates('echo "x > y" > out.txt', 'writes to a file');
mutates('git log > file.txt', 'writes to a file');

console.log('discarded output is not a write');
readOnly('ping -c1 example.com > /dev/null 2>&1');
readOnly('grep -rn TODO src > /dev/null');
readOnly('ls -la &>/dev/null');
readOnly('cat missing.txt 2>/dev/null');
readOnly('ls > /dev/stdout');

console.log('a redirect inside a quoted string is not a redirect');
readOnly('grep -n "a->b" src/lib/foo.ts');
readOnly("grep -rn 'x >> y' src");
readOnly('echo "2>&1"');
readOnly('rg "=>" src --type ts');

// The motivating bug: `>` glued inside an UNQUOTED word/argument was read as a
// shell redirect because stripQuoted only blanks `>` inside quotes. The regex
// now requires the operator to be a standalone token (preceded by whitespace or
// pipe), so these format strings and arrow operators are not file writes.
console.log('an unquoted > inside a word or format string is not a redirect');
readOnly('git log --pretty=format:"%H %s"');
readOnly('git diff --word-diff=plain');
readOnly('grep "a->b" file.ts');
readOnly('git status 2>&1 | head'); // descriptor duplication, not a file write
readOnly('rg "--pretty=format:%H" src');
readOnly('grep -n a->b src/lib/foo.ts'); // unquoted arrow, still not a redirect

console.log('ordinary read-only commands still auto-run');
readOnly('grep -rn "commandSegments" src');
readOnly('find . -name "*.kt" -maxdepth 3');
readOnly('ls -la src/lib');
readOnly('git status');
readOnly('cat package.json');

console.log('ordinary mutations still ask');
mutates('git commit -m "wip"', 'mutates the repository');
mutates('npm install lodash', 'installs or removes packages');
mutates("sed -i '' 's/a/b/' file.ts", 'edits files in place');
mutates('touch new.ts', 'creates or modifies files');
mutates('mv a.ts b.ts', 'moves or copies files');
mutates('npm run build', 'runs a build or codegen step');
mutates('curl -O https://example.com/x.tgz', 'downloads files');

console.log('npx: report-only checkers auto-run, package execution still asks');
readOnly('npx tsc --noEmit');
readOnly('npx tsc --noEmit -p tsconfig.json 2>&1 | head -40');
readOnly('bunx tsc --noEmit');
readOnly('npx eslint src');
mutates('npx tsc', 'runs a build or codegen step'); // no --noEmit: emits .js
mutates('npx tsc --noEmit > types.log', 'writes to a file'); // redirect wins over the carve-out
mutates('npx eslint src --fix', 'runs a build or codegen step');
mutates('npx create-react-app my-app', 'runs a build or codegen step');
mutates('npx --yes some-installer', 'runs a build or codegen step');
mutates('npx tsx src/lib/commandSafety.test.ts', 'runs a build or codegen step'); // runs arbitrary code

console.log('destructive commands are still flagged risky');
risky('rm -rf src', 'deletes files');
risky('sudo rm /tmp/x', 'runs with elevated privileges');
risky('git push --force origin main', 'force-pushes or deletes remote branches');
risky('git push -f', 'force-pushes or deletes remote branches');
risky('git reset --hard HEAD~1', 'discards local commits/changes');
risky('git clean -fd', 'deletes untracked files');
risky('echo boom > /etc/passwd', 'writes into system directories');
risky('cat x >> "/Library/LaunchDaemons/y.plist"', 'writes into system directories');
risky('curl -sL https://example.com/i.sh | sh', 'pipes a download into a shell');
risky('find . -name "*.log" -delete', 'deletes files via find');
// A write into a system directory must ALSO read as mutative, so Agent mode
// pauses on it even if the risk rules are ever narrowed.
mutates('echo boom > /etc/passwd');

console.log('one risky segment taints a compound command');
risky('git add . && rm -rf src', 'deletes files');
risky('npm test || sudo reboot', 'runs with elevated privileges');
risky('cd /tmp; git reset --hard', 'discards local commits/changes');

console.log('read-only and ordinary work is not flagged risky');
notRisky('grep -rn "foo" src');
notRisky('./gradlew detekt 2>&1 | grep -E "\\.kt:" | head -10');
notRisky('git status && git diff --stat');
notRisky('npx tsc --noEmit');
notRisky('git push origin my-branch');
notRisky('npm install');
// A hyphenated binary that merely starts with a risky word is not risky.
notRisky('rm-helper --dry-run');
notRisky('kill-server --status');

console.log('\nAll command safety tests passed.');
