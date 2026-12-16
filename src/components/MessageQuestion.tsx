import React, { useState } from 'react';

// The "Needs your input" card shown when the agent calls ask_question with
// optional one-tap options. Shared by the Code, Kanban, and Chat panes so the
// behavior is identical everywhere.
//
// The user can answer in three ways:
//   1. tap an option row → onAnswer(option)
//   2. type in the "Other" text field and tap Submit → onAnswer(typed text)
//   3. type in the pane's own composer below and send normally
//
// Options are stacked vertically as full-width rectangular rows. An option may
// contain a title and description separated by " - " or a newline; otherwise
// the whole string is treated as the title.
interface MessageQuestionProps {
    pendingQuestion: string;
    questionOptions?: string[];
    onAnswer?: (answer: string) => void;
    // Stable id of the message holding this pending question. Used to key the
    // "Other" draft cache below so the typed text survives component unmount/
    // remount (e.g. switching conversations and coming back). Optional for
    // backwards compatibility — when absent the draft is still cached per-mount
    // but won't persist across remounts.
    messageId?: string;
}

// Per-message draft cache — survives component unmount/remount so the user can
// switch conversations and come back without losing what they typed in "Other".
// It's purely in-memory (per window) and never persisted to SQLite, since it's
// just a convenience for the current session. Keyed by messageId when available.
const questionDrafts = new Map<string, string>();

type ParsedOption = {
    title: string;
    description?: string;
};

function parseOption(option: string): ParsedOption {
    const newlineIndex = option.indexOf('\n');
    if (newlineIndex > 0) {
        return {
            title: option.slice(0, newlineIndex).trim(),
            description: option.slice(newlineIndex + 1).trim(),
        };
    }
    const dashIndex = option.indexOf(' - ');
    if (dashIndex > 0) {
        return {
            title: option.slice(0, dashIndex).trim(),
            description: option.slice(dashIndex + 3).trim(),
        };
    }
    return { title: option };
}

const MessageQuestion: React.FC<MessageQuestionProps> = ({ pendingQuestion, questionOptions, onAnswer, messageId }) => {
    // Initialize the "Other" draft from the per-message cache so text typed in a
    // previous mount (before a conversation switch) is restored. When no
    // messageId is provided, fall back to an empty string (no cross-mount
    // persistence) — behavior matches the old code in that case.
    const [otherText, setOtherText] = useState(() => (messageId ? questionDrafts.get(messageId) ?? '' : ''));

    const hasOtherText = otherText.trim().length > 0;

    // Keep the cache in sync with the local state so a remount restores the
    // latest typed text. Skips the no-op write when otherText is empty AND the
    // cache has no entry, to avoid accumulating empty keys.
    const syncDraft = (value: string) => {
        if (!messageId) return;
        if (value === '' && !questionDrafts.has(messageId)) return;
        questionDrafts.set(messageId, value);
    };

    const submitOther = () => {
        const trimmed = otherText.trim();
        if (!trimmed) return;
        onAnswer?.(trimmed);
        setOtherText('');
        if (messageId) questionDrafts.delete(messageId);
    };

    const submitOtherEvent = (event: React.FormEvent) => {
        event.preventDefault();
        submitOther();
    };

    return (
        <div className="msg-question">
            <div className="msg-question-head">
                <span className="msg-question-dot" aria-hidden="true" />
                Needs your input
            </div>
            <div className="msg-question-text">{pendingQuestion}</div>
            {questionOptions && questionOptions.length > 0 && (
                <div className="msg-question-options">
                    {questionOptions.map((option, index) => {
                        const { title, description } = parseOption(option);
                        const number = index + 1;
                        return (
                            <button
                                key={index}
                                type="button"
                                className="msg-question-option"
                                onClick={() => {
                                    if (messageId) questionDrafts.delete(messageId);
                                    onAnswer?.(option);
                                }}
                            >
                                <span className="msg-question-option-number" aria-hidden="true">
                                    {number}
                                </span>
                                <span className="msg-question-option-body">
                                    <span className="msg-question-option-title">{title}</span>
                                    {description && (
                                        <span className="msg-question-option-description">{description}</span>
                                    )}
                                </span>
                            </button>
                        );
                    })}
                    <div className="msg-question-option msg-question-other">
                        <span className="msg-question-option-number" aria-hidden="true">
                            {questionOptions.length + 1}
                        </span>
                        <span className="msg-question-option-body">
                            <span className="msg-question-option-title">Other</span>
                            <form className="msg-question-other-form" onSubmit={submitOtherEvent}>
                                <input
                                    type="text"
                                    className="msg-question-other-input"
                                    autoFocus={false}
                                    placeholder="Type your own answer here"
                                    value={otherText}
                                    onChange={(event) => {
                                        setOtherText(event.target.value);
                                        syncDraft(event.target.value);
                                    }}
                                />
                                <div className="msg-question-other-actions">
                                    <button
                                        type="button"
                                        className="msg-question-other-skip"
                                        onClick={() => {
                                            setOtherText('');
                                            if (messageId) questionDrafts.delete(messageId);
                                            onAnswer?.('');
                                        }}
                                    >
                                        Skip
                                    </button>
                                    <button
                                        type="submit"
                                        className="msg-question-other-submit"
                                        disabled={!hasOtherText}
                                    >
                                        Submit
                                    </button>
                                </div>
                            </form>
                        </span>
                    </div>
                </div>
            )}
            <div className="msg-question-hint">Reply below to continue.</div>
        </div>
    );
};

export default MessageQuestion;