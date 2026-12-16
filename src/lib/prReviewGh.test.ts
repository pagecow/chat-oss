// Run: npx tsx src/lib/prReviewGh.test.ts
//
// The transport layer. Three things here fail SILENTLY in production if wrong:
//   • quoting — single quotes are literal under cmd.exe, so a command that works on
//     the dev's Mac is garbage on Windows (and a PR link is attacker-supplied text);
//   • JSON-stream parsing — `gh api --paginate` joins array pages but prints object
//     pages back to back, and one unbalanced brace in a comment body must not
//     derail the scan;
//   • failure classification — "not signed in" and "private repo, no access" are
//     different fixes, and mixing them up sends the user to the wrong place.

import assert from 'node:assert/strict';
import {
    classifyGhFailure,
    commitPath,
    contentsPath,
    encodeContentsPath,
    ghApiCommand,
    ghMissingMessage,
    ghRunLogCommand,
    ghVersionCommand,
    githubErrorMessage,
    isCommandNotFound,
    issuePath,
    parseJsonArray,
    parseJsonObject,
    parseJsonStream,
    pullPath,
    quoteArg,
    safeRepoPath,
    withToolPath,
    type GhExecResult,
} from './prReviewGh';
import type { PrRef } from './prReviewRef';

let n = 0;
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const throws = (fn: () => unknown, pattern: RegExp | ErrorConstructor, msg: string): void => {
    assert.throws(fn, pattern, msg);
    n += 1;
};

const ref: PrRef = { host: 'github.com', owner: 'hope-media-group', repo: 'hmg-users-service', number: 85 };

// ── quoting ─────────────────────────────────────────────────────────────────
eq(quoteArg('plain', 'macos'), "'plain'", 'POSIX single-quotes');
eq(quoteArg("it's", 'linux'), "'it'\\''s'", 'POSIX escapes an apostrophe');
eq(quoteArg('a "b" c', 'macos'), `'a "b" c'`, 'POSIX leaves double quotes alone');
eq(quoteArg('plain', 'windows'), '"plain"', 'cmd double-quotes (single quotes are LITERAL there)');
eq(quoteArg('say "hi"', 'windows'), '"say ""hi"""', 'cmd doubles an embedded quote');
eq(quoteArg('$HOME `id` $(id) ;rm', 'macos'), `'$HOME \`id\` $(id) ;rm'`, 'POSIX single quotes neutralise $ ` ; and subshells');

// ── PATH prefix ─────────────────────────────────────────────────────────────
eq(withToolPath('gh --version', 'windows'), 'gh --version', 'Windows inherits the full PATH');
ok(withToolPath('gh x', 'macos').startsWith('export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; '), 'macOS gets Homebrew on PATH');
ok(withToolPath('gh x', 'linux').includes('/home/linuxbrew/.linuxbrew/bin'), 'Linux gets linuxbrew');
eq(ghVersionCommand('windows'), 'gh --version', 'the install probe');

// ── gh api commands ─────────────────────────────────────────────────────────
{
    const posix = ghApiCommand(pullPath(ref), {}, 'windows');
    eq(posix, 'gh api "repos/hope-media-group/hmg-users-service/pulls/85"', 'a plain GET on Windows');
    const mac = ghApiCommand(pullPath(ref, '/files?per_page=100'), { paginate: true }, 'macos');
    eq(
        mac,
        `export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; gh api --paginate 'repos/hope-media-group/hmg-users-service/pulls/85/files?per_page=100'`,
        'a paginated GET on macOS',
    );
    const post = ghApiCommand(pullPath(ref, '/reviews'), { method: 'POST', inputFile: '/Users/me/Library/Application Support/x/payload.json', headers: ['Accept: application/vnd.github+json', 'Content-Type: application/json'] }, 'linux');
    ok(post.includes("--method POST") && post.includes("--input '/Users/me/Library/Application Support/x/payload.json'"), 'a body file with spaces in its path is quoted');
    ok(post.includes("-H 'Content-Type: application/json'"), 'headers are quoted');
    const win = ghApiCommand('graphql', { method: 'POST', fields: { query: 'query($o:String!){x}' }, typedFields: { n: 85 } }, 'windows');
    ok(win.includes('-f "query=query($o:String!){x}"') && win.includes('-F "n=85"'), 'GraphQL fields: strings via -f, numbers via -F, double-quoted for cmd');
    const ghe = ghApiCommand('user', { host: 'git.corp.example.com' }, 'macos');
    ok(ghe.includes("--hostname 'git.corp.example.com'"), 'an Enterprise host is passed through');
    ok(!ghApiCommand('user', { host: 'github.com' }, 'macos').includes('--hostname'), 'github.com needs no --hostname');
    throws(() => ghApiCommand('user', { host: 'evil.com;rm -rf ~' }, 'macos'), /Refusing/, 'a hostile host is refused');
    throws(() => ghApiCommand('user', { fields: { 'a b': 'x' } }, 'macos'), /Invalid gh field/, 'a hostile field name is refused');
    ok(ghApiCommand('x', { method: 'GET' }, 'windows') === 'gh api "x"', 'an explicit GET adds no flag');
}

