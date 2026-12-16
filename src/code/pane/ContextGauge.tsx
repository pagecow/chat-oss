import React, { useMemo, useState } from 'react';
import { formatTokenCount } from '../../lib/context';
import { contextUsagePct } from '../../lib/contextGauge';
import type { CloudAccountStatus } from '../../lib/cloud';
import { isReadOnlyMode, type CodeMode } from '../codeEngineTypes';
import { setMcpEnabled, useMcpServers } from '../../lib/mcpRuntime';
import { ChevronLeftIcon } from './icons';

// The footer's context-window gauge: the ring glyph next to the token count, and
// the breakdown popover it opens.

export const TokenRing: React.FC<{ pct: number }> = ({ pct }) => {
    const radius = 5.25;
    const circumference = 2 * Math.PI * radius;
    const filled = Math.max(0, Math.min(100, pct));
    return (
        <svg className="token-ring" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
            <circle cx="7" cy="7" r={radius} fill="none" stroke="var(--token-track)" strokeWidth="2" />
            <circle
                cx="7"
                cy="7"
                r={radius}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - filled / 100)}
                transform="rotate(-90 7 7)"
            />
        </svg>
    );
};

// Fixed category colors for the context-breakdown popover (same palette in all
// three panes; keys match the engines' ContextCategory keys).
const CTX_COLORS: Record<string, string> = {
    system: '#5b8def',
    project: '#8b7cf6',
    board: '#8b7cf6',
    attachments: '#3fb2c4',
    tools: '#c07fd6',
    summary: '#e0a63f',
    messages: '#54b884',
    toolResults: '#e08157',
};

// Compact on/off switch for the Tool providers view — same visual language as
// the Connect app's per-server toggle, sized for the popover.
const ToolToggle: React.FC<{ on: boolean; disabled?: boolean; onToggle: () => void; title: string }> = ({
    on,
    disabled,
    onToggle,
    title,
}) => (
    <button
        type="button"
        className={`ctxpop-switch ${on ? 'on' : ''}`}
        role="switch"
        aria-checked={on}
        disabled={disabled}
        title={title}
        onClick={(event) => {
            event.stopPropagation();
            onToggle();
        }}
    >
        <span className="ctxpop-switch-track">
            <span className="ctxpop-switch-knob" />
        </span>
    </button>
);

