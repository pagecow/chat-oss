// The ChatOSS App Store's publish wizard — extracted from StoreView so the
// SAME dialog serves two entry points:
//   • Apps → Store → "Publish your app" (the original home)
//   • Code → Create → "Publish to Store" (ship the app being built, right from
//     the page where it was made — no trip to the Apps app required)
//
// The flow is unchanged: a three-step wizard (form → AI review → done) with the
// DeepSeek V4.1 Flash review in the middle. The AI instantly approves, asks for
// changes, or rejects, and its verdict becomes the listing's review; review
// usage is charged to the signed-in ChatOSS account through the standard cloud
// path. On approval the listing is saved locally AND pushed to the shared cloud
// catalog (needs a signed-in session — see publishStoreApp).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    addStoreApp,
    buildStoreApp,
    checkGitHubRepo,
    DEFAULT_CATEGORY,
    DESCRIPTION_MAX,
    NAME_MAX,
    publishStoreApp,
    runStoreReview,
    STORE_CATEGORIES,
    STORE_REVIEW_MODEL_NAME,
    validatePublishInput,
    type PublishInput,
    type StoreApp,
} from './appStoreData';
import { StatusIcon } from './storeIcons';

type PublishStep = 'form' | 'review' | 'done';

const categoryOptions = [...STORE_CATEGORIES];

export interface StorePublishDialogProps {
    /** The loaded catalog, so the wizard can de-dup slugs / local rows. */
    existing: StoreApp[];
    onPublished: (apps: StoreApp[]) => void;
    onClose: () => void;
    /**
     * Prefill the form (the Code > Create surface seeds name + description from
     * the app folder's app.json). Only used for the FIRST render of the form —
     * the dialog is mounted fresh every time it opens.
     */
    initial?: Partial<PublishInput>;
    /**
     * Extra class on the backdrop. The Create surface passes one to lift the
     * dialog above its full-screen preview overlay (the store's default z
     * assumes the Apps section's stack).
     */
    className?: string;
}

