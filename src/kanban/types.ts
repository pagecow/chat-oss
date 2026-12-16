// Kanban data model. A "project" is a board; a board holds ordered columns; each
// column holds ordered cards. Boards can live in folders and be pinned, mirroring
// how chat conversations work in the Chat section. Everything is local and
// persisted to localStorage (see storage.ts).
//
// This file is the shared contract for every Kanban feature. The projects rail,
// the board UI, the Kanban chat, and the @mention reader all build on these
// shapes and on the KanbanStore API in useKanbanStore.ts. Add new types here, but
// avoid changing existing fields so parallel work doesn't collide.

import type { ChatMessage } from '../components/ChatPanel';
import type { ThinkLevel } from '../lib/ollama';
import type { Attachment } from '../lib/images';
import type { ConversationCompaction } from '../lib/compaction';

// A checklist item under a card. The card's own `completed` flag is independent —
// subtasks track sub-steps and surface as a "2/5" progress count on the board card.
export interface KanbanSubtask {
    id: string;
    title: string;
    completed: boolean;
}

// A free-text note on a card — the user (or the Kanban agent) recording thoughts as
// work progresses, like an Asana task comment. `author` distinguishes who wrote it
// so the agent's notes read differently from the user's; both can be edited/deleted.
// Unlike subtasks/labels, comments are posted LIVE (not held in the editor's draft),
// because a comment thread is a timestamped log, not a field you save or discard.
export interface KanbanComment {
    id: string;
    text: string;
    author: 'user' | 'agent';
    createdAt: number;
    updatedAt: number;
}

// One selectable value of a board label (Asana "dropdown custom field" option),
// e.g. the "High" option of an "Urgency" label. `color` is a hex string the user
// picked; chips render it as a background with computed-contrast text so they stay
// legible in both light and dark themes (see lib/kanbanColors.ts).
export interface KanbanLabelOption {
    id: string;
    name: string;
    color: string;
}

// A board-level label definition: a name plus a set of colored options. A card
// attaches a label by choosing ONE of its options (see KanbanCard.labels).
export interface KanbanLabel {
    id: string;
    name: string;
    options: KanbanLabelOption[];
}

// A card's chosen value for one board label: which label and which of its options.
// Clearing a label removes its entry entirely (there is no "attached, no value").
export interface KanbanCardLabel {
    labelId: string;
    optionId: string;
}

export interface KanbanCard {
    id: string;
    title: string;
    description?: string;
    // Checked off via the card's complete toggle. Completing a card also sweeps it
    // into the board's Done column (see useKanbanStore.setCardComplete).
    completed?: boolean;
    // Checklist of sub-steps, in order. Optional so older persisted cards load fine.
    subtasks?: KanbanSubtask[];
    // Chosen label options, one entry per attached label (referencing
    // KanbanBoard.labels by id). Entries whose label/option no longer exist are
    // treated as cleared (defensively filtered on read).
    labels?: KanbanCardLabel[];
    // Comment thread, in post order. Optional so older persisted cards load fine.
    comments?: KanbanComment[];
    // Images and files attached to the card. Images keep a downscaled JPEG data
    // URL (so the card shows a thumbnail); large (>5MB) non-image files store only
    // their name + an empty dataUrl to avoid bloating persisted state. Optional so
    // older persisted cards load fine. Reuses the chat Attachment shape from
    // lib/images.ts.
    attachments?: Attachment[];
    createdAt: number;
    updatedAt: number;
}

export interface KanbanColumn {
    id: string;
    name: string;
    cards: KanbanCard[];
}

// A board is a single Kanban "project".
export interface KanbanBoard {
    id: string;
    name: string;
    columns: KanbanColumn[];
    // Board-level label definitions, shared by every card on the board. Optional so
    // older persisted boards load fine.
    labels?: KanbanLabel[];
    folderId?: string | null;
    pinned?: boolean;
    createdAt: number;
    updatedAt: number;
    // Timestamp of the last real tool run — used to sort running chats by actual
    // tool activity instead of streaming text updates.
    lastToolRunAt?: number;
    // 🔴 The ONLY position input for the sidebar's "recent" project sort. Stamped
    // when the board is ACTIVATED (clicked, or one of its chats opened — see
    // `setActiveBoardId` in useKanbanStore.ts), never by card/column/label CRUD.
    // `updatedAt` used to drive that sort, but the Kanban agent bumps it dozens of
    // times a turn, so the project list reordered underneath a working user.
    // Optional: boards persisted before this field existed fall back to
    // `createdAt` (never `updatedAt` — that churns).
    lastClickedAt?: number;
}