// Click-the-gauge breakdown: what the NEXT request contains and where it comes
// from (system prompt, project context, tool schemas, messages, tool results,
// free space). Duplicated per pane like Lightbox/TokenRing (the codebase's
// small-presentational-component convention).
export const ContextPopover: React.FC<{
    usage: { used: number; limit: number; breakdown: Array<{ key: string; label: string; tokens: number }> };
    compacting?: boolean;
    /** MANUAL compaction — the Compact button this popover renders. Points at
     *  the engine's one manual entry point (compactNow), the SAME one the
     *  composer's '/compact' command drives. Omit it and the button is not
     *  rendered (surfaces without a compaction-capable engine). */
    onCompact?: () => void;
    // Cloud plan + monthly usage (from /api/me/status) for the "Cloud usage
    // limit this month" footer; free / signed-out users get an upgrade CTA.
    cloudStatus?: CloudAccountStatus | null;
    onUpgrade?: () => void;
    /** The chat's EFFECTIVE mode (engine.mode — conversation override or the
     *  app's default). Plan/Ask are read-only, and the whole MCP family is
     *  withheld from their requests (assembleCodeTools), so the providers view
     *  says so: without it, enabling a provider in a read-only chat looks
     *  broken when the agent still cannot see its tools. */
    mode?: CodeMode;
}> = ({ usage, compacting, onCompact, cloudStatus, onUpgrade, mode }) => {
    const rows = usage.breakdown.filter((category) => category.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const free = Math.max(0, usage.limit - usage.used);
    // RC-9: the percentage is CLAMPED to 100 — the gauge can never read "120%"
    // while the real window (the token counts beside it) stays visible.
    const pct = contextUsagePct(usage.used, usage.limit);
    const denom = Math.max(usage.limit, usage.used, 1);
    const pctOf = (tokens: number): string => `${Math.round((tokens / denom) * 1000) / 10}%`;
    // Cloud usage: mirror the Settings > Usage panel — display-only, shown as a
    // percentage of the plan, never a dollar amount. Free / signed-out users see
    // an upgrade call-to-action instead (the button opens chatoss.ai/account).
    const cloudCap = cloudStatus?.usageCapUsd ?? null;
    const cloudSpend = cloudStatus?.usageSpendUsd ?? 0;
    const cloudPct = cloudCap && cloudCap > 0 ? Math.min(100, (cloudSpend / cloudCap) * 100) : 0;
    const cloudPctLabel = cloudSpend > 0 && cloudPct < 1 ? '<1%' : `${Math.round(cloudPct)}%`;
    const cloudNear = cloudPct >= 80;
    const isPaid = !!cloudStatus && cloudStatus.tier.id !== 'free';
    const showCloud = !!cloudStatus || !!onUpgrade;

    // The TOOLS section: the two tool categories (definitions + results) with
    // their overall estimates, and a "Manage tools" drill-in that opens the
    // Tool providers list (search + per-provider toggles, the +/@ picker
    // pattern). The main breakdown below omits these two categories — they live
    // in the TOOLS section.
    const [toolsView, setToolsView] = useState<'root' | 'providers'>('root');
    const [providerQuery, setProviderQuery] = useState('');
    const mcpServers = useMcpServers();
    // Read-only chats (Plan/Ask) never carry MCP tools in their requests — the
    // providers list is global, but the note has to say that toggling one here
    // changes nothing for THIS chat's AI.
    const modeReadOnly = mode ? isReadOnlyMode(mode) : false;
    const modeName = mode === 'ask' ? 'Ask' : 'Plan';
    const filteredServers = useMemo(() => {
        const q = providerQuery.trim().toLowerCase();
        if (!q) return mcpServers;
        return mcpServers.filter((server) => server.connection.name.toLowerCase().includes(q));
    }, [mcpServers, providerQuery]);
    const toolDefs = usage.breakdown.find((category) => category.key === 'tools')?.tokens ?? 0;
    const toolResults = usage.breakdown.find((category) => category.key === 'toolResults')?.tokens ?? 0;
    const otherRows = rows.filter((category) => category.key !== 'tools' && category.key !== 'toolResults');

    if (toolsView === 'providers') {
        return (
            <div className="ctxpop" role="dialog" aria-label="Tool providers">
                <div className="ctxpop-mcps-head">
                    <button
                        type="button"
                        className="ctxpop-mcps-back"
                        onClick={() => setToolsView('root')}
                        aria-label="Back"
                    >
                        <ChevronLeftIcon />
                    </button>
                    <span>Tool providers</span>
                </div>
                <p className="ctxpop-mcps-note">
                    Turning a provider off removes its tool definitions from every request — fewer tokens, more room
                    in your context window.
                </p>
                {modeReadOnly && (
                    <p className="ctxpop-mcps-note ctxpop-mcps-note--warn">
                        This chat is in {modeName} mode (read-only), so MCP tools are not sent with its requests —
                        even enabled providers stay invisible to the AI here. Switch to Agent, Auto, Orchestrate, or
                        Launch mode to use them.
                    </p>
                )}
                <input
                    type="text"
                    className="ctxpop-mcps-search"
                    placeholder="Search providers…"
                    value={providerQuery}
                    onChange={(event) => setProviderQuery(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            setToolsView('root');
                            setProviderQuery('');
                        }
                    }}
                />
                <ul className="ctxpop-mcps-rows">
                    {filteredServers.length > 0 ? (
                        filteredServers.map((server) => {
                            const toggleTitle = server.connection.enabled
                                ? modeReadOnly
                                    ? `Enabled — its tools reach the AI in your other chats; this chat is read-only (${modeName}), so they are withheld here.`
                                    : 'Enabled — its tools are available to the AI in every app'
                                : modeReadOnly
                                  ? 'Disabled — its tools are hidden from the apps; this chat is read-only anyway.'
                                  : 'Disabled — its tools are hidden from the apps';
                            return (
                                <li key={server.connection.id} className="ctxpop-mcps-row">
                                    <span className="ctxpop-mcps-dot" data-status={server.status} />
                                    <span className="ctxpop-mcps-name">{server.connection.name}</span>
                                    <span className="ctxpop-mcps-count">
                                        {server.status === 'ready' ? `${server.tools.length} tools` : server.status}
                                    </span>
                                    <ToolToggle
                                        on={server.connection.enabled}
                                        disabled={server.status === 'connecting'}
                                        title={toggleTitle}
                                        onToggle={() => void setMcpEnabled(server.connection.id, !server.connection.enabled)}
                                    />
                                </li>
                            );
                        })
                    ) : (
                        <li className="ctxpop-mcps-empty">No matching providers.</li>
                    )}
                </ul>
            </div>
        );
    }

    return (
        <div className="ctxpop" role="dialog" aria-label="Context window breakdown">
            <div className="ctxpop-head">
                <span>Context window</span>
                <span className="ctxpop-total">
                    {formatTokenCount(usage.used)} / {formatTokenCount(usage.limit)} ({pct}%)
                </span>
            </div>
            <div className="ctxpop-bar" aria-hidden="true">
                {rows.map((category) => (
                    <span
                        key={category.key}
                        style={{ width: pctOf(category.tokens), background: CTX_COLORS[category.key] ?? '#94a3b8' }}
                    />
                ))}
            </div>
            <div className="ctxpop-tools">
                <div className="ctxpop-tools-head">Tools</div>
                <ul className="ctxpop-rows">
                    <li>
                        <span className="ctxpop-dot" style={{ background: CTX_COLORS.tools }} />
                        <span className="ctxpop-label">Tool definitions</span>
                        <span className="ctxpop-tokens">{formatTokenCount(toolDefs)}</span>
                        <span className="ctxpop-pct">{pctOf(toolDefs)}</span>
                    </li>
                    <li>
                        <span className="ctxpop-dot" style={{ background: CTX_COLORS.toolResults }} />
                        <span className="ctxpop-label">Tool results</span>
                        <span className="ctxpop-tokens">{formatTokenCount(toolResults)}</span>
                        <span className="ctxpop-pct">{pctOf(toolResults)}</span>
                    </li>
                </ul>
                <button type="button" className="ctxpop-tools-all" onClick={() => setToolsView('providers')}>
                    <span>Manage tools</span>
                    <span className="ctxpop-tools-chevron" aria-hidden="true">
                        ›
                    </span>
                </button>
            </div>
            <ul className="ctxpop-rows">
                {otherRows.map((category) => (
                    <li key={category.key}>
                        <span className="ctxpop-dot" style={{ background: CTX_COLORS[category.key] ?? '#94a3b8' }} />
                        <span className="ctxpop-label">{category.label}</span>
                        <span className="ctxpop-tokens">{formatTokenCount(category.tokens)}</span>
                        <span className="ctxpop-pct">{pctOf(category.tokens)}</span>
                    </li>
                ))}
                <li className="is-free">
                    <span className="ctxpop-dot" />
                    <span className="ctxpop-label">Free space</span>
                    <span className="ctxpop-tokens">{formatTokenCount(free)}</span>
                    <span className="ctxpop-pct">{pctOf(free)}</span>
                </li>
            </ul>
            {/* MANUAL compaction: summarize the older history NOW (including tool
                calls and results) so the next request is smaller. Runs the same
                pass as the composer's '/compact' command (engine.compactNow) —
                the two are one code path. Disabled mid-compaction; a "nothing to
                compact" attempt costs no model call (the engine decides first
                and reports it in the transcript). */}
            {onCompact && (
                <div className="ctxpop-compact">
                    <button
                        type="button"
                        className="ctxpop-compact-btn"
                        disabled={compacting}
                        onClick={() => onCompact()}
                        title="Summarize older messages — tool calls and results included — so the next request is smaller. The transcript itself is untouched."
                    >
                        {compacting ? 'Compacting…' : 'Compact now'}
                    </button>
                    <span className="ctxpop-compact-hint">
                        Summarize older history — or one very large message — to free space. The full transcript stays.
                    </span>
                </div>
            )}
            {compacting && <div className="ctxpop-note">Summarizing older history in the background…</div>}
            {showCloud && (
                <div className="ctxpop-cloud">
                    <div className="ctxpop-cloud-head">ChatOSS cloud usage</div>
                    {cloudStatus && isPaid && cloudCap != null ? (
                        <>
                            <div className="ctxpop-cloud-row">
                                <span className="ctxpop-cloud-label">{cloudStatus.tier.name} plan</span>
                                <span className="ctxpop-cloud-value">
                                    {cloudPctLabel} <span className="ctxpop-cloud-dim">used</span>
                                </span>
                            </div>
                            <div
                                className="ctxpop-cloud-bar"
                                role="progressbar"
                                aria-valuenow={Math.round(cloudPct)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                            >
                                <span
                                    className={`ctxpop-cloud-bar-fill ${cloudNear ? 'near' : ''}`}
                                    style={{ width: `${cloudPct}%` }}
                                />
                            </div>
                        </>
                    ) : cloudStatus?.tier.id === 'byok' ? (
                        // BYOK is a PAID plan with no cloud usage (cloud models are
                        // intentionally locked — the user runs their own keys), so the
                        // upgrade CTA below would be wrong. Mirror Settings → Usage.
                        <div className="ctxpop-cloud-row">
                            <span className="ctxpop-cloud-label">BYOK plan</span>
                            <span className="ctxpop-cloud-value">
                                <span className="ctxpop-cloud-dim">no cloud usage</span>
                            </span>
                        </div>
                    ) : (
                        <div className="ctxpop-cloud-cta">
                            <p>
                                {cloudStatus
                                    ? 'Cloud usage is a paid feature.'
                                    : 'Sign in and upgrade for cloud usage.'}
                            </p>
                            {onUpgrade && (
                                <button type="button" className="ctxpop-cloud-upgrade" onClick={onUpgrade}>
                                    Upgrade
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};
