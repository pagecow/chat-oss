// 🧪 Kanban Space auto-open — clicking a Space bubble opens its most recently
// opened project (card 1789571096160, owner spec: "when you click on a space,
// the most recently opened project in that space should auto open without
// having to click on it").
//
// Two layers, same doctrine as kanbanSpaces.test.ts:
//   1. the PURE pick (`mostRecentlyOpenedMember` / `boardOpenedAt` in
//      kanbanSpaceAutoOpen.ts) — exercised for real, edge cases included:
//      membership, dead member ids, the `lastClickedAt ?? createdAt` key (never
//      `updatedAt`), ties, no members, no mutation;
//   2. the WIRING in KanbanLibrarySidebar.tsx (a React hook + JSX, so pinned at
//      the source level like the Spaces contracts): the bubble click goes
//      through handleSpaceClick, the auto-open reuses openProject (identical to
//      clicking the project row), the already-open board is a no-op, a
//      deactivating click and the All pill stay pure filters, and the "recent"
//      sort shares the SAME recency key so the picked board is the top row of
//      the filtered list.
//
// Run: npx tsx src/kanban/kanbanSpaceAutoOpen.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardOpenedAt, mostRecentlyOpenedMember } from './kanbanSpaceAutoOpen';
import type { KanbanBoard, KanbanSpace } from './types';

