import React from 'react';
import {
    startCloudLogin,
    startCloudSignup,
    openCloudAccountPage,
    isCloudConfigured,
    type CloudAccountStatus,
} from '../lib/cloud';

interface CloudLoginSheetProps {
    open: boolean;
    loading: boolean;
    status: CloudAccountStatus | null;
    onClose: () => void;
    onSignOut: () => void;
    onOpenSettings: () => void;
}

// Cloud auth sheet. Auth is WEB-CENTRIC: signing in and choosing a paid plan
// both happen on chatoss.ai in the browser (there are no free cloud plans, so
// the whole point of signing in is to pick a plan). This sheet just launches
// that flow and renders the signed-in account view (email, plan, usage, sign
// out). The browser hands the session back via the chatoss://auth?code=… deep
// link — see App.tsx + lib/cloud.ts exchangeDesktopCode — so this window
// updates on its own once the user finishes in the browser.
const CloudLoginSheet: React.FC<CloudLoginSheetProps> = ({
    open,
    loading,
    status,
    onClose,
    onSignOut,
    onOpenSettings,
}) => {
    if (!open) return null;

    const configured = isCloudConfigured();
    const signedIn = !!status;
    // BYOK is a PAID plan whose cloud models are intentionally locked (the user
    // runs their own keys), so it must NOT get the free-tier "Pick a plan" CTA.
    const isByok = status?.tier.id === 'byok';
    const isFree = status?.tier.cloudModelGate === 'none' && !isByok;
    // Display-only: usage is shown as a percentage of the plan, never a dollar amount.
    const usageCap = status?.usageCapUsd ?? null;
    const usageSpend = status?.usageSpendUsd ?? 0;
    const usagePct = usageCap && usageCap > 0 ? Math.min(100, (usageSpend / usageCap) * 100) : 0;
    const usagePctLabel = usageSpend > 0 && usagePct < 1 ? '<1%' : `${Math.round(usagePct)}%`;
    // The usage reset / next-bill date (self-healed from Stripe on the web app).
    // Shown the same way as Settings → Usage ("Renews …" / "Plan ends …").
    const periodEnd = status?.currentPeriodEnd ?? null;
    const periodLabel = periodEnd
        ? new Date(periodEnd).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
        : null;
    const cancelAtPeriodEnd = status?.cancelAtPeriodEnd ?? false;
    // Tier-aware model-access label (no dollar amounts): describes which slice of
    // the cloud catalog the plan unlocks, in product vocabulary.
    const gate = status?.tier.cloudModelGate ?? 'none';
    const cloudModelsLabel =
        gate === 'none'
            ? isByok
                ? 'None (your own keys)'
                : 'None (local only)'
            : gate === 'low'
              ? 'Low-usage cloud models'
              : gate === 'mid'
                ? 'Standard cloud models (closed frontier excluded)'
                : 'All cloud models (closed frontier included)';

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal cloud-login-modal" onClick={(event) => event.stopPropagation()}>
                <div className="modal-header">
                    <h2>ChatOSS Cloud</h2>
                    <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
                        ✕
                    </button>
                </div>

                {!configured ? (
                    <div className="modal-body">
                        <p className="cloud-login-hint">
                            Add your Supabase URL and anon key in Settings, then sign in.
                        </p>
                        <div className="modal-footer-right">
                            <button type="button" className="modal-save" onClick={onOpenSettings}>
                                Open Settings
                            </button>
                        </div>
                    </div>
                ) : signedIn ? (
                    <div className="modal-body">
                        <div className="cloud-account-row">
                            <span className="cloud-account-label">Signed in as</span>
                            <span className="cloud-account-value">{status!.email ?? 'Unknown'}</span>
                        </div>
                        <div className="cloud-account-row">
                            <span className="cloud-account-label">Plan</span>
                            <span className="cloud-account-value">{status!.tier.name}</span>
                        </div>
                        {status!.usageCapUsd != null && (
                            <div className="cloud-account-row">
                                <span className="cloud-account-label">Usage this month</span>
                                <span className="cloud-account-value">{usagePctLabel} used</span>
                            </div>
                        )}
                        {periodLabel && (
                            <div className="cloud-account-row">
                                <span className="cloud-account-label">
                                    {cancelAtPeriodEnd ? 'Plan ends' : isByok ? 'Renews' : 'Usage resets'}
                                </span>
                                <span className="cloud-account-value">{periodLabel}</span>
                            </div>
                        )}
                        <div className="cloud-account-row">
                            <span className="cloud-account-label">Cloud models</span>
                            <span className="cloud-account-value">{cloudModelsLabel}</span>
                        </div>
                        {isFree && (
                            <>
                                <p className="cloud-login-hint" style={{ marginTop: '1rem' }}>
                                    Pick a plan to unlock cloud models.
                                </p>
                                <button
                                    type="button"
                                    className="modal-save"
                                    onClick={() => void openCloudAccountPage()}
                                >
                                    Choose a plan
                                </button>
                            </>
                        )}
                        {isByok && (
                            <>
                                <p className="cloud-login-hint" style={{ marginTop: '1rem' }}>
                                    Your BYOK plan runs on your own API keys — no cloud usage.
                                </p>
                                <button
                                    type="button"
                                    className="modal-save"
                                    onClick={() => void openCloudAccountPage()}
                                >
                                    Manage plan
                                </button>
                            </>
                        )}
                        <div className="modal-footer-right" style={{ marginTop: '1rem' }}>
                            <button type="button" className="modal-cancel" onClick={onSignOut}>
                                Sign out
                            </button>
                        </div>
                    </div>
                ) : (
                    <div className="modal-body">
                        <p className="cloud-login-hint">
                            Sign in to use cloud models. Local models stay free.
                        </p>
                        <div className="cloud-login-oauth">
                            <button
                                type="button"
                                className="modal-save"
                                disabled={loading}
                                onClick={() => void startCloudLogin()}
                            >
                                {loading ? 'Signing in…' : 'Sign in'}
                            </button>
                        </div>
                        <p className="cloud-login-switch">
                            Your browser opens to finish.
                        </p>
                        {/* A new user has no account to sign into (the web login
                            rejects unknown emails) — send them straight to sign-up,
                            which lands the new account on the Billing tab. */}
                        <p className="cloud-login-switch">
                            New to ChatOSS?{' '}
                            <button type="button" onClick={() => void startCloudSignup()}>
                                Create an account
                            </button>
                        </p>
                    </div>
                )}
            </div>
        </div>
    );
};

export default CloudLoginSheet;
