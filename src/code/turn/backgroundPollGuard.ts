// Polling guard for check_background_task, per turn.
//
// The bug it closes: an agent waiting on a long background command (a full unit-test run,
// an xcodebuild) called check_background_task over and over in ONE turn. Each poll was a
// model round, the tool itself painted nothing (no ⚙ line), so all the user saw was the
// model's filler between polls — "I'm waiting for the full unit test run…" eight times in a
// row — while it burned a cloud model call per repetition.
//
// Polling is never needed: when a background task (or monitor) finishes, the engine's
// durable wake starts a turn in that conversation with the result, and while the task runs
// the conversation stays "running" (the wait-for-background hold). So the guard:
//   1. tells the model so on every still-running result (the hint), and
//   2. ends the turn on the POLL_END_TURN_AT-th consecutive still-running check.
//
// "Consecutive" ignores tools that are part of waiting (arming or cancelling a monitor,
// cancelling a task, a plan update) and resets on any real work in between — an agent
// that checks once between reads is doing its job, not spinning.
//
// Small and dependency-free like RepeatedToolTracker, so the decision is unit-testable; the
// engine (useChat.ts) owns one instance per turn.

export const CHECK_TOOL = 'check_background_task';

/** Tools that are part of WAITING, so they neither count as a poll nor reset the streak. */
const WAITING_TOOLS = new Set(['monitor', 'cancel_monitor', 'cancel_background_task', 'update_plan']);

/** The third still-running check in a row ends the turn. Two checks is a normal pattern
 *  (start a task, do a little work, check once, check again after the next step). */
export const POLL_END_TURN_AT = 3;

/** Appended to every still-running result before the limit. */
export const STILL_RUNNING_HINT =
    'Still running. You do not need to poll it: when it finishes, this conversation is resumed with its result automatically. ' +
    'If there is nothing else useful to do right now, end your turn instead of checking again.';

/** Appended to the result that ends the turn. */
export const POLL_STOPPED_RESULT =
    'Stopped polling: this command is still running and your turn has ended. You will be resumed with its result the moment it finishes — do not check it again until then.';

/** The note the USER sees in the transcript when the guard ends the turn. */
export const pollStoppedNote = (command: string): string =>
    `_Waiting for \`${command.length > 80 ? `${command.slice(0, 77)}…` : command}\` to finish — this chat continues automatically when it does._`;

export class BackgroundPollGuard {
    private streak = 0;

    /** Any tool call of the turn, BEFORE it runs. A real-work tool resets the streak. */
    noteCall(toolName: string): void {
        if (toolName === CHECK_TOOL || WAITING_TOOLS.has(toolName)) return;
        this.streak = 0;
    }

    /**
     * A check_background_task result. `stillRunning` false (finished, unknown id) resets the
     * streak. Returns 'hint' for a still-running result under the limit, 'endTurn' at it.
     */
    recordCheck(stillRunning: boolean): 'hint' | 'endTurn' | null {
        if (!stillRunning) {
            this.streak = 0;
            return null;
        }
        this.streak += 1;
        return this.streak >= POLL_END_TURN_AT ? 'endTurn' : 'hint';
    }
}
