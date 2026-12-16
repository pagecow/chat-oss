// Seed the model picker's cloud shortlist ONCE, right after a user upgrades.
//
// Why: a user who can't run cloud models sees them greyed out in the picker —
// curated flagships from the live catalog (lib/lockedCloudPreview.ts) — with a
// "Create account" / "Choose a plan" push. Once they pay, canRunCloud flips and
// that group disappears, and a paid picker lists ONLY saved cloud models
// ("saved is opt-in for cloud"). A new subscriber with nothing saved would see
// the models they just paid for vanish. So when an upgrade is OBSERVED LIVE in
// this session, the same curated set is saved to their shortlist.
//
// An owner-approved exception to "saved is opt-in" (2026-09-24), kept narrow:
//   • only an upgrade observed LIVE: a definitive not-paid state earlier in
//     this session (signed out, or signed in with gate 'none' — free or BYOK),
//     then paid — and never once the session has seen this user as paid, so a
//     user who was paid at launch (and maybe emptied their shortlist on
//     purpose) is never seeded, even across a sign-out/sign-in;
//   • only if the shortlist was EMPTY when the upgrade was observed;
//   • only models the new plan allows (the tier-gated /api/models catalog);
//   • once per install (SHORTLIST_SEED_FLAG_KEY).
// It never changes the active model (App.tsx's cloudDefaultModel still owns a
// cloud-only user's default).
//
// Pure (plus lockedCloudPreview) so it's unit-tested with plain node:assert —
// see cloudShortlistSeed.test.ts. App.tsx owns the effects + persistence.

import type { CloudModel } from './cloud';
import { lockedCloudPreview } from './lockedCloudPreview';

export const SHORTLIST_SEED_FLAG_KEY = 'chatoss.cloudShortlistSeeded.v1';

// A definitive observation of the user's cloud access. 'unpaid' = signed out,
// or signed in on a plan whose cloudModelGate is 'none' (free / BYOK).
export type PlanObservation = 'unpaid' | 'paid';

// What this session has seen so far. `last` is null until the first definitive
// observation (the status loads, or the boot session-restore finds no session).
export interface PlanHistory {
    last: PlanObservation | null;
    everPaid: boolean;
}

export const INITIAL_PLAN_HISTORY: PlanHistory = { last: null, everPaid: false };

// Fold one definitive observation into the history. `upgraded` is true exactly
// when a paid observation directly follows an unpaid one in a session that had
// never seen the user paid — i.e. the upgrade happened while the app was open.
// Re-observing the same state is a no-op (safe to call on every re-render).
export const observePlan = (
    prev: PlanHistory,
    next: PlanObservation,
): { history: PlanHistory; upgraded: boolean } => ({
    history: { last: next, everPaid: prev.everPaid || next === 'paid' },
    upgraded: next === 'paid' && prev.last === 'unpaid' && !prev.everPaid,
});

// The models to save after an observed upgrade: the curated flagships the user
// saw greyed out, limited to the upgraded plan's allowed catalog, minus anything
// already saved (e.g. the cloud default App.tsx auto-saves for a cloud-only
// user). [] until that catalog has loaded with the curated models — for a free
// user /api/models 401s and App.tsx holds the small fallback list, which
// carries none of them — so the caller simply retries when the catalog changes.
export const shortlistSeedModels = (allowedCatalog: CloudModel[], savedIds: ReadonlySet<string>): CloudModel[] =>
    lockedCloudPreview([], allowedCatalog).filter((model) => !savedIds.has(model.id));
