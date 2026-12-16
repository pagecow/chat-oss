// driveBackupApi — the typed client for ChatOSS Drive's cloud backup.
//
// One implementation, many providers: every mainstream object store speaks the
// S3 API, so the Rust side (src-tauri/src/drive_backup.rs) implements S3 once and
// the PRESETS below are just endpoint templates over it. "Adding a provider" is a
// row in this file, never new backup code.
//
// The user brings their own bucket and their own keys. Bytes go straight from
// their machine to their storage; nothing routes through a ChatOSS server, and
// there is no ChatOSS account involved. That is also why Drive has no quota.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/** Mirrors driveApi.ts's guard: every command below is a Tauri invoke, so a
 *  browser preview must fail with a readable sentence rather than a bare
 *  "invoke is not a function". */
const requireDesktop = (): void => {
    if (!hasDesktopBridge()) {
        throw new Error('ChatOSS Drive backup needs the ChatOSS desktop app.');
    }
};

export interface DriveBackupConfig {
    provider: string;
    endpoint: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    prefix: string;
    pathStyle: boolean;
    automatic: boolean;
}

export interface DriveBackupStatus {
    configured: boolean;
    automatic: boolean;
    bucket: string;
    provider: string;
    /** Files whose local content differs from what the bucket holds. */
    pending: number;
    synced: number;
    failed: number;
    lastSyncedAt: number | null;
}

export interface DriveBackupResult {
    uploaded: number;
    failed: number;
    skipped: number;
    errors: string[];
}

/** One extra field a provider needs in order to build its endpoint. */
export interface PresetField {
    key: 'region' | 'accountId' | 'projectRef';
    label: string;
    placeholder: string;
    hint?: string;
}

export interface BackupPreset {
    id: string;
    label: string;
    /** `{region}`, `{accountId}` and `{projectRef}` are substituted. */
    endpointTemplate: string;
    /** Only the fields this provider actually needs — the point is a short form. */
    fields: PresetField[];
    /** Fixed region for providers that ignore it (R2 and GCS want 'auto'). */
    fixedRegion?: string;
    pathStyle: boolean;
    /** Where the user gets their keys — shown under the form as a real sentence. */
    keyHint: string;
}

const REGION_FIELD: PresetField = {
    key: 'region',
    label: 'Region',
    placeholder: 'us-east-1',
};

/**
 * 🔴 Ordered by how likely a user is to pick it, not alphabetically. "Custom" is
 * last and covers MinIO and anything else S3-compatible, which is why this list
 * never needs to be exhaustive.
 */
export const BACKUP_PRESETS: BackupPreset[] = [
    {
        id: 'aws',
        label: 'Amazon S3',
        endpointTemplate: 'https://s3.{region}.amazonaws.com',
        fields: [REGION_FIELD],
        pathStyle: false,
        keyHint: 'AWS console → IAM → Users → Security credentials → Create access key.',
    },
    {
        id: 'r2',
        label: 'Cloudflare R2',
        endpointTemplate: 'https://{accountId}.r2.cloudflarestorage.com',
        fields: [
            {
                key: 'accountId',
                label: 'Account ID',
                placeholder: '0a1b2c3d4e5f…',
                hint: 'Cloudflare dashboard → R2 → the ID beside your account name.',
            },
        ],
        fixedRegion: 'auto',
        pathStyle: false,
        keyHint: 'Cloudflare dashboard → R2 → Manage R2 API Tokens → Create API token.',
    },
    {
        id: 'b2',
        label: 'Backblaze B2',
        endpointTemplate: 'https://s3.{region}.backblazeb2.com',
        fields: [{ ...REGION_FIELD, placeholder: 'us-west-004' }],
        pathStyle: false,
        keyHint: 'Backblaze → Application Keys → Add a New Application Key. The keyID is the access key.',
    },
    {
        id: 'supabase',
        label: 'Supabase Storage',
        endpointTemplate: 'https://{projectRef}.supabase.co/storage/v1/s3',
        fields: [
            {
                key: 'projectRef',
                label: 'Project ref',
                placeholder: 'abcdefghijklmnop',
                hint: 'Supabase → Project Settings → General → Reference ID.',
            },
            REGION_FIELD,
        ],
        pathStyle: true,
        keyHint: 'Supabase → Project Settings → Storage → S3 access keys → New access key.',
    },
    {
        id: 'gcs',
        label: 'Google Cloud Storage',
        endpointTemplate: 'https://storage.googleapis.com',
        fields: [],
        fixedRegion: 'auto',
        pathStyle: true,
        keyHint:
            'Cloud console → Cloud Storage → Settings → Interoperability → Create a key. (HMAC keys, not a service-account JSON.)',
    },
    {
        id: 'spaces',
        label: 'DigitalOcean Spaces',
        endpointTemplate: 'https://{region}.digitaloceanspaces.com',
        fields: [{ ...REGION_FIELD, placeholder: 'nyc3' }],
        pathStyle: false,
        keyHint: 'DigitalOcean → API → Spaces keys → Generate New Key.',
    },
    {
        id: 'wasabi',
        label: 'Wasabi',
        endpointTemplate: 'https://s3.{region}.wasabisys.com',
        fields: [{ ...REGION_FIELD, placeholder: 'us-east-1' }],
        pathStyle: false,
        keyHint: 'Wasabi console → Access Keys → Create New Access Key.',
    },
    {
        id: 'custom',
        label: 'Other S3-compatible (MinIO, self-hosted…)',
        endpointTemplate: '',
        fields: [REGION_FIELD],
        pathStyle: true,
        keyHint: 'Whatever your server issued. Paste the full endpoint URL, including the port if it has one.',
    },
];

