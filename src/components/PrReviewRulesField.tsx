import React from 'react';
import {
    EXTRA_RULES_MAX_CHARS,
    EXTRA_RULES_MAX_LINES,
    PR_REVIEW_CONSTITUTION,
    PR_REVIEW_CONSTITUTION_TITLE,
    countExtraRuleLines,
    enforcementOf,
    type RuleEnforcement,
} from '../lib/prReviewConstitution';

// Settings → Agents → "PR Review rules": the constitution the PR Review agent is held to, readable in
// full, plus a box for the user's OWN rules. The built-in list renders from the SAME data the prompt
// and the lint tests use (lib/prReviewConstitution.ts), so what the user reads here is what the model
// is told — there is no second copy to drift. The user's rules are appended to it and cannot loosen it.
//
// 🔴 The badges must not promise more than the app does. "Enforced" on a rule the app can only FLAG (a
// warning on the approval card) would tell the user a comment is safe to post unread when nothing
// stopped it — so every badge comes from enforcementOf(), derived from the lint, never written per rule.

const BADGES: Record<RuleEnforcement, { label: string; hint: string; className: string }> = {
    blocks: { label: 'refused by the app', hint: 'The app turns down a comment that breaks this.', className: 'rules-badge enforced' },
    partial: { label: 'partly checked by the app', hint: 'The app turns down the clear breaches and only flags the rest.', className: 'rules-badge partial' },
    flags: { label: 'flagged by the app', hint: 'The app adds a warning to the approval card but still lets the comment through.', className: 'rules-badge partial' },
    model: { label: 'held by the model', hint: 'No code checks this one.', className: 'rules-badge' },
};

export const PrReviewRulesField: React.FC<{
    extraRules: string;
    onChange: (text: string) => void;
}> = ({ extraRules, onChange }) => {
    // The box is capped when the prompt is built (the first EXTRA_RULES_MAX_LINES lines are used), so say so
    // while the user types instead of silently dropping the rest.
    const lines = countExtraRuleLines(extraRules);
    const overLines = lines > EXTRA_RULES_MAX_LINES;
    return (
        <div className="field">
            <span className="field-label">PR Review rules &mdash; {PR_REVIEW_CONSTITUTION_TITLE}</span>
            <span className="field-hint">
                Everything PR Review posts goes out under your name, so these rules are built in and cannot be turned off.
                The app turns down what it can check for certain, flags what it can only suspect, and the model holds the rest.
            </span>
            <details className="rules-details">
                <summary>Read the {PR_REVIEW_CONSTITUTION.length} rules</summary>
                <ol className="rules-list">
                    {PR_REVIEW_CONSTITUTION.map((rule) => {
                        const badge = BADGES[enforcementOf(rule)];
                        return (
                            <li key={rule.id}>
                                <strong>{rule.rule}</strong> <span>{rule.detail}</span>{' '}
                                <span className={badge.className} title={badge.hint}>
                                    {badge.label}
                                </span>
                            </li>
                        );
                    })}
                </ol>
            </details>
            <label className="field rules-own">
                <span className="field-label">Your own rules</span>
                <span className="field-hint">
                    One per line. They are added to the rules above and can never loosen them &mdash; for example
                    &ldquo;Never mention ticket numbers&rdquo; or &ldquo;Keep every comment under 40 words&rdquo;.
                </span>
                <textarea
                    className="field-textarea"
                    rows={4}
                    maxLength={EXTRA_RULES_MAX_CHARS}
                    value={extraRules}
                    placeholder={'Never mention ticket numbers.\nKeep every comment under 40 words.'}
                    onChange={(event) => onChange(event.target.value)}
                />
                <span className={`rules-count${overLines ? ' over' : ''}`}>
                    {lines} / {EXTRA_RULES_MAX_LINES} rules &middot; {extraRules.length} / {EXTRA_RULES_MAX_CHARS} characters
                </span>
                {overLines && (
                    <span className="field-hint rules-over">
                        Only the first {EXTRA_RULES_MAX_LINES} rules are used. Merge or delete the rest.
                    </span>
                )}
            </label>
        </div>
    );
};

export default PrReviewRulesField;
