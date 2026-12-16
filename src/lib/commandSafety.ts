// Auto mode's command gate. Agent mode auto-runs read-only commands and only
// pauses for mutative or risky ones (see mutativeCommandReason); AUTO mode
// flips the default even further — run everything EXCEPT commands matching this
// destructive/risky blocklist, which still pause for the approval card.
// Default-allow is the mode's contract ("approvals should be rare"); the
// cautious default lives in Agent mode (ask before changes), and every run
// still echoes into the visible terminal. Matching mirrors commandAllowlist's segment splitting so ONE
// risky segment taints a compound command (`git add . && rm -rf src` must ask even
// though `git add` is benign) — the opposite polarity of the allowlist's
// any-segment-matches, which is correct for each: allow needs one trusted piece
// named by the user; risk needs every piece to be harmless.

import { commandSegments } from './commandAllowlist';

interface RiskRule {
    why: string;
    test: (segment: string) => boolean;
}

// Rules run against each raw (trimmed, original-case) segment. Case-insensitive
// regexes except where case is meaningful (git branch -D vs -d).
// First-token rules use `(\s|$)` rather than `\b` so a hyphenated binary that
// merely STARTS with a risky word (kill-server, rm-helper) isn't flagged.
const SEGMENT_RULES: RiskRule[] = [
    { why: 'runs with elevated privileges', test: (s) => /^(sudo|doas)(\s|$)/i.test(s) },
    { why: 'deletes files', test: (s) => /^(rm|rmdir|unlink|shred|srm)(\s|$)/i.test(s) },
    {
        why: 'force-pushes or deletes remote branches',
        test: (s) => /^git\s+push\b/i.test(s) && /(\s(--force(-with-lease)?|--mirror|--delete|-f)\b|\s:\S)/i.test(s),
    },
    { why: 'discards local commits/changes', test: (s) => /^git\s+reset\b/i.test(s) && /--hard\b/i.test(s) },
    { why: 'deletes untracked files', test: (s) => /^git\s+clean\b/i.test(s) },
    {
        why: 'discards working-tree changes',
        test: (s) => /^git\s+checkout\b/i.test(s) && (/\s--(\s|$)/.test(s) || /\s\.\s*$/.test(s)),
    },
    {
        // `git restore --staged <p>` only unstages (safe); anything touching the
        // worktree throws edits away.
        why: 'discards working-tree changes',
        test: (s) => /^git\s+restore\b/i.test(s) && !(/--staged\b/i.test(s) && !/(--worktree|\s-W\b)/.test(s)),
    },
    { why: 'force-deletes a branch', test: (s) => /^git\s+branch\b/.test(s) && /\s-[a-zA-Z]*D\b/.test(s) },
    { why: 'drops stashed changes', test: (s) => /^git\s+stash\s+(drop|clear)\b/i.test(s) },
    { why: 'rewrites repository history', test: (s) => /^git\s+(filter-branch|filter-repo)\b/i.test(s) },
    { why: 'publishes a package', test: (s) => /^((npm|pnpm|yarn)\s+publish|cargo\s+publish|gem\s+push|twine\s+upload)\b/i.test(s) },
    {
        why: 'uninstalls software',
        test: (s) =>
            /^(brew|apt|apt-get|yum|dnf|port)\s+(uninstall|remove|purge|autoremove)\b/i.test(s) ||
            (/^npm\s+(uninstall|remove|rm|unlink)\b/i.test(s) && /(\s-g\b|--global\b)/i.test(s)),
    },
    { why: 'affects the whole system', test: (s) => /^(shutdown|reboot|halt|poweroff|launchctl|systemctl)(\s|$)/i.test(s) },
    { why: 'writes raw disks / formats storage', test: (s) => /^(diskutil|fdisk|dd)(\s|$)/i.test(s) || /^mkfs(\.|\s|$)/i.test(s) },
    { why: 'kills processes', test: (s) => /^(kill|pkill|killall)(\s|$)/i.test(s) },
    { why: 'changes system preferences', test: (s) => /^defaults\s+(write|delete)\b/i.test(s) },
    { why: 'recursively changes permissions/ownership', test: (s) => /^(chmod|chown|chgrp)\b/i.test(s) && /\s-[a-zA-Z]*R/.test(s) },
    { why: 'can access the keychain', test: (s) => /^security(\s|$)/i.test(s) },
    { why: 'scripts other applications', test: (s) => /^osascript(\s|$)/i.test(s) },
    { why: 'deletes files via find', test: (s) => /^find\b/i.test(s) && /(-delete\b|-exec\s+(sudo\s+)?rm\b)/i.test(s) },
    { why: 'wipes scheduled jobs', test: (s) => /^crontab\b/i.test(s) && /\s-[a-zA-Z]*r/.test(s) },
    { why: 'removes containers/images', test: (s) => /^docker\s+(rm|rmi|volume\s+rm)\b/i.test(s) || (/^docker\b/i.test(s) && /\bprune\b/i.test(s)) },
    // ── Windows (cmd.exe) equivalents — the agent's shell there is cmd, so the
    // POSIX names above never match the commands a Windows agent actually runs.
    { why: 'deletes files', test: (s) => /^(del|erase|rd)(\s|$)/i.test(s) },
    { why: 'kills processes', test: (s) => /^taskkill(\s|$)/i.test(s) },
    { why: 'writes raw disks / formats storage', test: (s) => /^(format|diskpart|vssadmin|cipher|bcdedit)(\s|$)/i.test(s) },
    { why: 'changes the Windows registry', test: (s) => /^reg(\.exe)?\s+(delete|add|import|unload)\b/i.test(s) },
    { why: 'stops or deletes system services', test: (s) => /^(sc|net)(\.exe)?\s+(stop|delete|pause)\b/i.test(s) },
    { why: 'changes file ownership/ACLs', test: (s) => /^(icacls|takeown)(\s|$)/i.test(s) },
    {
        // PowerShell is the useful shell on Windows, so a bare `powershell
        // Get-Process` stays free — flag encoded/eval payloads and the
        // destructive verbs, mirroring the POSIX rules above.
        why: 'destructive PowerShell command',
        test: (s) =>
            /^(powershell(\.exe)?|pwsh(\.exe)?)(\s|$)/i.test(s) &&
            /(-e(nc(odedcommand)?)?\s|invoke-expression|\biex\b|remove-item|format-volume|clear-disk|stop-computer|restart-computer|stop-service|remove-itemproperty|set-executionpolicy)/i.test(s),
    },
];

