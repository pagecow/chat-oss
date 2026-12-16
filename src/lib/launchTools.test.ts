// Run: npx tsx src/lib/launchTools.test.ts
//
// Locks the Launch tool SCHEMAS and the CLI vocabulary. Two of these guard
// failures that are silent rather than loud, which is why they are worth a test:
//
//  • A `required` key with no matching `properties` entry makes Gemini reject the
//    WHOLE request (see AGENTS.md) — every tool in the turn disappears, not just
//    the malformed one, and the error blames the request, not the schema.
//  • A CLI id advertised in a schema `enum` that normalizeLaunchCli cannot resolve
//    means the model picks a legal-looking value the spawn path then refuses. The
//    Term Coder app shipped exactly that (a dropdown listing tools its launcher
//    did not know), so the enum and the normalizer are checked against each other.

import assert from 'node:assert/strict';
import {
    LAUNCH_CLIS,
    LAUNCH_CLI_ALIASES,
    LAUNCH_CLI_OPTIONS,
    LAUNCH_TOOL_DEFINITIONS,
    LAUNCH_TOOL_NAMES,
    TERMINAL_STATUS_BLURB,
    isTerminalAgentSettled,
    launchCliInfo,
    normalizeLaunchCli,
    normalizeLaunchCliSetting,
    type TerminalAgentStatus,
    launchWakeKey,
} from './launchTools';

type JsonSchema = {
    properties?: Record<string, JsonSchema>;
    required?: string[];
    items?: JsonSchema;
    enum?: unknown[];
};

const assertRequiredPropertiesExist = (schema: JsonSchema, path: string): void => {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
        assert.ok(required in properties, `${path}: required property "${required}" is not defined`);
    }
    for (const [name, property] of Object.entries(properties)) {
        assertRequiredPropertiesExist(property, `${path}.properties.${name}`);
    }
    if (schema.items) assertRequiredPropertiesExist(schema.items, `${path}.items`);
};

for (const tool of LAUNCH_TOOL_DEFINITIONS) {
    assertRequiredPropertiesExist(tool.function.parameters as JsonSchema, tool.function.name);
}

// The name set and the definition list must describe the same tools — the set is
// what the engine's registry check and the dispatch guard consult, so a tool in
// one and not the other is either an unhandled advertised tool or a handler
// nothing can reach.
assert.equal(
    LAUNCH_TOOL_DEFINITIONS.length,
    LAUNCH_TOOL_NAMES.size,
    'LAUNCH_TOOL_NAMES and LAUNCH_TOOL_DEFINITIONS have the same size',
);
for (const tool of LAUNCH_TOOL_DEFINITIONS) {
    assert.ok(LAUNCH_TOOL_NAMES.has(tool.function.name), `${tool.function.name} is in LAUNCH_TOOL_NAMES`);
}

// No duplicate tool names — a duplicate is accepted by some providers and quietly
// shadows one of the two.
const names = LAUNCH_TOOL_DEFINITIONS.map((tool) => tool.function.name);
assert.equal(new Set(names).size, names.length, 'no duplicate Launch tool names');

// 🔴 The batch spawn must come FIRST. Models reach for the first plausible tool,
// and "spawn them all in one call" is the behavior that removes the
// stopped-after-the-first-one failure mode.
assert.equal(names[0], 'spawn_terminal_agents', 'the batch spawn is advertised first');

// Every CLI the spawn schemas advertise must round-trip through the normalizer.
const advertisedClis = new Set<string>();
for (const tool of LAUNCH_TOOL_DEFINITIONS) {
    const params = tool.function.parameters as JsonSchema;
    const collect = (schema: JsonSchema): void => {
        for (const [key, property] of Object.entries(schema.properties ?? {})) {
            if (key === 'cli' && Array.isArray(property.enum)) {
                for (const value of property.enum) advertisedClis.add(String(value));
            }
            collect(property);
        }
        if (schema.items) collect(schema.items);
    };
    collect(params);
}
assert.ok(advertisedClis.size > 0, 'the spawn schemas advertise a cli enum');
for (const id of advertisedClis) {
    assert.ok(normalizeLaunchCli(id) === id, `advertised cli "${id}" normalizes to itself`);
    assert.ok(launchCliInfo(id), `advertised cli "${id}" has LAUNCH_CLIS metadata`);
}
// 🔴 The enum lists exactly the SELECTABLE flavors — wrapped AND direct. The
// direct ids are real spawn choices (they run the CLI itself, no wrapper), so
// a schema that hid them would leave the orchestrator unable to name the
// user's own default flavor.
assert.equal(advertisedClis.size, LAUNCH_CLI_OPTIONS.length, 'the enum lists exactly the CLI flavors Launch can start');

// The loose spellings a model actually emits.
assert.equal(normalizeLaunchCli('claude'), 'claude', '"claude" is the canonical id');
assert.equal(normalizeLaunchCli('Claude Code'), 'claude', '"Claude Code" → claude');
assert.equal(normalizeLaunchCli('claude_code'), 'claude', '"claude_code" → claude');
assert.equal(normalizeLaunchCli('OpenCode'), 'opencode', '"OpenCode" → opencode');
assert.equal(normalizeLaunchCli('open-code'), 'opencode', '"open-code" → opencode');
assert.equal(normalizeLaunchCli('CODEX'), 'codex', '"CODEX" → codex');
// 🔴 The legacy id is an ALIAS, not a miss (card 14: the id was renamed to the
// binary name `claude`). A model — or a saved Settings preference, or an old
// script — that still says "claude-code" must resolve onto the same CLI.
assert.equal(normalizeLaunchCli('claude-code'), 'claude', '"claude-code" (the legacy id) → claude');
assert.equal(normalizeLaunchCli('claudecode'), 'claude', '"claudecode" → claude');
assert.equal(launchCliInfo('claude-code')?.id, 'claude', 'launchCliInfo resolves the alias to the catalog entry');
assert.equal(launchCliInfo('claude')?.label, 'Claude Code', 'the display label stays "Claude Code"');
// A genuine miss must stay a miss — guessing here is how a model ends up running
// a CLI it did not ask for.
assert.equal(normalizeLaunchCli('cursor'), undefined, 'an unknown CLI does not resolve');
assert.equal(normalizeLaunchCli(''), undefined, 'an empty CLI does not resolve');
assert.equal(normalizeLaunchCli(undefined), undefined, 'an absent CLI does not resolve');

