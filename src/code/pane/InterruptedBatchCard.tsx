import React, { useState } from 'react';
import type { CodeChatEngine } from '../codeEngineTypes';
import type { InterruptedBatch } from '../turn/reloadRecovery';

// ── "N sub-agents were interrupted" card ────────────────────────────────────────
// Shown under the orchestrator's notice when the web view restarted (or ChatOSS was
// closed) while it was parked on sub-agents and the engine did NOT restart them by
// itself — a relaunch, a batch that already kept killing the page, or a model backend
// that was down. The alternative to this card was the orchestrator idling in silence
// until the user typed "did you finish?". Same chrome as the other approval cards.
//
// Resume continues each interrupted sub-agent on its OWN conversation (same history,
// same worktree — not a respawn) and the orchestrator reviews the results when they
// finish. The card is persisted on the message, so it survives another restart; once
// acted on it collapses to a one-line record of what the user chose.

const pluralize = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

const InterruptedBatchCard: React.FC<{
    batch: InterruptedBatch;
    orchestratorId: string;
    messageId: string;
    engine: Pick<CodeChatEngine, 'resumeInterruptedBatch' | 'dismissInterruptedBatch'>;
}> = ({ batch, orchestratorId, messageId, engine }) => {
    // A double click must not start the batch twice; the engine marks the card resumed
    // as its first act, this just keeps the button from looking live in the gap.
    const [busy, setBusy] = useState(false);
    const interrupted = batch.tasks.filter((entry) => entry.state === 'interrupted');
    const finished = batch.tasks.length - interrupted.length;
    const what = batch.cause === 'reload' ? 'ChatOSS reloaded this window' : 'ChatOSS was closed';

    if (batch.status !== 'pending') {
        return (
            <div className="code-approval interrupted-batch is-resolved" role="group" aria-label="Interrupted sub-agents">
                <div className="interrupted-batch-resolved">
                    {batch.status === 'resumed'
                        ? `Resumed ${pluralize(interrupted.length || batch.tasks.length, 'sub-agent')} — the results are reviewed automatically when they finish.`
                        : `Left ${pluralize(interrupted.length || batch.tasks.length, 'sub-agent')} stopped. Ask the orchestrator to continue them whenever you like.`}
                </div>
            </div>
        );
    }

    const title =
        interrupted.length > 0
            ? `${pluralize(interrupted.length, 'sub-agent')} ${interrupted.length === 1 ? 'was' : 'were'} interrupted`
            : `${pluralize(batch.tasks.length, 'sub-agent')} finished while ChatOSS was closed`;

    return (
        <div className="code-approval interrupted-batch" role="group" aria-label="Interrupted sub-agents">
            <div className="code-approval-head">
                <span className="interrupted-batch-glyph" aria-hidden="true">
                    ⏸
                </span>
                <span className="code-approval-title">{title}</span>
            </div>
            <div className="interrupted-batch-lead">
                {interrupted.length > 0
                    ? `${what} while ${interrupted.length === 1 ? 'it was' : 'they were'} working, so ${interrupted.length === 1 ? 'its' : 'their'} turn was cut off before it finished. The work is safe in ${interrupted.length === 1 ? 'its' : 'their'} worktree${interrupted.length === 1 ? '' : 's'}.`
                    : `${what} before the orchestrator could review their results.`}
                {finished > 0 && interrupted.length > 0 ? ` ${pluralize(finished, 'other sub-agent')} had already finished.` : ''}
            </div>
            <ul className="interrupted-batch-list">
                {batch.tasks.map((entry) => (
                    <li key={entry.id} className="interrupted-batch-row">
                        <span className="interrupted-batch-task" title={entry.task}>
                            {entry.task}
                        </span>
                        <span className={`interrupted-batch-chip ${entry.state === 'interrupted' ? 'is-interrupted' : 'is-finished'}`}>
                            {entry.state === 'interrupted' ? 'Interrupted' : 'Finished'}
                        </span>
                    </li>
                ))}
            </ul>
            <div className="code-approval-actions">
                <button
                    type="button"
                    className="code-approval-btn run"
                    disabled={busy}
                    onClick={() => {
                        setBusy(true);
                        void engine.resumeInterruptedBatch(orchestratorId, messageId).finally(() => setBusy(false));
                    }}
                >
                    {interrupted.length > 0 ? 'Resume sub-agents' : 'Merge & continue'}
                </button>
                <button
                    type="button"
                    className="code-approval-btn decline"
                    disabled={busy}
                    onClick={() => engine.dismissInterruptedBatch(orchestratorId, messageId)}
                >
                    Not now
                </button>
            </div>
        </div>
    );
};

export default InterruptedBatchCard;
