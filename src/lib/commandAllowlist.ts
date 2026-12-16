// User-configured shell command patterns the Code agent may run without asking
// for approval (when autonomy is auto-edit-ask-commands). One pattern per line in
// Settings; trailing * means prefix match (case-insensitive).

export const DEFAULT_ALLOWED_COMMANDS: readonly string[] = [
    'git *',
    'git status*',
    'git diff*',
    'git log*',
    'git branch*',
    'git show*',
    'git add *',
    'git commit *',
    'git push *',
    'git pull *',
    'gh *',
    'npx tsc *',
    'npm run typecheck*',
    'npm run lint*',
];

/**
 * A broader default allowlist for autonomous sub-agents, who run in the
 * background with no human to approve commands. Without this, a sub-agent that
 * tried any command not on the USER's allowlist (ls, cat, grep, npm …) was
 * auto-denied — too restrictive for ordinary dev work. These are safe read-only
 * inspection commands plus common project tooling.
 *
 * The risky/mutative gates in commandSafety.ts remain the final word: a command
 * that matches this set but is destructive (`rm`) or makes changes (`npm install`,
 * `make`) is still denied. So `grep` runs, `npm test` runs, but `npm install`
 * and `sudo …` do not — see `approveCommand`'s sub-agent branch.
 */
export const SUBAGENT_DEFAULT_ALLOWED = new Set([
    // Git plumbing. The user's allowlist (Settings → "always-allowed commands")
    // is the FIRST gate approveCommand tries, and its default ships `git *` /
    // `gh *`, so git/gh already run for most sub-agents. But a user who clears or
    // narrows that list silently strips a sub-agent of git access, which the
    // sub-agent prompt promises it has — and the risky/mutative gates still deny
    // the destructive ones (git push --force, git reset --hard, git clean, …),
    // so listing them here is safe: `git status`/`git diff`/`git log`/`git show`
    // run, `git commit`/`git push`/`git reset --hard` do not. See the lockstep
    // note on CODE_TOOLS_HINT_SUBAGENT.
    'git', 'gh',
    // read-only inspection
    'ls', 'cat', 'grep', 'find', 'wc', 'head', 'tail', 'sed', 'awk', 'which',
    'file', 'stat', 'diff', 'echo', 'pwd', 'env', 'whoami', 'date', 'uname',
    // Windows equivalents — agent_exec runs cmd.exe there, where the POSIX
    // names above don't exist. Without these a Windows sub-agent is auto-denied
    // every filesystem inspection (`dir`) while being "allowed" commands that
    // can't run (`ls`). All read-only.
    'dir', 'type', 'findstr', 'where', 'more', 'fc', 'set', 'ver', 'hostname', 'tasklist',
    // common project tooling. 🔴 The mutative gate (commandSafety.ts) is the
    // FINAL word on these — `npm`/`npx` are in the set so `npm test`,
    // `npx tsc --noEmit`, `npx tsx <file>.test.ts`, `npx vitest …`,
    // `npx jest …`, and `npx mocha …` pass, but `npm install`, `npx <arbitrary
    // tool>`, and `npm run <script>` are still denied as mutative (see
    // isSubagentBuildAllowed for the narrow compile/test carveouts). The
    // sub-agent prompt must only name the invocations that actually survive that
    // gate.
    'npm', 'npx', 'cargo', 'rustc', 'python', 'python3', 'node', 'pip', 'pip3',
    'make', 'cmake', 'go',
]);

/**
 * True when `command` is covered by the sub-agent default allowlist. Like
 * `isCommandAllowed`, a compound command is allowed only when EVERY
 * `&&`/`;`/`||` segment's first token is in the set (or is a trivial `cd`) —
 * so `grep foo && rm -rf /` is not smuggled through on `grep`'s coattails.
 */
export function isSubagentDefaultAllowed(command: string): boolean {
    const cmd = command.trim();
    if (!cmd) return false;
    const segments = commandSegments(cmd);
    if (segments.length === 0) return false;
    return segments.every((segment) => isTrivialSegment(segment) || firstTokenInSet(segment, SUBAGENT_DEFAULT_ALLOWED));
}

