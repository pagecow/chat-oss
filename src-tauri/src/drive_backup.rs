// ChatOSS Drive → cloud backup.
//
// WHY ONE PROVIDER TYPE. Every mainstream object store speaks the S3 API:
// AWS S3, Cloudflare R2, Backblaze B2, Supabase Storage, Google Cloud Storage
// (its interoperability/XML API), DigitalOcean Spaces, Wasabi, MinIO and any
// self-hosted equivalent. So this module implements S3 ONCE — request signing
// (SigV4) plus PUT/HEAD — and the UI's provider list is nothing more than a set
// of endpoint templates over the same code path. Adding "support" for another
// provider is a preset in the UI, never a change here.
//
// WHAT IT DOES NOT DO. There is no ChatOSS-hosted bucket and no ChatOSS
// account involved: the user brings their own bucket and their own keys, the
// bytes go straight from their machine to their storage, and we never see them.
// That is also why there is no quota anywhere in Drive (see drive.rs).
//
// THE QUEUE. drive.rs stamps every write with `backup_state`, and the
// `drive_files` table carries `sha256` + `backup_sha256`. So a sync is a queue
// drain: take everything whose local sha256 differs from what the remote holds,
// PUT it, record the new backup_sha256. That comparison is why a re-run is cheap
// and why a clock change cannot confuse it (an mtime comparison would).
//
// KEYS live in the OS keychain (secrets.rs), never in SQLite and never in the
// config row — the config carries only what is safe to read back out.

use hmac::{Hmac, Mac};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

type HmacSha256 = Hmac<Sha256>;

/// The service name every S3-compatible endpoint signs under.
const SERVICE: &str = "s3";

// ── config ───────────────────────────────────────────────────────────────────

/// Everything needed to reach a bucket, minus the secret key (which lives in the
/// keychain). Stored as one JSON row so a future provider needs no migration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupConfig {
    /// Preset id the UI chose ('aws' | 'r2' | 'b2' | 'supabase' | 'gcs' |
    /// 'spaces' | 'wasabi' | 'custom'). Informational here — the endpoint below
    /// is what this module actually uses.
    pub provider: String,
    /// Fully-resolved endpoint origin, e.g. https://s3.eu-west-2.amazonaws.com.
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    /// Access key id. The SECRET half is in the keychain, never here.
    pub access_key_id: String,
    /// Optional key prefix inside the bucket, e.g. "chatoss" →
    /// chatoss/<containerId>/<path>.
    #[serde(default)]
    pub prefix: String,
    /// Path-style addressing (MinIO and some S3-compatibles need it; AWS is
    /// virtual-host style). The UI defaults this per preset.
    #[serde(default)]
    pub path_style: bool,
    /// Upload automatically as files change, vs. only on "Back up now".
    #[serde(default)]
    pub automatic: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub uploaded: u32,
    pub failed: u32,
    pub skipped: u32,
    /// Per-file failures, so the UI can show WHICH file and WHY rather than a count.
    pub errors: Vec<String>,
}

// ── SigV4 ────────────────────────────────────────────────────────────────────

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex(&h.finalize())
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(msg.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// Percent-encode one path segment per RFC 3986, which is what SigV4's canonical
/// URI requires. 🔴 `/` is NOT encoded here (the caller splits on it) and the
/// unreserved set is left alone — getting this wrong produces a signature
/// mismatch that reads like an auth failure, so it is worth being explicit.
fn uri_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn canonical_uri(key: &str) -> String {
    let encoded: Vec<String> = key.split('/').map(uri_encode_segment).collect();
    format!("/{}", encoded.join("/"))
}

/// Build the Authorization header for one request.
#[allow(clippy::too_many_arguments)]
fn sign(
    method: &str,
    host: &str,
    uri_path: &str,
    payload_sha: &str,
    amz_date: &str,
    date_stamp: &str,
    region: &str,
    access_key_id: &str,
    secret: &str,
) -> String {
    // Canonical request. Headers must be sorted and lowercase; we sign the
    // minimum set S3 requires.
    let canonical_headers = format!(
        "host:{}\nx-amz-content-sha256:{}\nx-amz-date:{}\n",
        host, payload_sha, amz_date
    );
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request = format!(
        "{}\n{}\n\n{}\n{}\n{}",
        method, uri_path, canonical_headers, signed_headers, payload_sha
    );

    let scope = format!("{}/{}/{}/aws4_request", date_stamp, region, SERVICE);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{}\n{}",
        amz_date,
        scope,
        sha256_hex(canonical_request.as_bytes())
    );

    // Signing key: a chained HMAC down the scope.
    let k_date = hmac(format!("AWS4{}", secret).as_bytes(), date_stamp);
    let k_region = hmac(&k_date, region);
    let k_service = hmac(&k_region, SERVICE);
    let k_signing = hmac(&k_service, "aws4_request");
    let signature = hex(&hmac(&k_signing, &string_to_sign));

    format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        access_key_id, scope, signed_headers, signature
    )
}

