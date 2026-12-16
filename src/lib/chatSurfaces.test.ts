// 🔴 THE SURFACE-COST GUARD.
//
// The unification collapses six agent loops onto one engine. The failure mode
// that would make that a downgrade rather than an upgrade is NOT a broken loop —
// it is a surface quietly inheriting a payload it does not need. Chat is a
// general assistant; the Code engine advertises up to 79 tool schemas plus a
// project-context block. Routed carelessly, every casual Chat message would
// carry several KB of irrelevant JSON, which is precisely the cost the context
// architecture exists to control (AGENTS.md: tool definitions were once
// uncounted KB per request, and the footer gauge had to be taught to price
// them).
//
// So the load-bearing assertions here are the NEGATIVE ones: no non-coding
// surface may opt into a coding family. That is a rule a future edit can
// plausibly break — adding `'files'` to `chat` to "let Chat read a file" looks
// harmless and would tax every Chat turn — which is what makes it worth a test.
//
// Run: npx tsx src/lib/chatSurfaces.test.ts

import assert from 'node:assert/strict';
import {
    CHAT_SURFACES,
    CODING_FAMILIES,
    MUTATING_FAMILIES,
    SURFACE_FAMILIES,
    isCodingSurface,
    namesForFamilies,
    surfaceWants,
    type ToolFamily,
} from './chatSurfaces';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── 1. 🔴 NO NON-CODING SURFACE GETS A CODING FAMILY ───────────────────────
// The whole point. Chat/Kanban/Models/Connect must never pay for repo tooling.
for (const surface of CHAT_SURFACES) {
    if (isCodingSurface(surface)) continue;
    const leaked = SURFACE_FAMILIES[surface].filter((f) => CODING_FAMILIES.has(f));
    eq(
        leaked,
        [],
        `🔴 surface "${surface}" opted into coding families [${leaked.join(', ')}]. ` +
            'That is how a general chat starts paying for a repo agent\'s tool schemas on every ' +
            'message. If this surface genuinely needs repo tooling, it is a coding surface — ' +
            'add it to isCodingSurface and say why. Do not widen the family list quietly.',
    );
}

// Stated positively for the surface that matters most.
{
    const chat = SURFACE_FAMILIES.chat;
    ok(!chat.includes('files'), 'Chat must not advertise file tools');
    ok(!chat.includes('shell'), 'Chat must not advertise run_command');
    ok(!chat.includes('launch'), 'Chat must not advertise the terminal-agent tools');
    ok(!chat.includes('orchestration'), 'Chat must not advertise sub-agent spawning');
    ok(!chat.includes('repoSearch'), 'Chat must not advertise repo search');
}

// ── 2. Every surface gets `core` ───────────────────────────────────────────
// end_conversation is the safety valve (lib/safety.ts) and is advertised in
// EVERY mode of the Code engine today, read-only included. It must not become
// opt-out just because families are now opt-in.
for (const surface of CHAT_SURFACES) {
    ok(
        surfaceWants(surface, 'core'),
        `surface "${surface}" must include the 'core' family — end_conversation is the safety ` +
            'valve and ask_question is how the agent avoids guessing.',
    );
}

// ── 3. Code and Create are the coding surfaces, and Create ⊇ Code ──────────
{
    eq(
        CHAT_SURFACES.filter(isCodingSurface),
        ['code', 'create'],
        'exactly Code and Create are coding surfaces',
    );
    const code = new Set(SURFACE_FAMILIES.code);
    const missing = [...code].filter((f) => !SURFACE_FAMILIES.create.includes(f));
    eq(
        missing,
        [],
        `Create must be a SUPERSET of Code — it is the same engine with a live preview. ` +
            `Missing: [${missing.join(', ')}]`,
    );
    ok(
        surfaceWants('create', 'previewCheck') && !surfaceWants('code', 'previewCheck'),
        'preview_check is the one family Create has and Code does not (its live-preview eyes)',
    );
}