/**
 * Repo-tracked shell scripts an autonomous sub-agent may run. These are the
 * project's own committed tooling under `scripts/` — the SAME trust level as
 * `npm test` (which runs whatever `package.json` defines) or `cargo build`
 * (which runs whatever the project's build does): the script is code the
 * project owners wrote and reviewed, not something a model fetched off the
 * internet. The canonical case is `bash scripts/build-doctor.sh`, the FIRST
 * step AGENTS.md's golden rules require in every fresh session — it installs
 * the arch-proof toolchain (esbuild/@tauri-apps/cli native binaries for BOTH
 * CPU arches) and is idempotent, touching only node_modules. Without this
 * carveout a sub-agent hit "not on the allowlist" running exactly that step.
 *
 * Narrow by design, mirroring `isSubagentBuildAllowed`'s stance on generic
 * runners: `bash`/`sh` is deliberately NOT added to SUBAGENT_DEFAULT_ALLOWED,
 * because a first-token match there would green-light `bash -c "rm -rf /"` and
 * any downloaded script. Instead the path must point at a `.sh` file INSIDE the
 * repo's `scripts/` directory: no `..` traversal, no leading flags (so
 * `bash -c …` stays refused), and `.sh` must be the LAST token (no trailing
 * args/redirects — the documented invocation is bare `bash scripts/x.sh`).
 * The risky gate runs BEFORE this, and the mutative gate AFTER, so a compound
 * still needs every piece safe: `bash scripts/x.sh && rm -rf /` is denied on
 * `rm`, and `bash scripts/x.sh && npm install` is denied on `npm install`.
 */
const SUBAGENT_REPO_SCRIPT_PATTERN = /^(?:bash|sh)\s+(?:\.\/)?scripts\/(?!.*\.\.)\S+\.sh$/i;

const isSubagentRepoScriptSegment = (segment: string): boolean =>
    SUBAGENT_REPO_SCRIPT_PATTERN.test(segment.trim());

/**
 * True when `command` passes the FULL sub-agent allowlist gate: every
 * `&&`/`;`/`||` segment is either a trivial `cd`, a first token in
 * SUBAGENT_DEFAULT_ALLOWED, or a repo-tracked `scripts/*.sh` invocation. This
 * is the check `approveCommand`'s sub-agent branch calls (shellHandler.ts);
 * `isSubagentDefaultAllowed` is the first-token-only subset it used to call
 * alone, which is why `bash scripts/build-doctor.sh` (first token `bash`, not
 * in the set) used to fall through to the generic "not on the allowlist"
 * denial. Combining the two as a per-segment disjunct — rather than OR-ing two
 * `every()` checks — is what lets a MIXED compound like
 * `bash scripts/build-doctor.sh && npx tsc --noEmit` pass (both segments safe,
 * neither function's `every()` alone covers both).
 *
 * The risky gate (commandSafety.ts) runs BEFORE this — a destructive segment
 * taints the whole compound before we get here — and the mutative gate runs
 * AFTER, so an allowed-but-mutative segment (`npm install`, `npm run <script>`)
 * is still denied unless `isSubagentBuildAllowed` carves out a direct compile.
 */
export function isSubagentCommandAllowed(command: string): boolean {
    const cmd = command.trim();
    if (!cmd) return false;
    const segments = commandSegments(cmd);
    if (segments.length === 0) return false;
    return segments.every(
        (segment) =>
            isTrivialSegment(segment) ||
            firstTokenInSet(segment, SUBAGENT_DEFAULT_ALLOWED) ||
            isSubagentRepoScriptSegment(segment),
    );
}

/**
 * A COMPILE step an autonomous sub-agent may run even though the mutative gate
 * classifies it as "runs a build or codegen step".
 *
 * Why this exists: a sub-agent is told to verify its own work, and for a Rust or
 * Go project verification IS compiling. Denying it meant sub-agents could not
 * check whether the code they had just written even builds, so they reported
 * success on work they had never run.
 *
 * Why it is a narrow list and NOT the whole build class: `make`, `cmake`,
 * `npm run <script>`, `npx <tool>` and `bunx` run whatever the PROJECT defines —
 * a "build" target can publish, deploy, or delete. These entries are toolchain
 * compilers invoked directly, where the command names its own effect. Adding a
 * generic script runner here would hand sub-agents arbitrary unreviewed execution.
 * `cargo check` and `go vet` are pure analysis; `cargo build`/`go build` write
 * only build artifacts. Every segment must qualify, so
 * `cargo build && npm run deploy` does not slip through.
 */
const SUBAGENT_BUILD_PATTERNS: readonly RegExp[] = [
    /^cargo\s+(build|check)\b/i,
    /^go\s+(build|vet)\b/i,
];

