// Unit tests for Kanban card 7's structural search tools — repo_outline,
// find_files, search_files (turn/searchHandlers.ts).
//
// Run: npx tsx src/code/turn/searchHandlers.test.ts
//
// Two layers, per this directory's convention (see fileHandlers.test.ts):
//   1. The PURE parts — symbol extraction, tree rendering, path scoping,
//      content matching, and the grouping/truncation formatters — driven with
//      plain strings/arrays, no I/O.
//   2. handleSearchTool's DISPATCH — driven through makeContext with a fake
//      listProjectFiles/readProjectFile/recentProjects, so the wiring (project
//      resolution, error paths, exactly-one-tool-result) is covered without a
//      React tree or a Tauri bridge.

import {
    buildDirectoryTreeText,
    extractOutlineSymbols,
    extractRustSymbols,
    extractTsSymbols,
    findHitsInContent,
    formatFindFilesResult,
    formatGroupedSearchResults,
    formatRepoOutline,
    handleSearchTool,
    isOutlineSourceFile,
    looksLikeTextFile,
    scopeToSubpath,
    FIND_FILES_NAME,
    MAX_EXAMPLE_FILES,
    MAX_FILES_LISTED,
    MAX_FIND_FILES_RESULTS,
    MAX_HITS_PER_FILE,
    MAX_OUTLINE_ENTRIES_PER_DIR,
    MAX_OUTLINE_PATHS,
    REPO_OUTLINE_NAME,
    SEARCH_FILES_NAME,
    type FileHitGroup,
    type SearchToolContext,
} from './searchHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

// ═══════════════════════════════════════════════════════════════════════════
// 1. PURE: symbol extraction
// ═══════════════════════════════════════════════════════════════════════════

console.log('extractTsSymbols — exported top-level declarations');
{
    const src = [
        'export function foo(a: number): number {',
        '  return a;',
        '}',
        'export async function bar() {}',
        'export class Widget {',
        '  render() {}',
        '}',
        'export interface Props {',
        '  name: string;',
        '}',
        'export type Id = string;',
        'export enum Color { Red, Green }',
        'export const value = 1;',
        'export let mutable = 2;',
    ].join('\n');
    const syms = extractTsSymbols(src);
    const kinds = syms.map((s) => `${s.kind}:${s.name}:${s.exported}`);
    includes(kinds.join('|'), 'function:foo:true', 'exported function');
    includes(kinds.join('|'), 'function:bar:true', 'exported async function');
    includes(kinds.join('|'), 'class:Widget:true', 'exported class');
    includes(kinds.join('|'), 'interface:Props:true', 'exported interface');
    includes(kinds.join('|'), 'type:Id:true', 'exported type alias');
    includes(kinds.join('|'), 'enum:Color:true', 'exported enum');
    includes(kinds.join('|'), 'const:value:true', 'exported const');
    includes(kinds.join('|'), 'const:mutable:true', 'exported let (still reported as const)');
    // Nested (indented) lines must NOT be picked up as top-level.
    assert(!kinds.includes('function:render:true'), 'a method inside a class body is not top-level');
}

console.log('extractTsSymbols — default exports (function / class / bare identifier)');
{
    eq(extractTsSymbols('export default function App() {}\n')[0]?.name, 'App', 'named default function export');
    eq(extractTsSymbols('export default function() {}\n')[0]?.kind, 'function', 'anonymous default function export still recognized');
    eq(extractTsSymbols('export default class Foo {}\n')[0]?.name, 'Foo', 'named default class export');
    eq(extractTsSymbols('export default App;\n')[0]?.name, 'App', 'bare identifier default export');
    eq(extractTsSymbols('export default App;\n')[0]?.kind, 'default', 'bare identifier default export is kind "default"');
}

console.log('extractTsSymbols — non-exported top-level declarations still appear');
{
    const syms = extractTsSymbols('function helper() {}\nclass Internal {}\n');
    assert(syms.some((s) => s.kind === 'function' && s.name === 'helper' && !s.exported), 'non-exported function, exported:false');
    assert(syms.some((s) => s.kind === 'class' && s.name === 'Internal' && !s.exported), 'non-exported class, exported:false');
}

