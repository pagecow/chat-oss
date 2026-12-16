// taskChipsStore — the host-side registry for .aip-app-proposed task chips.
//
// A .aip app with the `proposeTask` capability calls
// window.chatoss.proposeTask.propose({ title, description, … }) and the host
// surfaces a dismissible Start chip in the top-right corner (the same affordance
// the Code agent's propose_task tool uses). The chip is INERT until the user
// clicks Start — the app only suggests; the user decides. Start hands the task
// to the registered handler (App.tsx wires it to the Code engine's proposeTask,
// which spins off a fresh Code chat seeded with the description).
//
// Module-level singleton (same pattern as approvals.ts / previewStore.ts): the
// bridge proposes/dismisses, App.tsx registers the start handler, and the
// TaskChips component subscribes via useSyncExternalStore.

import { useSyncExternalStore } from 'react';

export interface ProposedTaskChip {
    /** Host-minted id (the bridge returns it to the app). */
    id: string;
    title: string;
    description: string;
    /** The proposing app (shown on the chip). */
    appName: string;
    /** Optional project folder the task should run in (a picked root). */
    projectRoot?: string;
    /** Optional Kanban board to attach to the fresh chat. */
    boardId?: string;
    /** Run the task in its own git worktree (default true, like the Code tool). */
    worktree?: boolean;
}

let chips: ProposedTaskChip[] = [];
let startHandler: ((chip: ProposedTaskChip) => void) | null = null;
const listeners = new Set<() => void>();
let idCounter = 0;

const notify = (): void => {
    for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

const getSnapshot = (): ProposedTaskChip[] => chips;

/** React hook: the proposed task chips (newest last, like the Code chips). */
export const useTaskChips = (): ProposedTaskChip[] =>
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

/** App.tsx registers the Start handler (the Code engine's proposeTask). */
export const registerTaskStartHandler = (handler: (chip: ProposedTaskChip) => void): void => {
    startHandler = handler;
};

/** The bridge proposes a chip. Returns it. */
export const proposeTaskChip = (chip: Omit<ProposedTaskChip, 'id'>): ProposedTaskChip => {
    idCounter += 1;
    const full: ProposedTaskChip = { ...chip, id: `task-${idCounter}` };
    chips = [...chips, full];
    notify();
    return full;
};

/** Dismiss a chip (idempotent). */
export const dismissTaskChip = (id: string): void => {
    chips = chips.filter((chip) => chip.id !== id);
    notify();
};

/** Start a chip: dismiss it and hand it to the registered handler. */
export const startTaskChip = (id: string): void => {
    const chip = chips.find((entry) => entry.id === id);
    if (!chip) return;
    dismissTaskChip(id);
    startHandler?.(chip);
};
