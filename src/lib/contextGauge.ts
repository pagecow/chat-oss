// The token gauge's denominator, made stable against TRANSIENT nulls.
//
// 🔴 THE BUG THIS FIXES (2026-08): saving a Setting that does NOT change the
// model (e.g. toggling a flag in the Settings popup) calls handleSaveSettings →
// checkOllama → setOllamaStatus('checking'). For a LOCAL model, the
// activeContextLength resolve effect in each engine keys on ollamaState and
// resets activeContextLength to null while the daemon is mid-re-probe
// (`ollamaState !== 'online'`). For that one render frame the gauge's limit
// collapsed to contextWindow(null) = DEFAULT_CONTEXT (4096) — a DIFFERENT max
// number than the model's real window — and when `used` exceeded 4096 the
// percentage blew past 100% and the gauge flashed red. Then checkOllama
// settled back to 'online', the effect re-resolved, and the gauge returned to
// normal. Visible as a red flicker + a jumping max number on every Save.
//
// stableContextLimit rides out that transient: when activeContextLength is null
// but the MODEL hasn't changed, it reuses the last length we successfully
// resolved for that same model instead of collapsing to the default. A model
// change deliberately does NOT fall back (switching models SHOULD reset the
// gauge to the default until the new model's window resolves, not show the
// prior model's window), and logout / "no model" / "never resolved yet" all
// fall through to contextWindow(null) as before. The last-resolved pair is
// recorded by the engine's resolve effect at the moment a resolution succeeds,
// so it only ever holds a length that was actually resolved FOR the recorded
// model (never a stale length orphaned by a mid-flight model switch).

import { contextWindow } from './context';

/** The last (model, length) pair a resolve effect successfully resolved. */
export interface ResolvedContext {
    model: string | null;
    length: number | null;
}

/**
 * The gauge's context-window limit.
 *
 * - `activeContextLength` non-null → the freshly resolved window (unchanged
 *   behavior: `contextWindow(activeContextLength)`).
 * - `activeContextLength` null AND the model is unchanged from `last` AND `last`
 *   holds a resolved length → reuse that length (NO flicker on a settings save
 *   that didn't change the model).
 * - otherwise (model changed, no model, or no prior resolution) →
 *   `contextWindow(null)` = DEFAULT_CONTEXT, the existing fallback.
 */
export const stableContextLimit = (
    activeContextLength: number | null,
    activeModel: string | null,
    last: ResolvedContext,
): number => {
    if (activeContextLength != null) return contextWindow(activeContextLength);
    if (activeModel != null && last.model === activeModel && last.length != null) {
        return contextWindow(last.length);
    }
    return contextWindow(null);
};

/**
 * The gauge's usage percentage, CLAMPED to 100 (RC-9).
 *
 * The old inline computation (`Math.round((used / limit) * 100)`) could exceed
 * 100% whenever `used` outran `limit` — e.g. while a model's real window was
 * still resolving, or when a provider's enforced limit sits below the
 * advertised window. A gauge reading "120%" is a lie: the window is the
 * window. This clamps the display to 100 while the token counts (the REAL
 * window, via stableContextLimit) stay visible next to it.
 */
export const contextUsagePct = (used: number, limit: number): number => {
    if (limit <= 0) return 0;
    return Math.min(100, Math.round((used / limit) * 100));
};