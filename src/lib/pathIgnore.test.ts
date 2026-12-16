// Unit tests for the shared "does this path matter" filter behind
// repo_outline / find_files / search_files (src/code/turn/searchHandlers.ts).
//
// Run: npx tsx src/lib/pathIgnore.test.ts
//
// Written by a previous session with no test coverage yet — these are its
// first tests. The module is deliberately NOT a full .gitignore parser (see
// its header) — just a fixed list of build/vendor/hidden-tooling directory
// NAMES, tested at every depth and on both path separators (this repo ships
// on Windows too).

import { createAsserts } from '../code/turn/testContext';
import { filterIgnoredPaths, HIDDEN_TOOLING_DIRS, IGNORED_DIR_NAMES, isIgnoredRelPath } from './pathIgnore';

const { assert, eq, done } = createAsserts();

console.log('isIgnoredRelPath — known build/vendor directories, at any depth');
{
    for (const dir of IGNORED_DIR_NAMES) {
        assert(isIgnoredRelPath(`${dir}/some/file.ts`), `${dir}/ at the root is ignored`);
        assert(isIgnoredRelPath(`src/${dir}/file.ts`), `${dir}/ nested a level deep is ignored`);
        assert(isIgnoredRelPath(`a/b/c/${dir}/file.ts`), `${dir}/ nested several levels deep is ignored`);
    }
}

console.log('isIgnoredRelPath — hidden agent-tooling directories');
{
    for (const dir of HIDDEN_TOOLING_DIRS) {
        assert(isIgnoredRelPath(`${dir}/state.json`), `${dir}/ (another agent's tooling state) is ignored`);
        assert(isIgnoredRelPath(`project/${dir}/worktrees/x`), `${dir}/ nested is ignored`);
    }
}

console.log('isIgnoredRelPath — any hidden dot-directory segment is ignored, not just the named ones');
{
    assert(isIgnoredRelPath('.vscode/settings.json'), 'an arbitrary hidden dot-directory is ignored');
    assert(isIgnoredRelPath('src/.turbo/cache/x'), 'a hidden dot-directory nested inside a visible tree is ignored');
    // Dot-FILES are a different thing entirely — real project config, must stay visible.
    assert(!isIgnoredRelPath('.env'), 'a dotFILE at the root is NOT ignored (only dot-DIRECTORIES are)');
    assert(!isIgnoredRelPath('.gitignore'), '.gitignore itself is not ignored');
    assert(!isIgnoredRelPath('src/.eslintrc'), 'a dotfile nested in a visible directory is not ignored');
}

console.log('isIgnoredRelPath — a defensive ".." escape segment is ignored');
{
    assert(isIgnoredRelPath('../outside/file.ts'), 'a leading .. escape is ignored');
    assert(isIgnoredRelPath('src/../../escape.ts'), 'a .. escape mid-path is ignored');
}

console.log('isIgnoredRelPath — ordinary project paths are NOT ignored');
{
    assert(!isIgnoredRelPath('src/lib/globMatch.ts'), 'an ordinary nested source file is visible');
    assert(!isIgnoredRelPath('README.md'), 'a root-level file is visible');
    assert(!isIgnoredRelPath('src-tauri/src/main.rs'), 'src-tauri (not in the ignore list) is visible');
    // "distillery" contains "dist" as a substring but is not a SEGMENT named
    // "dist" — the filter must split into whole path segments, not substring-match.
    assert(!isIgnoredRelPath('distillery/notes.md'), 'a directory name that merely CONTAINS an ignored name is visible');
    assert(!isIgnoredRelPath('src/rebuild/file.ts'), '"rebuild" is not the segment "build"');
}

console.log('isIgnoredRelPath — accepts either path separator (cross-platform)');
{
    assert(isIgnoredRelPath('node_modules\\pkg\\index.js'), 'a Windows-spelled ignored path is still ignored');
    assert(isIgnoredRelPath('src\\.chatoss\\worktrees\\x'), 'a Windows-spelled hidden-tooling path is still ignored');
    assert(!isIgnoredRelPath('src\\lib\\globMatch.ts'), 'a Windows-spelled ordinary path is still visible');
}

console.log('filterIgnoredPaths — filters the list, preserving order, without mutating the input');
{
    const input = ['src/a.ts', 'node_modules/pkg/index.js', 'src/b.ts', '.git/HEAD', 'dist/bundle.js', 'README.md'];
    const before = [...input];
    const result = filterIgnoredPaths(input);
    eq(result.join(','), 'src/a.ts,src/b.ts,README.md', 'only the visible paths remain, original order preserved');
    eq(input.join(','), before.join(','), 'the input array itself is not mutated');
}

console.log('filterIgnoredPaths — an all-ignored or empty list returns []');
{
    eq(filterIgnoredPaths([]).length, 0, 'empty input');
    eq(filterIgnoredPaths(['node_modules/a', '.git/b', 'dist/c']).length, 0, 'everything ignored');
}

done('pathIgnore');