const HERE = dirname(fileURLToPath(import.meta.url));
const sidebarTsx = readFileSync(join(HERE, 'KanbanLibrarySidebar.tsx'), 'utf8');
const helperTs = readFileSync(join(HERE, 'kanbanSpaceAutoOpen.ts'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// Minimal board factory — only the fields the pick reads.
const board = (id: string, openedAt: number | null, createdAt = 0, updatedAt = 0): KanbanBoard =>
    ({
        id,
        name: id,
        columns: [],
        createdAt,
        updatedAt,
        ...(openedAt === null ? {} : { lastClickedAt: openedAt }),
    }) as KanbanBoard;

const space = (projectIds: string[], id = 'space-1'): KanbanSpace =>
    ({ id, name: id, accent: '#aa3322', projectIds, createdAt: 0, updatedAt: 0 }) as KanbanSpace;

// ── 1. The recency key: lastClickedAt ?? createdAt (never updatedAt) ─────────
{
    eq(boardOpenedAt(board('a', 500, 111, 999)), 500, 'a clicked board keys off lastClickedAt');
    eq(boardOpenedAt(board('a', null, 111, 999)), 111, 'a never-clicked board falls back to createdAt');
    ok(
        boardOpenedAt(board('a', null, 111, 999)) !== 999,
        '🔴 updatedAt is NOT a position input — the agent bumps it dozens of times a turn',
    );
}

// ── 2. The pick, for real ────────────────────────────────────────────────────
{
    // The obvious case: the member with the newest click wins.
    const boards = [board('old', 100, 10), board('newest', 900, 20), board('mid', 500, 30)];
    eq(mostRecentlyOpenedMember(boards, space(['old', 'newest', 'mid']))?.id, 'newest', 'the most recently opened MEMBER wins');

    // Non-members never win, however recently opened they are.
    const withOutsiders = [board('other', 9999, 40), board('member-a', 300, 50), board('member-b', 100, 60)];
    eq(
        mostRecentlyOpenedMember(withOutsiders, space(['member-a', 'member-b']))?.id,
        'member-a',
        'a more recent board OUTSIDE the Space is ignored (membership is the filter)',
    );

    // Dead member ids are lazily ignored — a Space whose projects were all
    // deleted opens nothing (the sidebar keeps its empty-state hint).
    eq(
        mostRecentlyOpenedMember([board('alive', 1, 1)], space(['ghost-1', 'ghost-2']))?.id,
        undefined,
        'a Space of only deleted projects resolves to null (dead ids lazily ignored)',
    );
    eq(mostRecentlyOpenedMember([board('alive', 1, 1)], space([])), null, 'an empty Space opens nothing');
    eq(mostRecentlyOpenedMember([], space(['x'])), null, 'no boards at all opens nothing');

    // Membership list order must not matter — recency decides, not pick order.
    eq(
        mostRecentlyOpenedMember([board('a', 100, 10), board('b', 800, 20)], space(['a', 'b']))?.id,
        'b',
        'recency decides, not the projectIds pick order',
    );

    // Never-clicked legacy members compare by createdAt (the sort's fallback).
    eq(
        mostRecentlyOpenedMember(
            [board('never-clicked', null, 700), board('clicked-long-ago', 50, 10)],
            space(['never-clicked', 'clicked-long-ago']),
        )?.id,
        'never-clicked',
        'a never-clicked member falls back to createdAt, keeping the sort and the pick on one key',
    );

    // Ties resolve deterministically to the first in boards order (the store
    // keeps newest-created first, so the newer board wins).
    const tied = [board('newer', 400, 40), board('older', 400, 10)];
    eq(mostRecentlyOpenedMember(tied, space(['older', 'newer']))?.id, 'newer', 'ties are deterministic (first in boards order)');

    // The pick is a pure function: no mutation of the input.
    const before = JSON.stringify(boards);
    mostRecentlyOpenedMember(tied, space(['older', 'newer']));
    eq(JSON.stringify(boards), before, 'the pick never mutates the boards it reads');

    // A Space-shaped object is all it needs (Pick<KanbanSpace, 'projectIds'>).
    ok(/space: Pick<KanbanSpace, 'projectIds'>/.test(helperTs), 'the helper takes only projectIds — membership stays Space-side (no board-side spaceId)');
    ok(!helperTs.includes('spaceId'), '🔴 still no board-side spaceId anywhere in this feature');
}

// ── 3. Wiring: the bubble click ──────────────────────────────────────────────
{
    // The Space bubble's click goes through the new handler, not the bare toggle.
    ok(
        sidebarTsx.includes('onClick={() => handleSpaceClick(space)}'),
        'clicking a Space bubble runs handleSpaceClick (filter + auto-open)',
    );
    ok(
        !/kanban-space-bubble[\s\S]{0,520}onClick=\{\(\) => toggleSpace\(space\)\}/.test(sidebarTsx),
        'the bubble no longer binds the bare toggle (its onClick is the filter + auto-open handler)',
    );

    // The toggle keeps owning the filter state (the pinned Spaces contract:
    // clicking the already-active Space returns to All).
    ok(
        /setActiveSpaceId\(\(current\) => \(current === space\.id \? null : space\.id\)\)/.test(sidebarTsx),
        'toggleSpace keeps the pinned functional toggle — the click handler only wraps it',
    );

    // Deactivating (clicking the already-active Space → All) opens nothing;
    // the auto-open runs only when the click ACTIVATES the Space.
    const handleIdx = sidebarTsx.indexOf('const handleSpaceClick = (space: KanbanSpace) => {');
    ok(handleIdx > 0, 'handleSpaceClick is declared with the Space type');
    const handleBody = sidebarTsx.slice(handleIdx, handleIdx + 400);
    ok(
        /const activating = activeSpaceId !== space\.id;/.test(handleBody),
        'the handler distinguishes activating from deactivating clicks',
    );
    ok(/toggleSpace\(space\);/.test(handleBody), 'the handler still toggles the filter (the existing Spaces behavior)');
    ok(
        /if \(activating && !isSearching\) openMostRecentlyOpenedInSpace\(space\);/.test(handleBody),
        'the auto-open is gated: only on activation, and never while a search query is scoping the list',
    );
}

// ── 4. Wiring: what auto-open does ───────────────────────────────────────────
{
    const openIdx = sidebarTsx.indexOf('const openMostRecentlyOpenedInSpace = (space: KanbanSpace) => {');
    ok(openIdx > 0, 'openMostRecentlyOpenedInSpace is declared');
    const openBody = sidebarTsx.slice(openIdx, openIdx + 700);
    ok(
        /mostRecentlyOpenedMember\(boards, space\)/.test(openBody),
        'it picks the Space\u2019s most recently opened member with the shared helper',
    );
    ok(/if \(!target\) return;/.test(openBody), 'a Space with no living members is a pure filter change (nothing to open)');
    ok(
        /if \(target\.id === activeBoardId\) return;/.test(openBody),
        '🔴 the already-open board is a no-op — no chat-pane hijack when nothing needs to change',
    );
    ok(/\n\s*openProject\(target\);/.test(openBody), 'otherwise it opens the target through openProject');

    // openProject is the SAME path a project-row click takes, so the auto-open
    // is exactly "the user clicked that project" (board pane + chat pane follow).
    ok(
        sidebarTsx.includes('onClick={() => openProject(project)}'),
        'the project row still opens through openProject — the space auto-open reuses that exact path',
    );
    ok(
        sidebarTsx.includes("import { boardOpenedAt, mostRecentlyOpenedMember } from './kanbanSpaceAutoOpen';"),
        'the sidebar imports the pure helper module (pick + recency key)',
    );
}

// ── 5. No regressions in the spaces contracts this sits beside ───────────────
{
    // The All pill stays a pure filter change (no auto-open on the way back).
    ok(
        /className=\{`kanban-space-bubble is-all[\s\S]{0,200}onClick=\{\(\) => setActiveSpace\(null\)\}/.test(sidebarTsx),
        'the All pill is untouched — filter only, per the existing Spaces contract',
    );

    // The "recent" sort and the pick share ONE recency key, so the auto-opened
    // board is the top row of the filtered list under Recent (never a board an
    // agent last touched).
    ok(
        sidebarTsx.includes(': boardOpenedAt(b) - boardOpenedAt(a),'),
        'the "recent" project sort now calls the shared boardOpenedAt key — sort and auto-open cannot drift',
    );
    const filterIdx = sidebarTsx.indexOf('.filter((board) => !spaceMemberIds || spaceMemberIds.has(board.id))');
    const sortIdx = sidebarTsx.indexOf('.sort((a, b) =>', filterIdx);
    ok(filterIdx > 0 && sortIdx > filterIdx, 'membership still filters BEFORE the sort (pinned Spaces contract)');

    // Right-click to edit still reaches the edit sheet.
    ok(
        /setSpaceModal\(\{ mode: 'edit', spaceId: space\.id \}\)/.test(sidebarTsx),
        'right-clicking the bubble still opens the edit sheet',
    );

    // The auto-open never touches the create path (a new Space still just
    // selects; the user picked its members a moment ago).
    const createIdx = sidebarTsx.indexOf('const createSpace = (name: string, accent: string, projectIds: string[]) => {');
    const createBody = sidebarTsx.slice(createIdx, createIdx + 220);
    ok(
        createBody.includes('setActiveSpaceId(space.id);') && !createBody.includes('openMostRecentlyOpenedInSpace'),
        'creating a Space selects it without auto-opening a board',
    );
}

console.log(`kanbanSpaceAutoOpen.test — ${n} checks OK`);
