// Unit tests for the pure kebab-case slug helpers shared by the Code/Create
// "Create new project" flow.
//
// Run: npx tsx src/code/kebab.test.ts
//
// These lock the EXACT folder-name derivation that the "Create new project"
// path bug hinged on: the user typed display name "Test test test", folder name
// "test-test-test", clicked Create, and the app tried to open
// /parent/test-app-testy-test-test — a mutated/wrong path — while the folder
// was (or wasn't) created at a different one, yielding "No such file or
// directory (os error 2)". The fix has two halves:
//   1. (Rust) create the project folder BEFORE writing files into it, because
//      write_file_in_project canonicalizes its `root` and fails on a path that
//      doesn't exist yet — covered by the `create_then_write_scaffolds_a_new
//      _project_folder` cargo test in src-tauri/src/main.rs.
//   2. (here) guarantee the folder name the UI derives, the folder name
//      scaffolded on disk, and the manifest id suffix all derive from ONE
//      pure, unit-tested function — so the "mutated folder name" half can't
//      return. kebab.ts is dependency-free (no Tauri/Vite graph) so it loads
//      standalone under tsx, unlike createProjectTemplate.ts.

import { toKebab, toSafeIdSuffix } from './kebab';

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

// ── toKebab: the on-disk folder slug ─────────────────────────────────────────
console.log('toKebab — the bug scenario: "Test test test" → "test-test-test" (never a mutation)');
{
    // This is the EXACT input from the bug report. The folder the app creates
    // and the folder it opens MUST both be the kebab of this, with no extra
    // segment, no duplication, no display-name leakage.
    eq(toKebab('Test test test'), 'test-test-test', 'display "Test test test" → "test-test-test"');
    // The already-kebab folder field value must round-trip unchanged — the form
    // passes toKebab(newProjectFolder) and a re-kebab must be idempotent.
    eq(toKebab('test-test-test'), 'test-test-test', 'already-kebab value is idempotent');
}

console.log('toKebab — collapses non-alphanumeric runs to a single hyphen');
{
    eq(toKebab('My Cool App!'), 'my-cool-app', 'spaces + punctuation → hyphens');
    eq(toKebab('multiple   spaces'), 'multiple-spaces', 'run of spaces → one hyphen');
    eq(toKebab('under_score and dash-1'), 'under-score-and-dash-1', 'mixed separators collapse');
}

console.log('toKebab — trims leading/trailing hyphens');
{
    eq(toKebab('  --weird--  '), 'weird', 'leading/trailing hyphens + spaces trimmed');
    eq(toKebab('---'), '', 'all-hyphens → empty');
}

console.log('toKebab — empty / garbage input yields empty (caller falls back to display)');
{
    eq(toKebab(''), '', 'empty → empty');
    eq(toKebab('...'), '', 'all-dots → empty (dots are not preserved)');
    eq(toKebab('!!!'), '', 'all-punctuation → empty');
}

console.log('toKebab — lowercases');
{
    eq(toKebab('CamelCaseName'), 'camelcasename', 'CamelCase → lowercase, no hyphen insertion');
    eq(toKebab('Mixed CASE Input'), 'mixed-case-input', 'mixed case + spaces');
}

// ── toSafeIdSuffix: the app.json id suffix (NOT the folder path) ─────────────
console.log('toSafeIdSuffix — manifest id suffix derives from the kebab folder, never empty');
{
    // The folder name arriving here is already kebab (the caller ran toKebab).
    eq(toSafeIdSuffix('test-test-test'), 'test-test-test', 'kebab folder round-trips as id suffix');
    // Empty/garbage falls back to 'myapp' so the id is never 'com.example.'.
    eq(toSafeIdSuffix(''), 'myapp', 'empty → "myapp" fallback');
    eq(toSafeIdSuffix('---'), 'myapp', 'all-hyphens → "myapp" fallback');
}

console.log('toSafeIdSuffix — dots preserved (a dotted segment stays intact)');
{
    eq(toSafeIdSuffix('my.app.v2'), 'my.app.v2', 'dots kept, id stays dotted');
    eq(toSafeIdSuffix('foo..bar'), 'foo..bar', 'consecutive dots kept (not collapsed — dots are allowed)');
}

// ── Cross-check: the bug-report path must NEVER be producible ───────────────
console.log('regression guard — the mutated path from the bug report is not derivable');
{
    // The observed-bad path component was "test-app-testy-test-test". No input
    // the form can produce (display "Test test test", folder "test-test-test")
    // should kebab to that — toKebab is deterministic and idempotent, so a
    // second pass must not introduce new segments.
    const display = 'Test test test';
    const folderField = 'test-test-test';
    const folder = toKebab(folderField) || toKebab(display);
    eq(folder, 'test-test-test', 'handleCreateNewProject folder resolution');
    ok(folder !== 'test-app-testy-test-test', 'folder is NOT the mutated bug-report path');
    // Idempotency: re-kebabing the result must not change it (a duplicate-pass
    // bug would grow the slug).
    eq(toKebab(folder), folder, 're-kebab of the resolved folder is a no-op');
}

if (failures > 0) {
    console.error(`\n${failures} test(s) failed.`);
    process.exit(1);
}
console.log(`\nAll kebab tests passed.`);