import React, { useCallback, useEffect, useState } from 'react';
import {
    BACKUP_PRESETS,
    driveBackupClearConfig,
    driveBackupGetConfig,
    driveBackupHasSecret,
    driveBackupRun,
    driveBackupSaveConfig,
    driveBackupStatus,
    driveBackupTest,
    presetById,
    resolveEndpoint,
    type DriveBackupConfig,
    type DriveBackupStatus,
} from '../lib/driveBackupApi';

// Drive → Backup settings.
//
// THE DESIGN GOAL was "super simple to set up with the popular platforms". What
// makes it simple is not a provider integration per service — it is that they all
// speak S3, so the form is: pick a provider → fill the two or three fields THAT
// provider needs → Test → Save. The endpoint is built for you, and the key hint
// tells you exactly which console page issues the keys.
//
// 🔴 The secret access key is written to the OS KEYCHAIN and never read back.
// The form shows "A key is saved" rather than the value, and leaving the field
// empty on a later save keeps the stored key — so changing a prefix or toggling
// automatic never means re-typing a secret.

const relTime = (ms: number): string => {
    const diff = Date.now() - ms;
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return `${Math.floor(diff / 86_400_000)}d ago`;
};

interface Props {
    onClose: () => void;
    /** Bump the file list after a backup so Backup chips refresh. */
    onChanged: () => void;
}

