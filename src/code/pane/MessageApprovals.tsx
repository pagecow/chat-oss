import React from 'react';
import {
    allowlistAnswer,
    hasAllowlistPattern,
    suggestAllowlistPatterns,
} from '../../lib/commandAllowlist';
import { SEVERITY_LABEL, VERDICT_LABEL, shortSha, type PrReviewCardData } from '../../lib/prReviewData';
import { PublishIcon, PullRequestIcon, TerminalIcon } from './icons';

// The cards a paused turn renders under an assistant message: the agent wants to
// run a command, publish an app, post a PR review, or (in read-only Plan/Ask mode)
// needs permission to act at all. Each is a dedicated card rather than the generic
// amber "needs input" block, so the ask reads as deliberate.

// 🔎 PR Review — the approval card for pr_post_review. This card is the ONE gate
// between the model and a teammate's PR, so it shows the EXACT text that will be
// posted under the user's name — verdict, body, and every inline comment with the
// line it sits on — never a summary of it. The chips are the engine's own
// (`card.options`): the first posts the proposed verdict, the last is always the
// cancel, and a typed message never counts as approval (the engine enforces that;
// the card just must not imply otherwise).
export const PrReviewApproval: React.FC<{
    card: PrReviewCardData;
    onAnswer?: (answer: string) => void;
}> = ({ card, onAnswer }) => {
    const body = card.body.trim();
    const options = card.options.length > 0 ? card.options : ['Cancel'];
    const verdictClass = card.verdict === 'APPROVE' ? 'approve' : card.verdict === 'REQUEST_CHANGES' ? 'changes' : 'comment';
    const count = card.comments.length;
    return (
        <div className="code-approval code-prreview" role="group" aria-label="Post PR review">
            <div className="code-approval-head">
                <PullRequestIcon />
                <span className="code-approval-title">Post review</span>
                <span className="code-approval-cwd">{card.prLabel}</span>
                <span className={`code-prreview-verdict ${verdictClass}`}>{VERDICT_LABEL[card.verdict]}</span>
            </div>
            <div className="code-prreview-meta">
                <span className="code-prreview-pr-title">{card.title}</span>
                <span className="code-prreview-pr-by">
                    by {card.author} · head <code>{shortSha(card.headSha)}</code>
                </span>
            </div>
            <div className="code-prreview-section">
                <div className="code-prreview-label">Review body</div>
                {body ? (
                    <div className="code-prreview-body">{body}</div>
                ) : (
                    <div className="code-prreview-empty">None — the verdict and the inline comments are the review.</div>
                )}
            </div>
            <div className="code-prreview-section">
                <div className="code-prreview-label">
                    {count === 0 ? 'No inline comments' : `${count} inline comment${count === 1 ? '' : 's'}`}
                </div>
                {count > 0 && (
                    <ol className="code-prreview-comments">
                        {card.comments.map((comment) => (
                            <li key={comment.id} className="code-prreview-comment">
                                <div className="code-prreview-comment-head">
                                    <code className="code-prreview-where">
                                        {comment.path}:
                                        {comment.startLine !== undefined && comment.startLine !== comment.line
                                            ? `${comment.startLine}–${comment.line}`
                                            : comment.line}
                                        {comment.side === 'LEFT' ? ' (deleted line)' : ''}
                                    </code>
                                    <span className={`code-prreview-sev ${comment.severity}`}>{SEVERITY_LABEL[comment.severity]}</span>
                                </div>
                                <div className="code-prreview-anchor" title={comment.anchorText}>
                                    <code>{comment.anchorText}</code>
                                    {comment.anchorKind === 'context' && <span className="code-prreview-anchor-note">unchanged line</span>}
                                </div>
                                {/* Exactly what GitHub receives — its 🛑 / ⬆️ / ❓ marker included (a card from
                                    before v1.36.0 has no `posted`: its comments went out as the bare text). */}
                                <div className="code-prreview-text">{comment.posted ?? comment.text.trim()}</div>
                                {comment.research && (
                                    <div className="code-prreview-research">
                                        <span>Research before asking — private, not posted</span>
                                        {comment.research}
                                    </div>
                                )}
                                {comment.warnings.map((warning) => (
                                    <div key={warning} className="code-prreview-warn">
                                        ⚠ {warning}
                                    </div>
                                ))}
                            </li>
                        ))}
                    </ol>
                )}
            </div>
            {(card.warnings.length > 0 || card.alreadyPosted > 0) && (
                <div className="code-prreview-warns">
                    {card.alreadyPosted > 0 && (
                        <div className="code-prreview-warn">
                            ⚠ You already posted {card.alreadyPosted} review{card.alreadyPosted === 1 ? '' : 's'} on this PR from this
                            chat — this would be another one.
                        </div>
                    )}
                    {card.warnings.map((warning) => (
                        <div key={warning} className="code-prreview-warn">
                            ⚠ {warning}
                        </div>
                    ))}
                </div>
            )}
            <div className="code-approval-publish-note">
                Posted to GitHub under your name, exactly as shown. Nothing is sent until you click.
            </div>
            <div className="code-approval-actions">
                {options.map((label, index) => (
                    <button
                        key={label}
                        type="button"
                        className={`code-approval-btn ${index === options.length - 1 ? 'decline' : index === 0 ? 'run' : 'allow'}`}
                        onClick={() => onAnswer?.(label)}
                    >
                        {label}
                    </button>
                ))}
            </div>
        </div>
    );
};