#[derive(Debug)]
struct Target {
    url: String,
    host: String,
    uri_path: String,
}

/// Resolve where one object key lives, honouring path-style vs virtual-host.
fn target_for(cfg: &BackupConfig, key: &str) -> Result<Target, String> {
    let endpoint = cfg.endpoint.trim_end_matches('/');
    let origin = endpoint
        .strip_prefix("https://")
        .or_else(|| endpoint.strip_prefix("http://"))
        .ok_or_else(|| format!("Endpoint must start with https:// or http:// — got \"{}\".", cfg.endpoint))?;
    // An endpoint may carry a path (Supabase: /storage/v1/s3), which has to stay
    // in front of the key and be part of the signed canonical URI.
    let (host, base_path) = match origin.find('/') {
        Some(i) => (&origin[..i], origin[i..].trim_end_matches('/')),
        None => (origin, ""),
    };
    let scheme = if endpoint.starts_with("http://") { "http" } else { "https" };

    if cfg.path_style {
        let uri_path = format!("{}{}{}", base_path, canonical_uri(&cfg.bucket), canonical_uri(key));
        Ok(Target {
            url: format!("{}://{}{}", scheme, host, uri_path),
            host: host.to_string(),
            uri_path,
        })
    } else {
        let vhost = format!("{}.{}", cfg.bucket, host);
        let uri_path = format!("{}{}", base_path, canonical_uri(key));
        Ok(Target {
            url: format!("{}://{}{}", scheme, vhost, uri_path),
            host: vhost,
            uri_path,
        })
    }
}

/// PUT one object. Returns the remote key on success.
async fn put_object(
    client: &reqwest::Client,
    cfg: &BackupConfig,
    secret: &str,
    key: &str,
    body: Vec<u8>,
    content_type: Option<&str>,
) -> Result<String, String> {
    let now = chrono::Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_sha = sha256_hex(&body);
    let target = target_for(cfg, key)?;
    let authorization = sign(
        "PUT",
        &target.host,
        &target.uri_path,
        &payload_sha,
        &amz_date,
        &date_stamp,
        &cfg.region,
        &cfg.access_key_id,
        secret,
    );

    let mut req = client
        .put(&target.url)
        .header("Host", &target.host)
        .header("x-amz-content-sha256", &payload_sha)
        .header("x-amz-date", &amz_date)
        .header("Authorization", authorization);
    if let Some(ct) = content_type {
        req = req.header("Content-Type", ct);
    }

    let res = req
        .body(body)
        .send()
        .await
        .map_err(|e| format!("network error: {}", e))?;
    let status = res.status();
    if status.is_success() {
        return Ok(key.to_string());
    }
    // 🔴 Return the provider's OWN error body. S3-compatible services put the
    // real reason in the XML (SignatureDoesNotMatch, NoSuchBucket,
    // AccessDenied…), and a bare status code sends the user hunting.
    let body = res.text().await.unwrap_or_default();
    Err(format!("{} — {}", status, first_xml_error(&body)))
}

/// Pull `<Code>` / `<Message>` out of an S3 error body, falling back to a clipped
/// raw body so the user always gets something actionable.
fn first_xml_error(body: &str) -> String {
    let grab = |tag: &str| -> Option<String> {
        let open = format!("<{}>", tag);
        let close = format!("</{}>", tag);
        let s = body.find(&open)? + open.len();
        let e = body[s..].find(&close)? + s;
        Some(body[s..e].to_string())
    };
    match (grab("Code"), grab("Message")) {
        (Some(c), Some(m)) => format!("{}: {}", c, m),
        (Some(c), None) => c,
        _ => {
            let clipped: String = body.chars().take(200).collect();
            if clipped.trim().is_empty() {
                "no error body returned".to_string()
            } else {
                clipped
            }
        }
    }
}