/**
 * A TEST-RUNNER step an autonomous sub-agent may run even though the mutative
 * gate (commandSafety.ts) classifies it as "runs a build or codegen step". The
 * canonical case is `npx tsx <file>.test.ts`, which transpiles-and-runs a
 * TypeScript test file that uses `node:assert/strict` and either passes or
 * throws — read-only w.r.t. the repo: it installs nothing, builds no artifacts,
 * deploys nothing, and mutates no source. Sub-agents are told to verify their
 * fixes by running a scoped test file; without this carveout `npx tsx` matched
 * the mutative gate's bare-`npx` rule (readOnlyNpx carves out only tsc/eslint,
 * deliberately NOT tsx — see commandSafety.ts) and `isSubagentBuildAllowed` had
 * no pattern for it, so sub-agents hit "npx tsx isn't on my allowlist" and
 * skipped verification, reporting success on code they had never run.
 *
 * Why `npx tsx` specifically and NOT a generic `npx <tool>` carveout: a bare
 * `npx <arbitrary tool>` fetches and runs an unreviewed package off the network
 * — a real mutative risk the gate is right to refuse. `npx tsx <script>` only
 * runs a script that ALREADY lives in the repo (the sub-agent just wrote it or
 * it is committed), and npm resolves `tsx` from the already-installed
 * node_modules — the same trust level as `npm test` running the project's own
 * test script, or `cargo build` compiling the repo's own sources. The regex
 * pins each runner as a standalone token after `npx` (`(?:\s|$)`, not `\b`), so a
 * hyphenated impostor like `npx tsx-evil-pkg` or `npx vitest-evil` does NOT
 * match, and `npx --yes some-installer` stays refused (the runner must be the
 * FIRST word after npx — `--yes` bypasses the install prompt, which is the
 * network-fetch risk we refuse). `npx tsx` with no file argument
 * (`npx tsx --version`, bare `npx tsx`) also matches — both are harmless. Every
 * segment of a compound must still qualify, so
 * `npx tsx foo.test.ts && npm install` is denied on the `npm install` segment.
 *
 * Why vitest/jest/mocha are listed alongside tsx: they are the SAME kind of
 * tool — test runners that execute test files already living in the repo, install
 * nothing, deploy nothing, and either pass or throw. A sub-agent that writes a
 * vitest/jest test file (instead of a tsx + node:assert script) needs to run it,
 * and the trust rationale is identical: npm resolves the runner from the
 * already-installed node_modules, and it runs the repo's own sources — not
 * something fetched off the network. `npx vitest path/to/file.test.ts`,
 * `npx jest foo.test.ts`, `npx mocha spec/*.test.js` all qualify. Generic npx
 * BUILD tools (`npx vite build`, `npx esbuild …`) are deliberately NOT here:
 * they write build artifacts and behave like `npm run <script>` (denied by
 * SUBAGENT_BUILD_PATTERNS' stance on project-defined runners — a "build" target
 * can publish or delete); a sub-agent verifies a frontend build via the repo's
 * own committed `scripts/*.sh` or `npm test`, not by invoking the bundler raw.
 */
const SUBAGENT_TEST_PATTERNS: readonly RegExp[] = [
    /^npx\s+tsx(?:\s|$)/i,
    /^npx\s+vitest(?:\s|$)/i,
    /^npx\s+jest(?:\s|$)/i,
    /^npx\s+mocha(?:\s|$)/i,
];

/**
 * True when `command` is a mutative step an autonomous sub-agent is nonetheless
 * allowed to run — a direct toolchain COMPILE (SUBAGENT_BUILD_PATTERNS) or a
 * scoped test-runner invocation (SUBAGENT_TEST_PATTERNS). This is the carveout
 * the sub-agent branch in shellHandler.ts consults AFTER the mutative gate
 * flags the command: the command is still "mutative" (mutativeCommandReason
 * returns a reason), but if every `&&`/`;`/`||` segment qualifies here the
 * sub-agent may run it anyway. A non-qualifying segment (e.g. `npm install`
 * chained after `npx tsx foo.test.ts`) fails the `every()` and is denied, so the
 * carveout cannot smuggle unrelated mutative work through on tsx's coattails.
 */
export function isSubagentBuildAllowed(command: string): boolean {
    const segments = commandSegments(command.trim());
    if (segments.length === 0) return false;
    return segments.every(
        (segment) =>
            isTrivialSegment(segment) ||
            SUBAGENT_BUILD_PATTERNS.some((pattern) => pattern.test(segment.trim())) ||
            SUBAGENT_TEST_PATTERNS.some((pattern) => pattern.test(segment.trim())),
    );
}

const firstTokenInSet = (segment: string, set: Set<string>): boolean => {
    const first = segment.trim().split(/\s+/)[0]?.toLowerCase();
    return Boolean(first) && set.has(first);
};

/** Prefix sent through the approval-card "always allow" buttons. */
export const ALLOWLIST_ANSWER_PREFIX = '__allowlist__:';

