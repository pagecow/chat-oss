// Unit tests for the cross-platform path helpers.
//
// Run: npx tsx src/lib/paths.test.ts
//
// These helpers exist because the same location arrives spelled differently on
// Windows — `C:\proj\…` from Rust/dialog paths, `C:/proj/…` from git porcelain
// — and naive '/'-splitting silently misbehaved (the worst case: worktree
// ownership matching failed, so the startup prune force-deleted every worktree
// on Windows). paths.ts is dependency-free, so it loads standalone.

import {
    baseName,
    dirName,
    driveOf,
    isAbsolutePath,
    isPathInside,
    pathKey,
    relativeUnderRoot,
    samePath,
    toPosix,
    toWindowsSep,
} from './paths';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('toPosix / toWindowsSep — separator conversion');
{
    eq(toPosix('C:\\a\\b'), 'C:/a/b', 'backslashes → forward');
    eq(toPosix('/a/b'), '/a/b', 'posix unchanged');
    eq(toWindowsSep('C:/a/b'), 'C:\\a\\b', 'forward → backslashes');
}

console.log('isAbsolutePath — both platforms\' spellings');
{
    assert(isAbsolutePath('/usr/local'), 'unix absolute');
    assert(isAbsolutePath('C:\\Windows'), 'drive + backslash');
    assert(isAbsolutePath('C:/Windows'), 'drive + forward slash');
    assert(isAbsolutePath('\\\\server\\share'), 'UNC');
    assert(!isAbsolutePath('src/foo.ts'), 'relative posix');
    assert(!isAbsolutePath('src\\foo.ts'), 'relative windows');
}

console.log('driveOf');
{
    eq(driveOf('C:\\proj'), 'C:', 'backslash form');
    eq(driveOf('c:/proj'), 'c:', 'lowercase forward form');
    eq(driveOf('/proj'), '', 'unix has no drive');
}

console.log('baseName / dirName — separator-agnostic');
{
    eq(baseName('/Users/me/proj'), 'proj', 'unix');
    eq(baseName('/Users/me/proj/'), 'proj', 'unix trailing slash');
    eq(baseName('C:\\Users\\me\\proj'), 'proj', 'windows backslash — the sidebar-label bug');
    eq(baseName('C:/Users/me/proj'), 'proj', 'windows forward slash');
    eq(dirName('/Users/me/proj'), '/Users/me', 'unix parent');
    eq(dirName('C:\\Users\\me\\proj'), 'C:/Users/me', 'windows parent keeps drive');
    eq(dirName('/proj'), '', 'unix root parent');
}

console.log('samePath / pathKey — THE worktree-ownership comparison');
{
    // The exact production failure: Rust mints backslashes, git lists forward
    // slashes; strict === classed every worktree as an unclaimed orphan.
    assert(
        samePath('C:\\proj\\.chatoss\\worktrees\\x', 'C:/proj/.chatoss/worktrees/x'),
        'backslash stored path matches git\'s forward-slash report',
    );
    assert(samePath('c:/proj', 'C:\\proj'), 'drive-letter case folds on Windows paths');
    assert(samePath('/a/b/', '/a/b'), 'trailing slash ignored');
    assert(!samePath('/a/B', '/a/b'), 'unix paths stay case-sensitive');
    assert(!samePath('/a/b', '/a/c'), 'different paths differ');
    assert(!samePath(null, '/a'), 'null never matches');
    assert(!samePath('/a', undefined), 'undefined never matches');
    eq(pathKey('C:\\A\\B\\'), 'c:/a/b', 'pathKey normalizes drive paths for Map keys');
    eq(pathKey('/a/B'), '/a/B', 'pathKey preserves unix case');
}

console.log('isPathInside — THE cross-platform prefix confinement');
{
    // The bug this replaces: appBridge.ts confines a picked root with
    // `abs.startsWith(root.endsWith('/') ? root : root + '/')`. On Windows the
    // dialog hands back `C:\\proj` and the app passes `C:/proj/app` — so the
    // POSIX-only check rejected a folder that IS inside the picked root, and
    // preview.launch / appInstall.install failed with "pick the app folder
    // first" forever.
    assert(isPathInside('C:/proj/app', 'C:\\proj'), 'mixed separators still match');
    assert(isPathInside('C:\\proj\\app', 'C:/proj'), 'and the other way round');
    assert(isPathInside('c:\\PROJ\\app', 'C:\\proj'), 'drive paths are case-insensitive');
    assert(isPathInside('C:\\proj', 'C:\\proj\\'), 'the root itself is inside itself');
    assert(isPathInside('C:\\proj\\', 'C:\\proj'), 'trailing separators ignored');
    assert(isPathInside('C:\\proj\\a\\b\\c.js', 'C:\\'), 'a drive root contains everything');
    // UNC shares are Windows paths too — case-insensitive, backslash-spelled.
    assert(isPathInside('\\\\nas\\share\\app', '\\\\NAS\\Share'), 'UNC, case-insensitive');
    assert(isPathInside('//nas/share/app/x', '\\\\nas\\share'), 'UNC across separator styles');
    assert(!isPathInside('\\\\nas\\other\\app', '\\\\nas\\share'), 'a different UNC share is outside');
    // Unix
    assert(isPathInside('/Users/me/proj/app', '/Users/me/proj'), 'unix child');
    assert(isPathInside('/Users/me/proj', '/Users/me/proj/'), 'unix root with trailing slash');
    assert(isPathInside('/Users/me/proj', '/'), 'the filesystem root contains everything');
    assert(!isPathInside('/Users/me/PROJ/app', '/Users/me/proj'), 'unix stays case-SENSITIVE');
    // 🔴 The sibling-prefix trap a bare startsWith(root) falls into.
    assert(!isPathInside('/Users/me/projects/app', '/Users/me/proj'), '/proj is not a prefix of /projects');
    assert(!isPathInside('C:\\project\\app', 'C:\\proj'), 'same trap, Windows spelling');
    assert(!isPathInside('/etc/passwd', '/Users/me/proj'), 'unrelated path is outside');
    assert(!isPathInside('/Users/me/proj/../..', '/Users/me/proj'), 'a literal .. is not resolved here — treat as outside');
    assert(!isPathInside(null, '/a'), 'null child is never inside');
    assert(!isPathInside('/a/b', ''), 'a blank root contains nothing');
}

console.log('relativeUnderRoot — the key a bundle/zip wants');
{
    eq(relativeUnderRoot('C:\\proj', 'C:/proj/app/main.js'), 'app/main.js', 'windows → posix key');
    eq(relativeUnderRoot('C:\\proj\\', 'C:\\proj\\app'), 'app', 'trailing separator on the root');
    eq(relativeUnderRoot('/Users/me/proj', '/Users/me/proj/app/main.js'), 'app/main.js', 'unix');
    eq(relativeUnderRoot('/Users/me/proj', '/Users/me/proj'), '', 'the root itself is the empty relative path');
    eq(relativeUnderRoot('/Users/me/proj', '/Users/me/projects/x'), null, 'outside → null, never a bogus slice');
    eq(relativeUnderRoot('/a', null), null, 'missing child → null');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll paths tests passed.');