// Publish app — mirrors the command-approval card, shown when the agent calls
// publish_app and the engine pauses for the user's go-ahead. Publish zips the
// folder + installs it into the dock; Cancel aborts.
export const PublishApproval: React.FC<{
    folder: string;
    projectName?: string | null;
    onAnswer?: (answer: string) => void;
}> = ({ folder, projectName, onAnswer }) => (
    <div className="code-approval" role="group" aria-label="Publish app">
        <div className="code-approval-head">
            <PublishIcon />
            <span className="code-approval-title">Publish app</span>
            {projectName && <span className="code-approval-cwd">in {projectName}</span>}
        </div>
        <div className="code-approval-publish-folder">
            <span className="code-approval-folder-label" aria-hidden="true">
                folder
            </span>
            <code>{folder}</code>
        </div>
        <div className="code-approval-publish-note">
            Zips this folder and installs it as a ChatOSS app in your dock.
        </div>
        {/* 🔴 The MIT disclosure belongs on EVERY publish path, not only the
            Store dialog and the manual Publish button — the agent's card is the
            path most apps are published through. */}
        <div className="code-approval-publish-license">
            Published ChatOSS apps are open source under the MIT license: anyone may read, remix, update, and
            redistribute this app’s code. Don’t publish code you want to keep private.
        </div>
        <div className="code-approval-actions">
            <button type="button" className="code-approval-btn run" onClick={() => onAnswer?.('Publish')}>
                Publish
            </button>
            <button
                type="button"
                className="code-approval-btn decline"
                onClick={() => onAnswer?.('Cancel')}
            >
                Cancel
            </button>
        </div>
    </div>
);

// Store publish — shown when the agent calls publish_to_store and the engine
// pauses for the user's go-ahead. Publishing submits the app for the AI review
// (charged to the account) and makes the listing public, so the card leads with
// what actually happens rather than just a name. Confirm runs the review.
export const StorePublishApproval: React.FC<{
    name: string;
    category: string;
    repoUrl: string;
    projectName?: string | null;
    onAnswer?: (answer: string) => void;
}> = ({ name, category, repoUrl, projectName, onAnswer }) => (
    <div className="code-approval" role="group" aria-label="Publish to the store">
        <div className="code-approval-head">
            <PublishIcon />
            <span className="code-approval-title">Publish to the App Store</span>
            {projectName && <span className="code-approval-cwd">in {projectName}</span>}
        </div>
        <div className="code-approval-publish-folder">
            <span className="code-approval-folder-label" aria-hidden="true">
                app
            </span>
            <code>{name}</code>
            <span className="code-approval-store-category">{category}</span>
        </div>
        <div className="code-approval-publish-folder">
            <span className="code-approval-folder-label" aria-hidden="true">
                repo
            </span>
            <code>{repoUrl}</code>
        </div>
        <div className="code-approval-publish-note">
            Runs the instant AI review (usage charged to your ChatOSS account) and, if approved, lists the app in
            the shared Store for every user.
        </div>
        <div className="code-approval-publish-license">
            By publishing you agree the app is open source under the MIT license — anyone may read, remix, update,
            and redistribute its code, including sending changes back to your repo as pull requests.
        </div>
        <div className="code-approval-actions">
            <button type="button" className="code-approval-btn run" onClick={() => onAnswer?.('Publish to Store')}>
                Publish to Store
            </button>
            <button
                type="button"
                className="code-approval-btn decline"
                onClick={() => onAnswer?.('Cancel')}
            >
                Cancel
            </button>
        </div>
    </div>
);