export function allowlistAnswer(pattern: string): string {
    return `${ALLOWLIST_ANSWER_PREFIX}${pattern.trim()}`;
}

export function parseAllowlistAnswer(answer: string): string | null {
    if (!answer.startsWith(ALLOWLIST_ANSWER_PREFIX)) return null;
    const pattern = answer.slice(ALLOWLIST_ANSWER_PREFIX.length).trim();
    return pattern || null;
}

/** Split compound shell commands (cd … && git …) into checkable segments.
 * Single `&` is included because it is cmd.exe's statement separator on
 * Windows (`dir & del /q *` must not be judged on `dir` alone); on POSIX it
 * only over-splits a background `cmd &`, which merely adds scrutiny. The
 * lookarounds keep redirect ampersands intact: `2>&1` / `>&2` / bash's `&>`
 * are file-descriptor syntax, not separators. */
export function commandSegments(command: string): string[] {
    return command
        .split(/(?:&&|\|\||;|(?<![><])&(?![>&]))/)
        .map((part) => part.trim())
        .filter(Boolean);
}

/** Parse the Settings textarea (one pattern per line). Empty lines ignored. */
export function parseAllowedCommandsText(text: string): string[] {
    return text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
}

export function formatAllowedCommandsText(patterns: readonly string[]): string {
    return patterns.join('\n');
}

const matchesPattern = (candidate: string, patterns: readonly string[]): boolean => {
    const lower = candidate.trim().toLowerCase();
    if (!lower) return false;
    for (const raw of patterns) {
        const pattern = raw.trim();
        if (!pattern) continue;
        if (pattern.endsWith('*')) {
            const prefix = pattern.slice(0, -1).toLowerCase();
            if (lower.startsWith(prefix)) return true;
        } else if (lower === pattern.toLowerCase()) {
            return true;
        }
    }
    return false;
};

// A segment that's safe to ride along in an allowlisted compound: a bare `cd`
// grants nothing on its own (each agent_exec spawns a fresh shell anyway). This
// keeps the canonical `cd /path && git diff` matching `git diff*`.
const isTrivialSegment = (segment: string): boolean => /^cd(\s|$)/i.test(segment.trim());

/**
 * True when `command` is covered by the allowlist. A compound command is allowed
 * only when EVERY `&&`/`;`/`||` segment matches a pattern (or is a trivial `cd`)
 * — one benign segment must never approve whatever is chained after it. The old
 * any-segment rule (and the whole-string prefix check) let `git diff && rm -rf ~`
 * run unprompted off the default `git *` pattern. An EXACT (non-`*`) pattern can
 * still name a full compound the user spelled out verbatim in Settings.
 */
export function isCommandAllowed(command: string, patterns: readonly string[]): boolean {
    const cmd = command.trim();
    if (!cmd || patterns.length === 0) return false;
    const exactWhole = patterns.some((raw) => {
        const pattern = raw.trim();
        return pattern.length > 0 && !pattern.endsWith('*') && cmd.toLowerCase() === pattern.toLowerCase();
    });
    if (exactWhole) return true;
    const segments = commandSegments(cmd);
    if (segments.length === 0) return false;
    return segments.every((segment) => isTrivialSegment(segment) || matchesPattern(segment, patterns));
}

export function hasAllowlistPattern(pattern: string, patterns: readonly string[]): boolean {
    const want = pattern.trim().toLowerCase();
    return patterns.some((entry) => entry.trim().toLowerCase() === want);
}

/** Suggest allowlist entries for the approval card ("always allow git", etc.). */
export function suggestAllowlistPatterns(command: string): { broad?: string; specific?: string } {
    for (const segment of commandSegments(command)) {
        const git = /^\s*git(?:\s+(\S+))?/i.exec(segment);
        if (git) {
            const sub = git[1]?.toLowerCase();
            return {
                broad: 'git *',
                specific: sub ? `git ${sub}*` : 'git *',
            };
        }
        if (/^\s*gh\b/i.test(segment)) {
            return { broad: 'gh *', specific: 'gh *' };
        }
        if (/^\s*npx\s+tsc\b/i.test(segment)) {
            return { broad: 'npx tsc *', specific: 'npx tsc *' };
        }
        if (/^\s*npm\s+run\s+(\S+)/i.test(segment)) {
            const npm = /^\s*npm\s+run\s+(\S+)/i.exec(segment);
            const script = npm?.[1];
            if (script) return { broad: `npm run ${script}*`, specific: `npm run ${script}*` };
        }
    }
    return {};
}
