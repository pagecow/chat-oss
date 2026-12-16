import React, { useEffect } from 'react';
import { usePendingApproval, type GrantDecision } from '../lib/approvals';
import { capabilityLabel } from '../lib/capabilities';
import { getActiveSessions } from '../lib/appRuntime';

// The approval prompt modal — mounted once in the app shell (App.tsx), listens
// to the approvals singleton, and renders the pending request when one exists.
// Built-in apps never reach here (they short-circuit to 'always' in
// requestApproval); trusted external apps also short-circuit for their declared
// prompt-gated capabilities. Only untrusted external .aip apps trigger this UI.
//
// Shows: app name, capability, the what/why from the manifest, and
// Allow once / Allow always / Deny. See docs/architecture.md §4.
//
// Every capability label comes from the registry (lib/capabilities.ts) — the
// single source of truth — so a new capability needs no edit here.

const labelFor = (capability: string): string => capabilityLabel(capability);

const ApprovalModal: React.FC = () => {
    const request = usePendingApproval();

    // 🔴 While ANY prompt is pending, park every running app's embedded native
    // web views. A native view floats above ALL DOM — including this modal — so
    // a prompt appearing while (say) a wiki page is embedded would render BEHIND
    // it: an invisible, unanswerable dialog over a click-blocking backdrop (the
    // user is stuck). Restored when the queue empties; setObscured composes with
    // the foreground/background state, so backgrounded apps stay parked.
    const hasRequest = !!request;
    useEffect(() => {
        for (const session of getActiveSessions()) session.setObscured(hasRequest);
    }, [hasRequest]);

    // A consent prompt must NOT be dismissible by accident: no Escape-to-deny and no
    // backdrop-click-to-deny (both used to resolve 'denied', which PERSISTS as a
    // permanent capability denial — an accidental click-away silently turned a
    // capability off). The user must make an explicit choice with a button
    // (Deny / Allow once / Allow always, or Cancel / Install); role="alertdialog"
    // already signals that a response is required.
    if (!request) return null;

    const decide = (decision: GrantDecision) => request.resolve(decision);
    const isInstall = request.kind === 'install';

    return (
        <div className="modal-overlay">
            <div
                className="modal approval-modal"
                role="alertdialog"
                aria-modal="true"
                aria-label={`${request.appName} wants ${labelFor(request.capability)}`}
            >
                <div className="approval-body">
                    <div className="approval-app-row">
                        <span className="approval-app-icon" aria-hidden="true">
                            {/* a simple app glyph */}
                            <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                                <rect x="3" y="3" width="18" height="18" rx="5" stroke="currentColor" strokeWidth="1.6" />
                                <circle cx="12" cy="12" r="3.2" stroke="currentColor" strokeWidth="1.6" />
                            </svg>
                        </span>
                        <div className="approval-app-text">
                            <div className="approval-app-name">{request.appName}</div>
                            <div className="approval-capability">{labelFor(request.capability)}</div>
                        </div>
                    </div>

                    <h2 className="approval-title">{request.what}</h2>

                    {isInstall ? (
                        <>
                            <div className="approval-why">
                                <span className="approval-why-label">
                                    This app is asking to use these capabilities:
                                </span>
                            </div>
                            <ul className="approval-disclosure">
                                {(request.details ?? []).map((line, i) => (
                                    <li key={i} className={`approval-disclosure-row is-${line.risk}`}>
                                        <span className="approval-disclosure-title">{line.title}</span>
                                        <span className="approval-disclosure-detail">{line.detail}</span>
                                    </li>
                                ))}
                            </ul>
                            <div className="approval-warning">
                                Install only apps from a source you trust. You can review or reset these
                                permissions any time in the Apps manager.
                            </div>
                        </>
                    ) : (
                        <>
                            {request.why && (
                                <div className="approval-why">
                                    <span className="approval-why-label">Why it needs this:</span>
                                    <p>{request.why}</p>
                                </div>
                            )}

                            {request.capability === 'terminal' && (
                                <div className="approval-warning">
                                    Terminal access lets this app run commands on your computer — full machine
                                    access. "Allow always" applies to every future{' '}
                                    <code>{request.scope ?? 'terminal'}</code> command from this app.
                                </div>
                            )}
                            {request.capability === 'app-update' && (
                                <div className="approval-warning">
                                    The installed version never asked for these. Denying keeps the currently
                                    installed version unchanged.
                                </div>
                            )}
                        </>
                    )}
                </div>

                <div className="approval-actions">
                    <button type="button" className="modal-cancel" onClick={() => decide('denied')} autoFocus>
                        {isInstall ? 'Cancel' : request.capability === 'app-update' ? 'Keep current version' : 'Deny'}
                    </button>
                    <div className="approval-allow-group">
                        {isInstall ? (
                            <button type="button" className="modal-save" onClick={() => decide('once')}>
                                Install
                            </button>
                        ) : request.capability === 'app-update' ? (
                            // Updates are approved per-event only — never "always",
                            // which would wave through FUTURE permission escalations.
                            <button type="button" className="modal-save" onClick={() => decide('once')}>
                                Update anyway
                            </button>
                        ) : (
                            <>
                                <button type="button" className="approval-allow-once" onClick={() => decide('once')}>
                                    Allow once
                                </button>
                                <button type="button" className="modal-save" onClick={() => decide('always')}>
                                    Allow always
                                </button>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default ApprovalModal;