// Rules run against the FULL command — segment splitting drops pipes, and these
// risks live in the piping itself.
const WHOLE_COMMAND_RULES: RiskRule[] = [
    {
        why: 'pipes a download into a shell',
        test: (c) =>
            /\b(curl|wget|iwr|invoke-webrequest)\b/i.test(c) &&
            /\|\s*(sudo\s+)?\S*(sh|bash|zsh|fish|cmd(\.exe)?|powershell(\.exe)?|pwsh|iex)\b/i.test(c),
    },
    { why: 'deletes files via xargs', test: (c) => /\bxargs\b/i.test(c) && /\brm\b/i.test(c) },
    { why: 'writes into system directories', test: (c) => />+\s*['"]?\/(etc|System|Library|usr|bin|sbin|var)\//.test(c) },
    { why: 'writes into system directories', test: (c) => />+\s*['"]?[A-Za-z]:[\\/](Windows|Program Files( \(x86\))?|ProgramData)[\\/]/i.test(c) },
];

/**
 * Why `command` is too risky to auto-run in Auto mode, or null when it looks
 * non-destructive. Heuristic by design: shell can always be obfuscated past a
 * static check, so this is a guard against the agent's ordinary destructive
 * mistakes, not a sandbox — Agent mode (approve everything) remains the
 * cautious option.
 */
export function riskyCommandReason(command: string): string | null {
    const cmd = command.trim();
    if (!cmd) return null;
    for (const rule of WHOLE_COMMAND_RULES) {
        if (rule.test(cmd)) return rule.why;
    }
    for (const segment of commandSegments(cmd)) {
        for (const rule of SEGMENT_RULES) {
            if (rule.test(segment)) return rule.why;
        }
    }
    return null;
}

// Blank out quoted spans before scanning for shell redirects, so a `>` inside a
// string (`grep -n "a->b" file.ts`) can't be read as one. Quoted text collapses
// to a `Q` placeholder rather than vanishing, so a QUOTED redirect target
// (`> "my notes.txt"`) still reads as a real path. Deliberately NOT used by
// riskyCommandReason's system-directory rule: blanking `> "/etc/passwd"` there
// would hide a real risk.
const stripQuoted = (segment: string): string => segment.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q');

// One output redirect: an optional source descriptor (`2>`) or both-streams `&>`,
// the `>`/`>>` operator, an optional noclobber-override `|`, then the target —
// either a descriptor dup/close (`&1`, `&-`, `&1-`) or a path. The gap before the
// target is `\s*`, so a target past a line continuation still counts; failing to
// find one only ever suppresses a prompt, which is the unsafe direction.
//
// The leading-boundary lookbehind `(?<=^|[\s|])` requires the operator to be a
// STANDALONE shell token — preceded by whitespace, a pipe, or the segment start.
// Without it, a `>` glued inside an UNQUOTED word matched as a redirect: the
// quoted-span stripper (`stripQuoted`) only blanks `>` inside quotes, so
// `grep a->b file.ts` and `--word-diff=plain` read as writing `b` / `plain`.
// Requiring the boundary keeps `2>&1`, `&>out`, `2>err.log` (operators after a
// space) while rejecting `>` mid-word. (The optional `\d+|&` source-descriptor
// prefix is part of the operator, so `2>` is covered by the same boundary.)
const OUTPUT_REDIRECT_RE = /(?<=^|[\s|])(?:\d+|&)?>>?\|?\s*(&\d+-?|&-|&?[^\s;|&<>]+)?/g;

// Redirect targets that swallow output without creating a file.
const NULL_SINK_RE = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/i;

/**
 * True when `segment` redirects output into a real file. The naive check — `>`
 * followed by any non-space — reads the file-descriptor idioms as writes: `2>&1`
 * is `>` then `&`, so EVERY `cmd 2>&1 | tail` prompted in Agent mode despite
 * writing nothing. Each redirect is now classified on its own target, which also
 * closes the reverse hole in the old "no /dev/null anywhere in the segment"
 * guard (`echo hi > out.txt 2>/dev/null` counted as writing nothing).
 */
const writesToFile = (segment: string): boolean => {
    for (const match of stripQuoted(segment).matchAll(OUTPUT_REDIRECT_RE)) {
        const target = match[1];
        if (!target) continue; // bare `>` with no target — incomplete, not a write
        if (/^&(\d+-?|-)$/.test(target)) continue; // 2>&1, >&2, 2>&-: descriptors only
        // bash's `>&file` form sends BOTH streams to a file, so the `&` is not
        // part of the path.
        if (!NULL_SINK_RE.test(target.replace(/^&/, ''))) return true;
    }
    return false;
};

// `npx`/`bunx` usually means "fetch and run an arbitrary package", which earns a
// prompt — but a checker whose whole job is to REPORT is not a build step, and
// this repo type-checks with `npx tsc --noEmit`. So carve out the pure checkers,
// each pinned to the flags that keep them read-only: bare `npx tsc` DOES emit
// .js and `eslint --fix` DOES rewrite files, so those still ask. The binary must
// be the FIRST word after npx, which keeps `npx --yes some-installer` (and `npx
// tsx script.ts`, which runs arbitrary code) prompting.
const readOnlyNpx = (segment: string): boolean => {
    const tool = /^(?:npx|bunx)\s+(tsc|eslint)\b/i.exec(segment)?.[1]?.toLowerCase();
    if (tool === 'tsc') return /(?:^|\s)--noemit\b/i.test(segment);
    if (tool === 'eslint') return !/(?:^|\s)--fix(-dry-run|-type)?\b/i.test(segment);
    return false;
};

// Agent mode's command gate. Agent auto-runs read-only commands (grep, search,
// ls, cat, git status, …) and only pauses for commands that MAKE changes —
// writing files, mutating the repo, installing/uninstalling packages, etc.
// This is broader than `riskyCommandReason` (which catches destructive ops):
// a `git commit` or `npm install` is mutative but not destructive, so Agent
// asks while Auto would auto-run it. Returns the reason or null for read-only.
const MUTATIVE_BUILD_REASON = 'runs a build or codegen step';

const MUTATIVE_RULES: RiskRule[] = [
    { why: 'creates or modifies files', test: (s) => /^(touch|mkdir|tee)(\s|$)/i.test(s) },
    { why: 'moves or copies files', test: (s) => /^(mv|cp|install)(\s|$)/i.test(s) },
    { why: 'edits files in place', test: (s) => /^sed\b/i.test(s) && /(-i\b|--in-place\b)/i.test(s) },
    { why: 'writes to a file', test: writesToFile },
    { why: 'mutates the repository', test: (s) => /^git\s+(add|commit|push|merge|rebase|cherry-pick|bisect|tag|stash\s+pop|stash\s+apply|switch|checkout|restore|move|mv|rm)\b/i.test(s) },
    { why: 'installs or removes packages', test: (s) => /^(npm|pnpm|yarn|bun)\s+(install|uninstall|remove|rm|add|i|ci)\b/i.test(s) || /^(pip|pip3|uv|poetry)\s+install\b/i.test(s) || /^(cargo)\s+(add|remove|rm)\b/i.test(s) || /^(brew)\s+(install|uninstall|remove|upgrade)\b/i.test(s) || /^(apt|apt-get|yum|dnf)\s+(install|remove|purge|upgrade)\b/i.test(s) },
    { why: MUTATIVE_BUILD_REASON, test: (s) => /^(make|cmake|cargo\s+build|cargo\s+run|npm\s+run|pnpm\s+run|yarn\s+run|npx|bunx)\b/i.test(s) && !readOnlyNpx(s) },
    { why: 'downloads files', test: (s) => /^(curl|wget)(\s|$)/i.test(s) },
];

export function mutativeCommandReason(command: string): string | null {
    const cmd = command.trim();
    if (!cmd) return null;
    for (const segment of commandSegments(cmd)) {
        for (const rule of MUTATIVE_RULES) {
            if (rule.test(segment)) return rule.why;
        }
    }
    return null;
}
