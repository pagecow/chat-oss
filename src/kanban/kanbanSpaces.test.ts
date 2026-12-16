// 🧪 Kanban Spaces — the owner-spec'd minimal feature, pinned.
//
// A Space is a colored sidebar bubble that filters the project list to its
// members: a folder AND a filter. This file pins the parts a regression would
// silently break:
//   1. the pure helpers (accent rotation, bubble initial),
//   2. the data contract (membership on the Space, many-to-many — a board gains
//      no field; a project may sit in several Spaces; dead member ids are
//      lazily ignored),
//   3. the store's space CRUD semantics (updatedAt for cross-window
//      last-write-wins, delete keeps projects, addProjectToSpace idempotent),
//   4. the wiring (domain registered as EAGER + in the export bundle; the
//      sidebar filters BEFORE sort, auto-joins on create, and renders the
//      Spaces section between Search and the sort control per the owner's
//      placement spec).
//
// Run: npx tsx src/kanban/kanbanSpaces.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextUnusedAccent, LABEL_SWATCHES } from '../lib/kanbanColors';
import { spaceInitial } from './KanbanSpaceModal';
import { orderSpacesForDisplay } from './kanbanSpaceOrder';
import type { KanbanSpace } from './types';

const HERE = dirname(fileURLToPath(import.meta.url));
const typesTs = readFileSync(join(HERE, 'types.ts'), 'utf8');
const storeTs = readFileSync(join(HERE, 'useKanbanStore.ts'), 'utf8');
const sidebarTsx = readFileSync(join(HERE, 'KanbanLibrarySidebar.tsx'), 'utf8');
const storageTs = readFileSync(join(HERE, 'storage.ts'), 'utf8');
const dbTs = readFileSync(join(HERE, '..', 'lib', 'db.ts'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── 1. Pure helpers ──────────────────────────────────────────────────────────
{
    ok(nextUnusedAccent([]) === LABEL_SWATCHES[0].hex, 'first space defaults to the first swatch');
    eq(
        nextUnusedAccent([LABEL_SWATCHES[0].hex, LABEL_SWATCHES[1].hex]),
        LABEL_SWATCHES[2].hex,
        'accent default skips swatches already in use',
    );
    // Gaps in use still get filled: only the middle swatch used → middle is skipped.
    eq(
        nextUnusedAccent([LABEL_SWATCHES[1].hex]),
        LABEL_SWATCHES[0].hex,
        'accent default picks the FIRST unused swatch, not the next index',
    );
    eq(
        nextUnusedAccent(LABEL_SWATCHES.map((sw) => sw.hex)),
        LABEL_SWATCHES[0].hex,
        'all swatches in use → falls back to rotation',
    );

    eq(spaceInitial('NativeNotify'), 'N', 'bubble letter is the first character, uppercased');
    eq(spaceInitial('  chatoss '), 'C', 'bubble letter trims whitespace first');
    eq(spaceInitial(''), '•', 'blank name falls back to a dot — never a wide/undefined glyph');
}

// ── 2. Data contract: membership on the Space, boards unchanged ───────────────
{
    ok(/export interface KanbanSpace \{/.test(typesTs), 'KanbanSpace type is declared in types.ts');
    ok(/projectIds: string\[\]/.test(typesTs), 'membership lives on the Space (projectIds)');
    // 🔴 The one invariant that keeps spaces additive: membership is Space-side,
    // so the board contract gains NO field — old boards/chats load unchanged and
    // no parallel work on boards needs to know spaces exist.
    ok(!typesTs.includes('spaceId'), '🔴 no board-side spaceId anywhere in the contract — membership is Space-side (many-to-many)');
}

// ── 3. Store semantics (source-level pins; the store is a React hook, its
//      reducers are the store file itself — assert the semantics that must
//      survive refactors) ──────────────────────────────────────────────────────
{
    ok(storeTs.includes('createSpace: (name: string, accent: string, projectIds: string[]) => KanbanSpace'), 'createSpace returns the new Space so the sidebar can auto-select it');
    ok(storeTs.includes('useDbPersist(DOMAIN_KANBAN_SPACES, spaces, false, saveSpacesLocal)'), 'spaces persist through the domain saver');
    ok(storeTs.includes('useDomainSync(DOMAIN_KANBAN_SPACES, setSpaces)'), 'spaces reconcile cross-window');
    ok(
        /const deleteSpace = useCallback\(\(spaceId: string\) => \{\s*setSpaces\(\(prev\) => prev\.filter\(\(space\) => space\.id !== spaceId\)\);\s*\}, \[\]\);/.test(
            storeTs,
        ),
        'deleteSpace only drops the Space — projects are untouched by construction',
    );
    ok(
        storeTs.includes("space.projectIds.includes(projectId)\n                    ? space\n                    : { ...space, projectIds: [...space.projectIds, projectId], updatedAt: now() }"),
        'addProjectToSpace is idempotent and stamps updatedAt',
    );
    ok(
        /createSpace[\s\S]{0,600}name: trimmed \|\| 'Untitled space'/.test(storeTs),
        'createSpace trims and defaults the name',
    );
    // updatedAt is what db.ts reconciliation keys off — every mutation must stamp it.
    const spaceCrudBlock = storeTs.slice(storeTs.indexOf('── Spaces ─'), storeTs.indexOf('const addColumn'));
    ok(
        (spaceCrudBlock.match(/updatedAt: now\(\)/g) ?? []).length >= 3,
        'every space mutation stamps updatedAt (cross-window last-write-wins)',
    );
}

// ── 4. Persistence wiring ─────────────────────────────────────────────────────
{
    ok(dbTs.includes("export const DOMAIN_KANBAN_SPACES = 'kanban_spaces';"), 'kanban_spaces domain constant exists');
    ok(
        /EAGER_DOMAINS = \[[\s\S]*?DOMAIN_KANBAN_SPACES,[\s\S]*?\];/.test(dbTs),
        'spaces are an EAGER domain (tiny rows, fully preloaded like folders)',
    );
    const convDomains = dbTs.match(/CONVERSATION_DOMAINS = \[[^\]]*\]/)?.[0] ?? '';
    ok(
        !convDomains.includes('DOMAIN_KANBAN_SPACES'),
        'spaces are NOT a lazy conversation domain (no message payload to stub)',
    );
    ok(
        dbTs.includes("{ key: 'spaces', domain: DOMAIN_KANBAN_SPACES, lsKey: 'chatoss.kanban.spaces.v1' }"),
        'spaces ride the kanban-boards.json export/import bundle part (old bundles import unchanged)',
    );
    ok(storageTs.includes("export const SPACES_KEY = 'chatoss.kanban.spaces.v1';"), 'SPACES_KEY follows the storage.ts key convention');
    ok(storageTs.includes('loadCached<KanbanSpace>(DOMAIN_KANBAN_SPACES, SPACES_KEY)'), 'loadSpaces reads the SQLite preload cache with localStorage fallback');
}

// ── 5. Sidebar wiring (the owner's placement + behavior spec) ─────────────────
{
    // Placement: the Spaces section must sit between the Search row and the sort
    // control inside the sidebar-menu. (The search INPUT renders after the whole
    // sidebar-menu block, so the Search ROW — keyed by its toggle onClick — is
    // the anchor.)
    const searchIdx = sidebarTsx.indexOf('searchOpen ? closeSearch : openSearch');
    const spacesIdx = sidebarTsx.indexOf('kanban-lib-spaces');
    const sortIdx = sidebarTsx.indexOf('kanban-lib-sort-row');
    ok(searchIdx > 0 && spacesIdx > searchIdx && sortIdx > spacesIdx, 'Spaces section renders between Search and the Recent/A–Z sort control (owner placement spec)');

    // Filter semantics: filter BEFORE sort, so Recent/A–Z applies within a Space.
    const filterIdx = sidebarTsx.indexOf('.filter((board) => !spaceMemberIds || spaceMemberIds.has(board.id))');
    const sortIdxInMemo = sidebarTsx.indexOf('.sort((a, b) =>', filterIdx);
    ok(filterIdx > 0 && sortIdxInMemo > filterIdx, 'space membership filters BEFORE the sort — sort applies within the filtered list');

    // Orphan chats stay unfiltered.
    const orphanMemoIdx = sidebarTsx.indexOf('orderedChats.filter((c) => !c.boardId || !boardIds.has(c.boardId))');
    ok(orphanMemoIdx > 0, 'orphan chats (No project) keep their own, unfiltered list');

    // Auto-join on create while filtered.
    ok(
        sidebarTsx.includes('if (activeSpace) kanban.addProjectToSpace(activeSpace.id, board.id);'),
        'a project created while a Space filter is active AUTO-JOINS that Space (otherwise it vanishes from the visible list)',
    );

    // Escape hatches: visible All pill + click-active-toggles-back + search escape.
    ok(
        /spaces\.length > 0 && \(\s*<button[\s\S]{0,400}is-all/.test(sidebarTsx),
        'the All pill appears once any Space exists — no hidden gesture to get back',
    );
    ok(
        /setActiveSpaceId\(\(current\) => \(current === space\.id \? null : space\.id\)\)/.test(sidebarTsx),
        'clicking the already-active Space bubble toggles back to All',
    );
    ok(
        sidebarTsx.includes('Search all projects instead'),
        'a Space-scoped search dead end offers "search all projects"',
    );

    // Auto-select after create.
    ok(
        sidebarTsx.includes('setActiveSpaceId(space.id);'),
        'a newly created Space becomes the active filter immediately (instant payoff)',
    );

    // Stale stored id (Space deleted in another window) degrades to All.
    ok(
        /spaces\.find\(\(space\) => space\.id === activeSpaceId\) \?\? null/.test(sidebarTsx),
        'a stored activeSpaceId whose Space vanished resolves to null (All)',
    );
    ok(
        sidebarTsx.includes('saveActiveSpaceId(activeSpace?.id ?? null)'),
        'the persist effect clears a stale stored id',
    );

    // Right-click to edit (documented in the bubble tooltip).
    ok(
        /onContextMenu=\{\(event\) => \{\s*event\.preventDefault\(\);\s*setSpaceModal\(\{ mode: 'edit', spaceId: space\.id \}\);/.test(
            sidebarTsx,
        ),
        'right-clicking a Space bubble opens the edit sheet',
    );
    ok(
        sidebarTsx.includes('right-click to edit'),
        'the edit gesture is discoverable (bubble tooltip)',
    );

    // Edit sheet mid-race: Space deleted in another window while its sheet is open.
    ok(
        /spaceModal\.spaceId\);[\s\S]{0,140}if \(!space\) \{[\s\S]{0,90}setSpaceModal\(null\);\s*return null;/.test(
            sidebarTsx,
        ),
        'editing a Space that vanished mid-edit closes the sheet instead of crashing',
    );
}

// ── 6. The bubble letter helper is exported for the wireframe-consistent
//      exactly-one-character guarantee ─────────────────────────────────────────
{
    ok(LABEL_SWATCHES.length >= 8, 'the create sheet offers a curated swatch palette');
    eq(LABEL_SWATCHES[0].name, 'red', 'palette order is stable (accent rotation pins to it)');
}

// ── 7. Order — explicit, drag-reorderable, and riding the SAME domain paths ──
// The owner's card ("click, hold down, and move left or right to reorder the
// space") lands HERE: the Spaces bubbles are the horizontal left/right row, and
// this is what a reorder must not break. Order is a FIELD on the Space, never
// array position — the reconcile merges rows by id in place, so a position-only
// order would never reach another window. The math + its tests live in
// kanbanSpaceOrder.ts / kanbanSpaceReorder.test.ts; this block pins the domain
// contract.
{
    /** A Space with just the fields the order helper reads. */
    const space = (id: string, sortOrder?: number): KanbanSpace => ({
        id,
        name: id,
        accent: '#ff0000',
        projectIds: [],
        ...(sortOrder === undefined ? {} : { sortOrder }),
        createdAt: 1,
        updatedAt: 1,
    });
    ok(/sortOrder\?: number/.test(typesTs), 'KanbanSpace carries an explicit optional sortOrder (legacy rows load unchanged)');
    ok(
        orderSpacesForDisplay([space('a', 1), space('b', 0)]).map((s) => s.id).join(',') === 'b,a',
        'display order is the sortOrder field, not the array',
    );
    ok(
        orderSpacesForDisplay([space('legacy'), space('new', 0)]).map((s) => s.id).join(',') === 'legacy,new',
        'a row persisted before the field existed keeps its slot (no upgrade reshuffle)',
    );
    ok(storeTs.includes('reorderSpaces: (orderedSpaceIds: string[]) => void'), 'the store exposes reorderSpaces');
    ok(
        storeTs.includes('setSpaces((prev) => applySpaceReorder(prev, orderedSpaceIds, stamp));'),
        'reorderSpaces writes through setSpaces — the exact state the domain saver persists and the reconcile folds into',
    );
    ok(storeTs.includes('sortOrder: nextSpaceOrder(spaces),'), 'createSpace stamps an explicit order for new Spaces');
    ok(
        sidebarTsx.includes('data-space-id={space.id}') &&
            sidebarTsx.includes('onPointerDown={(event) => startSpaceDrag(space, event)}'),
        'the bubble is the drag handle (pointer-based click-hold, not HTML5 DnD)',
    );
    ok(sidebarTsx.includes('{displaySpaces.map((space) => {'), 'the row renders the stored/live-preview order');
    ok(sidebarTsx.includes('kanban.reorderSpaces(current.previewIds)'), 'the drop commits through the store');
    ok(sidebarTsx.includes('spaceDropIndex(') && sidebarTsx.includes('moveIdToIndex('), 'the sidebar uses the tested pure drag math');
}

console.log(`kanbanSpaces.test — ${n} checks OK`);