// 🎚 The proposed-task chip's effort default must come from the user's Settings
// "Default effort level" — never the model's own 'medium' thinkDefault.
//
// User report (2026-09-15 backlog card): "The proposed_task effort level should
// always be set by default to the ChatOSS Settings Agents default effort setting.
// Right now my default setting is Max, but my proposed task chips always default
// to medium."
//
// Root cause — useChat's proposeTask computed the chip's thinkLevel as
// `(activeModelInfo?.thinkDefault ?? 'medium')`: the MODEL's default, which is
// 'medium' for every Ollama thinking model (getModelInfo: thinkDefault 'medium')
// and for most cloud models. The user's Settings default never entered the
// expression, so a Max setting could never reach a chip. The spawn cards had
// already solved exactly this problem with defaultSpawnEffort (Settings default
// wins, validated against the model's ladder); the chip path just never used it.
//
// Fix: compute the chip default through defaultSpawnEffort(chat.defaultEffort,
// activeModelInfo?.thinkDefault, effortLevels) — one expression, mirroring the
// terminal / sub-agent spawn cards. All three chip sources funnel through this
// single proposeTask callback:
//   • the agent's propose_task tool (proposeTaskRef.current),
//   • the user's "+ New task" popover (CodeSection → engine.proposeTask),
//   • .aip apps (App.tsx → codeEngine.proposeTask),
// so one fix covers every chip. The user can still change model + effort inline
// before starting, and Start stamps the chip's thinkLevel into the new chat.
//
// Run: npx tsx src/code/proposedTaskEffort.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSpawnEffort } from './pane/defaultSpawnEffort';
import type { ThinkLevel } from '../lib/ollama';

const HERE = dirname(fileURLToPath(import.meta.url));
const useChat = readFileSync(join(HERE, 'useChat.ts'), 'utf8');
const codeSection = readFileSync(join(HERE, 'CodeSection.tsx'), 'utf8');
const appTsx = readFileSync(join(HERE, '..', 'App.tsx'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. The chip default is computed from Settings, not the model ────────────
{
    ok(
        useChat.includes("import { defaultSpawnEffort } from './pane/defaultSpawnEffort';"),
        'useChat must import defaultSpawnEffort — the same helper the terminal / sub-agent spawn cards use',
    );
    ok(
        useChat.includes('defaultSpawnEffort(chat.defaultEffort, activeModelInfo?.thinkDefault, effortLevels)'),
        "the chip's thinkLevel must be computed through defaultSpawnEffort(chat.defaultEffort, …) so the " +
            'Settings default is the primary source, not the model thinkDefault',
    );
    ok(
        !useChat.includes("(activeModelInfo?.thinkDefault ?? 'medium')"),
        "the old `(activeModelInfo?.thinkDefault ?? 'medium')` chip default must be gone — it hard-wired " +
            "'medium' for every thinking model regardless of Settings (the reported bug)",
    );
    ok(
        useChat.includes('[chat.models, activeModel, effortLevels, chat.defaultEffort]'),
        'proposeTask deps must carry effortLevels + chat.defaultEffort so a Settings change (or model ' +
            'switch) is reflected in the next chip',
    );
}

// ── 2. Helper semantics — the user's exact case ─────────────────────────────
{
    const ALL: ThinkLevel[] = ['low', 'medium', 'high', 'max'];
    ok(
        defaultSpawnEffort('max', 'medium', ALL) === 'max',
        "the reported case: Settings 'max' + model thinkDefault 'medium' must yield 'max' (chips used to say 'medium')",
    );
    ok(
        defaultSpawnEffort('max', 'medium', ['low', 'medium', 'high']) === 'medium',
        "a model that doesn't offer 'max' falls back to its own default — never an unsupported level",
    );
    ok(defaultSpawnEffort('max', undefined, ALL) === 'max', "Settings 'max' with no model default still wins");
    ok(defaultSpawnEffort(undefined, 'medium', ALL) === 'medium', "no Settings default → the model's thinkDefault");
    ok(defaultSpawnEffort('max', 'medium', []) === undefined, 'no ladder (non-thinking model) → no effort');
}

// ── 3. The level travels chip → started chat, and stays overridable ─────────
{
    ok(
        useChat.includes("Partial<Pick<ProposedTask, 'model' | 'thinkLevel' | 'worktree'>>"),
        "updateProposedTask must keep accepting a thinkLevel patch — the chip's inline selector is the override",
    );
    ok(
        useChat.includes('...(task.thinkLevel ? { thinkLevel: task.thinkLevel } : {})'),
        "Start must stamp the chip's thinkLevel into the new conversation — the default is only useful if it reaches the run",
    );
    ok(
        codeSection.includes('level={task.thinkLevel ?? effortLevels[0]}'),
        'TaskChip must render the stored thinkLevel (falling back to the model ladder only when unset)',
    );
}

// ── 4. Every chip source funnels through the one (fixed) callback ───────────
{
    ok(
        useChat.includes('proposeTaskRef.current(title, description, project, boardId, worktree)'),
        "the agent's propose_task tool must keep routing through proposeTaskRef (the fixed callback)",
    );
    ok(
        codeSection.includes('engine.proposeTask(title, description, projectRoot, boardId, worktree, true)'),
        'the "+ New task" popover must keep routing through engine.proposeTask (the fixed callback)',
    );
    ok(
        appTsx.includes('codeEngine.proposeTask('),
        '.aip-app chips must keep routing through codeEngine.proposeTask (the fixed callback)',
    );
}

console.log(`proposedTaskEffort: ${n} assertions passed.`);