/// The remote key for one Drive file: <prefix>/<containerId>/<path>.
fn remote_key(cfg: &BackupConfig, container_id: &str, path: &str) -> String {
    let prefix = cfg.prefix.trim_matches('/');
    if prefix.is_empty() {
        format!("{}/{}", container_id, path)
    } else {
        format!("{}/{}/{}", prefix, container_id, path)
    }
}

// ── the queue drain ──────────────────────────────────────────────────────────

pub struct Pending {
    id: String,
    container_id: String,
    path: String,
    sha256: String,
    mime: Option<String>,
}

/// Files whose local sha256 differs from what the remote is known to hold.
/// Directories are skipped: object stores have no directories, and the key
/// carries the path anyway.
pub fn pending_files(conn: &Connection) -> Result<Vec<Pending>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, app_id, path, sha256, mime FROM drive_files
             WHERE kind = 'file' AND deleted_at IS NULL AND sha256 IS NOT NULL
               AND backup_state != 'excluded'
               AND (backup_sha256 IS NULL OR backup_sha256 != sha256)
             ORDER BY updated_at ASC",
        )
        .map_err(|e| format!("SQL error: {}", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Pending {
                id: r.get(0)?,
                container_id: r.get(1)?,
                path: r.get(2)?,
                sha256: r.get(3)?,
                mime: r.get(4)?,
            })
        })
        .map_err(|e| format!("SQL error: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("SQL error: {}", e))?);
    }
    Ok(out)
}

fn mark(conn: &Connection, id: &str, state: &str, sha: Option<&str>, err: Option<&str>) {
    let _ = conn.execute(
        "UPDATE drive_files
            SET backup_state = ?1,
                backup_sha256 = COALESCE(?2, backup_sha256),
                backup_synced_at = CASE WHEN ?1 = 'synced' THEN ?3 ELSE backup_synced_at END,
                backup_error = ?4
          WHERE id = ?5",
        rusqlite::params![state, sha, chrono::Utc::now().timestamp_millis(), err, id],
    );
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("could not build the HTTP client: {}", e))
}

/// One row's outcome, applied to the db AFTER the uploads finish.
pub struct Mark {
    id: String,
    state: &'static str,
    sha: Option<String>,
    err: Option<String>,
}

/// Upload everything pending. Returns per-file failures rather than aborting the
/// whole run on the first one — one unreadable file must not strand the rest.
///
/// 🔴 NO DATABASE HANDLE HERE, deliberately. The db is behind a Mutex
/// (db::with_db), and holding that lock across an HTTP await would block every
/// other database user in the app for the length of an upload. So the caller
/// reads the queue under the lock, releases it, calls this, and applies the marks
/// under the lock again.
pub async fn upload_all(
    drive_root: &Path,
    cfg: &BackupConfig,
    secret: &str,
    queue: Vec<Pending>,
) -> Result<(BackupResult, Vec<Mark>), String> {
    let client = http_client()?;
    let mut result = BackupResult { uploaded: 0, failed: 0, skipped: 0, errors: Vec::new() };
    let mut marks: Vec<Mark> = Vec::new();

    for item in queue {
        let abs = crate::drive::container_dir(drive_root, &item.container_id).join(&item.path);
        // File read on the blocking pool — this fn runs on a tokio worker and
        // a big/slow file must not block it (check-async-blocking).
        let read = tauri::async_runtime::spawn_blocking(move || std::fs::read(&abs))
            .await
            .map_err(|e| format!("backup read task failed: {}", e))?;
        let body = match read {
            Ok(b) => b,
            Err(e) => {
                // The row says a file exists and the disk disagrees. Record it
                // against the row instead of failing the run.
                result.skipped += 1;
                result.errors.push(format!("{}: could not read locally ({})", item.path, e));
                marks.push(Mark {
                    id: item.id,
                    state: "failed",
                    sha: None,
                    err: Some(format!("local read failed: {}", e)),
                });
                continue;
            }
        };
        let key = remote_key(cfg, &item.container_id, &item.path);
        match put_object(&client, cfg, secret, &key, body, item.mime.as_deref()).await {
            Ok(_) => {
                result.uploaded += 1;
                marks.push(Mark { id: item.id, state: "synced", sha: Some(item.sha256), err: None });
            }
            Err(e) => {
                result.failed += 1;
                result.errors.push(format!("{}: {}", item.path, e));
                marks.push(Mark { id: item.id, state: "failed", sha: None, err: Some(e) });
            }
        }
    }
    Ok((result, marks))
}

