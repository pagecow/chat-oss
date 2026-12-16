import React, { useState } from 'react';
import type { ThinkLevel } from '../lib/ollama';
import {
    MAX_PR_REVIEW_MODELS,
    normalizePrReviewSynthesisDefaults,
    readLastPrReviewLineup,
    readLastPrReviewUnifiedEffort,
    readLastPrReviewUnifiedModel,
    type PrReviewDefaultReviewer,
    type PrReviewSynthesisDefaults,
} from '../code/prReviewBatch';

// Settings → PR Review → the reviewers a new parallel review starts with: how many (1–3)
// and each one's model and reasoning effort — plus the FINAL reviewer's default model and
// effort (the automatic final review after every parallel reviewer finishes). The setup in
// the chat still lets the user change any of them before starting; these only decide what
// it opens with.
//
// `value === null` means NOT SET: a new review then offers the last lineup that ran. The
// tab shows exactly that lineup (so what you see is what a new review starts with), and
// the first change makes it an explicit default. "Clear defaults" goes back to null.
// `synthesis` follows the same rule for the final reviewer's model + effort.

const EFFORTS: { value: ThinkLevel; label: string }[] = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'max', label: 'Max' },
];

const BLANK: PrReviewDefaultReviewer = { model: '', thinkLevel: null };

/** What a new review starts with while nothing is set: the last lineup that ran. */
const lastLineupSlots = (): PrReviewDefaultReviewer[] => {
    const last = readLastPrReviewLineup();
    return last.length > 0 ? last.map((reviewer) => ({ model: reviewer.model, thinkLevel: reviewer.thinkLevel ?? null })) : [BLANK];
};

/** What a new review starts its final review with while nothing is set: the last
 *  final-review choice the setup ran (its model and any effort the user chose). */
const lastSynthesisChoice = (): PrReviewSynthesisDefaults => ({
    model: readLastPrReviewUnifiedModel(),
    thinkLevel: readLastPrReviewUnifiedEffort() ?? null,
});

interface Props {
    value: readonly PrReviewDefaultReviewer[] | null;
    /** The final reviewer's default (model + effort). null = not set. */
    synthesis: PrReviewSynthesisDefaults | null;
    /** Local + saved cloud models, as Settings' other model dropdowns list them. */
    models: readonly { id: string; label: string }[];
    onChange: (next: PrReviewDefaultReviewer[] | null) => void;
    onSynthesisChange: (next: PrReviewSynthesisDefaults | null) => void;
}

