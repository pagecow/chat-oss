import React, { useState } from 'react';
import { detectPlatform } from '../lib/desktop';
import { isCloudConfigured, startCloudLogin } from '../lib/cloud';

export type SetupStatus = 'not-installed' | 'not-running' | 'offline';

interface OllamaSetupProps {
    status: SetupStatus;
    host: string;
    isDesktop: boolean;
    busy: boolean;
    // True when the user has signed into a ChatOSS account. Hides the small
    // "already have a plan? Sign in" footnote — there's nothing to sign into. A
    // PAID user never reaches this screen (the setup gates skip for
    // isPaidCloudUser), so there's no paid state to handle here.
    cloudSignedIn?: boolean;
    // The user's own BYOK ("userkey::") model ids, when configured (Settings →
    // API Keys). When non-empty, the screen lists them so a BYOK-only user (no
    // Ollama) can pick their API-key model directly instead of being stuck on an
    // Ollama screen they don't need. Selecting one sets it as the active model,
    // which also releases the gate (BYOK models run without the local daemon).
    customModelIds?: string[];
    onSelectCustomModel?: (id: string) => void;
    onDownload: () => void;
    onStart: () => void;
    onRecheck: () => void;
}

type Platform = 'macos' | 'windows' | 'linux';

// The user-typed name of a BYOK model id ("userkey::p-1::gpt-4o") — the same
// friendly label the picker trigger shows (see modelDisplayName/parseCustomModelId).
const customModelLabel = (id: string): string => {
    const rest = id.startsWith('userkey::') ? id.slice('userkey::'.length) : id;
    const sep = rest.indexOf('::');
    return sep >= 0 ? rest.slice(sep + 2) : id;
};

const CopyCommand: React.FC<{ command: string }> = ({ command }) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        } catch {
            setCopied(false);
        }
    };

    return (
        <div className="cmd-row">
            <code>{command}</code>
            <button type="button" className="cmd-copy" onClick={copy}>
                {copied ? 'Copied' : 'Copy'}
            </button>
        </div>
    );
};

// The first-run screen: get Ollama installed and running so the user can start
// chatting with a free local model as quickly as possible. Ollama-only by
// design — the cloud upsell lives in the model picker (greyed-out cloud rows
// with a "Create account" / "Choose a plan" push), not in onboarding. The
// screen advances on its own: App.tsx quietly re-probes Ollama while it's up
// (every few seconds + on window focus), so installing or starting Ollama moves
// straight on to the "download your first model" step without a Recheck click.
const OllamaSetup: React.FC<OllamaSetupProps> = ({
    status,
    host,
    isDesktop,
    busy,
    cloudSignedIn = false,
    customModelIds = [],
    onSelectCustomModel,
    onDownload,
    onStart,
    onRecheck,
}) => {
    // The download button label is per-OS ("Download Ollama for macOS" etc.).
    // detectPlatform() reads the UA (defaults to macOS on SSR / failure), so the
    // packaged app always shows the right label.
    const platform = detectPlatform() as Platform;
    const osLabel =
        platform === 'windows' ? 'Windows' : platform === 'linux' ? 'Linux' : 'macOS';
    const downloadLabel = `Download Ollama for ${osLabel}`;
    // The manual start command is the same on every OS (`ollama serve` in a
    // terminal); the "Start Ollama" button handles the GUI path.
    const serveCommand = 'ollama serve';

    const recheck = (
        <div className="setup-actions">
            <button type="button" className="setup-recheck" onClick={onRecheck} disabled={busy}>
                {busy ? 'Checking…' : 'Recheck connection'}
            </button>
        </div>
    );

    return (
        <div className="setup">
            <div className="setup-card">
                <div className="setup-mark" aria-hidden="true">
                    ◓
                </div>

                {status === 'not-installed' && (
                    <>
                        <h1>Install Ollama to get started</h1>
                        <p className="setup-lead">
                            ChatOSS runs AI models right on your computer through Ollama — free, private, and no
                            account needed. Install it once and you&rsquo;re ready to chat.
                        </p>

                        <div className="setup-step">
                            <div className="setup-step-head">
                                <span className="step-num">1</span>
                                <span>Download &amp; install Ollama</span>
                            </div>
                            <button type="button" className="setup-primary" onClick={onDownload}>
                                {downloadLabel}
                            </button>
                        </div>

                        <div className="setup-step">
                            <div className="setup-step-head">
                                <span className="step-num">2</span>
                                <span>Open Ollama</span>
                            </div>
                            <p className="setup-hint">
                                ChatOSS connects automatically once Ollama is running — then you&rsquo;ll download
                                your first model with one click.
                            </p>
                        </div>

                        {recheck}
                    </>
                )}

                {status === 'not-running' && (
                    <>
                        <h1>Start Ollama</h1>
                        <p className="setup-lead">
                            Ollama is installed but isn&rsquo;t running right now. Start it and ChatOSS connects
                            automatically.
                        </p>
                        <div className="setup-step">
                            {isDesktop && (
                                <button type="button" className="setup-primary" onClick={onStart} disabled={busy}>
                                    {busy ? 'Starting…' : 'Start Ollama'}
                                </button>
                            )}
                            <div className="setup-or">or run it yourself</div>
                            <CopyCommand command={serveCommand} />
                        </div>
                        {recheck}
                    </>
                )}

                {status === 'offline' && (
                    <>
                        <h1>Can&rsquo;t reach Ollama</h1>
                        <p className="setup-lead">
                            ChatOSS couldn&rsquo;t connect to Ollama at <code className="inline-host">{host}</code>.
                            Make sure it&rsquo;s running, or update the server URL in Settings → Local Servers.
                        </p>
                        <div className="setup-step">
                            <CopyCommand command={serveCommand} />
                            <div className="setup-or">don&rsquo;t have Ollama?</div>
                            <button type="button" className="setup-secondary" onClick={onDownload}>
                                Download Ollama
                            </button>
                        </div>
                        {recheck}
                    </>
                )}

                {customModelIds.length > 0 && (
                    <>
                        <div className="setup-divider">
                            <span>or</span>
                        </div>
                        <div className="setup-choice setup-choice--byok">
                            <div className="setup-choice-head">
                                <span className="setup-choice-icon" aria-hidden="true">
                                    🔑
                                </span>
                                <div>
                                    <h2>Use your API key model</h2>
                                    <p>You already configured an API key in Settings. Pick it and start chatting — no Ollama needed.</p>
                                </div>
                            </div>
                            <div className="setup-choice-byok-list">
                                {customModelIds.slice(0, 6).map((id) => (
                                    <button
                                        key={id}
                                        type="button"
                                        className="setup-secondary"
                                        onClick={() => onSelectCustomModel?.(id)}
                                    >
                                        {customModelLabel(id)}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </>
                )}

                {/* Existing subscribers on a fresh machine aren't forced through
                    Ollama: signing in unlocks their cloud plan, and a paid user
                    skips this screen. Deliberately a quiet footnote, not a pitch. */}
                {!cloudSignedIn && isCloudConfigured() && (
                    <p className="setup-footnote">
                        Already have a ChatOSS Cloud plan?{' '}
                        <button type="button" className="setup-inline-link" onClick={() => void startCloudLogin()}>
                            Sign in
                        </button>
                    </p>
                )}
            </div>
        </div>
    );
};

export default OllamaSetup;