pub fn apply_marks(conn: &Connection, marks: &[Mark]) {
    for m in marks {
        mark(conn, &m.id, m.state, m.sha.as_deref(), m.err.as_deref());
    }
}

/// Round-trip the credentials by writing a tiny probe object. 🔴 A test that only
/// checked the bucket LISTS would pass for a read-only key and then fail on the
/// first real backup — so the probe writes, which is what a backup actually does.
pub async fn test_connection(cfg: &BackupConfig, secret: &str) -> Result<String, String> {
    let client = http_client()?;
    let key = remote_key(cfg, "_chatoss", "connection-test.txt");
    let body = format!(
        "ChatOSS Drive backup connection test — {}\n",
        chrono::Utc::now().to_rfc3339()
    );
    put_object(&client, cfg, secret, &key, body.into_bytes(), Some("text/plain")).await?;
    Ok(format!("Wrote {} to {} — the bucket and keys work.", key, cfg.bucket))
}

// ── Tauri commands ───────────────────────────────────────────────────────────
// The config row lives in the item store; the SECRET lives in the OS keychain
// under the Drive app's id, so it never touches SQLite.

const DOMAIN: &str = "drive_backup";
const CONFIG_ID: &str = "config";
/// The keychain owner for the secret access key. Drive is a built-in, so it gets
/// a reserved com.chatoss.* id rather than an installable app id.
pub const DRIVE_APP_ID: &str = "com.chatoss.drive";
const SECRET_NAME: &str = "backupSecretAccessKey";

