import React, { useRef } from 'react';
import type { PullState } from '../lib/ollama';
import { openExternal } from '../lib/desktop';
import {
    EMPTY_PULL_PROGRESS,
    OLLAMA_MODEL_SEARCH_URL,
    RECOMMENDED_LOCAL_MODEL,
    RECOMMENDED_LOCAL_MODEL_BYTES,
    RECOMMENDED_LOCAL_MODEL_SIZE,
    accumulatePullProgress,
    formatDecimalGb,
    friendlyPullStatus,
    overallPullPercent,
    pulledBytes,
    type PullProgress,
} from '../lib/recommendedModel';

interface RecommendedModelDownloadProps {
    // The live pull of RECOMMENDED_LOCAL_MODEL (App.tsx `pulls[name]`), if any.
    // Shared with the model picker's "Pull" row, so a download started in either
    // place shows here too.
    pull?: PullState;
    // Pull RECOMMENDED_LOCAL_MODEL (App.tsx handlePullModel). On success it
    // refreshes the model list and makes it the default model, which clears the
    // no-models screen on its own.
    onDownload: () => void;
    // Cancel a running pull, or dismiss a failed one (App.tsx handleCancelPull).
    onCancel: () => void;
    onRecheck: () => void;
    rechecking: boolean;
}

// The one-click "download your first model" action on the Chat + Code
// no-models screens (Ollama is running but has nothing installed). Downloads
// the recommended model in-app with live progress — no trip to the Ollama
// website or a terminal. Browsing Ollama for something else stays available as
// a secondary link. Shared by ChatPanel and CodeChatPane, like OllamaSetup.
const RecommendedModelDownload: React.FC<RecommendedModelDownloadProps> = ({
    pull,
    onDownload,
    onCancel,
    onRecheck,
    rechecking,
}) => {
    const downloading = !!pull && !pull.error;
    // Ollama reports progress per layer (weights, then the vision projector), so
    // fold it into one monotonic overall figure (accumulatePullProgress — a pure,
    // idempotent step, so updating the ref during render is safe). Reset whenever
    // there's no live pull, so a retry starts from zero.
    const progressRef = useRef<PullProgress>(EMPTY_PULL_PROGRESS);
    progressRef.current =
        !downloading || pull.status === 'starting'
            ? EMPTY_PULL_PROGRESS
            : accumulatePullProgress(progressRef.current, pull.completed, pull.total);
    const done = pulledBytes(progressRef.current);
    const percent = done > 0 ? overallPullPercent(progressRef.current, RECOMMENDED_LOCAL_MODEL_BYTES) : null;
    const bytes = done > 0 ? `${formatDecimalGb(done)} of ${RECOMMENDED_LOCAL_MODEL_SIZE}` : null;

    return (
        <div className="dl-default">
            {downloading ? (
                <div className="dl-progress" role="status" aria-live="polite">
                    <div className="dl-progress-label">
                        <span>
                            {friendlyPullStatus(pull.status)}
                            {bytes ? ` ${bytes}` : ''}
                        </span>
                        {percent !== null && <span>{percent}%</span>}
                    </div>
                    <div className="pull-track" aria-hidden="true">
                        <div
                            className={`pull-fill ${percent === null ? 'indeterminate' : ''}`}
                            style={percent !== null ? { width: `${percent}%` } : undefined}
                        />
                    </div>
                    <button type="button" className="setup-recheck dl-cancel" onClick={onCancel}>
                        Cancel download
                    </button>
                </div>
            ) : (
                <>
                    <button type="button" className="setup-primary" onClick={onDownload}>
                        Download {RECOMMENDED_LOCAL_MODEL}
                    </button>
                    {pull?.error ? (
                        <p className="setup-hint dl-error">
                            Download failed: {pull.error}. Try again, or pick a different model.
                        </p>
                    ) : (
                        <p className="setup-hint">
                            {RECOMMENDED_LOCAL_MODEL_SIZE} download · runs on your computer, free and private
                        </p>
                    )}
                </>
            )}
            <p className="setup-hint">
                Want something else?{' '}
                <button
                    type="button"
                    className="setup-inline-link"
                    onClick={() => void openExternal(OLLAMA_MODEL_SEARCH_URL)}
                >
                    Browse models on Ollama
                </button>{' '}
                or pull any model from the selector below.
            </p>
            <button type="button" className="setup-recheck" onClick={onRecheck} disabled={rechecking}>
                {rechecking ? 'Checking…' : 'Recheck connection'}
            </button>
        </div>
    );
};

export default RecommendedModelDownload;
