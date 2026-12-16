// Shared "does this path matter" filter for the repo-structure tools
// (repo_outline / find_files / search_files — src/code/turn/searchHandlers.ts).
//
// Cross-platform, pure, dependency-free: it operates on repo-relative path
// STRINGS (either separator), never on a live filesystem. The real ignore work
// for a git repo already happens one layer down, in lib/desktop.ts's
// listProjectFiles() (`git ls-files --cached --others --exclude-standard`,
// which honors .gitignore for real); this module is defense-in-depth for the
// non-git fallback walk AND the thing that makes "respect ignores" testable
// without a Tauri bridge or a live git checkout. It is deliberately NOT a
// .gitignore pattern parser (no glob-negation, no per-directory .gitignore
// merging) — that complexity belongs to git, which already does it correctly;
// re-deriving it here would be exactly the kind of "index that can lie" the
// no-embeddings decision (Kanban card 7) warned against, applied to ignores
// instead of summaries.

import { toPosix } from './paths';

/** Directory NAMES (not paths) that are never worth showing in an outline,
 *  a glob match, or a content search — build output, dependency caches, and
 *  VCS internals. Mirrors SEARCH_EXCLUDE_DIRS in lib/codeTools.ts (kept as an
 *  independent literal, not an import, so this module has zero dependency on
 *  that one — see the file header). */
export const IGNORED_DIR_NAMES = new Set([
    'node_modules',
    'dist',
    'build',
    'target',
    '.git',
    '.next',
    'out',
    '.svelte-kit',
    '.venv',
    'venv',
    '__pycache__',
    'coverage',
    '.cache',
]);

/** Hidden dot-directories that hold another AGENT's working state (a `.claude`
 *  worktree, `.chatoss/worktrees`, `.cursor`, …) rather than project source.
 *  Mirrors HIDDEN_SEARCH_DIRS in lib/codeTools.ts for the same reason as above:
 *  an agent must never wander into (or report on) a different tool's files. */
export const HIDDEN_TOOLING_DIRS = new Set(['.claude', '.chatoss', '.cursor', '.aider', '.codeium', '.continue']);

/** True for a path SEGMENT that is a hidden dot-directory name (`.git`, `.env`
 *  is a dot-FILE and never reaches here since this tests one segment at a
 *  time, not the whole path). Length > 1 excludes the bare `.`/`..` segments
 *  that a naive split can produce. */
const isHiddenSegment = (segment: string): boolean => segment.startsWith('.') && segment.length > 1;

/**
 * Should this repo-relative path be hidden from repo_outline / find_files /
 * search_files? True when ANY ANCESTOR directory segment is a well-known
 * build/vendor directory, a hidden dot-directory, or (defensively) a `..`
 * escape segment (a well-formed relative listing should never contain one,
 * but a caller that passes a stray absolute/escaping path must not be walked
 * as if it were inside the project).
 *
 * 🔴 The FINAL segment — the path's own file (or directory) name — is
 * exempted from the generic "starts with a dot" hidden-directory rule
 * (`isHiddenSegment`), even though `IGNORED_DIR_NAMES`/`HIDDEN_TOOLING_DIRS`
 * still apply to it: a dot-FILE (`.env`, `.gitignore`, `.eslintrc`, `.npmrc`
 * — real, commonly-important project config) "starts with a dot" exactly
 * the same way a hidden directory does, and this file's earlier doc comments
 * always intended it to stay visible ("dot-FILES stay visible... real
 * project config") — this is the code path that makes that true. Without the
 * exemption, `find_files`/`repo_outline` could never surface `.env.example`
 * or `.eslintrc`, and `search_files` could never scan them.
 *
 * Accepts either separator — callers may hand this a path fresh from
 * `listProjectFiles` (already POSIX from git) or a Windows-walked fallback
 * path (backslashed) — see AGENTS.md's paths.ts rule: never split on '/'
 * without normalizing first.
 */
export const isIgnoredRelPath = (relPath: string): boolean => {
    const segments = toPosix(relPath).split('/').filter(Boolean);
    const lastIndex = segments.length - 1;
    return segments.some((segment, i) => {
        if (segment === '..' || IGNORED_DIR_NAMES.has(segment) || HIDDEN_TOOLING_DIRS.has(segment)) return true;
        if (i === lastIndex) return false; // the file/dir's own name — see above
        return isHiddenSegment(segment);
    });
};

/** Filter a flat path list down to the ones repo_outline / find_files /
 *  search_files may show. Order-preserving. */
export const filterIgnoredPaths = (paths: readonly string[]): string[] => paths.filter((p) => !isIgnoredRelPath(p));
