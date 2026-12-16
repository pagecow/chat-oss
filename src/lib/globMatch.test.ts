// Unit tests for the dependency-free glob engine backing find_files (and, by
// extension, search_files' optional "glob" narrowing) — see
// src/code/turn/searchHandlers.ts.
//
// Run: npx tsx src/lib/globMatch.test.ts
//
// This file (and pathIgnore.ts, tested alongside it in pathIgnore.test.ts) was
// written by a previous session and had NO test coverage yet — these are its
// first tests. Focus areas per the module's own header: brace expansion
// (including nested groups), `**` across zero-or-more segments, basename-only
// matching for a pattern with no "/", and — because this repo ships on
// Windows too — a pattern or candidate spelled with backslashes must match
// exactly like its forward-slash equivalent.

import { createAsserts } from '../code/turn/testContext';
import { expandBraces, findMatchingFiles, matchesGlob } from './globMatch';

const { assert, eq, done } = createAsserts();

console.log('expandBraces — flat and nested groups');
{
    eq(expandBraces('foo.ts').join(','), 'foo.ts', 'no braces: unchanged, single-element array');
    eq(expandBraces('{a,b,c}').join(','), 'a,b,c', 'flat brace group');
    eq(expandBraces('*.{ts,tsx}').join(','), '*.ts,*.tsx', 'suffix preserved after the group');
    eq(expandBraces('{a,b}.{c,d}').join(','), 'a.c,a.d,b.c,b.d', 'two independent groups multiply out');
    eq(expandBraces('{a,{b,c}}').join(','), 'a,b,c', 'nested group splits on its own top-level comma');
    eq(expandBraces('pre{a,b}post').join(','), 'preapost,prebpost', 'prefix and suffix both preserved');
    eq(expandBraces('{unbalanced').join(','), '{unbalanced', 'an unbalanced brace is left as a literal, not thrown');
}

console.log('matchesGlob — a pattern with no "/" matches the basename at any depth');
{
    assert(matchesGlob('foo.test.ts', '*.test.ts'), 'root-level file matches');
    assert(matchesGlob('src/code/turn/searchHandlers.test.ts', '*.test.ts'), 'nested file matches too (basename rule)');
    assert(!matchesGlob('src/code/turn/searchHandlers.ts', '*.test.ts'), 'a non-matching basename does not match');
}

console.log('matchesGlob — a pattern containing "/" matches the whole relative path');
{
    assert(matchesGlob('src/lib/globMatch.ts', 'src/lib/*.ts'), 'one segment of *');
    assert(!matchesGlob('src/lib/turn/globMatch.ts', 'src/lib/*.ts'), 'a bare * does not cross a "/"');
    assert(matchesGlob('src/lib/turn/globMatch.ts', 'src/lib/**/*.ts'), '** crosses multiple segments');
    assert(matchesGlob('src/lib/globMatch.ts', 'src/lib/**/*.ts'), '** also matches ZERO segments in between');
    assert(matchesGlob('src/lib/globMatch.ts', 'src/**/globMatch.ts'), '** in the middle matches zero-or-more');
    assert(!matchesGlob('other/lib/globMatch.ts', 'src/**/globMatch.ts'), 'the fixed "src" prefix still must match');
}

console.log('matchesGlob — ? and character classes');
{
    assert(matchesGlob('a.ts', '?.ts'), '? matches exactly one character');
    assert(!matchesGlob('ab.ts', '?.ts'), '? does not match two characters');
    assert(matchesGlob('a1.ts', 'a[0-9].ts'), 'a character class range matches');
    assert(!matchesGlob('ax.ts', 'a[0-9].ts'), 'a character class range excludes what is not in range');
    assert(matchesGlob('ax.ts', 'a[!0-9].ts'), 'negated character class matches what is excluded');
}

console.log('matchesGlob — brace alternation combined with path matching');
{
    assert(matchesGlob('foo.ts', '*.{ts,tsx}'), 'brace alternation: matches the .ts branch');
    assert(matchesGlob('foo.tsx', '*.{ts,tsx}'), 'brace alternation: matches the .tsx branch');
    assert(!matchesGlob('foo.js', '*.{ts,tsx}'), 'brace alternation: does not match a third extension');
    assert(matchesGlob('src/a.ts', 'src/{a,b}.ts'), 'brace alternation inside a path pattern');
}

console.log('matchesGlob — Windows-style paths and patterns (AGENTS.md cross-platform rule)');
{
    // A pattern typed with backslashes (as a Windows user might paste from
    // Explorer) must match a POSIX candidate the same way the forward-slash
    // spelling would, and vice versa — both sides go through toPosix() first.
    assert(matchesGlob('src/code/turn/searchHandlers.ts', 'src\\code\\turn\\*.ts'), 'a backslash PATTERN matches a posix candidate');
    assert(matchesGlob('src\\code\\turn\\searchHandlers.ts', 'src/code/turn/*.ts'), 'a backslash CANDIDATE matches a posix pattern');
    assert(matchesGlob('src\\lib\\globMatch.ts', 'src/**/*.ts'), '** still crosses backslash-spelled segments');
    assert(matchesGlob('src\\lib\\globMatch.test.ts', '*.test.ts'), 'basename-only matching also works on a backslash candidate');
}

console.log('matchesGlob — leading "./" and "/" are normalized away');
{
    assert(matchesGlob('./src/a.ts', 'src/a.ts'), 'a leading "./" on the candidate is ignored');
    assert(matchesGlob('src/a.ts', './src/a.ts'), 'a leading "./" on the pattern is ignored');
    assert(matchesGlob('src/a.ts', '/src/a.ts'), 'a leading "/" on the pattern is ignored (not treated as filesystem root)');
}

console.log('findMatchingFiles — filters and preserves input order');
{
    const paths = ['src/a.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.tsx', 'README.md'];
    eq(findMatchingFiles(paths, '*.test.ts').join(','), 'src/b.test.ts,src/c.test.ts', 'only the matching files, original order preserved');
    eq(findMatchingFiles(paths, '*.md').join(','), 'README.md', 'a root-level match');
    eq(findMatchingFiles(paths, '*.nomatch').length, 0, 'no matches returns an empty array, not an error');
}

console.log('mutation-sensitivity sanity: a clearly-wrong pattern does not match');
{
    // Not a mutation test by itself, but guards against a vacuous "always
    // true" matcher slipping in unnoticed.
    assert(!matchesGlob('src/a.ts', '*.ts.bak'), 'a superficially similar but wrong pattern does not match');
    assert(!matchesGlob('', '*.ts'), 'an empty candidate never matches a non-empty pattern');
}

done('globMatch');
