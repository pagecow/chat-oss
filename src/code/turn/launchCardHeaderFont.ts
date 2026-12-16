// Pure label + arithmetic half of the Launch card-header job
// (src/code/turn/launchCardHeader.test.ts). Importable under bare `npx tsx`:
// no React, no xterm, no Tauri bridge — the same constraint that keeps
// launchCommand.ts and launchLayout.ts dependency-free.
//
// Two jobs:
//   • nextLaunchTermFont / clampLaunchTermFont — the A−/A+ step + clamp, with
//     the bounds handed in so the arithmetic can be tested against any bound
//     without reaching into the runtime.
//   • launchTermLabel + directLabel + wrapperLabel — the header's meta-line
//     composition. 🔴 A DIRECT CLI terminal (the flavor that skips the
//     `chatoss launch` wrapper) NEVER claims a model or an effort:
//     buildLaunchCommand drops both for direct flavors (pinned in
//     launchCommand.test.ts — "direct carries NO launch subcommand, NO model,
//     NO effort"), so the engine cannot know what model the CLI is running —
//     its own sign-in and model picker decide. The old header printed
//     `agent.model` unconditionally, so a terminal running `claude` on the
//     user's own membership wore the Launch chat's model next to its name.
//     The direct-aware composition omits the model entirely for direct
//     flavors and keeps it for wrapped ones.

import type { TerminalAgentRef } from '../../lib/launchTools';
import { launchCliInfo, launchCliFlavor } from '../../lib/launchTools';
import { launchCliCarriesEffort } from '../../lib/launchCommand';

// ── Per-terminal font size (the card header's A−/A+ buttons) ────────────────
// Defined HERE — in the pure, dependency-free module — rather than in
// useLaunchTerminals so the buttons, the arithmetic and the tests all share one
// constant that can be loaded under bare `npx tsx` (useLaunchTerminals imports
// @xterm/xterm's CSS and cannot be). The runtime re-exports these.
/** The fontSize every terminal is created with. */
export const LAUNCH_TERM_FONT_DEFAULT = 12;
/** Sane clamp bounds for the A−/A+ buttons. 8 px is still legible in the DOM
 *  renderer at a card's usual width; 30 px keeps a full-screen terminal from
 *  being three lines tall. Each button disables at its own bound. */
const LAUNCH_TERM_FONT_MIN = 8;
const LAUNCH_TERM_FONT_MAX = 30;
/** Exposed for the buttons' disabled state — bounds + step live in one place. */
export const LAUNCH_TERM_FONT_BOUNDS = { min: LAUNCH_TERM_FONT_MIN, max: LAUNCH_TERM_FONT_MAX, step: 2 } as const;

/** Bounds + step, decoupled from the runtime for testing. The panel passes the
 *  real LAUNCH_TERM_FONT_BOUNDS. */
export interface LaunchTermFontBounds {
    min: number;
    max: number;
    step: number;
}

/** One A− / A+ press: step in the given direction, clamped to the bounds. */
export const nextLaunchTermFont = (current: number, direction: -1 | 1, bounds: LaunchTermFontBounds = { min: 8, max: 30, step: 2 }): number => {
    const clampedCurrent = clampLaunchTermFont(current, bounds);
    const stepped = clampedCurrent + direction * bounds.step;
    return Math.min(bounds.max, Math.max(bounds.min, stepped));
};

/** Clamp a px value into the bounds, as an integer (fontSize is an int px). */
export const clampLaunchTermFont = (px: number, bounds: LaunchTermFontBounds = { min: 8, max: 30, step: 2 }): number => {
    const rounded = Math.round(px);
    if (!Number.isFinite(rounded)) return bounds.min;
    return Math.min(bounds.max, Math.max(bounds.min, rounded));
};
/**
 * The header's meta line for one terminal agent.
 *
 * `label` — the CLI's label (falls back to the raw id for an unknown cli).
 * `model` — shown ONLY for a chatoss-wrapped flavor (where the claim is true:
 * the model was pinned via `chatoss launch --model`). For a DIRECT flavor the
 * model is omitted ENTIRELY — never claimed, never shown "if known": for a
 * direct spawn the engine records none, and even a stale ref that carries one
 * describes nothing the process is running.
 * `effort` — shown wherever it provably reaches the CLI: every wrapped flavor
 * (the launch server applies it) and the direct flavors whose CLI has its own
 * effort flag (Claude Code, Codex — see directEffortFlags). Never for a direct
 * OpenCode, which has no such flag. Branch + merged state are annotations
 * either way.
 */
export const launchTermLabel = (agent: TerminalAgentRef): string => {
    const cli = launchCliInfo(agent.cli);
    const { direct } = launchCliFlavor(agent.cli);
    const parts = [cli?.label ?? agent.cli];
    if (!direct && agent.model) parts.push(agent.model);
    if (agent.effort && launchCliCarriesEffort(agent.cli)) parts.push(`effort ${agent.effort}`);
    if (agent.branch) parts.push(agent.branch);
    if (agent.merged) parts.push('merged');
    return parts.join(' · ');
};

/** The label for a direct CLI terminal — the model-free composition. */
export const directLabel = (agent: TerminalAgentRef): string => launchTermLabel(agent);

/** The wrapped-flavor composition, for the test's contrast assertions. */
export const wrapperLabel = (agent: TerminalAgentRef): string => launchTermLabel(agent);