// Run: npx tsx src/lib/launchCommand.test.ts
//
// Pins WHAT Launch actually runs. Every assertion here corresponds to a way this
// can be wrong that produces a terminal which looks fine and does nothing useful:
// a CLI launched without --model parks on its own interactive model picker; a
// permission flag invented for a CLI that has none kills the session at startup
// with an unknown-flag error; a branch name git rejects fails the spawn with an
// opaque message; and an argv joined into a string breaks the first time a repo
// path contains a space.

import assert from 'node:assert/strict';
import {
    CHATOSS_CLI,
    buildLaunchCommand,
    formatLaunchCommand,
    launchBranchName,
    launchWorktreeFolder,
    permissionFlags,
    LAUNCH_AGENT_PERMISSION,
    launchAgentPermission,
    LAUNCH_BRANCH_PREFIX,
    directEffortFlags,
    launchCliCarriesEffort,
    normalizeLaunchEffort,
    launchBranchScope,
} from './launchCommand';
import { launchCliFlavor, launchCliInfo, normalizeLaunchCli, normalizeLaunchCliSetting } from './launchTools';

// ── The program + the launch sub-command ─────────────────────────────────────
const basic = buildLaunchCommand({ cli: 'opencode', model: 'gemma4:12b' });
assert.equal(basic.program, CHATOSS_CLI, 'the program is the chatoss shim');
assert.deepEqual(basic.args.slice(0, 2), ['launch', 'opencode'], 'launch <target> comes first');
assert.ok(basic.args.includes('--model'), 'the model flag is passed');
assert.equal(basic.args[basic.args.indexOf('--model') + 1], 'gemma4:12b', 'the model id follows --model');

// 🔴 It must be an ARGV ARRAY, never a pre-joined string: the host resolves the
// program against PATH (+ PATHEXT on Windows, where `chatoss` is a .cmd shim) and
// a joined string breaks on any path containing a space.
assert.ok(Array.isArray(basic.args), 'args is an array');
assert.ok(
    basic.args.every((arg) => typeof arg === 'string'),
    'every arg is a plain string',
);

// No model → no --model at all (rather than `--model ""`, which the CLI would
// read as a model literally named empty string).
const noModel = buildLaunchCommand({ cli: 'codex', model: null });
assert.ok(!noModel.args.includes('--model'), 'an absent model omits the flag entirely');
const blankModel = buildLaunchCommand({ cli: 'codex', model: '   ' });
assert.ok(!blankModel.args.includes('--model'), 'a whitespace-only model omits the flag');

// ── Permission flags, per CLI ────────────────────────────────────────────────
// accept-edits is the default and the right one: the CLI approves its own file
// edits but still asks before running commands.
assert.deepEqual(
    permissionFlags('claude', 'accept-edits'),
    ['--permission-mode', 'acceptEdits'],
    'claude accept-edits',
);
assert.deepEqual(
    permissionFlags('claude', 'bypass'),
    ['--dangerously-skip-permissions'],
    'claude bypass',
);
// 🔴 NOT --full-auto. Codex removed that flag (gone in codex-cli 0.149.1), and
// an unknown flag is not a soft failure — clap exits 2 before the TUI starts
// ("error: unexpected argument '--full-auto' found"), so every Codex agent died
// instantly. Verified by spawning the real CLI through `chatoss launch codex`.
assert.deepEqual(
    permissionFlags('codex', 'accept-edits'),
    ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'],
    'codex accept-edits',
);
assert.ok(
    !permissionFlags('codex', 'accept-edits').includes('--full-auto'),
    'codex never gets --full-auto again',
);
assert.deepEqual(
    permissionFlags('codex', 'bypass'),
    ['--dangerously-bypass-approvals-and-sandbox'],
    'codex bypass',
);
// 🔴 OpenCode gets NO flags, in any mode. Inventing one produces an unknown-flag
// error that kills the session at startup — which reads as "the agent died
// instantly for no reason".
assert.deepEqual(permissionFlags('opencode', 'accept-edits'), [], 'opencode accept-edits adds nothing');
assert.deepEqual(permissionFlags('opencode', 'bypass'), [], 'opencode bypass adds nothing');
// manual = fully interactive, no flag for anyone.
for (const cli of ['claude', 'codex', 'opencode'] as const) {
    assert.deepEqual(permissionFlags(cli, 'manual'), [], `${cli} manual adds nothing`);
}

