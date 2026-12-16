// A small, dependency-free glob engine for the `find_files` tool
// (src/code/turn/searchHandlers.ts) and, by extension, `repo_outline`'s
// optional path scoping.
//
// Why hand-rolled instead of a library: the match target is always a plain
// repo-relative path STRING already produced by lib/desktop.ts's
// listProjectFiles (no filesystem access needed here at all), so a ~100-line
// glob-to-RegExp compiler is enough — pulling in a real dependency (minimatch,
// picomatch, …) for this would be the "no new heavy dependency" rule for a
// problem this small. Supports the patterns people actually type: `*` (one
// path segment), `**` (any number of segments, incl. zero), `?` (one
// character), `[...]`/`[!...]` character classes, and `{a,b,c}` brace
// alternation (including nested braces).
//
// Cross-platform: every path — the glob pattern AND the candidate — is run
// through toPosix() before matching, so `src\\code\\*.ts` (a Windows-typed
// pattern) and `src/code/foo.ts` (a POSIX candidate, or the reverse) match
// exactly the way a user typing either separator would expect. See AGENTS.md's
// paths.ts rule: never split an OS path on a literal '/'.

import { toPosix } from './paths';

/** Escape one literal character for use inside a RegExp built with `new RegExp(str)`. */
const escapeRegExpChar = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Split a brace-group's inner text on top-level commas (commas inside a
 *  NESTED `{...}` don't split — `{a,{b,c}}` has two top-level parts: `a` and `{b,c}`). */
const splitTopLevelCommas = (s: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const ch of s) {
        if (ch === '{') depth += 1;
        if (ch === '}') depth -= 1;
        if (ch === ',' && depth === 0) {
            parts.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    parts.push(current);
    return parts;
};

// Safety valve against a pathological pattern (deeply nested/huge brace
// groups) blowing up into an enormous variant list. Bounded output applies to
// the ENGINE's own internals too, not just what the model sees.
const MAX_BRACE_ITERATIONS = 20;
const MAX_BRACE_VARIANTS = 256;

/**
 * Expand `{a,b,c}` groups (including nested ones) into every literal
 * combination — shell-style brace expansion. A pattern with no `{` returns
 * `[pattern]` unchanged. An unbalanced `{` is left as a literal character
 * (compileSingleGlob then matches it literally), never thrown.
 */
export function expandBraces(pattern: string): string[] {
    let variants = [pattern];
    for (let iteration = 0; iteration < MAX_BRACE_ITERATIONS; iteration += 1) {
        let changed = false;
        const next: string[] = [];
        for (const variant of variants) {
            if (next.length >= MAX_BRACE_VARIANTS) {
                next.push(variant);
                continue;
            }
            const start = variant.indexOf('{');
            if (start === -1) {
                next.push(variant);
                continue;
            }
            let depth = 0;
            let end = -1;
            for (let i = start; i < variant.length; i += 1) {
                if (variant[i] === '{') depth += 1;
                else if (variant[i] === '}') {
                    depth -= 1;
                    if (depth === 0) {
                        end = i;
                        break;
                    }
                }
            }
            if (end === -1) {
                // Unbalanced brace — no valid group here; leave the rest alone.
                next.push(variant);
                continue;
            }
            const prefix = variant.slice(0, start);
            const suffix = variant.slice(end + 1);
            const inner = variant.slice(start + 1, end);
            for (const part of splitTopLevelCommas(inner)) next.push(`${prefix}${part}${suffix}`);
            changed = true;
        }
        variants = next;
        if (!changed) break;
    }
    return variants;
}

/**
 * Compile ONE brace-free glob pattern (POSIX-separated) to a RegExp anchored
 * at both ends. `**` matches across segments (including the empty case, so
 * `a/**\/b` matches `a/b` too); a bare `*` never crosses a `/`.
 */
function compileSingleGlob(pattern: string): RegExp {
    let out = '';
    let i = 0;
    const n = pattern.length;
    while (i < n) {
        const c = pattern[i];
        if (c === '*') {
            if (pattern[i + 1] === '*') {
                i += 2;
                if (pattern[i] === '/') {
                    out += '(?:.*/)?';
                    i += 1;
                } else {
                    out += '.*';
                }
                continue;
            }
            out += '[^/]*';
            i += 1;
            continue;
        }
        if (c === '?') {
            out += '[^/]';
            i += 1;
            continue;
        }
        if (c === '[') {
            let j = i + 1;
            let negate = false;
            if (pattern[j] === '!' || pattern[j] === '^') {
                negate = true;
                j += 1;
            }
            let cls = '';
            while (j < n && pattern[j] !== ']') {
                cls += pattern[j];
                j += 1;
            }
            if (j >= n) {
                // Unterminated class — fall back to a literal '['.
                out += '\\[';
                i += 1;
                continue;
            }
            out += `[${negate ? '^' : ''}${cls.replace(/\\/g, '\\\\')}]`;
            i = j + 1;
            continue;
        }
        out += escapeRegExpChar(c);
        i += 1;
    }
    return new RegExp(`^${out}$`);
}

/**
 * Does `relPath` match `glob`? Both are normalized to forward slashes first.
 * A pattern with no `/` matches the BASENAME at any depth (so `find_files`
 * with `"*.test.ts"` finds them project-wide, not just at the root) — the
 * same convention as .gitignore and most fuzzy file finders. A pattern that
 * DOES contain `/` is matched against the whole relative path.
 */
export function matchesGlob(relPath: string, glob: string): boolean {
    const path = toPosix(relPath).replace(/^\.\//, '').replace(/^\/+/, '');
    const rawPattern = toPosix(glob.trim()).replace(/^\.\//, '');
    const effectivePattern = rawPattern.includes('/') ? rawPattern.replace(/^\/+/, '') : `**/${rawPattern}`;
    for (const variant of expandBraces(effectivePattern)) {
        if (compileSingleGlob(variant).test(path)) return true;
    }
    return false;
}

/** Convenience wrapper: every path in `paths` that matches `glob`, order preserved. */
export const findMatchingFiles = (paths: readonly string[], glob: string): string[] =>
    paths.filter((p) => matchesGlob(p, glob));