const StorePublishDialog: React.FC<StorePublishDialogProps> = ({
    existing,
    onPublished,
    onClose,
    initial,
    className,
}) => {
    const [step, setStep] = useState<PublishStep>('form');
    const [name, setName] = useState(initial?.name ?? '');
    const [description, setDescription] = useState(initial?.description ?? '');
    const [category, setCategory] = useState<string>(initial?.category ?? DEFAULT_CATEGORY);
    const [repoUrl, setRepoUrl] = useState(initial?.repoUrl ?? '');
    const [error, setError] = useState<string | null>(null);
    // 🔴 The open-source agreement. ChatOSS requires every published app to be
    // open source under the MIT license (users must be free to read, remix,
    // update, and reuse the code — that is what makes the remix pipeline legal
    // to build). The box starts UNCHECKED on every open and submit refuses
    // without it, so the disclosure is always actually shown.
    const [licenseAgreed, setLicenseAgreed] = useState(false);

    // Review transcript state — the live DeepSeek output streams in here.
    const [reviewText, setReviewText] = useState('');
    const [reviewState, setReviewState] = useState<'idle' | 'running' | 'done' | 'failed'>('idle');
    const [reviewDecision, setReviewDecision] = useState<'approved' | 'changes_needed' | 'rejected'>('approved');
    const [reviewNotes, setReviewNotes] = useState<string[]>([]);
    const [reviewVerdict, setReviewVerdict] = useState('');
    const [reviewError, setReviewError] = useState<string | null>(null);
    // Cloud-publish status for an approved app. null until the publish attempt;
    // 'publishing' while in flight; 'published' on success; 'signed-out' when
    // there is no session (the listing saved locally only); 'failed' on a
    // network/RLS error. Surfaced under the verdict so the author knows whether
    // other users will see their app.
    const [publishStatus, setPublishStatus] = useState<
        null | 'publishing' | 'published' | 'signed-out' | 'failed'
    >(null);
    const reviewScroller = useRef<HTMLDivElement>(null);
    const abortRef = useRef<AbortController | null>(null);

    // Reset on open (remount is enough — the wizard is conditionally rendered,
    // but React keeps state per key; the parent renders a fresh key on open).
    useEffect(
        () => () => {
            abortRef.current?.abort();
        },
        [],
    );

    useEffect(() => {
        reviewScroller.current?.scrollTo({ top: reviewScroller.current.scrollHeight });
    }, [reviewText, reviewState]);

    const input: PublishInput = { name, description, category, repoUrl };

    const runReview = useCallback(async () => {
        setReviewState('running');
        setReviewText('');
        setReviewError(null);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
            const repo = await checkGitHubRepo(repoUrl.trim());
            if (!repo.ok) {
                setReviewState('failed');
                setReviewError(repo.reason);
                return;
            }
            setReviewText(`**${STORE_REVIEW_MODEL_NAME} is reviewing…**\n\n`);
            const result = await runStoreReview(input, repo, (text) => setReviewText(text));
            setReviewDecision(result.decision);
            setReviewVerdict(result.verdict);
            setReviewNotes(result.notes);
            setReviewState('done');
            if (result.decision === 'approved') {
                const app = buildStoreApp(input, result);
                const next = await addStoreApp(app, existing);
                onPublished(next);
                // Push the approved app to the SHARED catalog so every ChatOSS
                // user sees it, not just this machine. Requires a signed-in
                // session (RLS: authenticated insert of approved rows).
                setPublishStatus('publishing');
                const cloud = await publishStoreApp(app);
                setPublishStatus(cloud.ok ? 'published' : cloud.error === 'signed-out' ? 'signed-out' : 'failed');
            }
        } catch (err) {
            if ((err as Error).name === 'AbortError') return;
            setReviewState('failed');
            setReviewError((err as Error).message || 'The review could not be completed.');
        }
    }, [input, existing, onPublished, repoUrl]);

    const submit = () => {
        const problem = validatePublishInput(input);
        if (problem) {
            setError(problem);
            return;
        }
        if (!licenseAgreed) {
            setError('Please accept the open-source (MIT) terms before publishing.');
            return;
        }
        setError(null);
        setStep('review');
        void runReview();
    };

    const body = (() => {
        if (step === 'form') {
            return (
                <>
                    <label className="store-field">
                        <span>App name</span>
                        <input
                            type="text"
                            value={name}
                            maxLength={NAME_MAX}
                            placeholder="e.g. Focus Timer"
                            onChange={(event) => setName(event.target.value)}
                        />
                    </label>
                    <label className="store-field">
                        <span>Description — what it does and who it is for</span>
                        <textarea
                            value={description}
                            maxLength={DESCRIPTION_MAX}
                            rows={4}
                            placeholder="e.g. A simple pomodoro timer that keeps you focused at work."
                            onChange={(event) => setDescription(event.target.value)}
                        />
                    </label>
                    <label className="store-field">
                        <span>Category</span>
                        <select value={category} onChange={(event) => setCategory(event.target.value)}>
                            {categoryOptions.map((option) => (
                                <option key={option} value={option}>
                                    {option}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="store-field">
                        <span>GitHub repository link — where users download the .aip</span>
                        <input
                            type="text"
                            value={repoUrl}
                            placeholder="https://github.com/you/your-app"
                            onChange={(event) => setRepoUrl(event.target.value)}
                        />
                        <em className="store-field-hint">
                            Only GitHub.com links are allowed. We verify the repo exists and is public before
                            approval. Host the <code>.aip</code> on a public GitHub release — the store never
                            hosts files.
                        </em>
                    </label>
                    {/* 🔴 The open-source requirement — a hard term of publishing,
                        stated plainly before the review runs. */}
                    <div className="store-license-box">
                        <strong>All ChatOSS apps are open source (MIT license)</strong>
                        <p>
                            Every app published in ChatOSS is considered open source under the MIT license.
                            By publishing you agree that anyone may read your app&apos;s code, remix it, update
                            it, and redistribute it — including sending changes back as a pull request. You
                            keep the copyright; the MIT license grants everyone the right to reuse the code.
                        </p>
                        <label className="store-license-agree">
                            <input
                                type="checkbox"
                                checked={licenseAgreed}
                                onChange={(event) => setLicenseAgreed(event.target.checked)}
                            />
                            <span>
                                I agree — this app is published as open source under the MIT license.
                            </span>
                        </label>
                    </div>
                    {error && <p className="store-form-error">{error}</p>}
                    <div className="store-publish-foot">
                        <button type="button" className="store-btn ghost" onClick={onClose}>
                            Cancel
                        </button>
                        <button type="button" className="store-btn primary" onClick={submit}>
                            Review &amp; publish
                        </button>
                    </div>
                </>
            );
        }
        if (step === 'review') {
            const decisionBadge =
                reviewState === 'done' ? (
                    <span className="store-review-badge-inner">
                        <StatusIcon decision={reviewDecision} />
                        {reviewDecision === 'approved'
                            ? 'Approved'
                            : reviewDecision === 'rejected'
                              ? 'Rejected'
                              : 'Changes needed'}
                    </span>
                ) : null;
            return (
                <>
                    <div className="store-review-live">
                        <div className="store-review-live-head">
                            <span className="store-review-badge">
                                {reviewState === 'running'
                                    ? `${STORE_REVIEW_MODEL_NAME} is reviewing…`
                                    : reviewState === 'done'
                                      ? decisionBadge
                                      : reviewState === 'failed'
                                        ? 'Review failed'
                                        : ''}
                            </span>
                        </div>
                        <div className="store-review-output" ref={reviewScroller}>
                            {reviewState === 'running' && (
                                <pre className="store-review-text">{reviewText}</pre>
                            )}
                            {reviewState === 'done' && (
                                <div className="store-review-done">
                                    <p className="store-review-verdict">{reviewVerdict}</p>
                                    {reviewNotes.length > 0 && (
                                        <ul className="store-review-notes">
                                            {reviewNotes.map((note, i) => (
                                                <li key={i}>{note}</li>
                                            ))}
                                        </ul>
                                    )}
                                    {reviewDecision === 'approved' && (
                                        <p className="store-review-approved-note">
                                            {publishStatus === 'published'
                                                ? 'Approved — your app is now live in the Store for every ChatOSS user.'
                                                : publishStatus === 'publishing'
                                                  ? 'Approved — publishing to the shared Store…'
                                                  : publishStatus === 'signed-out'
                                                    ? 'Approved and saved on this device. Sign in to ChatOSS to share it with every user in the Store.'
                                                    : publishStatus === 'failed'
                                                      ? 'Approved and saved on this device, but the shared Store is unreachable right now — other users will see it once you reconnect and re-publish.'
                                                      : 'Nothing needed saving before approval — your app is live in the store now.'}
                                        </p>
                                    )}
                                </div>
                            )}
                            {reviewState === 'failed' && <p className="store-form-error">{reviewError}</p>}
                        </div>
                    </div>
                    {reviewState === 'done' && reviewDecision === 'approved' ? (
                        <div className="store-publish-foot">
                            <button type="button" className="store-btn primary" onClick={onClose}>
                                Done
                            </button>
                        </div>
                    ) : (
                        <div className="store-publish-foot">
                            <button type="button" className="store-btn ghost" onClick={onClose}>
                                Cancel
                            </button>
                            {(reviewState === 'failed' || reviewState === 'done') && (
                                <button
                                    type="button"
                                    className="store-btn primary"
                                    onClick={() => {
                                        setStep('form');
                                        setReviewState('idle');
                                    }}
                                >
                                    Edit and retry
                                </button>
                            )}
                        </div>
                    )}
                </>
            );
        }
        return null;
    })();

    return (
        <div
            className={`store-modal-backdrop${className ? ` ${className}` : ''}`}
            onClick={(event) => {
                if (event.currentTarget === event.target && step !== 'review') onClose();
            }}
            aria-hidden="true"
        >
            <div className="store-modal" role="dialog" aria-modal="true" aria-label="Publish an app">
                <div className="store-modal-head">
                    <h2>{step === 'form' ? 'Publish an app' : step === 'review' ? 'Store review' : 'Published'}</h2>
                    <p>
                        {step === 'form'
                            ? 'Name, description, category, and a GitHub link. That is all v1 needs — the store hosts no files.'
                            : `${STORE_REVIEW_MODEL_NAME} checks your submission instantly against the store rules. Usage is charged to your ChatOSS account.`}
                    </p>
                </div>
                <div className="store-modal-body">{body}</div>
            </div>
        </div>
    );
};

export default StorePublishDialog;
