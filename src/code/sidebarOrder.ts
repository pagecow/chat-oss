// Pure derivation of the Code sidebar's project/conversation ordering.
// Extracted from CodeSidebar.tsx so the sort rules are unit-testable without a
// React environment (sidebarOrder.test.ts) — the owner-reported "Alphabetical
// sort doesn't work" bug lived in this derivation for ~15 fix attempts.
import type { CodeConversation } from './types';
import { compareByRecency } from '../lib/conversationRecency';
import { prReviewParentRunStatus } from './prReviewBatch';

// How the project list is ordered: by most recent activity (default) or A→Z.
export type ProjectSort = 'recent' | 'alpha';

export interface SidebarOrderInput {
    conversations: CodeConversation[];
    runStatusById: Record<string, 'running' | 'awaiting'>;
    recentProjects: string[];
    projectRoot: string | null;
    sort: ProjectSort;
}

export interface SidebarOrderResult {
    groups: Array<{ path: string; chats: CodeConversation[] }>;
    noProjectChats: CodeConversation[];
    pinnedChats: CodeConversation[];
}

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function deriveSidebarOrder(input: SidebarOrderInput): SidebarOrderResult {
    const { conversations, runStatusById, recentProjects, projectRoot, sort } = input;
    // Sub-agent conversations (spawned by an Orchestrate chat — they carry an
    // orchestratorId) are NOT listed in the sidebar. They live tucked inside
    // their orchestrator chat session and are opened from the OrchestratorBar
    // nodes (top-right), so the project list stays clean. Only top-level
    // conversations appear here.
    const started = conversations.filter(
        (conversation) =>
            !conversation.orchestratorId &&
            !conversation.prReviewParentId &&
            (conversation.prReviewBatch
                ? true
                : conversation.messagesLoaded === false
                  ? (conversation.messageCount ?? 0) > 0
                  : conversation.messages.length > 0),
    );
    const byProject = new Map<string, CodeConversation[]>();
    const noProj: CodeConversation[] = [];
    for (const conversation of started) {
        if (conversation.projectRoot) {
            const list = byProject.get(conversation.projectRoot) ?? [];
            list.push(conversation);
            byProject.set(conversation.projectRoot, list);
        } else {
            noProj.push(conversation);
        }
    }
    const paths = new Set<string>();
    recentProjects.forEach((path) => paths.add(path));
    if (projectRoot) paths.add(projectRoot);
    byProject.forEach((_, path) => paths.add(path));

    const lastActivity = (path: string) =>
        (byProject.get(path) ?? []).reduce(
            (max, conversation) => Math.max(max, conversation.lastClickedAt ?? conversation.createdAt),
            0,
        );
    const ordered = [...paths].sort((a, b) => {
        if (sort === 'alpha') return baseName(a).toLowerCase().localeCompare(baseName(b).toLowerCase());
        // 'recent': pin the open project on top, then order by most recent activity.
        if (a === projectRoot) return -1;
        if (b === projectRoot) return 1;
        return lastActivity(b) - lastActivity(a);
    });
    const isRunning = (c: CodeConversation) =>
        runStatusById[c.id] === 'running' ||
        runStatusById[c.id] === 'awaiting' ||
        prReviewParentRunStatus(c, runStatusById) !== null;
    // Always sort by the real recency order here — the freeze (in the sidebar)
    // handles stability while agents run, so this no longer needs a `return 0`
    // shortcut.
    const byRecent = (list: CodeConversation[]) =>
        [...list].sort((a, b) => compareByRecency(a, b, isRunning(a), isRunning(b)));
    const byPinnedThenRecent = (list: CodeConversation[]) =>
        [...list].sort((a, b) => {
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
            return compareByRecency(a, b, isRunning(a), isRunning(b));
        });
    // 🔴 Alphabetical applies to the CONVERSATIONS too, not just the project
    // paths. The old code sorted only `ordered` by name and left every group's
    // chats in pinned-then-recency order, so the menu said "Alphabetical"
    // while the list rendered recency — the owner-reported bug. Pinned-first
    // within a group is a pinning feature, not a sort, so it stays in both
    // modes. Case-insensitive, matching the project-path comparator.
    const byTitle = (a: CodeConversation, b: CodeConversation): number =>
        a.title.toLowerCase().localeCompare(b.title.toLowerCase());
    const byPinnedThenTitle = (list: CodeConversation[]) =>
        [...list].sort((a, b) => {
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
            return byTitle(a, b);
        });
    const byTitleOnly = (list: CodeConversation[]) => [...list].sort(byTitle);
    const withinGroup = sort === 'alpha' ? byPinnedThenTitle : byPinnedThenRecent;
    const flat = sort === 'alpha' ? byTitleOnly : byRecent;

    return {
        groups: ordered.map((path) => ({ path, chats: withinGroup(byProject.get(path) ?? []) })),
        noProjectChats: flat(noProj.filter((conversation) => !conversation.pinned)),
        pinnedChats: flat(started.filter((conversation) => conversation.pinned)),
    };
}
