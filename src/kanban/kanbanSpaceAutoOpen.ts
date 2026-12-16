// ─────────────────────────────────────────────────────────────────────────────
// Space auto-open — the pure half of "clicking a Space bubble also opens the
// Space's most recently opened project".
//
// A Space is a filter AND a shortcut: clicking its sidebar bubble scopes the
// project list to its members AND hands the user the member board they most
// recently had open, so the board is on screen without a second click (see
// `handleSpaceClick` in KanbanLibrarySidebar.tsx). This module owns the PICK —
// no React, no DOM — so the selection rule is directly testable.
//
// "Most recently OPENED" is the same recency key the sidebar's "recent" project
// sort uses (`lastClickedAt ?? createdAt`): `lastClickedAt` is stamped by the
// store's `setActiveBoardId` every time a board becomes active (clicked, or one
// of its chats opened), so it is a user-click signal — unlike `updatedAt`, which
// every card/column/label mutation bumps, including the ~29 the Kanban AI agent
// performs per turn. The fallback is `createdAt` for the same reason the sort
// uses it: it never changes after creation, so an unclicked board holds a stable
// slot instead of drifting on agent churn.
//
// Result: the auto-opened board is exactly the TOP row of the filtered list
// under the default "Recent" sort — never a board the user last touched long ago
// because an agent edited it.
//
// Membership is Space-side (many-to-many, `space.projectIds`) and dead ids are
// lazily ignored: a member id with no surviving board simply never matches, so
// a Space whose projects were all deleted resolves to null instead of throwing.
// ─────────────────────────────────────────────────────────────────────────────

import type { KanbanBoard, KanbanSpace } from './types';

// `lastClickedAt ?? createdAt` — the ONE "opened at" key. Exported so the
// sidebar's "recent" sort and the Space auto-open can never drift apart.
export const boardOpenedAt = (board: KanbanBoard): number => board.lastClickedAt ?? board.createdAt;

/**
 * The board a Space click should open: the Space's most recently opened member.
 * Returns null when the Space has no living members (nothing to open — the
 * sidebar keeps its "No projects in ... yet" hint and just filters).
 *
 * Ties (two members sharing an opened-at stamp, e.g. boards created in the same
 * millisecond) resolve to the first in `boards` order — the store keeps boards
 * newest-created first, so the newer board wins and the pick is deterministic.
 * The input is never mutated.
 */
export const mostRecentlyOpenedMember = (
    boards: KanbanBoard[],
    space: Pick<KanbanSpace, 'projectIds'>,
): KanbanBoard | null => {
    const members = new Set(space.projectIds);
    let best: KanbanBoard | null = null;
    let bestOpenedAt = Number.NEGATIVE_INFINITY;
    for (const board of boards) {
        if (!members.has(board.id)) continue;
        const openedAt = boardOpenedAt(board);
        if (best === null || openedAt > bestOpenedAt) {
            best = board;
            bestOpenedAt = openedAt;
        }
    }
    return best;
};