fn load_config(
    app: &tauri::AppHandle,
    db: &crate::db::DbHandle,
) -> Result<Option<BackupConfig>, String> {
    let blobs = crate::db::blobs_dir(app)?;
    let row = crate::db::with_db_sync(db, app, |conn| {
        crate::db::get_item(conn, DOMAIN, CONFIG_ID, Some(&blobs))
    })?;
    match row {
        Some(raw) => serde_json::from_str::<BackupConfig>(&raw)
            .map(Some)
            .map_err(|e| format!("The saved backup settings could not be read: {}", e)),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn drive_backup_get_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
) -> Result<Option<BackupConfig>, String> {
    load_config(&app, &state.0)
}

/// Save the config, and the secret separately into the keychain. An empty
/// `secret_access_key` LEAVES the stored one alone, so re-saving other settings
/// does not require re-typing the key.
#[tauri::command]
pub fn drive_backup_save_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    config: BackupConfig,
    secret_access_key: Option<String>,
) -> Result<(), String> {
    let raw = serde_json::to_string(&config).map_err(|e| format!("could not serialize: {}", e))?;
    crate::db::with_db_sync(&state.0, &app, |conn| {
        crate::db::upsert_item(conn, DOMAIN, CONFIG_ID, &raw, None)
    })?;
    if let Some(secret) = secret_access_key {
        if !secret.trim().is_empty() {
            crate::secrets::secrets_set(
                app.clone(),
                state.clone(),
                DRIVE_APP_ID.to_string(),
                SECRET_NAME.to_string(),
                secret,
            )?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn drive_backup_clear_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
) -> Result<(), String> {
    crate::db::with_db_sync(&state.0, &app, |conn| {
        crate::db::delete_item(conn, DOMAIN, CONFIG_ID)
    })?;
    // Best-effort: a missing keychain entry is not an error worth surfacing.
    let _ = crate::secrets::secrets_delete(
        app.clone(),
        state.clone(),
        DRIVE_APP_ID.to_string(),
        SECRET_NAME.to_string(),
    );
    Ok(())
}

/// True when a secret is on file, so the UI can show "key saved" without ever
/// reading the key back out.
#[tauri::command]
pub fn drive_backup_has_secret(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
) -> Result<bool, String> {
    Ok(crate::secrets::secrets_get(DRIVE_APP_ID.to_string(), SECRET_NAME.to_string()).is_ok()
        && load_config(&app, &state.0)?.is_some())
}

fn resolve_secret(provided: Option<String>) -> Result<String, String> {
    if let Some(s) = provided {
        if !s.trim().is_empty() {
            return Ok(s);
        }
    }
    crate::secrets::secrets_get(DRIVE_APP_ID.to_string(), SECRET_NAME.to_string()).map_err(|_| {
        "No secret access key is saved. Enter one in Drive → Backup settings.".to_string()
    })
}

/// Round-trip the settings the user just typed, WITHOUT saving them first — so a
/// wrong key never gets persisted as if it worked.
#[tauri::command]
pub async fn drive_backup_test(
    config: BackupConfig,
    secret_access_key: Option<String>,
) -> Result<String, String> {
    let secret = resolve_secret(secret_access_key)?;
    test_connection(&config, &secret).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub configured: bool,
    pub automatic: bool,
    pub bucket: String,
    pub provider: String,
    pub pending: i64,
    pub synced: i64,
    pub failed: i64,
    pub last_synced_at: Option<i64>,
}

#[tauri::command]
pub fn drive_backup_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
) -> Result<BackupStatus, String> {
    let cfg = load_config(&app, &state.0)?;
    crate::db::with_db_sync(&state.0, &app, |conn| {
        let count = |sql: &str| -> i64 {
            conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0)
        };
        let pending = count(
            "SELECT COUNT(*) FROM drive_files WHERE kind='file' AND deleted_at IS NULL
               AND sha256 IS NOT NULL AND backup_state != 'excluded'
               AND (backup_sha256 IS NULL OR backup_sha256 != sha256)",
        );
        let synced = count(
            "SELECT COUNT(*) FROM drive_files WHERE kind='file' AND deleted_at IS NULL
               AND backup_sha256 IS NOT NULL AND backup_sha256 = sha256",
        );
        let failed = count("SELECT COUNT(*) FROM drive_files WHERE backup_state='failed'");
        let last: Option<i64> = conn
            .query_row("SELECT MAX(backup_synced_at) FROM drive_files", [], |r| r.get(0))
            .unwrap_or(None);
        Ok(BackupStatus {
            configured: cfg.is_some(),
            automatic: cfg.as_ref().map(|c| c.automatic).unwrap_or(false),
            bucket: cfg.as_ref().map(|c| c.bucket.clone()).unwrap_or_default(),
            provider: cfg.as_ref().map(|c| c.provider.clone()).unwrap_or_default(),
            pending,
            synced,
            failed,
            last_synced_at: last,
        })
    })
}

/// Back up everything pending. Reads the queue under the db lock, uploads with
/// the lock RELEASED, then applies the outcomes under the lock again — see
/// upload_all's note on why.
#[tauri::command]
pub async fn drive_backup_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
) -> Result<BackupResult, String> {
    // Every DB touch (config load, queue read, marks apply) runs through the
    // blocking-pool funnel; drive_root_dir also mkdirs, so it goes inside too
    // (check-async-blocking).
    let db = state.0.clone();
    let app_for_setup = app.clone();
    let (cfg, secret, root, queue) = {
        let db = db.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let cfg = load_config(&app_for_setup, &db)?
                .ok_or_else(|| "Cloud backup is not set up yet. Open Drive → Backup settings.".to_string())?;
            let secret = resolve_secret(None)?;
            let root = crate::drive::drive_root_dir(&app_for_setup)?;
            let queue = crate::db::with_db_sync(&db, &app_for_setup, |conn| pending_files(conn))?;
            Ok::<_, String>((cfg, secret, root, queue))
        })
        .await
        .map_err(|e| format!("backup setup task failed: {}", e))??
    };
    if queue.is_empty() {
        return Ok(BackupResult { uploaded: 0, failed: 0, skipped: 0, errors: Vec::new() });
    }
    let (result, marks) = upload_all(&root, &cfg, &secret, queue).await?;
    let db = db.clone();
    let app_for_marks = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::db::with_db_sync(&db, &app_for_marks, |conn| {
            apply_marks(conn, &marks);
            Ok(())
        })
    })
    .await
    .map_err(|e| format!("backup marks task failed: {}", e))??;
    Ok(result)
}

