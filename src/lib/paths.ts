// Cross-platform path-string helpers.
//
// Every OS path that enters the frontend (git output, Rust commands, drag-drop,
// model-supplied tool args) must go through these instead of hand-rolled
// `.split('/')` surgery: on Windows the same location arrives spelled both
// `C:\proj\...` (Rust PathBuf, drag-drop) and `C:/proj/...` (git porcelain),
// and naive '/'-splitting treats the whole backslash path as one segment.
// See AGENTS.md "Cross-platform" golden rule.

/** Convert any path to forward slashes (safe for display, git, and Win32 APIs). */
export const toPosix = (p: string): string => p.replace(/\\/g, '/');

/** Convert a path to backslashes for cmd.exe builtins (`type`, `if exist`) that mishandle `/`. */
export const toWindowsSep = (p: string): string => p.replace(/\//g, '\\');

/** True for `/unix`, `C:\win`, `C:/win`, and `\\server\share` (UNC) forms. */
export const isAbsolutePath = (p: string): boolean => /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(p);

/** `C:` from `C:\proj` / `C:/proj`, else ''. */
export const driveOf = (p: string): string => /^[a-zA-Z]:/.exec(p)?.[0] ?? '';

/** Last path segment on either separator: `C:\a\b` → `b`, `/a/b/` → `b`. Falls back to the input. */
export const baseName = (p: string): string =>
    toPosix(p).replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? p;

/** Parent path on either separator, '' at a root. Keeps forward slashes and any drive prefix. */
export const dirName = (p: string): string => {
    const norm = toPosix(p).replace(/\/+$/, '');
    const drive = driveOf(norm);
    const rest = norm.slice(drive.length);
    const segments = rest.split('/').filter(Boolean);
    if (segments.length <= 1) return drive ? `${drive}/` : '';
    return `${drive}${rest.startsWith('/') ? '/' : ''}${segments.slice(0, -1).join('/')}`;
};

/**
 * True for a path spelled the WINDOWS way — drive-lettered (`C:\x`, `C:/x`) or
 * UNC (`\\server\share`). Those compare case-insensitively; POSIX paths don't.
 * (A POSIX path may technically start with `//`, but nothing in this app
 * produces one, and treating it as UNC only ever folds case.)
 */
const isWindowsStyle = (p: string): boolean => !!driveOf(p) || /^\/{2}[^/]/.test(toPosix(p));

/** Does this path carry an unresolved `..` segment (on either separator)? */
const hasTraversalSegment = (p: string): boolean => toPosix(p).split('/').includes('..');

/**
 * Canonical comparison/Map key for an OS path: forward slashes, no trailing
 * slash, and lower-cased for Windows-style paths (drive-lettered or UNC —
 * Windows is case-insensitive and the same location arrives with varying
 * drive-letter case; Linux paths stay case-sensitive). Use this for any Map
 * keyed by a path.
 */
export const pathKey = (p: string): string => {
    const norm = toPosix(p).replace(/\/+$/, '');
    return isWindowsStyle(norm) ? norm.toLowerCase() : norm;
};

/**
 * Is `child` the same location as `root`, or somewhere inside it? THE
 * cross-platform prefix-confinement test.
 *
 * 🔴 Use this instead of `child.startsWith(root.endsWith('/') ? root : root + '/')`.
 * That POSIX-only idiom (still inline in appBridge.ts's preview.launch and
 * appInstall.install) fails three ways on Windows: the picked root arrives as
 * `C:\proj` from the folder dialog while the app hands back `C:/proj/app` from
 * git or a bridge call, so no prefix ever matches; drive-letter case differs
 * (`c:\proj` vs `C:\proj`); and a UNC share (`\\nas\share`) is neither. It is
 * also the ONLY reason a naive prefix check is safe at all: `/a/bc` must not
 * count as inside `/a/b`, which a bare `startsWith(root)` gets wrong.
 *
 * Both arguments must be ABSOLUTE, ALREADY-RESOLVED OS paths. The comparison is
 * purely lexical — it cannot resolve `..` or a symlink — so a path carrying a
 * literal `..` segment is refused outright rather than silently accepted by a
 * prefix match (`/root/../..` string-starts with `/root`). Resolve first (Rust's
 * confine_to_root does), then confine.
 */
export const isPathInside = (child?: string | null, root?: string | null): boolean => {
    if (!child || !root) return false;
    if (hasTraversalSegment(child) || hasTraversalSegment(root)) return false;
    const c = pathKey(child);
    const r = pathKey(root);
    if (c === r) return true;
    // A filesystem root normalises to '' ('/') or 'c:' ('C:\') — the `${r}/`
    // prefix still does the right thing for both.
    return c.startsWith(`${r}/`);
};

/**
 * The forward-slash path of `child` relative to `root`: `''` when they are the
 * same location, `null` when `child` is not inside `root` (so a caller can
 * treat "outside" and "the root itself" differently instead of slicing blind).
 * Companion to isPathInside — `abs.slice(root.length)` is wrong whenever the
 * two disagree on separator style or drive-letter case.
 */
export const relativeUnderRoot = (root?: string | null, child?: string | null): string | null => {
    if (!isPathInside(child, root)) return null;
    const c = toPosix(String(child)).replace(/\/+$/, '');
    const r = toPosix(String(root)).replace(/\/+$/, '');
    if (c.length === r.length) return '';
    return c.slice(r.length).replace(/^\/+/, '');
};

/**
 * Compare two OS paths for identity across separator style, trailing slashes,
 * and (for Windows drive-letter paths) case. This is THE comparison for
 * worktree ownership (`c.worktreePath === wt.path` broke on Windows: Rust
 * mints `C:\...\worktrees\x` while `git worktree list` prints `C:/.../x`,
 * so every worktree looked like an unclaimed orphan and got force-pruned).
 */
export const samePath = (a?: string | null, b?: string | null): boolean =>
    !!a && !!b && pathKey(a) === pathKey(b);