console.log('extractTsSymbols — indentation is the top-level heuristic');
{
    const src = ['export function outer() {', '  function inner() {}', '  const x = 1;', '}'].join('\n');
    const syms = extractTsSymbols(src);
    eq(syms.length, 1, 'only the unindented declaration counts — nested function/const are excluded');
    eq(syms[0].name, 'outer', 'the one symbol found is the top-level one');
}

console.log('extractTsSymbols — re-export lists and wildcard exports are silently skipped (not a crash)');
{
    const syms = extractTsSymbols("export { foo, bar } from './other';\nexport * from './another';\n");
    eq(syms.length, 0, 'neither line matches a capturing pattern, and nothing throws');
}

console.log('extractRustSymbols — pub and non-pub items');
{
    const src = [
        'pub fn compute(x: i32) -> i32 {',
        '    x + 1',
        '}',
        'fn helper() {}',
        'pub struct Config {',
        '    pub name: String,',
        '}',
        'struct Internal;',
        'pub enum Mode { A, B }',
        'enum Hidden { X }',
        'pub trait Greet {',
        '    fn hello(&self);',
        '}',
        'trait Quiet {}',
        'pub const MAX: u32 = 10;',
        'pub mod utils {',
        '}',
    ].join('\n');
    const syms = extractRustSymbols(src);
    const kinds = syms.map((s) => `${s.kind}:${s.name}:${s.exported}`);
    includes(kinds.join('|'), 'function:compute:true', 'pub fn');
    includes(kinds.join('|'), 'function:helper:false', 'non-pub fn');
    includes(kinds.join('|'), 'struct:Config:true', 'pub struct');
    includes(kinds.join('|'), 'struct:Internal:false', 'non-pub struct');
    includes(kinds.join('|'), 'enum:Mode:true', 'pub enum');
    includes(kinds.join('|'), 'enum:Hidden:false', 'non-pub enum');
    includes(kinds.join('|'), 'trait:Greet:true', 'pub trait');
    includes(kinds.join('|'), 'trait:Quiet:false', 'non-pub trait');
    includes(kinds.join('|'), 'const:MAX:true', 'pub const');
    includes(kinds.join('|'), 'mod:utils:true', 'pub mod');
    // Nested items (impl/trait bodies) must not appear.
    assert(!kinds.includes('function:hello:false'), 'a trait method is nested, not top-level');
    assert(!kinds.includes('function:hello:true'), 'a trait method is nested regardless of exported guess');
}

console.log('extractRustSymbols — impl blocks capture the TYPE, not the trait');
{
    eq(extractRustSymbols('impl Foo {\n}\n')[0]?.name, 'Foo', 'impl Foo');
    eq(extractRustSymbols('impl Foo {\n}\n')[0]?.kind, 'impl', 'impl kind');
    eq(extractRustSymbols('impl Display for Foo {\n}\n')[0]?.name, 'Foo', 'impl Trait for Foo captures Foo, not Display');
    eq(extractRustSymbols('impl<T> MyStruct<T> {\n}\n')[0]?.name, 'MyStruct', 'generic impl captures the base type name');
}

console.log('extractRustSymbols — pub(crate)/pub(super) visibility modifiers are recognized');
{
    eq(extractRustSymbols('pub(crate) fn internal_helper() {}\n')[0]?.exported, true, 'pub(crate) fn still counts as exported');
    eq(extractRustSymbols('pub(super) struct Scoped;\n')[0]?.exported, true, 'pub(super) struct still counts as exported');
}

console.log('extractOutlineSymbols — dispatches by extension, unknown languages return []');
{
    assert(extractOutlineSymbols('export function f() {}', 'src/a.ts').length > 0, '.ts dispatches to TS extraction');
    assert(extractOutlineSymbols('export function f() {}', 'src/a.tsx').length > 0, '.tsx dispatches to TS extraction');
    assert(extractOutlineSymbols('export function f() {}', 'src/a.js').length > 0, '.js (plain JS) also dispatches to TS-family extraction');
    assert(extractOutlineSymbols('pub fn f() {}', 'src/a.rs').length > 0, '.rs dispatches to Rust extraction');
    eq(extractOutlineSymbols('def f(): pass', 'src/a.py').length, 0, 'an unhandled language (.py) returns [] rather than guessing');
}