// The stored-Settings normalizer: 'ask' and every real id pass through, the
// legacy alias resolves, garbage falls back to 'ask' (the picker) — never a
// guessed launch.
assert.equal(normalizeLaunchCliSetting('ask'), 'ask');
assert.equal(normalizeLaunchCliSetting('claude-code'), 'claude', 'a saved pre-rename preference resolves');
assert.equal(normalizeLaunchCliSetting('claude'), 'claude');
assert.equal(normalizeLaunchCliSetting('opencode'), 'opencode');
assert.equal(normalizeLaunchCliSetting('codex'), 'codex');
assert.equal(normalizeLaunchCliSetting('garbage'), 'ask', 'an unreadable stored value asks, never guesses');
assert.equal(normalizeLaunchCliSetting(undefined), 'ask');

// 🔴 id == binary (card 14): every catalog id IS the binary name on PATH. The
// old `claude-code` id drifted from its `claude` binary and silently broke
// availability checks; this is the frontend half of the invariant (the Rust
// half is every_launch_target_id_is_its_binary_name in launch.rs, and
// launchCliIdInvariant.test.ts pins the two catalogs to each other).
assert.deepEqual(LAUNCH_CLIS.map((cli) => cli.id), ['opencode', 'claude', 'codex']);
for (const cli of LAUNCH_CLIS) {
    assert.equal(
        normalizeLaunchCli(cli.id),
        cli.id,
        `id "${cli.id}" normalizes to itself`,
    );
    assert.ok(cli.label.length > 0, `"${cli.id}" has a display label`);
    assert.ok(cli.install.length > 0, `"${cli.id}" has an install hint`);
}
// Every alias maps onto a real catalog id.
assert.ok(LAUNCH_CLI_ALIASES['claude-code'] === 'claude');

// 🔴 BOTH spawn tools must advertise `complexity`. This is the bug that made the
// Settings → Launch complexity mapping dead config: the handler READ spec.complexity
// and resolveTerminalModel branched on it, but no schema ever offered the field, so
// the model could not pass it, it was always undefined, and every terminal agent
// silently fell back to the orchestrator's own model. Nothing errored — the setting
// simply never did anything.
for (const name of ['spawn_terminal_agent', 'spawn_terminal_agents']) {
    const tool = LAUNCH_TOOL_DEFINITIONS.find((def) => def.function.name === name);
    assert.ok(tool, `${name} exists`);
    const params = tool!.function.parameters as JsonSchema;
    // Single tool: top-level property. Batch tool: nested under agents.items.
    const complexity =
        params.properties?.complexity ?? params.properties?.agents?.items?.properties?.complexity;
    assert.ok(complexity, `${name} advertises a complexity property`);
    assert.deepEqual(
        complexity!.enum,
        ['low', 'medium', 'high'],
        `${name}'s complexity enum matches the three Settings tiers`,
    );
}

// Every status has a blurb — the blurb is what tool results and the live snapshot
// print, so a missing one renders "undefined" straight into the model's context.
const ALL_STATUSES: TerminalAgentStatus[] = [
    'starting',
    'working',
    'idle',
    'needs-input',
    'error-loop',
    'degenerate',
    'exited',
];
for (const status of ALL_STATUSES) {
    assert.ok(TERMINAL_STATUS_BLURB[status]?.length > 0, `${status} has a blurb`);
}

// 🔴 The settled set is the wake condition AND what wait_for returns on. Only the
// two "leave it alone" states are unsettled; getting this wrong either wakes the
// orchestrator constantly or never wakes it at all.
assert.equal(isTerminalAgentSettled('working'), false, 'working is not settled');
assert.equal(isTerminalAgentSettled('starting'), false, 'starting is not settled');
for (const status of ['idle', 'needs-input', 'error-loop', 'degenerate', 'exited'] as TerminalAgentStatus[]) {
    assert.equal(isTerminalAgentSettled(status), true, `${status} is settled`);
}

// 🔴 The wake key carries the INPUT ROUND. Keyed on status + question alone, a
// second idle after a follow-up — or a second approval showing the same unparsed
// text — produced the SAME key and never woke the orchestrator.
{
    const agent = { id: 'sess-1', status: 'needs-input' as TerminalAgentStatus, question: 'Approve?', round: 1 };
    assert.equal(launchWakeKey(agent), launchWakeKey({ ...agent }), 'the same settle is the same key');
    assert.notEqual(launchWakeKey(agent), launchWakeKey({ ...agent, round: 2 }), 'a new round is a new settle');
    assert.notEqual(launchWakeKey(agent), launchWakeKey({ ...agent, status: 'idle', question: null }), 'a new status is a new settle');
    assert.equal(launchWakeKey({ ...agent, round: undefined }), launchWakeKey({ ...agent, round: 0 }), 'no round = round 0');
}

console.log(`Validated ${LAUNCH_TOOL_DEFINITIONS.length} Launch tool schemas + the CLI vocabulary`);