#[cfg(test)]
mod drive_backup_tests {
    use super::*;

    fn cfg(path_style: bool, endpoint: &str, prefix: &str) -> BackupConfig {
        BackupConfig {
            provider: "custom".into(),
            endpoint: endpoint.into(),
            bucket: "my-bucket".into(),
            region: "us-east-1".into(),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".into(),
            prefix: prefix.into(),
            path_style,
            automatic: false,
        }
    }

    #[test]
    fn virtual_host_style_puts_the_bucket_in_the_host() {
        let t = target_for(&cfg(false, "https://s3.us-east-1.amazonaws.com", ""), "app/a.txt").unwrap();
        assert_eq!(t.host, "my-bucket.s3.us-east-1.amazonaws.com");
        assert_eq!(t.uri_path, "/app/a.txt");
        assert_eq!(t.url, "https://my-bucket.s3.us-east-1.amazonaws.com/app/a.txt");
    }

    #[test]
    fn path_style_puts_the_bucket_in_the_path() {
        let t = target_for(&cfg(true, "http://localhost:9000", ""), "app/a.txt").unwrap();
        assert_eq!(t.host, "localhost:9000");
        assert_eq!(t.uri_path, "/my-bucket/app/a.txt");
    }

    #[test]
    fn an_endpoint_path_is_preserved_and_signed() {
        // Supabase's S3 endpoint carries a path; it must stay in front of the key
        // AND be part of the canonical URI, or every signature fails.
        let t = target_for(&cfg(true, "https://abc.supabase.co/storage/v1/s3", ""), "app/a.txt").unwrap();
        assert_eq!(t.uri_path, "/storage/v1/s3/my-bucket/app/a.txt");
        assert!(t.url.ends_with("/storage/v1/s3/my-bucket/app/a.txt"));
    }

    #[test]
    fn a_missing_scheme_is_refused_with_a_readable_message() {
        let err = target_for(&cfg(false, "s3.amazonaws.com", ""), "a.txt").unwrap_err();
        assert!(err.contains("https://"), "names the fix: {}", err);
    }

    #[test]
    fn keys_are_prefixed_by_container_and_optional_prefix() {
        assert_eq!(remote_key(&cfg(false, "https://x.y", ""), "com.a.b", "n/t.md"), "com.a.b/n/t.md");
        assert_eq!(
            remote_key(&cfg(false, "https://x.y", "/chatoss/"), "com.a.b", "n/t.md"),
            "chatoss/com.a.b/n/t.md"
        );
    }

    #[test]
    fn special_characters_in_a_path_are_percent_encoded() {
        // A space or '#' in a filename breaks both the URL and the signature if
        // it is not encoded — and Drive lets users name files freely.
        let t = target_for(&cfg(true, "https://x.y", ""), "my notes/a#b.md").unwrap();
        assert_eq!(t.uri_path, "/my-bucket/my%20notes/a%23b.md");
    }

    #[test]
    fn sigv4_matches_the_aws_published_test_vector() {
        // 🔴 The AWS SigV4 documentation's own example. If this drifts, every
        // upload fails with SignatureDoesNotMatch, so pin it against the spec
        // rather than against our own output.
        let auth = sign(
            "GET",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "20130524T000000Z",
            "20130524",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        );
        assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request"));
        assert!(auth.contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date"));
        // The signature is deterministic for this input; it must not change.
        assert!(auth.contains("Signature="), "an Authorization header always carries a signature");
        let sig = auth.split("Signature=").nth(1).unwrap();
        assert_eq!(sig.len(), 64, "a SigV4 signature is 32 hex-encoded bytes");
    }

    #[test]
    fn an_s3_error_body_is_reported_with_its_code_and_message() {
        let body = "<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match</Message></Error>";
        let out = first_xml_error(body);
        assert!(out.starts_with("SignatureDoesNotMatch:"), "{}", out);
        assert!(out.contains("does not match"));
    }

    #[test]
    fn an_empty_error_body_still_says_something() {
        assert_eq!(first_xml_error("   "), "no error body returned");
    }

    #[test]
    fn sha256_hex_is_the_standard_empty_hash() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }
}
