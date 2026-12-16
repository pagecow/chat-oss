// Pure helpers for the Code agent turn loop — no React, no I/O, no closure state.
//
// Split out of useChat.ts so each of these can be reasoned about (and tested)
// on its own. `endsWithOpenQuestion` and `resolveProjectRoot` in particular encode
// real behavioral rules that were previously untestable because they sat in a module
// that pulls in the whole Tauri/Vite graph; see codeTurnHelpers.test.ts.

import type { ToolCall } from '../lib/ollama';

// A short, stable conversation/message id. Time-prefixed so ids sort chronologically.
export const createId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

// How a captured command's output is trimmed before it goes back to the model.
// HEAD+TAIL (added 2026-08 after a real session measured run_command output at
// 21% of the context window): a test/build run's value is at BOTH ends — the
// head says what ran, the tail has the pass/fail/error summary. The middle is
// repetitive line-by-line progress noise that can be safely elided.
export const MAX_COMMAND_OUTPUT = 8_000;
const COMMAND_OUTPUT_HEAD = 1_000;
const COMMAND_OUTPUT_TAIL = 3_000;

/**
 * Trim a command's output to a head+tail window so neither what ran (the head)
 * nor the pass/fail/error tail is lost. Pure and exported so the trimmer has its
 * own unit test (the shell handler used to inline a head-only slice that tsc
 * could not exercise for correctness).
 */
export const trimCommandOutput = (out: string): string => {
    if (out.length <= MAX_COMMAND_OUTPUT) return out;
    const head = out.slice(0, COMMAND_OUTPUT_HEAD);
    const tail = out.slice(out.length - COMMAND_OUTPUT_TAIL);
    const elided = out.length - COMMAND_OUTPUT_HEAD - COMMAND_OUTPUT_TAIL;
    return `${head}\n\n…[elided ${elided} chars of command output]…\n\n${tail}`;
};

// Safety cap on auto-runner re-primes (so "Work through board" can't loop forever).
export const MAX_BOARD_CONTINUATIONS = 5;

export const createTitle = (text: string): string => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return 'New chat';
    return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
};

// A model's tool-call arguments arrive as either a parsed object or a JSON string
// depending on the provider; normalize to an object and never throw on bad JSON.
export const readCallArgs = (call: ToolCall): Record<string, unknown> => {
    const raw: unknown = call.function?.arguments;
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return {};
        }
    }
    return {};
};

// Read an optional integer tool argument that a model may have sent as a string.
export const optInt = (args: Record<string, unknown>, key: string): number | undefined => {
    const v = args[key];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return parseInt(v, 10);
    return undefined;
};

// Re-prime the model when the auto-runner's model stops, to keep working the board.
export const CONTINUE_BOARD_RUN =
    'Continue working through the board: call get_board, pick the next unchecked card, move it to "In Progress" with move_card, implement it with your code tools, then move it to "In Review" with move_card. Repeat with the next unchecked card. Stop when no unchecked cards remain.';

// A Plan-mode answer that ENDS by asking the user something is not a finished plan —
// the questions must be answered first (the plan hint tells the model to use
// ask_question BEFORE finalizing, but small local models don't always comply). When
// detected, the answer renders as a normal reply — the user answers in the composer —
// and the NEXT turn's complete plan gets the Approve card. Checks the de-annotated
// prose tail: a '?' in the last two paragraphs, or an explicit question/decision
// marker near the end.
export const endsWithOpenQuestion = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const paragraphs = trimmed.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
    if (paragraphs.slice(-2).some((paragraph) => paragraph.includes('?'))) return true;
    const tail = trimmed.slice(-600);
    return /\b(question|decision)s?\s+for\s+you\b/i.test(tail) || /^\**\s*questions?\s*[:*]/im.test(tail);
};

// Command exec timeout. Most commands are killed after 2 min so a stray
// `npm run dev` (or a hung process) can't freeze the turn. But some legitimately
// run for many minutes and killing them mid-flight is worse than waiting:
// release builds — which also upload to Apple's notary service (~10-15 min) —
// dependency installs, cold Rust builds, and CI waits (`gh run watch`). Those
// get a generous cap so the agent can START a long op and WAIT for the real
// result (see AGENTS.md "cut the WHOLE release"). The turn-level stall guard
// doesn't fire mid-exec (it only checks at round boundaries), and we mark
// progress right after the command returns so a genuinely long run doesn't
// false-trip it on the next round.
export const LONG_RUNNING_CMD =
    /\b(?:tauri\s+build|cargo\s+(?:build|test|check|run)|xcodebuild|(?:xcrun\s+)?notarytool|stapler\s+staple|gh\s+run\s+watch|gh\s+pr\s+checks|npm\s+(?:ci|install|run\s+(?:tauri\s+)?build)|pnpm\s+(?:install|i)\b|yarn\s+install)\b/i;
export const LONG_RUNNING_TIMEOUT_MS = 30 * 60 * 1000; // 30 min for the commands above
export const execTimeoutMs = (command: string): number =>
    LONG_RUNNING_CMD.test(command) ? LONG_RUNNING_TIMEOUT_MS : 120_000;

// 🔴 Resolve a stored project root to the repo's MAIN checkout. A proposed task
// (or any conversation) belongs to the PROJECT — the main checkout used for
// sidebar grouping / recent-projects — never an ephemeral worktree folder. But
// chips made from a worktree chat (before the propose_task fix) carry a
// projectRoot that is itself a worktree folder: "…/<project>/.chatoss/worktrees/
// <worktreeName>". That path vanishes when the worktree is merged/removed, and
// starting a chat bound to it lets createWorktree build a worktree-of-a-worktree
// off the dead path — surfacing a bogus sibling "project". When the path runs
// through a ".chatoss/worktrees/" segment, walk up to the directory that
// CONTAINS the .chatoss folder (the main checkout). Otherwise return the path
// unchanged (a normal project root, or null/empty). Pure path math; the on-disk
// existence is verified downstream (createWorktree's own guard is the backstop).
export const resolveProjectRoot = (projectRoot: string | null | undefined): string | null => {
    if (!projectRoot) return null;
    // Windows paths arrive backslashed (C:\proj\.chatoss\worktrees\x) or
    // forward-slashed (C:/proj/…) — normalize before splitting and PRESERVE the
    // drive prefix when re-joining. The old '/'-only split returned the whole
    // backslash path as ONE segment, silently making this an identity function
    // on Windows (worktree chats stayed bound to dead worktree paths), and the
    // forward-slash case re-joined as "/C:/proj" — a nonexistent path.
    const posix = projectRoot.replace(/\\/g, '/');
    const drive = /^[a-zA-Z]:/.exec(posix)?.[0] ?? '';
    const segments = posix.slice(drive.length).split('/').filter(Boolean);
    const worktreesIdx = segments.findIndex((segment, index) => segment === 'worktrees' && index > 0 && segments[index - 1] === '.chatoss');
    if (worktreesIdx === -1) return projectRoot;
    // Everything before ".chatoss/worktrees/..." is the main checkout. Re-join
    // with a leading separator so an absolute path stays absolute.
    const mainSegments = segments.slice(0, worktreesIdx - 1);
    return mainSegments.length > 0 ? `${drive}/${mainSegments.join('/')}` : projectRoot;
};
