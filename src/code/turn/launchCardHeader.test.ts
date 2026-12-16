// Run: npx tsx src/code/turn/launchCardHeader.test.ts
//
// 🚀 Two small Launch-mode terminal-CARD-HEADER jobs, pinned together because
// they both live in the same card header / spawn-setup path:
//
//   (a) FONT-SIZE CONTROLS: each terminal card's header gets A− / A+ buttons
//       LEFT of the fullscreen toggle, which resize THAT terminal's xterm
//       immediately. Pinned here in the launchSpawnCard.test.ts
//       source-assertion style: the Launch panel imports React + Tauri-adjacent
//       modules (useLaunchTerminals → @xterm/xterm/css + the desktop bridge),
//       the same graph the repo keeps OUT of standalone tsx tests — so the
//       structural facts (order, labels, disabled bounds, clamp, re-fit wiring)
//       are asserted against the SOURCE TEXT, and the pure arithmetic (clamp +
//       step) against the real function.
//   (b) THE HEADER MODEL LABEL BUG: when the user picks a DIRECT CLI agent
//       (the path that skips the `chatoss launch` wrapper — the CLI's own
//       sign-in and model picker decide), the terminal header still displayed
//       the Launch chat's own model, as if that were what the terminal runs.
//       That is a false claim: buildLaunchCommand DROPS the model/effort for
//       direct flavors (pinned in launchCommand.test.ts), so the engine cannot
//       know what model the CLI is on. Now: direct spawns record NO model on
//       either setup path (card, or the no-card Settings-default path), and the
//       header never renders a model/effort for a direct agent even if a
//       stale/remembered ref carries one. NEVER claim the Launch agent's model
//       for a direct CLI terminal.
//
// Deterministic by construction: no PTY, no git, no Tauri, no live CLIs.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    handleSpawnTerminalAgents,
    type LaunchToolContext,
    type TerminalSpawnCardAgent,
    type TerminalSpawnChoice,
} from './launchHandlers';
import { createAsserts, makeContext } from './testContext';
// The bounds live in the pure font module (launchCardHeaderFont.ts) — NOT in
// useLaunchTerminals, which imports @xterm/xterm's CSS and cannot be loaded
// under bare tsx (the same graph constraint launchCommand.test.ts notes).
import { LAUNCH_TERM_FONT_BOUNDS, clampLaunchTermFont, nextLaunchTermFont } from './launchCardHeaderFont';
import type { LaunchCli, TerminalAgentRef } from '../../lib/launchTools';

const __dirname = dirname(fileURLToPath(import.meta.url));

const { assert, eq, includes, done } = createAsserts();

// ── (a) Pure font arithmetic ────────────────────────────────────────────────

console.log('\nfont-size clamp + step');
{
    // The clamp: inside the bounds it is the value itself, outside it snaps to
    // the nearest bound. Bounds come from the pure font module so the button and
    // the arithmetic can never drift apart.
    eq(clampLaunchTermFont(LAUNCH_TERM_FONT_BOUNDS.min), LAUNCH_TERM_FONT_BOUNDS.min, 'the min passes through');
    eq(clampLaunchTermFont(LAUNCH_TERM_FONT_BOUNDS.max), LAUNCH_TERM_FONT_BOUNDS.max, 'the max passes through');
    eq(clampLaunchTermFont(13), 13, 'a mid-range size passes through');
    eq(clampLaunchTermFont(4), LAUNCH_TERM_FONT_BOUNDS.min, 'below the range clamps UP to the min');
    eq(clampLaunchTermFont(99), LAUNCH_TERM_FONT_BOUNDS.max, 'above the range clamps DOWN to the max');
    eq(clampLaunchTermFont(12.4), 12, 'a fractional size rounds to an integer px');
    // The step: A− / A+ move by the shared step and NEVER cross a bound.
    eq(
        nextLaunchTermFont(12, -1),
        10,
        'one shrink step off the default is 10 (step 2)',
    );
    eq(nextLaunchTermFont(8, -1), 8, 'shrinking at the min stays at the min — the button is disabled there anyway');
    eq(nextLaunchTermFont(30, +1), 30, 'growing at the max stays at the max');
    eq(nextLaunchTermFont(29, +1), 30, 'a grow near the max lands exactly on the bound, never past it');
    eq(nextLaunchTermFont(9, -1), 8, 'a shrink near the min lands exactly on the bound, never past it');
}