// The default mode when none is passed is accept-edits, not manual — a terminal
// agent nobody is watching must not stall on an edit-approval prompt.
const defaulted = buildLaunchCommand({ cli: 'claude', model: 'x' });
assert.ok(defaulted.args.includes('acceptEdits'), 'the default permission mode is accept-edits');

// Flags land AFTER --model, as pass-through extra args.
const ordered = buildLaunchCommand({ cli: 'codex', model: 'm', permission: 'accept-edits' });
assert.ok(
    ordered.args.indexOf('--model') < ordered.args.indexOf('--sandbox'),
    '--model precedes the permission flags',
);

// extraArgs come last so a caller can always append.
const extra = buildLaunchCommand({ cli: 'opencode', model: 'm', extraArgs: ['--continue'] });
assert.equal(extra.args[extra.args.length - 1], '--continue', 'extraArgs are appended last');

// ── Display formatting ───────────────────────────────────────────────────────
assert.equal(
    formatLaunchCommand({ program: 'chatoss', args: ['launch', 'codex'] }),
    'chatoss launch codex',
    'a simple command formats plainly',
);
assert.equal(
    formatLaunchCommand({ program: 'chatoss', args: ['--model', 'my model'] }),
    'chatoss --model "my model"',
    'an arg containing a space is quoted for display',
);

// ── Branch + worktree naming ─────────────────────────────────────────────────
assert.equal(launchBranchName('fix-idle-detection'), `${LAUNCH_BRANCH_PREFIX}fix-idle-detection`, 'a clean name passes through');
assert.equal(launchBranchName('Fix Idle Detection'), `${LAUNCH_BRANCH_PREFIX}fix-idle-detection`, 'spaces and case are slugged');
// git rejects each of these outright; the slug must not produce them.
assert.equal(launchBranchName('feat/../..'), `${LAUNCH_BRANCH_PREFIX}feat`, '".." is stripped');
assert.equal(launchBranchName('weird~^:?*[chars]'), `${LAUNCH_BRANCH_PREFIX}weird-chars`, 'git-illegal characters are stripped');
assert.equal(launchBranchName('  --trim--  '), `${LAUNCH_BRANCH_PREFIX}trim`, 'leading/trailing separators are trimmed');
// An empty slug must NOT produce a bare `launch/`, which git rejects with an
// opaque error — fall back to a stable placeholder instead.
assert.equal(launchBranchName('***', 0), `${LAUNCH_BRANCH_PREFIX}agent-1`, 'an unusable name falls back by index');
assert.equal(launchBranchName('', 2), `${LAUNCH_BRANCH_PREFIX}agent-3`, 'an empty name falls back by index');
// Long names are capped — a ref path has real length limits on some filesystems.
assert.ok(launchBranchName('a'.repeat(200)).length <= LAUNCH_BRANCH_PREFIX.length + 48, 'long names are capped');

// The worktree FOLDER cannot contain the prefix's slash.
assert.equal(launchWorktreeFolder('launch/fix-thing'), 'launch-fix-thing', 'the folder name flattens the slash');
assert.ok(!launchWorktreeFolder(launchBranchName('anything')).includes('/'), 'a folder name never contains a slash');