// ── run logs ────────────────────────────────────────────────────────────────
{
    const cmd = ghRunLogCommand(ref, 123, 456, 'windows');
    eq(cmd, 'gh run view 123 --repo "hope-media-group/hmg-users-service" --job 456 --log-failed', 'a job log command');
    ok(!ghRunLogCommand(ref, 123, null, 'windows').includes('--job'), 'no job id, no --job');
    const ghe = ghRunLogCommand({ ...ref, host: 'git.corp.example.com' }, 1, null, 'macos');
    ok(ghe.includes("GH_HOST='git.corp.example.com' gh run view"), 'an Enterprise run view sets GH_HOST (gh run has no --hostname)');
    const gheWin = ghRunLogCommand({ ...ref, host: 'git.corp.example.com' }, 1, null, 'windows');
    ok(gheWin.startsWith('set "GH_HOST=git.corp.example.com" && gh run view'), 'and so does Windows, in cmd syntax');
}

// ── REST paths and contents encoding ────────────────────────────────────────
eq(pullPath(ref), 'repos/hope-media-group/hmg-users-service/pulls/85', 'pull path');
eq(issuePath(ref, '/comments'), 'repos/hope-media-group/hmg-users-service/issues/85/comments', 'issue path');
eq(commitPath(ref, 'abc', '/check-runs'), 'repos/hope-media-group/hmg-users-service/commits/abc/check-runs', 'commit path');
eq(encodeContentsPath('src/routes/[id]/$layout.svelte'), 'src/routes/%5Bid%5D/%24layout.svelte', 'brackets and $ are encoded, slashes kept');
eq(encodeContentsPath('docs/my file #1.md'), 'docs/my%20file%20%231.md', 'spaces and # are encoded');
eq(contentsPath(ref, 'a/b c.ts', 'f'.repeat(40)), `repos/hope-media-group/hmg-users-service/contents/a/b%20c.ts?ref=${'f'.repeat(40)}`, 'contents path pins the ref');

// ── repo path safety ────────────────────────────────────────────────────────
{
    const good = safeRepoPath('./src/a.ts', 'macos');
    ok(good.ok && good.path === 'src/a.ts', 'a leading ./ is stripped');
    ok(safeRepoPath('/src/a.ts', 'macos').ok, 'a leading / is stripped');
    ok(safeRepoPath('routes/$userId.tsx', 'macos').ok && safeRepoPath('routes/$userId.tsx', 'windows').ok, 'Remix-style $ paths are fine (quoted, not expanded)');
    ok(!safeRepoPath('', 'macos').ok, 'empty is refused');
    ok(!safeRepoPath('a/../b', 'macos').ok, 'traversal is refused');
    ok(!safeRepoPath('a\u0000b', 'macos').ok && !safeRepoPath('a\nb', 'macos').ok, 'control characters are refused');
    ok(!safeRepoPath('a`id`b', 'macos').ok, 'a backtick is refused');
    ok(!safeRepoPath('100%/x', 'windows').ok && safeRepoPath('100%/x', 'macos').ok, 'cmd.exe % expansion is refused on Windows only');
}