export const presetById = (id: string): BackupPreset =>
    BACKUP_PRESETS.find((p) => p.id === id) ?? BACKUP_PRESETS[BACKUP_PRESETS.length - 1];

/** Fill a preset's template. Returns '' when a required field is still blank, so
 *  the caller can keep Save disabled rather than building a broken endpoint. */
export const resolveEndpoint = (
    preset: BackupPreset,
    values: { region?: string; accountId?: string; projectRef?: string; endpoint?: string },
): string => {
    if (preset.id === 'custom') return (values.endpoint ?? '').trim();
    let out = preset.endpointTemplate;
    for (const field of preset.fields) {
        const value = (values[field.key] ?? '').trim();
        if (!value) return '';
        out = out.replace(`{${field.key}}`, value);
    }
    // A template placeholder left unfilled would produce a nonsense host.
    return out.includes('{') ? '' : out;
};

export const driveBackupGetConfig = async (): Promise<DriveBackupConfig | null> => {
    requireDesktop();
    return invoke<DriveBackupConfig | null>('drive_backup_get_config');
};

/** Save settings. An empty `secretAccessKey` KEEPS the stored key, so changing a
 *  prefix or toggling automatic does not mean re-typing the secret. */
export const driveBackupSaveConfig = async (
    config: DriveBackupConfig,
    secretAccessKey?: string,
): Promise<void> => {
    requireDesktop();
    return invoke<void>('drive_backup_save_config', { config, secretAccessKey: secretAccessKey ?? null });
};

export const driveBackupClearConfig = async (): Promise<void> => {
    requireDesktop();
    return invoke<void>('drive_backup_clear_config');
};

export const driveBackupHasSecret = async (): Promise<boolean> => {
    requireDesktop();
    return invoke<boolean>('drive_backup_has_secret');
};

/** Round-trip the settings WITHOUT saving them, so a wrong key is never
 *  persisted as if it worked. Resolves a human sentence, rejects with the
 *  provider's own error (SignatureDoesNotMatch, NoSuchBucket, …). */
export const driveBackupTest = async (
    config: DriveBackupConfig,
    secretAccessKey?: string,
): Promise<string> => {
    requireDesktop();
    return invoke<string>('drive_backup_test', { config, secretAccessKey: secretAccessKey ?? null });
};

export const driveBackupStatus = async (): Promise<DriveBackupStatus> => {
    requireDesktop();
    return invoke<DriveBackupStatus>('drive_backup_status');
};

export const driveBackupRun = async (): Promise<DriveBackupResult> => {
    requireDesktop();
    return invoke<DriveBackupResult>('drive_backup_run');
};
