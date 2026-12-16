import React, { useMemo, useState } from 'react';
import { EFFORT_LABELS } from '../../components/EffortSelector';
import type { ChatMessage } from '../../components/ChatPanel';
import type { ThinkLevel } from '../../lib/ollama';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import type { CodeChatEngine } from '../codeEngineTypes';
import { LAUNCH_CLI_OPTIONS, LAUNCH_CLIS, type LaunchCliOption } from '../../lib/launchTools';
import { launchCliFlavor } from '../../lib/launchTools';
import { launchCliCarriesEffort } from '../../lib/launchCommand';
import { defaultSpawnEffort } from './defaultSpawnEffort';
import { buildSpawnModelOptions } from './spawnModelOptions';

/** A direct CLI's effort goes to its own flag, which takes every ChatOSS level
 *  (Codex spells `max` as `xhigh` — see directEffortFlags). */
const DIRECT_EFFORT_LEVELS: ThinkLevel[] = ['low', 'medium', 'high', 'max'];

// 🚀 Terminal-agent setup card ────────────────────────────────────────────────
//
// Shown in a Launch chat when the agent calls spawn_terminal_agent(s) and
// Settings → Launch → "Default coding CLI" is "Ask every time". ONE AGENT PER
// CARD, shown in turn — the Launch twin of Orchestrate's SubagentSpawnCard, and
// deliberately the same controls and the same "use for the rest" escape hatch.
//
// 🔴 ONE AGENT PER CARD, NOT ONE CARD WITH EVERY AGENT. The all-at-once version
// shipped and was rejected. Eight stacked rows put the decision inside a scroll
// box, and — worse — the task each choice was FOR had to be squeezed into one
// truncated line to make room, so the card asked the user to choose a model
// without showing them what they were choosing it for. The task text IS the
// input to the decision. One agent per card is what leaves room to show all of
// it, which is why the prompt below is rendered in full and never clipped to a
// fixed number of lines: it scrolls if it is long.
//
// 🔴 "Use for the rest" is what keeps N cards from being N chores: tick it on
// the first card and every remaining agent in the batch — and every later spawn
// in this chat — takes the same CLI, model and effort with no further pauses.