// ── 4. The declared sets match what each engine advertises TODAY ────────────
// 🔴 Transcription check, not a redesign check. These are pinned by NAME so a
// silent widening (or narrowing) of a surface shows up here rather than in a
// token bill or a missing-tool report. Sourced from the live definition modules
// at migration time.
{
    eq(
        [...SURFACE_FAMILIES.models].sort(),
        ['core', 'mcp', 'models', 'web'],
        "Models advertises its 6 picker tools + ask_question/end_conversation + MCP + web",
    );
    eq(
        [...SURFACE_FAMILIES.connect].sort(),
        ['connect', 'core', 'mcp', 'web'],
        'Connect advertises its 9 server tools + MCP + core + web',
    );
    eq(
        [...SURFACE_FAMILIES.kanban].sort(),
        ['apps', 'core', 'kanbanFull', 'kanbanRead', 'mcp', 'web'],
        'Kanban advertises full board CRUD + web + MCP + .aip tools',
    );
    eq(
        [...SURFACE_FAMILIES.chat].sort(),
        ['apps', 'core', 'kanbanFull', 'kanbanRead', 'mcp', 'web'],
        'Chat advertises Kanban (read-only until a board is attached) + web + MCP + .aip tools',
    );
}

// ── 5. `aip` declares nothing fixed ────────────────────────────────────────
// The app-to-app caller advertises its own tools; the engine adds the ones it
// must execute itself. A fixed set here would silently override a caller.
eq(
    [...SURFACE_FAMILIES.aip],
    ['core'],
    "the .aip service surface fixes only 'core' — the CALLER declares the rest",
);

// ── 6. Housekeeping ────────────────────────────────────────────────────────
for (const surface of CHAT_SURFACES) {
    const families = SURFACE_FAMILIES[surface];
    eq(families.length, new Set(families).size, `surface "${surface}" lists a family twice`);
}
{
    // Every surface key is a declared surface, and vice versa — a new surface
    // added to the union but not the table would be a runtime undefined.
    eq(
        Object.keys(SURFACE_FAMILIES).sort(),
        [...CHAT_SURFACES].sort(),
        'SURFACE_FAMILIES covers exactly CHAT_SURFACES (a missing key is an undefined at runtime)',
    );
}
{
    // MUTATING_FAMILIES and CODING_FAMILIES must name real families. A typo
    // would silently exempt a family from the guard in section 1.
    const declared = new Set<ToolFamily>(Object.values(SURFACE_FAMILIES).flat());
    // 'previewCheck' is Create-only, so it IS declared; every other member must
    // appear in at least one surface too, or it is dead vocabulary.
    for (const family of [...CODING_FAMILIES, ...MUTATING_FAMILIES]) {
        ok(
            declared.has(family),
            `family "${family}" is named in a guard set but no surface declares it — ` +
                'either a typo (which would exempt it from the coding-leak guard) or dead vocabulary.',
        );
    }
}

// ── 7. namesForFamilies filters by family, not by position ─────────────────
{
    const def = (name: string) => ({
        type: 'function' as const,
        function: {
            name,
            description: '',
            parameters: { type: 'object' as const, properties: {} as Record<string, unknown> },
        },
    });
    const defs = [def('read_file'), def('get_board'), def('ask_question'), def('mystery')];
    const familyOf = (name: string): ToolFamily | null =>
        name === 'read_file' ? 'files' : name === 'get_board' ? 'kanbanRead' : name === 'ask_question' ? 'core' : null;
    eq(
        namesForFamilies(defs, familyOf, ['core', 'kanbanRead']),
        ['ask_question', 'get_board'],
        'only the wanted families survive',
    );
    eq(
        namesForFamilies(defs, familyOf, []),
        [],
        'no families wanted ⇒ nothing advertised',
    );
    ok(
        !namesForFamilies(defs, familyOf, ['core', 'files', 'kanbanRead']).includes('mystery'),
        'an unclassified tool is never advertised — an unknown name must not ride through',
    );
}

console.log(
    `chatSurfaces: ${n} assertions passed — ${CHAT_SURFACES.length} surfaces, ` +
        `${CODING_FAMILIES.size} coding families guarded.`,
);