// ── the JSON stream ─────────────────────────────────────────────────────────
eq(parseJsonStream('[1,2][3]'), [[1, 2], [3]], 'back-to-back arrays');
eq(parseJsonStream('{"a":1}\n{"b":2}\n'), [{ a: 1 }, { b: 2 }], 'object pages printed one per line');
eq(parseJsonStream('  [ {"x":"}"} , {"y":"]"} ]  '), [[{ x: '}' }, { y: ']' }]], 'brackets inside strings do not close anything');
eq(parseJsonStream('{"s":"a \\"quoted\\" } word"}'), [{ s: 'a "quoted" } word' }], 'escaped quotes inside strings');
eq(parseJsonStream('"x" 12 true null'), ['x', 12, true, null], 'bare scalars');
eq(parseJsonStream(''), [], 'empty output');
throws(() => parseJsonStream('{"a":'), /Unbalanced/, 'a truncated document throws');
throws(() => parseJsonStream('gh: Not Found (HTTP 404)'), SyntaxError, 'an error message on stdout throws');
eq(parseJsonArray('[{"id":1}][{"id":2},{"id":3}]').length, 3, 'array pages flatten into one list');
eq(parseJsonArray('{"id":1}{"id":2}').length, 2, 'object pages count as items');
eq(parseJsonObject('[1]{"login":"x"}'), { login: 'x' }, 'the first object wins');
eq(parseJsonObject('[]'), null, 'no object → null');

// ── failures ────────────────────────────────────────────────────────────────
const fail = (stderr: string, stdout = '', exit_code = 1, timed_out = false): GhExecResult => ({ stderr, stdout, exit_code, timed_out });
{
    ok(isCommandNotFound(fail('sh: gh: command not found', '', 127)), 'sh: exit 127');
    ok(isCommandNotFound(fail("'gh' is not recognized as an internal or external command", '', 9009)), 'cmd: 9009');
    ok(!isCommandNotFound(fail('gh: Not Found (HTTP 404)')), 'a 404 is not a missing binary');
    eq(classifyGhFailure(fail('sh: gh: command not found', '', 127), 'macos').kind, 'missing', 'missing → missing');
    ok(classifyGhFailure(fail('', '', 127), 'macos').message.includes('brew install gh'), 'the macOS fix names brew');
    ok(ghMissingMessage('windows').includes('winget install GitHub.cli'), 'the Windows fix names winget');
    ok(ghMissingMessage('linux').includes('cli.github.com'), 'the Linux fix names the site');

    const auth = classifyGhFailure(fail('To get started with GitHub CLI, please run:  gh auth login'), 'macos');
    eq(auth.kind, 'unauthenticated', 'not signed in');
    ok(/gh auth login/.test(auth.message), 'and tells the user the command');
    eq(classifyGhFailure(fail('gh: Bad credentials (HTTP 401)', '{"message":"Bad credentials"}'), 'macos').kind, 'unauthenticated', '401 is an auth problem');

    const nf = classifyGhFailure(fail('gh: Not Found (HTTP 404)', '{"message":"Not Found"}'), 'macos', 'GitHub');
    eq(nf.kind, 'not_found', '404');
    ok(/cannot see it/.test(nf.message) && /private repo/.test(nf.message), 'a 404 explains the private-repo case');

    const forbidden = classifyGhFailure(fail('gh: Resource protected by organization SAML enforcement (HTTP 403)', '{"message":"Resource protected by organization SAML enforcement."}'), 'macos');
    eq(forbidden.kind, 'forbidden', '403');
    ok(/SSO/.test(forbidden.message), 'the SAML fix is named');
    eq(classifyGhFailure(fail('gh: API rate limit exceeded for user ID 1 (HTTP 403)', '{"message":"API rate limit exceeded"}'), 'macos').kind, 'rate_limited', 'a 403 that is a rate limit');

    const validation = classifyGhFailure(
        fail('gh: Unprocessable Entity (HTTP 422)', '{"message":"Unprocessable Entity","errors":["Can not approve your own pull request"]}'),
        'macos',
    );
    eq(validation.kind, 'validation', '422');
    ok(/Can not approve your own pull request/.test(validation.message), "GitHub's own explanation is passed through");

    eq(classifyGhFailure(fail('dial tcp: lookup api.github.com: no such host'), 'macos').kind, 'network', 'DNS failure');
    eq(classifyGhFailure(fail('', '', -1, true), 'macos').kind, 'timeout', 'a killed command');
    const other = classifyGhFailure(fail('something odd happened', '', 3), 'macos');
    eq(other.kind, 'other', 'anything else');
    ok(/something odd happened/.test(other.message), 'with the tail of stderr');

    eq(githubErrorMessage('{"message":"Validation Failed","errors":[{"message":"line must be part of the diff"}]}'), 'Validation Failed — line must be part of the diff', 'message + structured errors');
    eq(githubErrorMessage('not json'), undefined, 'non-JSON bodies give nothing');
}

console.log(`prReviewGh: ${n} assertions passed.`);
