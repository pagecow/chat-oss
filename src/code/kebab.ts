// Pure kebab-case slug helpers for the Code/Create "Create new project" flow.
//
// Split out of CodeSection.tsx (and createProjectTemplate.ts) so the EXACT
// folder-name derivation the bug report hinged on is unit-testable without
// pulling in the Tauri/Vite module graph. Both call sites used to inline their
// own near-identical regex; consolidating here guarantees the folder name the
// UI derives, the folder name scaffolded on disk, and the manifest id suffix
// all agree — so the "app tried to open /parent/test-app-testy-test-test but
// the folder was created at /parent/test-test-test" class of bug can't return.
//
// Run the tests: npx tsx src/code/kebab.test.ts

/**
 * Convert an arbitrary display/folder name into a kebab-case folder slug:
 * lowercase, collapse every run of non-alphanumeric characters to a single
 * hyphen, then trim leading/trailing hyphens. Dots are NOT preserved (a folder
 * name with dots is confusing and was never intended), matching the original
 * CodeSection.toKebab behavior.
 *
 *   toKebab('Test test test') → 'test-test-test'
 *   toKebab('My Cool App!')   → 'my-cool-app'
 *   toKebab('  --weird--  ')  → 'weird'
 *   toKebab('...')            → ''
 */
export const toKebab = (value: string): string =>
    value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

/**
 * Sanitize an already-kebab folder name into a safe reverse-DNS id SUFFIX:
 * lowercase, allow only [a-z0-9.-] (dots preserved so a dotted segment stays
 * intact), collapse repeated hyphens, trim hyphens. Falls back to 'myapp' when
 * the result is empty so the manifest id is never `com.example.` (malformed).
 *
 * This only affects the app.json `id`, NEVER the on-disk folder path — the
 * folder path uses the raw kebab folder name verbatim (see toKebab).
 */
export const toSafeIdSuffix = (folderName: string): string => {
    const safe = folderName
        .toLowerCase()
        .replace(/[^a-z0-9.-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
    return safe || 'myapp';
};