// ── (a) The buttons exist, left of the fullscreen toggle ─────────────────────

console.log('\nthe header controls');
const panelSource = readFileSync(join(__dirname, '..', 'LaunchPanel.tsx'), 'utf8');
{
    // The two buttons exist, with the requested tooltips and aria-labels.
    includes(panelSource, 'title="Smaller text"', 'the shrink button carries the "Smaller text" tooltip');
    includes(panelSource, 'title="Larger text"', 'the grow button carries the "Larger text" tooltip');
    assert(/aria-label=\{\`Smaller text in \$\{agent\.name\}\`\}/.test(panelSource), 'the shrink button has an aria-label');
    assert(/aria-label=\{\`Larger text in \$\{agent\.name\}\`\}/.test(panelSource), 'the grow button has an aria-label');

    // 🔴 ORDER: inside the actions cluster, the shrink button appears BEFORE the
    // grow button, and the grow button appears BEFORE the fullscreen toggle —
    // "to the left of the full screen button".
    const shrinkAt = panelSource.indexOf('Smaller text');
    const growAt = panelSource.indexOf('Larger text');
    const fullscreenAt = panelSource.indexOf('Expand to full screen');
    assert(shrinkAt >= 0 && growAt > shrinkAt, 'the shrink button is left of the grow button');
    assert(growAt > 0 && fullscreenAt > growAt, 'the text-size buttons sit left of the fullscreen toggle');

    // Disabled at the bounds, clamped steps, wired to the per-agent setter.
    includes(panelSource, 'disabled={size <= LAUNCH_TERM_FONT_BOUNDS.min}', 'the shrink button disables at its bound');
    includes(panelSource, 'disabled={size >= LAUNCH_TERM_FONT_BOUNDS.max}', 'the grow button disables at its bound');
    includes(panelSource, 'launch.setFontSize(agent.id, Math.max(', 'the shrink button clamps before it sets');
    includes(panelSource, 'launch.setFontSize(agent.id, Math.min(', 'the grow button clamps before it sets');

    // The size is read PER terminal: the stored choice for THIS agent, else the
    // app default — not one shared size for the panel.
    includes(panelSource, 'launch.fontSizes[agent.id] ?? LAUNCH_TERM_FONT_DEFAULT_EXPORT', 'the effective size is per agent with the app default as fallback');

    // The runtime applies the size to the live xterm and RE-FITS (xterm's
    // derived grid is measured from the old cell box; the fit is required).
    const runtimeSource = readFileSync(join(__dirname, '..', 'useLaunchTerminals.ts'), 'utf8');
    includes(runtimeSource, 'dom.term.options.fontSize = size', 'setFontSize applies the size to the live xterm');
    {
        const setFontSizeAt = runtimeSource.indexOf('const setFontSize = useCallback');
        const reFitAt = runtimeSource.indexOf('fit(agentId);', setFontSizeAt);
        assert(setFontSizeAt >= 0 && reFitAt > setFontSizeAt, 'setFontSize re-fits after applying the size');
    }
    includes(runtimeSource, 'fontSize: runtime.fontSize', 'a freshly built xterm starts at the agent’s own size');
    // 🔴 The fit guard must stay: fitting while parked in the holder or
    // mid-animation (a tiny box) reflows the PTY to a few columns and the CLI
    // redraws its whole frame wrapped at that width. The font-size work once
    // shipped without it — pin it so the guard cannot be dropped again.
    includes(runtimeSource, 'rect.width < 80 || rect.height < 60', 'fit keeps the sane-size guard (no mid-animation reflow)');

    // Persisted per agent (the same localStorage treatment as the layout choice).
    includes(runtimeSource, "const LAUNCH_TERM_FONT_KEY = 'chatoss.code.launchTermFontSize.v1'", 'the sizes are persisted under their own localStorage key');
    includes(runtimeSource, 'saveLaunchTermFontSizes(next)', 'every size change is persisted');
}

// ── (b) The header never claims the Launch model for a DIRECT CLI ────────────

console.log('\ndirect CLI header label');

interface Options {
    /** How the "user" fills in each card (null = closed it / Stop). */
    setup?: (agent: TerminalSpawnCardAgent) => TerminalSpawnChoice | null;
    defaultCli?: LaunchCli | 'ask';
    args?: Record<string, unknown>;
    /** Settings → Agents → Default effort level. */
    defaultEffort?: string | null;
    /** Settings → Launch → Auto-approve everything terminal agents ask. */
    autoApproveAll?: boolean;
}

const build = (options: Options): { ctx: LaunchToolContext; spawns: { name: string; cli?: string; model?: string | null; effort?: string | null }[] } => {
    const { ctx: base } = makeContext({
        toolName: 'spawn_terminal_agents',
        args: options.args ?? {
            agents: [
                { name: 'fix-a', prompt: 'Fix the bug' },
                { name: 'claude-direct', prompt: 'Run on my own plan' },
            ],
        },
        mode: 'launch',
    });
    const spawns: { name: string; cli?: string; model?: string | null; effort?: string | null }[] = [];
    const ctx: LaunchToolContext = {
        ...base,
        model: 'chat-model',
        spawnTerminalAgent: async (spec) => {
            spawns.push({ name: spec.name, cli: spec.cli, model: spec.model, effort: spec.effort });
            return {
                ok: true,
                id: 'sess-1',
                name: spec.name,
                branch: spec.worktree ? `launch/${spec.name}` : null,
                cli: spec.cli,
                model: spec.model,
                effort: spec.effort,
                message: `Started ${spec.name}.`,
            };
        },
        aborted: () => false,
        listTerminalAgents: () => [],
        resolveTerminalAgent: () => null,
        sendToTerminalAgent: async () => ({ ok: true }),
        readTerminalAgent: async () => 'screen',
        diagnoseTerminal: async () => 'diagnostics',
        waitForTerminalAgent: async () => ({ status: 'idle', timedOut: false }),
        answerTerminalPrompt: async () => ({ ok: true, label: 'x' }),
        closeTerminalAgent: async () => ({ ok: true }),
        mergeTerminalAgent: async () => ({ ok: true, committed: true }),
        defaultLaunchCli: () => options.defaultCli ?? 'ask',
        launchAlwaysDefaultModel: () => false,
        launchAutoSelectModels: () => false,
        launchModelLow: () => null,
        launchModelMedium: () => null,
        launchModelHigh: () => null,
        launchEffortLow: () => null,
        launchEffortMedium: () => null,
        launchEffortHigh: () => null,
        launchDefaultEffort: () => options.defaultEffort ?? null,
        launchAutoApproveAll: () => options.autoApproveAll ?? false,
        rememberedTerminalSetup: () => null,
        rememberTerminalSetup: () => {},
        askTerminalAgentSetup: async (agent) => {
            if (options.setup) return options.setup(agent);
            // The card's own behavior: a direct flavor sends NO model.
            return { index: agent.index, cli: agent.suggestedCli ?? 'opencode', model: null, effort: null } as TerminalSpawnChoice;
        },
    };
    return { ctx, spawns };
};

{
    // 🔴 THE DIRECT CHOICE, ON THE CARD PATH: the user picks "Claude Code
    // (direct)" on the setup card. The spawn must record NO model — the CLI's
    // own picker decides — so the header has nothing false to show. The EFFORT
    // does travel (Claude Code's own --effort), so recording it is true.
    const { ctx, spawns } = build({
        defaultEffort: 'high',
        setup: (agent) => ({ index: agent.index, cli: agent.name === 'claude-direct' ? 'claude-direct' : 'opencode' } as unknown as TerminalSpawnChoice),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 2, 'the batch starts');
    const direct = spawns.find((s) => s.cli === 'claude-direct');
    eq(direct?.model ?? null, null, 'a direct CLI spawn records NO model — not the Launch chat’s model');
    eq(direct?.effort ?? null, 'high', 'a direct Claude spawn records the default effort — its own --effort carries it'); 
    const wrapped = spawns.find((s) => s.name === 'fix-a' && s.cli === 'opencode');
    eq(wrapped?.model, 'chat-model', 'a CHATOSS-wrapped spawn still records the resolved model');
}

{
    // 🔴 THE NO-CARD PATH (the reported bug): Settings → Launch has a concrete
    // default — a DIRECT flavor — so the card never appears, and the setup used
    // to attach the Launch chat's model to the direct spawn unchecked. The
    // direct spawn must record NO model; a wrapper flavor in the same batch
    // still gets its resolved model.
    const { ctx, spawns } = build({
        defaultCli: 'claude-direct' as LaunchCli,
        args: {
            agents: [
                { name: 'fix-a', prompt: 'Fix the bug', cli: 'opencode' },
                { name: 'claude-direct', prompt: 'Run on my own plan', cli: 'claude-direct' },
            ],
        },
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 2, 'the no-card path starts the batch');
    const direct = spawns.find((s) => s.cli === 'claude-direct');
    eq(direct?.model ?? null, null, 'no-card: a direct CLI spawn records NO model (the Launch model was attached unchecked before)');
    eq(direct?.effort ?? null, null, 'no-card: no default effort configured → the direct spawn records none');
    const wrapped = spawns.find((s) => s.name === 'fix-a' && s.cli === 'opencode');
    eq(wrapped?.model, 'chat-model', 'no-card: the wrapped flavor still carries the resolved model');
}
{
    // The orchestrator names a direct CLI explicitly on the spec itself, with a
    // concrete Settings default in place: same rule — no model on the direct
    // spawn, model on the wrapper spawn.
    const { ctx, spawns } = build({
        defaultCli: 'opencode',
        args: { agents: [{ name: 'fix-a', prompt: 'x', cli: 'claude-direct' }] },
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 1, 'the explicit direct spec starts');
    eq(spawns[0].cli, 'claude-direct', 'it runs the direct CLI');
    eq(spawns[0].model ?? null, null, 'an explicitly-named direct CLI still records NO model');
}
{
    // The header gate (display side): a direct agent ref that somehow carries a
    // model (stale snapshot, remembered setup, a future path) must not render
    // it. The meta line is the header's `launch-term-meta` span.
    const ref: TerminalAgentRef = {
        id: 'sess-9',
        name: 'claude-run',
        cli: 'claude-direct',
        model: 'chat-model',
        effort: 'max',
        task: 'Run on my own plan',
        cwd: '/proj',
        branch: 'launch/claude-run',
        baseBranch: null,
        status: 'working',
        summary: null,
        note: null,
        question: null,
        questionOptions: null,
        exitCode: null,
        startedAt: 0,
        endedAt: null,
        merged: false,
    };
    // The label for a direct CLI terminal — the model-free composition. One
    // composition shared with the test, so the rule cannot drift between the
    // card and its assertions.
    const { launchTermLabel } = await import('./launchCardHeaderFont');
    const direct = launchTermLabel(ref);
    assert(!direct.includes('chat-model'), `a direct terminal never claims the Launch model (got "${direct}")`);
    includes(direct, 'effort max', 'a direct Claude terminal shows its effort — its own --effort carries it');
    const opencodeDirect = launchTermLabel({ ...ref, cli: 'opencode-direct' });
    assert(!opencodeDirect.includes('effort'), `a direct OpenCode terminal claims no effort — it has no effort flag (got "${opencodeDirect}")`);
    includes(direct, 'Claude Code (direct)', 'the CLI label is still shown');
    includes(direct, 'launch/claude-run', 'the branch is still shown for a direct terminal too');

    // The wrapper flavor keeps its model — the claim is true there.
    const wrapper = launchTermLabel({ ...ref, cli: 'claude', branch: 'launch/fix-a' });
    includes(wrapper, 'chat-model', 'a chatoss-wrapped terminal still shows its model');
    includes(wrapper, 'effort max', 'and its effort');
    includes(wrapper, 'launch/fix-a', 'the branch annotation survives on the wrapped composition too');

    // The JSX itself must read through the shared composition, not its own
    // copy of the rule (so the two can never drift): the meta span renders the
    // shared label, not a bare `agent.model` conditional.
    includes(panelSource, 'launchTermLabel(agent)', 'the card header renders the shared direct-aware label composition');
    assert(!/launch-term-meta[^]*?\{agent\.model/.test(panelSource.slice(panelSource.indexOf('launch-term-head'))), 'no bare agent.model conditional is left in the header');
}

done('launch card header (font-size controls + direct CLI label)');