// ── 🔴 The auto-mode doctrine, and whose call the bypass is ──────────────────
//
// A Launch sub-agent must not stall on an EDIT prompt: with no permission mode
// at all the CLI stops to ask before every file write, and an agent frozen on a
// dialog nobody is watching is invisible and expensive. 'accept-edits' fixes
// that, and it is the DEFAULT.
//
// It is NOT the bypass. A previous release shipped '--dangerously-skip-permissions'
// for every agent unconditionally, reasoning from the same 2026-09-03 postmortem
// (two agents frozen 46+ minutes on an unanswered `rg` approval; one approval
// costing 21.1 of another agent's 32 minutes). The owner's response on seeing it:
// "i didn't want to bypass permissions, i just wanted the terminals set to auto."
// A command an agent runs is the USER'S risk, so the bypass is a SETTING they opt
// into, and a request that does reach the app is escalated to them through the
// orchestrator rather than auto-answered.
assert.equal(LAUNCH_AGENT_PERMISSION, 'accept-edits', 'a Launch sub-agent defaults to auto mode, NOT the bypass');
assert.equal(launchAgentPermission(false), 'accept-edits', 'auto-approve off → auto mode');
assert.equal(launchAgentPermission(true), 'bypass', 'auto-approve on → the CLI bypass');
// Auto mode still has to emit each CLI's real flag, verified against the
// installed versions (claude 2.1.259, codex-cli 0.149.1) — never from docs.
assert.deepEqual(
    permissionFlags('claude', LAUNCH_AGENT_PERMISSION),
    ['--permission-mode', 'acceptEdits'],
    'claude gets its accept-edits flags in auto mode',
);
assert.deepEqual(
    permissionFlags('codex', LAUNCH_AGENT_PERMISSION),
    ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'],
    'codex gets sandbox + on-request approval in auto mode',
);
// OpenCode has no such CLI flag in 1.18.27 (`--help` has no permission option),
// and inventing one exits the process before the TUI starts. Its auto-mode comes
// from the `permission` block ChatOSS writes into the generated opencode config
// (launch.rs `opencode_config`) — so NO flag here is correct, not an oversight.
assert.deepEqual(permissionFlags('opencode', LAUNCH_AGENT_PERMISSION), [], 'opencode carries no permission flag');

// And the opt-in bypass still emits the right flags per CLI.
const BYPASS = launchAgentPermission(true);

// Verified against the installed CLIs on 2026-09-03 — claude 2.1.259 (`--help`
// lists --dangerously-skip-permissions) and codex-cli 0.149.1 (`--help` lists
// --dangerously-bypass-approvals-and-sandbox). Never change these from docs: this
// repo has already shipped a dead flag (codex's removed --full-auto) that killed
// every Codex agent at startup.
assert.deepEqual(
    permissionFlags('claude', BYPASS),
    ['--dangerously-skip-permissions'],
    'claude gets its bypass flag',
);
assert.deepEqual(
    permissionFlags('codex', BYPASS),
    ['--dangerously-bypass-approvals-and-sandbox'],
    'codex gets its bypass flag',
);
// OpenCode has no such CLI flag in 1.18.27 (`--help` has no permission option),
// and inventing one exits the process before the TUI starts. Its auto-mode comes
// from the `permission` block ChatOSS writes into the generated opencode config
// (launch.rs `opencode_config`) — so NO flag here is correct, not an oversight.
assert.deepEqual(permissionFlags('opencode', LAUNCH_AGENT_PERMISSION), [], 'opencode carries no permission flag');