console.log('isOutlineSourceFile');
{
    assert(isOutlineSourceFile('src/a.ts'), '.ts is a source file');
    assert(isOutlineSourceFile('src/a.tsx'), '.tsx is a source file');
    assert(isOutlineSourceFile('src-tauri/src/main.rs'), '.rs is a source file');
    assert(!isOutlineSourceFile('README.md'), '.md is not');
    assert(!isOutlineSourceFile('src/a.py'), 'an unhandled language is not (yet) a source file for this purpose');
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. PURE: repo_outline's directory tree + formatting
// ═══════════════════════════════════════════════════════════════════════════

console.log('buildDirectoryTreeText — nests and sorts, no truncation under the caps');
{
    const paths = ['README.md', 'src/b.ts', 'src/a.ts', 'src/lib/util.ts'];
    const { text, shown, total } = buildDirectoryTreeText(paths);
    eq(shown, 4, 'nothing truncated');
    eq(total, 4, 'total matches input');
    const lines = text.split('\n');
    // Directories sort before/after files at their own level (implementation
    // detail not asserted); what matters is nesting and alphabetical order
    // WITHIN each level.
    includes(text, 'src/', 'top-level directory shown');
    includes(text, '  lib/', 'nested directory indented one level');
    includes(text, '    util.ts', 'file inside the nested directory indented two levels');
    assert(lines.indexOf('  a.ts') < lines.indexOf('  b.ts'), 'files within a directory are alphabetically sorted');
}

console.log('buildDirectoryTreeText — per-directory cap truncates a flat huge directory');
{
    const many = Array.from({ length: MAX_OUTLINE_ENTRIES_PER_DIR + 10 }, (_, i) => `src/file${String(i).padStart(3, '0')}.ts`);
    const { text } = buildDirectoryTreeText(many);
    includes(text, `… and 10 more file`, 'the per-directory cap reports exactly how many were hidden');
}

console.log('buildDirectoryTreeText — total-path cap truncates and reports shown/total');
{
    const many = Array.from({ length: MAX_OUTLINE_PATHS + 50 }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);
    const { shown, total } = buildDirectoryTreeText(many);
    eq(shown, MAX_OUTLINE_PATHS, 'shown is capped at MAX_OUTLINE_PATHS');
    eq(total, MAX_OUTLINE_PATHS + 50, 'total still reports the true count');
}

console.log('formatRepoOutline — 0 files');
{
    const out = formatRepoOutline('', [], new Map(), 0);
    includes(out, '0 files', 'reports zero files plainly');
}

console.log('formatRepoOutline — combines tree, symbols, and a truncation note when reads were capped');
{
    const paths = ['src/a.ts', 'src/b.ts'];
    const symbols = new Map([['src/a.ts', extractTsSymbols('export function foo() {}\n')]]);
    const out = formatRepoOutline(' in myproj', paths, symbols, 5);
    includes(out, 'Repo outline in myproj', 'the scope label is threaded through');
    includes(out, 'src/a.ts', 'the file with symbols is listed');
    includes(out, 'export function foo', 'the symbol line is rendered with the export keyword');
    includes(out, 'Symbols shown for 1 of 5', 'reports the symbol-read truncation with real numbers');
}

console.log('formatRepoOutline — no source files at all gets an explicit note, not silence');
{
    const out = formatRepoOutline('', ['README.md'], new Map(), 0);
    includes(out, 'No .ts/.tsx/.js/.jsx/.rs source files found', 'explicit note when there is nothing to extract symbols from');
}

console.log('formatRepoOutline — Rust symbols render with "pub", not "export"');
{
    const symbols = new Map([['src/main.rs', extractRustSymbols('pub fn main() {}\n')]]);
    const out = formatRepoOutline('', ['src/main.rs'], symbols, 1);
    includes(out, 'pub function main', 'a Rust symbol is prefixed "pub", never "export"');
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. PURE: path scoping
// ═══════════════════════════════════════════════════════════════════════════

console.log('scopeToSubpath — exact segment boundaries, not a substring prefix');
{
    const paths = ['src/lib/a.ts', 'src/library/b.ts', 'src/lib.ts', 'other/c.ts'];
    const scoped = scopeToSubpath(paths, 'src/lib');
    eq(scoped.join(','), 'src/lib/a.ts', 'a sibling directory sharing a prefix (src/library) is NOT matched');
}

console.log('scopeToSubpath — trailing slash, leading "./", and Windows separators are normalized');
{
    const paths = ['src/lib/a.ts', 'other/b.ts'];
    eq(scopeToSubpath(paths, 'src/lib/').join(','), 'src/lib/a.ts', 'a trailing slash on the scope is tolerated');
    eq(scopeToSubpath(paths, './src/lib').join(','), 'src/lib/a.ts', 'a leading "./" on the scope is tolerated');
    eq(scopeToSubpath(paths, 'src\\lib').join(','), 'src/lib/a.ts', 'a Windows-spelled scope argument works the same way');
}

console.log('scopeToSubpath — undefined/"."/"" returns everything unfiltered');
{
    const paths = ['a.ts', 'b.ts'];
    eq(scopeToSubpath(paths, undefined).join(','), 'a.ts,b.ts', 'undefined scope = no filtering');
    eq(scopeToSubpath(paths, '.').join(','), 'a.ts,b.ts', '"." scope = no filtering');
    eq(scopeToSubpath(paths, '').join(','), 'a.ts,b.ts', 'empty-string scope = no filtering');
}

console.log('scopeToSubpath — an exact file match (not just a directory) is included');
{
    eq(scopeToSubpath(['src/lib.ts', 'src/lib/a.ts'], 'src/lib.ts').join(','), 'src/lib.ts', 'the scope itself can name an exact path');
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. PURE: find_files formatting
// ═══════════════════════════════════════════════════════════════════════════

console.log('formatFindFilesResult — no matches names the query and the scanned count');
{
    const out = formatFindFilesResult('*.nomatch', [], 42, '');
    includes(out, 'No files matched "*.nomatch"', 'names the pattern');
    includes(out, '42', 'reports how many files were searched');
}

console.log('formatFindFilesResult — some matches, listed in full under the cap');
{
    const out = formatFindFilesResult('*.test.ts', ['a.test.ts', 'b.test.ts'], 10, ' in proj');
    includes(out, '2 files matched "*.test.ts" in proj', 'the header counts and scopes correctly');
    includes(out, 'a.test.ts', 'first match listed');
    includes(out, 'b.test.ts', 'second match listed');
}

console.log('formatFindFilesResult — over the cap, reports truncation with the real total');
{
    const matches = Array.from({ length: MAX_FIND_FILES_RESULTS + 25 }, (_, i) => `f${i}.ts`);
    const out = formatFindFilesResult('*.ts', matches, 1000, '');
    includes(out, `${MAX_FIND_FILES_RESULTS + 25} files matched`, 'the TRUE total is in the header, not the capped count');
    includes(out, `showing first ${MAX_FIND_FILES_RESULTS}`, 'explicit truncation note');
    eq(out.split('\n').length, 1 + MAX_FIND_FILES_RESULTS, 'exactly the header plus the capped number of lines');
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. PURE: search_files' content matcher + grouped formatter
// ═══════════════════════════════════════════════════════════════════════════

console.log('findHitsInContent — literal text, case-insensitive by default');
{
    const { hits, total } = findHitsInContent('foo\nBAR\nfoobar\n', 'foo', false);
    eq(total, 2, 'matches both "foo" and "foobar" lines');
    eq(hits.length, 2, 'both example hits captured under the cap');
    eq(hits[0].line, 1, 'first hit is line 1');
}

console.log('findHitsInContent — case-sensitive when requested');
{
    eq(findHitsInContent('foo\nFOO\n', 'foo', true).total, 1, 'case-sensitive excludes the differently-cased line');
    eq(findHitsInContent('foo\nFOO\n', 'foo', false).total, 2, 'case-insensitive (default) includes both');
}

console.log('findHitsInContent — regex alternation works');
{
    eq(findHitsInContent('cat\ndog\nbird\n', 'cat|dog', false).total, 2, '"|" is regex alternation, not a literal pipe');
}

console.log('findHitsInContent — an invalid regex degrades to a literal match rather than throwing');
{
    let threw = false;
    let result: { hits: unknown[]; total: number } = { hits: [], total: -1 };
    try {
        result = findHitsInContent('has (abc unbalanced\nno match here\n', '(abc', false);
    } catch {
        threw = true;
    }
    assert(!threw, 'an unbalanced group does not throw');
    eq(result.total, 1, 'it degrades to a literal-substring match and still finds the line containing it');
}

console.log('findHitsInContent — hits are capped per file, but total reports the true count');
{
    const content = Array.from({ length: MAX_HITS_PER_FILE + 15 }, () => 'needle').join('\n');
    const { hits, total } = findHitsInContent(content, 'needle', false);
    eq(hits.length, MAX_HITS_PER_FILE, 'example hits capped');
    eq(total, MAX_HITS_PER_FILE + 15, 'true total is not capped');
}

console.log('looksLikeTextFile');
{
    assert(looksLikeTextFile('src/a.ts'), 'a source file looks like text');
    assert(looksLikeTextFile('Makefile'), 'an extension-less file is assumed text');
    assert(!looksLikeTextFile('assets/logo.png'), 'a known binary extension is excluded');
    assert(!looksLikeTextFile('dist/app.wasm'), 'wasm is excluded');
}

const hitGroup = (path: string, count: number): FileHitGroup => ({
    path,
    hits: Array.from({ length: Math.min(count, MAX_HITS_PER_FILE) }, (_, i) => ({ line: i + 1, text: `line ${i + 1}` })),
    totalHitsInFile: count,
});

console.log('formatGroupedSearchResults — no matches (this is the report for a clean search)');
{
    const out = formatGroupedSearchResults('nope', [], { filesScanned: 12, candidateFiles: 12 }, '');
    includes(out, 'No matches for "nope"', 'names the query');
    includes(out, 'scanned 12 file', 'reports the scan count when nothing was truncated');
}

console.log('formatGroupedSearchResults — no matches AND the scan itself was truncated says so');
{
    const out = formatGroupedSearchResults('nope', [], { filesScanned: 400, candidateFiles: 900 }, '');
    includes(out, 'scanned 400 of 900 candidate files', 'the scan-truncation reason is distinguishable from "found nothing"');
}

console.log('formatGroupedSearchResults — THE FIX: breadth first, every matched file named with its count');
{
    // This is the reported bug's regression test: a broad query hitting many
    // files must report ALL of them (name + count), not just the first one or
    // two before some flat line budget runs out.
    const groups = [hitGroup('src/one.ts', 40), hitGroup('src/two.ts', 3), hitGroup('src/three.ts', 1)];
    const out = formatGroupedSearchResults('foo', groups, { filesScanned: 3, candidateFiles: 3 }, '');
    includes(out, 'Found 44 matches across 3 files', 'the header totals both hits and files');
    includes(out, 'src/one.ts (40)', 'every matched file is named with its count');
    includes(out, 'src/two.ts (3)', 'including the ones with fewer hits');
    includes(out, 'src/three.ts (1)', 'including the file with just one hit — not silently dropped');
}

console.log('formatGroupedSearchResults — sorted by hit count descending, ties broken alphabetically');
{
    const groups = [hitGroup('src/z.ts', 1), hitGroup('src/big.ts', 9), hitGroup('src/a.ts', 1)];
    const out = formatGroupedSearchResults('x', groups, { filesScanned: 3, candidateFiles: 3 }, '');
    const order = ['src/big.ts', 'src/a.ts', 'src/z.ts'].map((p) => out.indexOf(p));
    assert(order[0] < order[1] && order[1] < order[2], 'highest hit count first, then alphabetical for ties');
}

console.log('formatGroupedSearchResults — the file-name LIST is capped separately from the example-line DEPTH');
{
    const groups = Array.from({ length: MAX_FILES_LISTED + 20 }, (_, i) => hitGroup(`src/f${String(i).padStart(3, '0')}.ts`, 1));
    const out = formatGroupedSearchResults('x', groups, { filesScanned: groups.length, candidateFiles: groups.length }, '');
    includes(out, `… and 20 more file`, 'file-name list truncation is reported with the exact hidden count');
    // Only the top MAX_EXAMPLE_FILES get an example block, even though far more
    // than that are listed by name — the "prefer breadth over depth" trade.
    const exampleBlocks = out.split('--- ').length - 1;
    eq(exampleBlocks, MAX_EXAMPLE_FILES, 'example lines are shown for only the top N files, not all listed files');
    includes(out, 'more matched file', 'the reduced example coverage is explicitly noted');
}

console.log('formatGroupedSearchResults — per-file hit lines are capped with a "more hits in this file" note');
{
    const groups = [hitGroup('src/busy.ts', MAX_HITS_PER_FILE + 7)];
    const out = formatGroupedSearchResults('x', groups, { filesScanned: 1, candidateFiles: 1 }, '');
    includes(out, 'more hit', 'a file with more hits than the per-file cap says so');
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. HANDLER DISPATCH: handleSearchTool via a fake SearchToolContext
// ═══════════════════════════════════════════════════════════════════════════

interface Wiring {
    files?: Record<string, string[]>;
    contents?: Record<string, Record<string, string>>;
    recent?: string[];
    listThrows?: boolean;
}

function build(options: FakeContextOptions, wiring: Wiring = {}) {
    const { ctx, rec } = makeContext(options);
    const full: SearchToolContext = {
        ...ctx,
        listProjectFiles: async (root: string) => {
            if (wiring.listThrows) throw new Error('bridge unavailable');
            return wiring.files?.[root] ?? [];
        },
        readProjectFile: async (root: string, path: string) => {
            const content = wiring.contents?.[root]?.[path];
            if (content === undefined) throw new Error(`no such file: ${path}`);
            return content;
        },
        recentProjects: () => wiring.recent ?? [],
    };
    return { ctx: full, rec };
}

console.log('handleSearchTool — repo_outline: one tool result, tree + symbols present');
{
    const { ctx, rec } = build(
        { toolName: REPO_OUTLINE_NAME, args: {}, projectRoot: '/repo' },
        {
            files: { '/repo': ['src/a.ts', 'README.md'] },
            contents: { '/repo': { 'src/a.ts': 'export function foo() {}\n' } },
        },
    );
    eq(await handleSearchTool(ctx), 'next', 'repo_outline never ends the turn');
    expectOneResult(rec, REPO_OUTLINE_NAME, eq, 'repo_outline');
    includes(rec.results[0].content, 'src/a.ts', 'the file appears in the tree');
    includes(rec.results[0].content, 'export function foo', 'and its symbol is extracted');
    eq(rec.runningTools[0], REPO_OUTLINE_NAME, 'the spinner is shown under the tool name');
}

console.log('handleSearchTool — find_files: matches a glob against the listed files');
{
    const { ctx, rec } = build(
        { toolName: FIND_FILES_NAME, args: { glob: '*.test.ts' }, projectRoot: '/repo' },
        { files: { '/repo': ['src/a.ts', 'src/a.test.ts', 'README.md'] } },
    );
    await handleSearchTool(ctx);
    expectOneResult(rec, FIND_FILES_NAME, eq, 'find_files');
    includes(rec.results[0].content, 'src/a.test.ts', 'the matching file is named');
    assert(!rec.results[0].content.includes('README.md'), 'a non-matching file is not listed');
}

console.log('handleSearchTool — find_files: a missing glob argument is a helpful error, not a crash');
{
    const { ctx, rec } = build({ toolName: FIND_FILES_NAME, args: {}, projectRoot: '/repo' }, { files: { '/repo': [] } });
    await handleSearchTool(ctx);
    expectOneResult(rec, FIND_FILES_NAME, eq, 'find_files with no glob');
    includes(rec.results[0].content, 'Error', 'reports an error');
    includes(rec.results[0].content, 'glob', 'names the missing argument');
}

console.log('handleSearchTool — search_files: groups hits by file with counts');
{
    const { ctx, rec } = build(
        { toolName: SEARCH_FILES_NAME, args: { query: 'TODO' }, projectRoot: '/repo' },
        {
            files: { '/repo': ['src/a.ts', 'src/b.ts'] },
            contents: {
                '/repo': {
                    'src/a.ts': 'const x = 1;\n// TODO fix this\n// TODO and this\n',
                    'src/b.ts': 'export const y = 2;\n',
                },
            },
        },
    );
    await handleSearchTool(ctx);
    expectOneResult(rec, SEARCH_FILES_NAME, eq, 'search_files');
    includes(rec.results[0].content, 'src/a.ts (2)', 'the matched file is grouped with its hit count');
    assert(!rec.results[0].content.includes('src/b.ts ('), 'a file with no hits is not listed as a match');
}

console.log('handleSearchTool — no project open at all');
{
    const { ctx, rec } = build({ toolName: REPO_OUTLINE_NAME, args: {}, projectRoot: null });
    await handleSearchTool(ctx);
    includes(rec.results[0].content, 'no project folder is open', 'a clear, actionable error');
}

console.log('handleSearchTool — an unknown "project" argument fails with a helpful, non-throwing error');
{
    const { ctx, rec } = build(
        { toolName: REPO_OUTLINE_NAME, args: { project: 'ghost' }, projectRoot: '/repo' },
        { recent: ['/other/known-project'] },
    );
    await handleSearchTool(ctx);
    expectOneResult(rec, REPO_OUTLINE_NAME, eq, 'unknown project');
    includes(rec.results[0].content, 'Error', 'reports an error');
    includes(rec.results[0].content, 'known-project', 'names what WAS known, to help the model retry correctly');
}

console.log('handleSearchTool — the "project" argument resolves to a sibling project and labels the output');
{
    const { ctx, rec } = build(
        { toolName: REPO_OUTLINE_NAME, args: { project: 'sibling' }, projectRoot: '/repo' },
        {
            recent: ['/other/sibling'],
            files: { '/other/sibling': ['a.ts'] },
            contents: { '/other/sibling': { 'a.ts': 'export const z = 1;\n' } },
        },
    );
    await handleSearchTool(ctx);
    includes(rec.results[0].content, 'in sibling', 'the result is labeled with the resolved sibling project name');
}

console.log('handleSearchTool — read-only mode does not block these (they are read-only tools already)');
{
    const { ctx, rec } = build(
        { toolName: FIND_FILES_NAME, args: { glob: '*.ts' }, projectRoot: '/repo', readOnly: true, mode: 'plan' },
        { files: { '/repo': ['a.ts'] } },
    );
    await handleSearchTool(ctx);
    eq(rec.readOnlyBlocks.length, 0, 'no read-only banner — these tools need no mode gate');
    includes(rec.results[0].content, 'a.ts', 'and it actually ran');
}

console.log('handleSearchTool — a failure in listProjectFiles is caught, never left to throw past the handler');
{
    const { ctx, rec } = build({ toolName: REPO_OUTLINE_NAME, args: {}, projectRoot: '/repo' }, { listThrows: true });
    let threw = false;
    try {
        await handleSearchTool(ctx);
    } catch {
        threw = true;
    }
    assert(!threw, 'the handler itself never throws');
    expectOneResult(rec, REPO_OUTLINE_NAME, eq, 'listProjectFiles failure');
    includes(rec.results[0].content, 'Error', 'the failure becomes a normal error tool result');
}

done('searchHandlers');
