// The local model ChatOSS recommends to a new user whose Ollama has no models
// yet. It's offered with a one-click download on the Chat + Code "Download a
// model to get started" screens (components/RecommendedModelDownload.tsx), and
// it's the app-wide default model on a fresh install (App.tsx DEFAULT_MODEL), so
// the welcome screen and the picker's "Default model · not installed · Pull"
// row always suggest the same model.
//
// ornith-1.5:9b — Ollama library, qwen35 family, 9B at Q4_K_M. Ollama 0.34
// reports `tools` + `thinking` + `vision` and a 256K context for it
// (/api/show, verified 2026-09-24), so every ChatOSS agent can drive it. The
// download is ~6.6 GB (5.6 GB of weights + a 0.9 GB vision projector).
//
// Dependency-free (no Vite/Tauri imports) so it's unit-testable with plain
// node:assert — see recommendedModel.test.ts.

export const RECOMMENDED_LOCAL_MODEL = 'ornith-1.5:9b';

// Total download in bytes, from the registry manifest (2026-09-24): the
// 5,629,109,056-byte weights blob + the 921,704,448-byte vision projector.
// Only used to turn per-layer pull progress into one overall figure, which is
// clamped below 100% until Ollama reports success — so a registry update that
// changes the size a little can't show a wrong "done".
export const RECOMMENDED_LOCAL_MODEL_BYTES = 6_550_813_504;

/** The download size shown next to the Download button (decimal GB, as ollama.com and `ollama list` show it). */
export const RECOMMENDED_LOCAL_MODEL_SIZE = '6.6 GB';

/** Decimal gigabytes with one decimal ("2.8") — Ollama's own size convention. */
export const formatDecimalGb = (bytes: number): string => (Math.max(0, bytes) / 1e9).toFixed(1);

// Ollama streams /api/pull progress PER LAYER: completed/total restart at 0 for
// each blob (the weights, then the vision projector), so a raw percent runs
// 0→100 twice. PullProgress folds those events into one monotonic overall
// figure: when `total` changes, a new layer began, so the previous layer is
// banked as fully downloaded. Feeding the same event twice is a no-op (safe to
// call during render). Events without byte counts ("pulling manifest",
// "verifying…") leave it unchanged.
export interface PullProgress {
    doneBytes: number;
    layerTotal: number;
    layerCompleted: number;
}

export const EMPTY_PULL_PROGRESS: PullProgress = { doneBytes: 0, layerTotal: 0, layerCompleted: 0 };

export const accumulatePullProgress = (
    acc: PullProgress,
    completed: number | undefined,
    total: number | undefined,
): PullProgress => {
    if (!total || completed === undefined) return acc;
    if (total !== acc.layerTotal) {
        return { doneBytes: acc.doneBytes + acc.layerTotal, layerTotal: total, layerCompleted: completed };
    }
    if (completed === acc.layerCompleted) return acc;
    return { ...acc, layerCompleted: completed };
};

/** Bytes downloaded so far across all layers. */
export const pulledBytes = (acc: PullProgress): number => acc.doneBytes + acc.layerCompleted;

/** Overall percent against the model's full size — never 100 until Ollama says success. */
export const overallPullPercent = (acc: PullProgress, totalBytes: number): number =>
    totalBytes > 0 ? Math.min(99, Math.floor((pulledBytes(acc) / totalBytes) * 100)) : 0;

/** Where "browse other models" points — Ollama's model search. */
export const OLLAMA_MODEL_SEARCH_URL = 'https://ollama.com/search';

// Map one line of Ollama's /api/pull progress to a label a first-time user can
// read. The raw statuses are "pulling manifest", "pulling <12-char digest>"
// (one per layer, each with its own completed/total), "verifying sha256
// digest", "writing manifest" and "success"; App.tsx seeds a pull with
// "starting". Anything unrecognised (a new Ollama status) passes through as-is.
export const friendlyPullStatus = (status: string): string => {
    const s = (status || '').trim().toLowerCase();
    if (!s || s === 'starting' || s === 'pulling manifest') return 'Starting download…';
    if (s.startsWith('pulling ') || s.startsWith('downloading')) return 'Downloading…';
    if (s.startsWith('verifying')) return 'Verifying…';
    if (s.startsWith('writing') || s.startsWith('removing')) return 'Finishing up…';
    if (s === 'success') return 'Done';
    return status;
};
