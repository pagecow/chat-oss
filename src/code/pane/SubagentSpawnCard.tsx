import React, { useMemo, useState } from 'react';
import { EFFORT_LABELS } from '../../components/EffortSelector';
import type { ChatMessage } from '../../components/ChatPanel';
import type { ThinkLevel } from '../../lib/ollama';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import type { CodeChatEngine } from '../codeEngineTypes';
import { defaultSpawnEffort } from './defaultSpawnEffort';
import { buildSpawnModelOptions } from './spawnModelOptions';

// ── Sub-agent spawn card ────────────────────────────────────────────────────────
// Shown in an Orchestrate chat when the orchestrator calls spawn_subagent and the
// engine pauses so the user can pick that sub-agent's model + reasoning effort.
// The orchestrator's current model is pre-selected; "use for the rest of the
// conversation" remembers the choice so subsequent spawns in this chat skip the card.

const SubagentSpawnCard: React.FC<{
    spawn: NonNullable<ChatMessage['pendingSubagentSpawn']>;
    chat: KanbanChatProps;
    engine: CodeChatEngine;
}> = ({ spawn, chat, engine }) => {
    // The model list (local Ollama + saved cloud), each with its effort ladder.
    // Shared with the Launch terminal-agent card so the two pickers cannot drift
    // — including the rule that keeps a pre-selected model visible even when
    // neither catalog knows it (see spawnModelOptions.ts).
    const models = useMemo(() => buildSpawnModelOptions(chat, [spawn.defaultModel]), [chat, spawn.defaultModel]);

    const [model, setModel] = useState<string>(spawn.defaultModel);
    const [useDefault, setUseDefault] = useState(false);
    const selectedModel = models.find((m) => m.id === model);
    const effortLevels = selectedModel?.thinkLevels ?? spawn.effortLevels;
    // Preselect the effort using the user's Settings "Default effort level"
    // (chat.defaultEffort) as the primary source — NOT the model's own
    // thinkDefault, which is always 'medium' for Ollama thinking models and so
    // would snap the selector to Medium on every model switch regardless of the
    // user's configured default. See defaultSpawnEffort().
    const [thinkLevel, setThinkLevel] = useState<ThinkLevel | undefined>(
        defaultSpawnEffort(chat.defaultEffort, selectedModel?.thinkDefault, effortLevels),
    );

    // When the model changes, re-derive the effort from the user's Settings
    // default effort level (chat.defaultEffort) first, then the new model's own
    // thinkDefault, then the first available level. This matches how the main
    // composer/effort selector derives its default
    // (activeConversation?.thinkLevel ?? chat.defaultEffort ?? modelInfo?.thinkDefault)
    // and stops the sub-agent effort from snapping to "Medium" every time the
    // user picks a different model.
    const onPickModel = (id: string) => {
        setModel(id);
        const picked = models.find((m) => m.id === id);
        const levels = picked?.thinkLevels ?? [];
        setThinkLevel(defaultSpawnEffort(chat.defaultEffort, picked?.thinkDefault, levels));
    };

    return (
        <div className="code-approval subagent-spawn" role="group" aria-label="Choose sub-agent model">
            <div className="code-approval-head">
                <span className="subagent-spawn-glyph" aria-hidden="true">
                    ⑂
                </span>
                <span className="code-approval-title">New sub-agent</span>
            </div>
            <div className="subagent-spawn-task">{spawn.task}</div>
            <div className="subagent-spawn-summary">{spawn.summary}</div>
            <div className="subagent-spawn-controls">
                <label className="subagent-spawn-field">
                    <span className="subagent-spawn-field-label">Model</span>
                    <select className="subagent-spawn-select" value={model} onChange={(e) => onPickModel(e.target.value)}>
                        {models.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.label}
                            </option>
                        ))}
                    </select>
                </label>
                {effortLevels.length > 0 && (
                    <label className="subagent-spawn-field">
                        <span className="subagent-spawn-field-label">Effort</span>
                        <div className="segmented subagent-spawn-effort" role="radiogroup" aria-label="Sub-agent effort">
                            {effortLevels.map((level) => (
                                <button
                                    key={level}
                                    type="button"
                                    role="radio"
                                    aria-checked={thinkLevel === level}
                                    className={`seg ${thinkLevel === level ? 'active' : ''}`}
                                    onClick={() => setThinkLevel(level)}
                                >
                                    {EFFORT_LABELS[level]}
                                </button>
                            ))}
                        </div>
                    </label>
                )}
            </div>
            <label className="subagent-spawn-remember">
                <input type="checkbox" checked={useDefault} onChange={(e) => setUseDefault(e.target.checked)} />
                <span>Use this model + effort for the rest of this conversation's sub-agents</span>
            </label>
            <div className="code-approval-actions">
                <button
                    type="button"
                    className="code-approval-btn run"
                    onClick={() => engine.answerSubagentSpawn(null, { model, thinkLevel, useDefault })}
                >
                    Spawn sub-agent
                </button>
                <button
                    type="button"
                    className="code-approval-btn decline"
                    onClick={() => engine.stop()}
                >
                    Cancel
                </button>
            </div>
        </div>
    );
};

export default SubagentSpawnCard;