// The whole argv, as a spawn actually produces it — both ways round, because
// which one a user gets is now a setting and the wrong default is the bug that
// shipped.
assert.deepEqual(
    buildLaunchCommand({ cli: 'claude', model: 'glm-5.3-flash:cloud', effort: 'max', permission: launchAgentPermission(false) }).args,
    ['launch', 'claude', '--model', 'glm-5.3-flash:cloud', '--effort', 'max', '--permission-mode', 'acceptEdits'],
    'the DEFAULT spawn carries model, effort and auto mode — never the bypass',
);
assert.deepEqual(
    buildLaunchCommand({ cli: 'claude', model: 'glm-5.3-flash:cloud', effort: 'max', permission: launchAgentPermission(true) }).args,
    ['launch', 'claude', '--model', 'glm-5.3-flash:cloud', '--effort', 'max', '--dangerously-skip-permissions'],
    'and the opted-in spawn carries the bypass',
);
// 🔴 OpenCode's bypass is a LAUNCHER flag, because opencode itself has none —
// `chatoss launch` consumes --auto-approve-all and writes it into the config it
// generates. Auto mode passes nothing, so that config asks before commands.
assert.deepEqual(
    buildLaunchCommand({ cli: 'opencode', model: 'gemma4:12b', permission: launchAgentPermission(false) }).args,
    ['launch', 'opencode', '--model', 'gemma4:12b'],
    'an opencode agent in auto mode carries no approval flag at all',
);
assert.deepEqual(
    buildLaunchCommand({ cli: 'opencode', model: 'gemma4:12b', permission: launchAgentPermission(true) }).args,
    ['launch', 'opencode', '--model', 'gemma4:12b', '--auto-approve-all'],
    'and the opted-in opencode agent tells the LAUNCHER, not opencode',
);

// ── 🔴 DIRECT FLAVORS (v1.19.1): the CLI itself, its own sign-in and models ──
{
    const claudeDirect = buildLaunchCommand({
        cli: 'claude-direct',
        model: 'glm-5.3-flash:cloud',
        effort: 'max',
        permission: launchAgentPermission(false),
    });
    assert.equal(claudeDirect.program, 'claude', 'a direct flavor runs the CLI BINARY, not the chatoss shim');
    assert.deepEqual(
        claudeDirect.args,
        ['--permission-mode', 'acceptEdits', '--effort', 'max'],
        'direct carries NO launch subcommand and NO model — the effort goes to the CLI\'s OWN --effort',
    );
    const codexDirect = buildLaunchCommand({ cli: 'codex-direct', permission: launchAgentPermission(true) });
    assert.equal(codexDirect.program, 'codex', 'codex-direct runs codex off PATH');
    assert.deepEqual(
        codexDirect.args,
        ['--dangerously-bypass-approvals-and-sandbox'],
        'a direct codex bypass still gets the CLI bypass flag (it is a CLI flag, unlike --auto-approve-all)',
    );
    const opencodeDirect = buildLaunchCommand({ cli: 'opencode-direct', effort: 'max', permission: launchAgentPermission(true) });
    assert.equal(opencodeDirect.program, 'opencode', 'opencode-direct runs opencode off PATH');
    assert.deepEqual(
        opencodeDirect.args,
        [],
        'a direct opencode carries NO flags at all — --auto-approve-all is a chatoss flag, and opencode has no effort flag',
    );
}