// Command approval — a terminal-style card with the command, why it was flagged
// (Auto mode), and the "always allow this pattern" shortcuts. The allowlist
// suggestions are hidden once the pattern is already allowed, so the buttons
// never offer a no-op.
export const CommandApproval: React.FC<{
    command: string;
    risk?: string;
    projectName?: string | null;
    allowedPatterns: readonly string[];
    /** PR Review mode: no "Always allow" shortcuts — an allowlist entry made there would be
     *  ignored (the mode asks for everything that is not a plain read, whatever the user
     *  allowed), so offering the button would only promise something that never happens. */
    hideAllow?: boolean;
    onAnswer?: (answer: string) => void;
}> = ({ command, risk, projectName, allowedPatterns, hideAllow, onAnswer }) => {
    const allowHints = suggestAllowlistPatterns(command);
    const showAllowBroad = !hideAllow && allowHints.broad && !hasAllowlistPattern(allowHints.broad, allowedPatterns);
    const showAllowSpecific =
        !hideAllow &&
        allowHints.specific &&
        allowHints.specific !== allowHints.broad &&
        !hasAllowlistPattern(allowHints.specific, allowedPatterns) &&
        !(allowHints.broad && hasAllowlistPattern(allowHints.broad, allowedPatterns));

    const allowBroadLabel =
        allowHints.broad === 'git *'
            ? 'Always allow git commands'
            : allowHints.broad === 'gh *'
              ? 'Always allow gh commands'
              : allowHints.broad
                ? `Always allow \`${allowHints.broad}\``
                : null;
    const allowSpecificLabel = allowHints.specific ? `Always allow \`${allowHints.specific}\`` : null;

    return (
        <div className="code-approval" role="group" aria-label="Command approval">
            <div className="code-approval-head">
                <TerminalIcon />
                <span className="code-approval-title">Run command</span>
                {projectName && <span className="code-approval-cwd">in {projectName}</span>}
            </div>
            <div className="code-approval-cmd">
                <span className="code-approval-prompt" aria-hidden="true">
                    $
                </span>
                <code>{command}</code>
            </div>
            {risk && (
                // Auto mode auto-runs safe commands — when the card DOES appear
                // there, say what tripped the risk check so the pause reads as
                // deliberate, not flaky.
                <div className="code-approval-risk">Flagged as risky: {risk}</div>
            )}
            <div className="code-approval-actions">
                <button type="button" className="code-approval-btn run" onClick={() => onAnswer?.('Approve')}>
                    Run command
                </button>
                {showAllowBroad && allowHints.broad && allowBroadLabel && (
                    <button
                        type="button"
                        className="code-approval-btn allow"
                        onClick={() => onAnswer?.(allowlistAnswer(allowHints.broad!))}
                    >
                        {allowBroadLabel}
                    </button>
                )}
                {showAllowSpecific && allowHints.specific && allowSpecificLabel && (
                    <button
                        type="button"
                        className="code-approval-btn allow"
                        onClick={() => onAnswer?.(allowlistAnswer(allowHints.specific!))}
                    >
                        {allowSpecificLabel}
                    </button>
                )}
                <button
                    type="button"
                    className="code-approval-btn decline"
                    onClick={() => onAnswer?.('Deny')}
                >
                    Decline
                </button>
            </div>
        </div>
    );
};

// Read-only (Plan/Ask) mode — or PR Review, which never changes the project —
// tried to act: offer a one-click switch to Agent. The caller hides this when the
// message is also a Plan card: the card's own "Approve & build" switches to Agent,
// so showing both would duplicate the affordance.
export const ModeBlockNotice: React.FC<{
    mode: 'plan' | 'ask' | 'pr-review';
    /** Absent for a parallel PR Review lane: it can only be dismissed, never switched to editing. */
    onRetry?: (mode: 'auto' | 'agent') => void;
    onDismiss: () => void;
}> = ({ mode, onRetry, onDismiss }) => (
    <div className="code-modeblock" role="group" aria-label={mode === 'pr-review' ? 'PR Review mode' : 'Read-only mode'}>
        <button
            type="button"
            className="code-modeblock-dismiss"
            aria-label="Dismiss — stay in this mode"
            title="Dismiss — stay in this mode"
            onClick={onDismiss}
        >
            ×
        </button>
        <div className="code-modeblock-text">
            <strong>{mode === 'pr-review' ? 'PR Review mode never changes your project.' : `${mode === 'plan' ? 'Plan' : 'Ask'} mode is read-only.`}</strong>{' '}
            {onRetry
                ? 'Switch to Agent mode to let me edit files, run commands, and change your Kanban boards.'
                : 'This reviewer reads the pull request and reports; it can’t edit files or run changes.'}
        </div>
        <div className="code-modeblock-actions">
            {onRetry && (
                <>
                    <button
                        type="button"
                        className="code-modeblock-btn primary"
                        onClick={() => onRetry('auto')}
                        title="Switch to Auto mode and run this request"
                    >
                        Run + Auto On
                    </button>
                    <button
                        type="button"
                        className="code-modeblock-btn"
                        onClick={() => onRetry('agent')}
                        title="Switch to Agent mode and run this request"
                    >
                        Run
                    </button>
                </>
            )}
            <button type="button" className="code-modeblock-btn ghost" onClick={onDismiss}>
                {onRetry ? 'Deny' : 'OK'}
            </button>
        </div>
    </div>
);
