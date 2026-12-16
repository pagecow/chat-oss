import assert from 'node:assert/strict';
import { defaultSpawnEffort } from './defaultSpawnEffort';
import type { ThinkLevel } from '../../lib/ollama';

// ── defaultSpawnEffort.test.ts ───────────────────────────────────────────────────
//
// Scoped test for the pure helper that decides which effort the Orchestrate
// sub-agent spawn card preselects when a model is chosen. The bug this guards
// against: Ollama thinking models always carry thinkDefault: 'medium'
// (src/lib/ollama.ts), so the card used to reset the effort to "Medium" on every
// model switch — ignoring the user's Settings "Default effort level". The fix
// makes the Settings default (settingsDefault) win over the model's own default.

let pass = 0;
const ALL: ThinkLevel[] = ['low', 'medium', 'high', 'max'];
const eq = (actual: unknown, expected: unknown, msg: string) => {
    assert.equal(actual, expected, msg);
    pass++;
};

// 1. The Settings default wins over the model's own 'medium' thinkDefault — the
//    core regression: switching models must respect the user's configured default.
eq(
    defaultSpawnEffort('high', 'medium', ALL),
    'high',
    "Settings default 'high' wins over model thinkDefault 'medium'",
);
eq(
    defaultSpawnEffort('max', 'medium', ALL),
    'max',
    "Settings default 'max' wins over model thinkDefault 'medium'",
);

// 2. When the user's Settings default isn't offered by the chosen model, fall back
//    to the model's thinkDefault, then the first available level.
eq(
    defaultSpawnEffort('max', 'high', ['low', 'medium', 'high']),
    'high',
    "Settings 'max' not offered (gpt-oss ladder) → model thinkDefault 'high' wins",
);
eq(
    defaultSpawnEffort('max', undefined, ['low', 'medium', 'high']),
    'low',
    "Settings 'max' not offered and no model default → first available level 'low'",
);

// 3. When the user has no Settings default, the model's own thinkDefault is used.
eq(
    defaultSpawnEffort(undefined, 'medium', ALL),
    'medium',
    "no Settings default → model thinkDefault 'medium' used",
);
eq(
    defaultSpawnEffort(undefined, 'high', ALL),
    'high',
    "no Settings default → model thinkDefault 'high' used",
);

// 4. When neither Settings default nor model thinkDefault is offered, fall back to
//    the first available level.
eq(
    defaultSpawnEffort('max', 'max', ['low', 'medium', 'high']),
    'low',
    "neither preference offered → first available level 'low'",
);

// 5. A model that can't think (no levels) yields undefined — no effort control.
eq(
    defaultSpawnEffort('high', 'medium', []),
    undefined,
    "no effort levels → undefined (no effort control shown)",
);
eq(
    defaultSpawnEffort(undefined, undefined, []),
    undefined,
    "no levels and no defaults → undefined",
);
eq(
    defaultSpawnEffort('high', undefined, undefined),
    undefined,
    "undefined levels → undefined even with a Settings default",
);

// 6. The full ladder with the default Settings value ('high', the app default) and
//    a model whose own default is 'medium' — the most common real-world case.
eq(
    defaultSpawnEffort('high', 'medium', ['low', 'medium', 'high', 'max']),
    'high',
    "common case: Settings 'high' beats Ollama model 'medium' on the full ladder",
);

console.log(`defaultSpawnEffort.test.ts — ${pass} assertions passed ✓`);