// ── 🔴 DIRECT EFFORT (2026-09-22): the user's effort through the CLI's own flag ──
// A direct CLI has no launch server to apply the effort, so without its own flag
// it ran at whatever its config defaulted to (Codex's default model: `low`).
{
    // Claude Code 2.1.272: `--effort low|medium|high|xhigh|max` — every ChatOSS
    // level passes through unchanged.
    for (const level of ['low', 'medium', 'high', 'max'] as const) {
        assert.deepEqual(directEffortFlags('claude', level), ['--effort', level], `claude --effort ${level}`);
    }
    // codex-cli 0.153.4: `-c model_reasoning_effort="<level>"`, and `max` is
    // `xhigh` — the top level EVERY Codex model accepts (codex does not validate
    // the value; a level the model lacks fails the first turn).
    assert.deepEqual(directEffortFlags('codex', 'high'), ['-c', 'model_reasoning_effort="high"']);
    assert.deepEqual(directEffortFlags('codex', 'max'), ['-c', 'model_reasoning_effort="xhigh"'], 'codex max → xhigh');
    // OpenCode has no effort flag; blank/unknown levels mint nothing (a bad
    // `--effort` would stop the CLI from starting).
    assert.deepEqual(directEffortFlags('opencode', 'max'), [], 'opencode has no effort flag');
    assert.deepEqual(directEffortFlags('claude', null), [], 'no effort → no flag');
    assert.deepEqual(directEffortFlags('claude', '  '), [], 'blank → no flag');
    assert.deepEqual(directEffortFlags('claude', 'hig'), [], 'an unknown level is dropped, never passed to the CLI');
    assert.deepEqual(directEffortFlags('claude', ' MAX '), ['--effort', 'max'], 'levels are normalized');
    // The argv, end to end.
    assert.deepEqual(
        buildLaunchCommand({ cli: 'codex-direct', effort: 'max', permission: launchAgentPermission(false) }).args,
        ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', 'model_reasoning_effort="xhigh"'],
        'a direct codex carries its permission flags, then its own effort override',
    );
    // Which flavors can carry an effort at all — the card and the setup read this.
    assert.equal(launchCliCarriesEffort('claude'), true, 'wrapped: the launch server applies it');
    assert.equal(launchCliCarriesEffort('opencode'), true, 'wrapped opencode too');
    assert.equal(launchCliCarriesEffort('claude-direct'), true);
    assert.equal(launchCliCarriesEffort('codex-direct'), true);
    assert.equal(launchCliCarriesEffort('opencode-direct'), false, 'direct opencode has no effort switch');
    assert.equal(normalizeLaunchEffort('Medium'), 'medium');
    assert.equal(normalizeLaunchEffort('xhigh'), null, 'only ChatOSS levels — the CLI mapping happens later');
    // The flavor resolver is the branch point — pin it directly too.
    assert.deepEqual(launchCliFlavor('claude'), { base: 'claude', direct: false }, 'a wrapped id is not direct');
    assert.deepEqual(launchCliFlavor('claude-direct'), { base: 'claude', direct: true }, 'direct resolves to its base');
    assert.equal(launchCliInfo('claude-direct')?.directOf, 'claude', 'the direct catalog entry names its base');
    assert.equal(
        launchCliInfo('claude')?.directOf,
        undefined,
        'the wrapped catalog stays direct-free (the Rust invariant pins LAUNCH_CLIS alone)',
    );
    // Normalization: the picker default and the model-emitted names both resolve.
    assert.equal(normalizeLaunchCli('Claude Code (direct)'), 'claude-direct');
    assert.equal(normalizeLaunchCli('direct-codex'), 'codex-direct');
    assert.equal(normalizeLaunchCliSetting('codex-direct'), 'codex-direct', 'a stored direct default survives a reload');
    assert.equal(normalizeLaunchCliSetting('claude-code'), 'claude', 'the legacy alias still resolves wrapped');
}

// ── 🔴 Branches are scoped to their CHAT (2026-09-22) ─────────────────────────
// A spawn reuses an existing branch on purpose (close + respawn continues the
// work), so an unscoped name let a NEW chat's "fix-tests" silently check out an
// OLD chat's branch at its old tip and auto-merge work done on stale code.
{
    assert.equal(launchBranchScope('1790094979945-1f9ae29d291c28'), '291c28', 'the random tail of the conversation id');
    assert.equal(launchBranchScope(''), '', 'no id, no scope');
    assert.equal(
        launchBranchName('Fix Tests', 0, launchBranchScope('1790094979945-1f9ae29d291c28')),
        'launch/fix-tests-291c28',
        'the scope is appended to the slug',
    );
    assert.notEqual(
        launchBranchName('fix-tests', 0, launchBranchScope('1790094979945-aaaaaaaaaaaaaa')),
        launchBranchName('fix-tests', 0, launchBranchScope('1790094979945-bbbbbbbbbbbbbb')),
        'two chats with the same agent name get different branches',
    );
    assert.equal(
        launchBranchName('fix-tests', 0, launchBranchScope('1790094979945-1f9ae29d291c28')),
        launchBranchName('fix-tests', 3, launchBranchScope('1790094979945-1f9ae29d291c28')),
        'the SAME chat respawning the same name reuses its branch (the documented recovery)',
    );
    assert.equal(launchBranchName('fix-tests'), 'launch/fix-tests', 'unscoped callers are unchanged');
}

console.log('All launchCommand tests passed.');