// Used for both project folders and Kanban-chat folders (two separate lists that
// happen to share a shape).
export interface KanbanFolder {
    id: string;
    name: string;
    createdAt: number;
}

// A Space is a lightweight, user-named group of projects — a colored bubble in
// the library sidebar that, when selected, filters the project list to its
// members (a folder AND a filter, per the owner's framing). A Space is purely
// organizational: it owns no boards and no chats, so deleting one leaves every
// project untouched. Membership is many-to-many and lives on the Space
// (`projectIds`), so a project can sit in more than one Space and KanbanBoard
// gains no field at all.
export interface KanbanSpace {
    id: string;
    name: string;
    // Curated accent (a LABEL_SWATCHES hex, see lib/kanbanColors.ts). Tints the
    // sidebar bubble; its letter stays legible via readableTextOn.
    accent: string;
    // Member project (board) ids, in pick order. Lazily ignored at render when a
    // project was deleted — no cleanup pass.
    projectIds: string[];
    // Explicit left-to-right position in the sidebar's Spaces row (ascending).
    // The first drag-reorder stamps a contiguous 0..n-1 on every Space; a Space
    // with no value (a row persisted before this field existed) keeps its array
    // slot, ahead of the ordered ones — see kanbanSpaceOrder.ts. 🔴 Order lives
    // in a FIELD, never in array position: the cross-window reconcile merges the
    // domain's rows by id IN PLACE, so a position-only order would never reach
    // another window. Optional so old persisted rows load unchanged.
    sortOrder?: number;
    createdAt: number;
    // Cross-window last-write-wins reconciliation, same as boards/folders.
    updatedAt: number;
}

// A Kanban-mode chat. These are kept entirely separate from the Chat section's
// conversations and get their own list + folders in the left rail. A conversation
// is optionally bound to the board it was started against (boardId) so the chat
// can auto-attach that board to its context and run tool calls against it.
export interface KanbanConversation {
    id: string;
    title: string;
    boardId?: string | null;
    messages: ChatMessage[];
    folderId?: string | null;
    pinned?: boolean;
    // Per-conversation model + reasoning, so each chat keeps its own selection
    // independent of every other chat. Absent on older/blank chats → fall back to
    // the app's last-used default (see useKanbanChat).
    model?: string;
    think?: boolean;
    // Per-conversation reasoning effort level (low/medium/high/max). Absent →
    // fall back to the model's derived default, then the app-wide default effort.
    thinkLevel?: ThinkLevel;
    // Set when a background turn finished while the user wasn't looking at this
    // chat; drives the green "done" sidebar dot. Cleared when the chat is opened.
    unread?: boolean;
    // Lazy-loading runtime flags (never persisted — Rust strips them): false marks
    // a sidebar stub whose messages live in SQLite until the chat is opened;
    // messageCount is the stub's real message count from the row's meta.
    messagesLoaded?: boolean;
    messageCount?: number;
    createdAt: number;
    updatedAt: number;
    // Timestamp of the last real tool run — used to sort running chats by actual
    // tool activity instead of streaming text updates.
    lastToolRunAt?: number;
    // Stamps the last time the USER clicked this conversation in the sidebar —
    // the ONLY input to Recent sorting (never bumped by agent activity). When the
    // user clicks a chat in the sidebar, this is set to Date.now(); recencyKey()
    // sorts by it, falling back to updatedAt for never-clicked/legacy chats.
    lastClickedAt?: number;
    // Durable summary of older messages (lib/compaction.ts): requests replace the
    // messages it covers with the summary block so long chats never overflow the
    // context window. The stored transcript itself is never mutated. Resolved by
    // anchor-message id at request build — an edit/rewind that discards the anchor
    // makes it inert until a background pass rebuilds it.
    compaction?: ConversationCompaction;
}
