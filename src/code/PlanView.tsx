import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ChatMessage } from '../components/ChatPanel';
import { PlanIcon, markdownComponents } from './CodeChatPane';
import { remarkSectionSigns } from './pane/sectionSign';

// The drawer's "Plan" tab: a stable, document-sized reading surface for a Plan-mode
// answer, alongside (not instead of) the inline .code-plan-card in the transcript.
// The chat card is a scrolling message competing for space; a plan is a document the
// user needs to actually read and act on, so it also gets a fixed home — mirrors how
// Cursor/Codex/Claude Code give a proposed plan its own panel. Both surfaces read the
// same `message` and call the same engine actions, so approving/dismissing from
// either one is indistinguishable to the engine.
interface PlanViewProps {
    message: ChatMessage;
    onApprove: () => void;
    onApproveAuto: () => void;
    onDismiss: () => void;
    onRevise: () => void;
}

const PlanView: React.FC<PlanViewProps> = ({ message, onApprove, onApproveAuto, onDismiss, onRevise }) => {
    const planStatus = message.planStatus ?? 'pending';
    const body = message.content ? (
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkSectionSigns]} components={markdownComponents}>
            {message.content}
        </ReactMarkdown>
    ) : null;

    return (
        <div className="code-plan-panel">
            <div className="code-plan-head">
                <PlanIcon />
                <span className="code-plan-title">Implementation plan</span>
                {planStatus === 'approved' && <span className="code-plan-tag">Approved</span>}
                {planStatus === 'dismissed' && <span className="code-plan-tag muted">Dismissed</span>}
                {planStatus === 'superseded' && (
                    <span className="code-plan-tag muted">Superseded — a revised plan is being prepared</span>
                )}
            </div>
            <div className="code-plan-panel-body msg-body">{body}</div>
            {planStatus === 'pending' && (
                <div className="code-plan-panel-footer">
                    <div className="code-plan-actions">
                        <button type="button" className="code-plan-btn primary" onClick={onApprove}>
                            Approve &amp; build
                        </button>
                        <button
                            type="button"
                            className="code-plan-btn auto"
                            onClick={onApproveAuto}
                            title="Build this plan in Auto mode — the agent runs autonomously with no per-command approval pauses"
                        >
                            Auto
                        </button>
                        <button type="button" className="code-plan-btn" onClick={onRevise}>
                            Revise
                        </button>
                        <button type="button" className="code-plan-btn ghost" onClick={onDismiss}>
                            Dismiss
                        </button>
                    </div>
                </div>
            )}
            {planStatus === 'approved' && (
                <div className="code-plan-panel-footer">
                    <div className="code-plan-foot">▸ Building this plan in Agent mode…</div>
                </div>
            )}
        </div>
    );
};

export default PlanView;