const TerminalSpawnCard: React.FC<{
    spawn: NonNullable<ChatMessage['pendingTerminalSpawn']>;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
}> = ({ spawn, chat, engine }) => {
    // The model ladder, shared with the sub-agent card. The pre-filled model is
    // passed as an `extraId` so a Settings tier model that is in neither catalog
    // still renders as the selected option instead of a blank <select>.
    const models = useMemo(() => buildSpawnModelOptions(chat, [spawn.defaultModel]), [chat, spawn.defaultModel]);

    // The CLI the orchestrator suggested, else the first in the catalog — never
    // a blank <select>, which would submit the first option silently.
    const [cli, setCli] = useState<LaunchCliOption>(spawn.suggestedCli ?? LAUNCH_CLIS[0].id);
    const [model, setModel] = useState<string>(spawn.defaultModel);
    const [useForRest, setUseForRest] = useState(false);
    // A DIRECT flavor owns its model: the picker hides and the choice sends a
    // null model, so no ChatOSS model can be pinned by accident.
    const direct = launchCliFlavor(cli).direct;

    // The effort levels this CLI + model can take. A wrapped flavor offers the
    // MODEL's levels (the launch server applies them to its requests). A direct
    // flavor has no ChatOSS model — its effort goes to the CLI's own flag, which
    // takes all four levels (directEffortFlags) — and a direct CLI with no such
    // flag (OpenCode) offers none rather than a control that would do nothing.
    const levelsFor = (forCli: LaunchCliOption, forModel: string): ThinkLevel[] => {
        if (!launchCliCarriesEffort(forCli)) return [];
        if (launchCliFlavor(forCli).direct) return DIRECT_EFFORT_LEVELS;
        return models.find((m) => m.id === forModel)?.thinkLevels ?? [];
    };
    const selected = models.find((m) => m.id === model);
    const levels = levelsFor(cli, model);
    const [effort, setEffort] = useState<ThinkLevel | undefined>(() => {
        // The effort the engine already resolved for this agent (a Settings
        // complexity tier, else the Settings default) wins when it is on offer —
        // that is a choice the user made in Settings, not a guess.
        const pre = (spawn.defaultEffort ?? '') as ThinkLevel;
        if (levels.includes(pre)) return pre;
        return defaultSpawnEffort(chat.defaultEffort, selected?.thinkDefault, levels);
    });

    // Changing the model re-derives the effort the same way the sub-agent card
    // does — the user's Settings default first, then the model's own — so
    // switching models never snaps the selector to "Medium".
    const pickModel = (id: string) => {
        setModel(id);
        const picked = models.find((m) => m.id === id);
        setEffort(defaultSpawnEffort(chat.defaultEffort, picked?.thinkDefault, levelsFor(cli, id)));
    };

    // Changing the CLI keeps the chosen effort when the new CLI offers it, and
    // otherwise re-derives it from the Settings default — a direct CLI's four
    // levels must not inherit "nothing selected" from a model that had none.
    const pickCli = (next: LaunchCliOption) => {
        setCli(next);
        const nextLevels = levelsFor(next, model);
        if (!effort || !nextLevels.includes(effort)) {
            setEffort(defaultSpawnEffort(chat.defaultEffort, selected?.thinkDefault, nextLevels));
        }
    };

    const start = () =>
        engine.answerTerminalSpawn(null, {
            index: spawn.index,
            cli,
            model: direct ? null : model,
            effort: effort && levels.includes(effort) ? effort : null,
            useForRest,
        });

    const more = spawn.total - spawn.position;
    return (
        <div className="code-approval terminal-spawn" role="group" aria-label={`Set up terminal agent ${spawn.name}`}>
            <div className="code-approval-head">
                <span className="terminal-spawn-glyph" aria-hidden="true">
                    🚀
                </span>
                <span className="code-approval-title">New terminal agent</span>
                {spawn.total > 1 && (
                    <span className="terminal-spawn-count">
                        {spawn.position} of {spawn.total}
                    </span>
                )}
            </div>

            <div className="terminal-spawn-name">{spawn.name}</div>
            {/* 🔴 The FULL task, never truncated. It scrolls when it is long —
                clipping it is what made the previous card unusable. */}
            <div className="terminal-spawn-prompt">{spawn.prompt}</div>

            <div className="subagent-spawn-controls">
                <label className="subagent-spawn-field">
                    <span className="subagent-spawn-field-label">CLI</span>
                    <select
                        className="subagent-spawn-select"
                        value={cli}
                        onChange={(e) => pickCli(e.target.value as LaunchCliOption)}
                    >
                        {/* ChatOSS-wrapped flavors FIRST, direct flavors LAST —
                            the owner's ordering. Direct skips `chatoss launch`:
                            the CLI's own sign-in and models, no ChatOSS redirect. */}
                        <optgroup label="ChatOSS models">
                            {LAUNCH_CLI_OPTIONS.filter((entry) => !entry.directOf).map((entry) => (
                                <option key={entry.id} value={entry.id}>
                                    {entry.label}
                                </option>
                            ))}
                        </optgroup>
                        <optgroup label="Direct (own sign-in & models)">
                            {LAUNCH_CLI_OPTIONS.filter((entry) => entry.directOf).map((entry) => (
                                <option key={entry.id} value={entry.id}>
                                    {entry.label}
                                </option>
                            ))}
                        </optgroup>
                    </select>
                </label>
                {!direct && (
                <label className="subagent-spawn-field">
                    <span className="subagent-spawn-field-label">Model</span>
                    <select
                        className="subagent-spawn-select"
                        value={model}
                        onChange={(e) => pickModel(e.target.value)}
                    >
                        {models.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.label}
                            </option>
                        ))}
                    </select>
                </label>
                )}
                {levels.length > 0 && (
                    <label className="subagent-spawn-field">
                        <span className="subagent-spawn-field-label">Effort</span>
                        <div
                            className="segmented subagent-spawn-effort"
                            role="radiogroup"
                            aria-label="Terminal agent effort"
                        >
                            {levels.map((level) => (
                                <button
                                    key={level}
                                    type="button"
                                    role="radio"
                                    aria-checked={effort === level}
                                    className={`seg ${effort === level ? 'active' : ''}`}
                                    onClick={() => setEffort(level)}
                                >
                                    {EFFORT_LABELS[level]}
                                </button>
                            ))}
                        </div>
                    </label>
                )}
            </div>

            {direct && (
                <div className="terminal-spawn-direct-note">
                    Runs the CLI itself with its own sign-in — your Claude membership, ChatGPT plan, or whatever the CLI
                    is logged into. Its own model picker decides the model; ChatOSS doesn&rsquo;t pin one.{' '}
                    {launchCliCarriesEffort(cli)
                        ? 'The effort is passed to the CLI for this session only — its config is not changed.'
                        : 'OpenCode has no effort switch, so its own model variant decides how hard it thinks.'}
                </div>
            )}

            <label className="subagent-spawn-remember">
                <input type="checkbox" checked={useForRest} onChange={(e) => setUseForRest(e.target.checked)} />
                <span>
                    Use this CLI + model + effort for the rest of this conversation&rsquo;s terminal agents
                    {more > 0 && ` (skips the next ${more})`}
                </span>
            </label>

            <div className="code-approval-actions">
                <button type="button" className="code-approval-btn run" onClick={start}>
                    Start agent
                </button>
                <button type="button" className="code-approval-btn decline" onClick={() => engine.stop()}>
                    Cancel
                </button>
            </div>
        </div>
    );
};

export default TerminalSpawnCard;