const DriveBackupSettings: React.FC<Props> = ({ onClose, onChanged }) => {
    const [providerId, setProviderId] = useState('aws');
    const [bucket, setBucket] = useState('');
    const [region, setRegion] = useState('');
    const [accountId, setAccountId] = useState('');
    const [projectRef, setProjectRef] = useState('');
    const [customEndpoint, setCustomEndpoint] = useState('');
    const [accessKeyId, setAccessKeyId] = useState('');
    const [secret, setSecret] = useState('');
    const [prefix, setPrefix] = useState('');
    const [automatic, setAutomatic] = useState(true);

    const [hasSecret, setHasSecret] = useState(false);
    const [status, setStatus] = useState<DriveBackupStatus | null>(null);
    const [busy, setBusy] = useState<null | 'test' | 'save' | 'run' | 'clear'>(null);
    const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

    const preset = presetById(providerId);

    const refresh = useCallback(async () => {
        try {
            const [cfg, secretSaved, st] = await Promise.all([
                driveBackupGetConfig(),
                driveBackupHasSecret(),
                driveBackupStatus(),
            ]);
            setHasSecret(secretSaved);
            setStatus(st);
            if (cfg) {
                setProviderId(cfg.provider || 'aws');
                setBucket(cfg.bucket);
                setRegion(cfg.region);
                setAccessKeyId(cfg.accessKeyId);
                setPrefix(cfg.prefix);
                setAutomatic(cfg.automatic);
                if (cfg.provider === 'custom') setCustomEndpoint(cfg.endpoint);
                // Recover the templated field from the saved endpoint so editing
                // an existing setup does not start from blank.
                const p = presetById(cfg.provider || 'aws');
                if (p.fields.some((f) => f.key === 'accountId')) {
                    setAccountId(cfg.endpoint.replace('https://', '').split('.')[0]);
                }
                if (p.fields.some((f) => f.key === 'projectRef')) {
                    setProjectRef(cfg.endpoint.replace('https://', '').split('.')[0]);
                }
            }
        } catch (err) {
            setNote({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const endpoint = resolveEndpoint(preset, { region, accountId, projectRef, endpoint: customEndpoint });
    const effectiveRegion = preset.fixedRegion ?? region;
    const canSubmit =
        !!bucket.trim() && !!endpoint && !!accessKeyId.trim() && (!!secret.trim() || hasSecret) && !busy;

    const buildConfig = (): DriveBackupConfig => ({
        provider: providerId,
        endpoint,
        bucket: bucket.trim(),
        region: (effectiveRegion || 'us-east-1').trim(),
        accessKeyId: accessKeyId.trim(),
        prefix: prefix.trim(),
        pathStyle: preset.pathStyle,
        automatic,
    });

    const run = async (
        kind: 'test' | 'save' | 'run' | 'clear',
        fn: () => Promise<string | void>,
    ): Promise<void> => {
        setBusy(kind);
        setNote(null);
        try {
            const message = await fn();
            setNote({ kind: 'ok', text: typeof message === 'string' ? message : 'Saved.' });
            await refresh();
            if (kind === 'run') onChanged();
        } catch (err) {
            setNote({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
        } finally {
            setBusy(null);
        }
    };

    return (
        <div className="drive-backup" role="dialog" aria-label="Drive backup settings">
            <div className="drive-backup-head">
                <div>
                    <h2 className="drive-backup-title">Back up Drive to your own cloud storage</h2>
                    <p className="drive-backup-sub">
                        Your bucket, your keys. Files go straight from this Mac to your storage — nothing passes
                        through a ChatOSS server, and there is no size limit.
                    </p>
                </div>
                <button type="button" className="drive-btn" onClick={onClose}>
                    Done
                </button>
            </div>

            {status?.configured && (
                <div className="drive-backup-status">
                    <span className="drive-backup-stat">
                        <strong>{status.synced}</strong> backed up
                    </span>
                    <span className="drive-backup-stat">
                        <strong>{status.pending}</strong> pending
                    </span>
                    {status.failed > 0 && (
                        <span className="drive-backup-stat is-failed">
                            <strong>{status.failed}</strong> failed
                        </span>
                    )}
                    {status.lastSyncedAt && (
                        <span className="drive-backup-stat drive-backup-stat--dim">
                            last {relTime(status.lastSyncedAt)}
                        </span>
                    )}
                    <span className="drive-backup-spacer" />
                    <button
                        type="button"
                        className="drive-btn primary"
                        disabled={!!busy || status.pending === 0}
                        onClick={() => void run('run', async () => {
                            const r = await driveBackupRun();
                            return r.failed > 0
                                ? `Uploaded ${r.uploaded}, ${r.failed} failed: ${r.errors[0] ?? ''}`
                                : `Uploaded ${r.uploaded} file${r.uploaded === 1 ? '' : 's'}.`;
                        })}
                    >
                        {busy === 'run' ? 'Backing up…' : 'Back up now'}
                    </button>
                </div>
            )}

            <label className="drive-field">
                <span>Where to</span>
                <select
                    className="drive-input"
                    value={providerId}
                    onChange={(e) => {
                        setProviderId(e.target.value);
                        setNote(null);
                    }}
                >
                    {BACKUP_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                            {p.label}
                        </option>
                    ))}
                </select>
            </label>

            <label className="drive-field">
                <span>Bucket</span>
                <input className="drive-input" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="my-chatoss-backup" />
            </label>

            {preset.id === 'custom' ? (
                <label className="drive-field">
                    <span>Endpoint URL</span>
                    <input
                        className="drive-input"
                        value={customEndpoint}
                        onChange={(e) => setCustomEndpoint(e.target.value)}
                        placeholder="https://minio.example.com:9000"
                    />
                </label>
            ) : null}

            {preset.fields.map((field) => {
                const value = field.key === 'region' ? region : field.key === 'accountId' ? accountId : projectRef;
                const setter =
                    field.key === 'region' ? setRegion : field.key === 'accountId' ? setAccountId : setProjectRef;
                return (
                    <label className="drive-field" key={field.key}>
                        <span>{field.label}</span>
                        <input
                            className="drive-input"
                            value={value}
                            onChange={(e) => setter(e.target.value)}
                            placeholder={field.placeholder}
                        />
                        {field.hint && <small className="drive-field-hint">{field.hint}</small>}
                    </label>
                );
            })}

            <label className="drive-field">
                <span>Access key ID</span>
                <input className="drive-input" value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} />
            </label>

            <label className="drive-field">
                <span>Secret access key</span>
                <input
                    className="drive-input"
                    type="password"
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    placeholder={hasSecret ? '•••••••• (a key is saved — leave blank to keep it)' : ''}
                />
                <small className="drive-field-hint">
                    Stored in your Mac&rsquo;s keychain, never in ChatOSS&rsquo;s database and never shown again.
                </small>
            </label>

            <label className="drive-field">
                <span>Folder in the bucket (optional)</span>
                <input className="drive-input" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="chatoss" />
                <small className="drive-field-hint">
                    Files land at {prefix.trim() ? `${prefix.trim()}/` : ''}&lt;app&gt;/&lt;path&gt;, so each app keeps its
                    own folder.
                </small>
            </label>

            <label className="drive-field drive-field--row">
                <span>Back up automatically as files change</span>
                <input type="checkbox" checked={automatic} onChange={(e) => setAutomatic(e.target.checked)} />
            </label>

            <p className="drive-backup-keyhint">{preset.keyHint}</p>

            {endpoint && <p className="drive-backup-endpoint">Endpoint: <code>{endpoint}</code></p>}

            {note && (
                <div className={`drive-backup-note ${note.kind === 'err' ? 'is-error' : 'is-ok'}`} role="alert">
                    {note.text}
                </div>
            )}

            <div className="drive-backup-actions">
                {status?.configured && (
                    <button
                        type="button"
                        className="drive-btn danger"
                        disabled={!!busy}
                        onClick={() => void run('clear', async () => {
                            await driveBackupClearConfig();
                            return 'Backup turned off. Nothing already in your bucket was touched.';
                        })}
                    >
                        Turn off backup
                    </button>
                )}
                <span className="drive-backup-spacer" />
                <button
                    type="button"
                    className="drive-btn"
                    disabled={!canSubmit}
                    onClick={() => void run('test', () => driveBackupTest(buildConfig(), secret || undefined))}
                >
                    {busy === 'test' ? 'Testing…' : 'Test connection'}
                </button>
                <button
                    type="button"
                    className="drive-btn primary"
                    disabled={!canSubmit}
                    onClick={() => void run('save', async () => {
                        await driveBackupSaveConfig(buildConfig(), secret || undefined);
                        setSecret('');
                        return 'Saved.';
                    })}
                >
                    {busy === 'save' ? 'Saving…' : 'Save'}
                </button>
            </div>
        </div>
    );
};

export default DriveBackupSettings;