const PrReviewDefaultsField: React.FC<Props> = ({ value, synthesis, models, onChange, onSynthesisChange }) => {
    // Read once per open: the remembered lineup only changes when a review starts.
    const [fallback] = useState(lastLineupSlots);
    const [synthesisFallback] = useState(lastSynthesisChoice);
    const slots: readonly PrReviewDefaultReviewer[] = value && value.length > 0 ? value : fallback;
    const finalChoice: PrReviewSynthesisDefaults = synthesis ?? synthesisFallback;
    const setCount = (count: number) =>
        onChange(Array.from({ length: count }, (_, at) => slots[at] ?? BLANK));
    const setSlot = (index: number, patch: Partial<PrReviewDefaultReviewer>) =>
        onChange(slots.map((slot, at) => (at === index ? { ...slot, ...patch } : slot)));
    // An all-blank final choice (chat's model, default effort) IS "not set" — the setup
    // keeps following the last choice, and the tab shows it again.
    const setFinal = (patch: Partial<PrReviewSynthesisDefaults>) =>
        onSynthesisChange(normalizePrReviewSynthesisDefaults({ ...finalChoice, ...patch }));
    const finalListed = !finalChoice.model || models.some((model) => model.id === finalChoice.model);
    return (
        <>
            <div className="field">
                <span className="field-label">Reviewers</span>
                <span className="field-hint">
                    How many models a new review starts with. You can still add or remove reviewers before you start.
                </span>
                <div className="segmented" role="radiogroup" aria-label="Number of reviewers">
                    {Array.from({ length: MAX_PR_REVIEW_MODELS }, (_, at) => at + 1).map((count) => (
                        <button
                            key={count}
                            type="button"
                            role="radio"
                            aria-checked={slots.length === count}
                            className={`seg ${slots.length === count ? 'active' : ''}`}
                            onClick={() => setCount(count)}
                        >
                            {count === 1 ? '1 reviewer' : `${count} reviewers`}
                        </button>
                    ))}
                </div>
            </div>

            <div className="field">
                <span className="field-label">Default models and effort</span>
                <span className="field-hint">
                    {value === null
                        ? 'Not set: shown is what a new review starts with now, the reviewers you ran last. Change anything here to make it your default.'
                        : 'A new review starts with these. A blank model: Reviewer 1 uses the chat’s model, the others start empty for you to pick. A blank effort: the default effort level (Agents tab), then the model’s own.'}
                </span>
                <div className={`settings-prreview-cards count-${slots.length}`}>
                    {slots.map((slot, index) => {
                        const firstUse = slot.model ? slots.findIndex((entry) => entry.model === slot.model) : -1;
                        const duplicateOf = firstUse >= 0 && firstUse < index ? firstUse : -1;
                        // A saved model that is not in the lists any more (deleted, or a cloud model
                        // no longer saved) stays visible rather than silently showing another one.
                        const listed = !slot.model || models.some((model) => model.id === slot.model);
                        return (
                            <div
                                className={`settings-prreview-card${duplicateOf >= 0 ? ' is-duplicate' : ''}`}
                                key={index}
                                role="group"
                                aria-label={`Reviewer ${index + 1} defaults`}
                            >
                                <span className="settings-prreview-card-title">Reviewer {index + 1}</span>
                                <label className="settings-prreview-card-field">
                                    <span>Model</span>
                                    <select
                                        className="field-input"
                                        value={slot.model}
                                        aria-label={`Reviewer ${index + 1} model`}
                                        onChange={(event) => setSlot(index, { model: event.target.value })}
                                    >
                                        <option value="">{index === 0 ? '(the chat’s model)' : '(pick in the setup)'}</option>
                                        {!listed && <option value={slot.model}>{slot.model} (not available)</option>}
                                        {models.map((model) => (
                                            <option key={model.id} value={model.id}>
                                                {model.label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="settings-prreview-card-field">
                                    <span>Effort</span>
                                    <select
                                        className="field-input"
                                        value={slot.thinkLevel ?? ''}
                                        aria-label={`Reviewer ${index + 1} effort`}
                                        onChange={(event) =>
                                            setSlot(index, { thinkLevel: (event.target.value || null) as ThinkLevel | null })
                                        }
                                    >
                                        <option value="">(default)</option>
                                        {EFFORTS.map((effort) => (
                                            <option key={effort.value} value={effort.value}>
                                                {effort.label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                {duplicateOf >= 0 && (
                                    <span className="settings-prreview-dup">Same model as Reviewer {duplicateOf + 1}</span>
                                )}
                            </div>
                        );
                    })}
                </div>
                {value !== null && (
                    <button type="button" className="mode-check-reset" onClick={() => onChange(null)}>
                        Clear defaults (start from the last lineup you ran)
                    </button>
                )}
            </div>

            <div className="field">
                <span className="field-label">Final review</span>
                <span className="field-hint">
                    {synthesis === null
                        ? 'Not set: shown is what a new review’s final review starts with now — the last final-review choice you ran. Change anything here to make it your default.'
                        : 'A new review’s final review starts on this model and effort, after every parallel reviewer finishes. A blank model: the chat’s model. A blank effort: the default effort level (Agents tab), then the model’s own.'}
                </span>
                <div className="settings-prreview-final">
                    <label className="settings-prreview-card-field">
                        <span>Model</span>
                        <select
                            className="field-input"
                            value={finalChoice.model}
                            aria-label="Final review model"
                            onChange={(event) => setFinal({ model: event.target.value })}
                        >
                            <option value="">(the chat’s model)</option>
                            {!finalListed && <option value={finalChoice.model}>{finalChoice.model} (not available)</option>}
                            {models.map((model) => (
                                <option key={model.id} value={model.id}>
                                    {model.label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="settings-prreview-card-field">
                        <span>Effort</span>
                        <select
                            className="field-input"
                            value={finalChoice.thinkLevel ?? ''}
                            aria-label="Final review effort"
                            onChange={(event) =>
                                setFinal({ thinkLevel: (event.target.value || null) as ThinkLevel | null })
                            }
                        >
                            <option value="">(default)</option>
                            {EFFORTS.map((effort) => (
                                <option key={effort.value} value={effort.value}>
                                    {effort.label}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
                {synthesis !== null && (
                    <button type="button" className="mode-check-reset" onClick={() => onSynthesisChange(null)}>
                        Clear final review defaults
                    </button>
                )}
            </div>
        </>
    );
};

export default PrReviewDefaultsField;
