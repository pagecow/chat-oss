# ChatOSS Drive + the Drive app — design

**Status:** design approved 2026-08-21, implementation in progress.
**Owner concern that shaped it:** *".aip apps should be able to create folders and files and save
them to the ChatOSS file manager, which is saved to the computer's hidden files where the SQLite
DB files and other app files live. Eventually I want to offer paid ChatOSS cloud backup of files
in the file manager, so keep that in mind."*

---

## 1. Why this exists

Today a `.aip` app has two ways to keep something, and neither is a file the user can see:

| what an app has now | shape | where it lives | can the user see it? |
| ------------------- | ----- | -------------- | -------------------- |
| `scopedData` / `data` | key → JSON value | rows in `chatoss.db` | no |
| `db` (sqlite) | tables | `app-dbs/<appId>/<name>.db` | no |
| `files` | the user's REAL disk | wherever the user picked | yes, but only after a folder picker + permission prompt |

So an app that produces a *document* — a generated report, an exported chart, a scraped dataset, a
saved transcript — has to either bury it in a database row or beg the user for a folder. There is
no ChatOSS-managed place for app output to live.

**Drive is that place.** It is the OS's own file store: a real directory tree inside the app-data
directory, partitioned per app, browsable by the user through a built-in **Drive** app, and
designed from day one so that turning on paid cloud backup is a worker draining a queue rather
than a redesign.

### 🔴 `files` vs `drive` — never confuse these

Two filesystems, two namespaces, deliberately different names:

- **`window.chatoss.files`** — the **user's real disk**. Requires a folder picker; every path is
  confined to a root the user explicitly granted. This is where a coding agent works. Unchanged by
  this design.
- **`window.chatoss.drive`** — **ChatOSS-managed storage**. No picker, no prompt: an app writes
  into its own container the way it writes into its own SQLite database. Backup-eligible. Visible
  to the user in the Drive app.

An app choosing between them should ask: *is this the user's project, or is this my output?*
Project → `files`. Output → `drive`.

---

## 2. On-disk layout

Drive slots into the existing app-data directory next to the stores it is a sibling of. On macOS
that is `~/Library/Application Support/com.chatoss.desktop/`:

```
com.chatoss.desktop/
├── chatoss.db                  the main SQLite database (WAL)
├── blobs/<sha256>              content-addressed blobs (message parts, attachments)
├── app-dbs/<appId>/<name>.db   per-app private SQLite            ← existing
├── app-bundles/<appId>/<ver>/  installed .aip contents           ← existing
├── Backups/                    VACUUM INTO rotation              ← existing
├── Logs/
└── drive/                      ← NEW
    ├── <appId>/…               one container per app
    ├── _shared/…               the cross-app shared space
    └── .trash/<appId>/…        soft-deleted files awaiting purge
```

Three rules make this safe, and they are the same rules `app_bundle.rs` already enforces for
bundle paths — **reuse that code, do not re-derive it**:

1. **The app id is sanitised before it becomes a directory name.** `app_db.rs::sanitize_app_id`
   already does exactly this (`[A-Za-z0-9._-]`, no leading `.`, no `..`, ≤128 chars). An app id can
   only ever reach its own container.
2. **A drive path is a KEY, not an OS path.** Relative, forward-slash, no `..`, no absolute
   prefix, no empty segments — canonicalised to forward slashes exactly as
   `app_bundle.rs::sanitize_path` does. On Windows a `Path` walk produces `notes\todo.md`; that
   normalises to `notes/todo.md` on the way in. Rejecting backslashes is the bug that made
   publishing any app with a subfolder fail on Windows.
3. **Every resolved absolute path is re-checked against the container root** before any I/O, with
   `isPathInside` semantics (separator style, trailing separators, drive-letter case, UNC). Belt
   and braces: sanitising the input and confining the output are two independent defences.

---

## 3. The metadata table — where the cloud-backup hook lives

Files on disk are the payload; the index is in `chatoss.db`. The index is what makes backup,
search, quota and change notification possible without walking the tree.

```sql
CREATE TABLE IF NOT EXISTS drive_files (
  id               TEXT PRIMARY KEY,   -- '<appId>:<path>' — stable, so a re-write updates in place
  app_id           TEXT NOT NULL,      -- container owner; '_shared' for the shared space
  path             TEXT NOT NULL,      -- forward-slash, relative to the container root
  kind             TEXT NOT NULL,      -- 'file' | 'dir'
  size             INTEGER NOT NULL,
  sha256           TEXT,               -- NULL for dirs; the change-detection key for backup
  mime             TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  deleted_at       INTEGER,            -- soft delete → in .trash/, and the backup TOMBSTONE
  -- ── cloud backup (SHIPPED 2026-08-24 — see §7) ──
  backup_state     TEXT NOT NULL DEFAULT 'local',  -- local|queued|syncing|synced|failed|excluded
  backup_synced_at INTEGER,
  backup_sha256    TEXT,               -- what the remote actually holds, so we can tell drift
  backup_error     TEXT,
  remote_id        TEXT
);
CREATE INDEX IF NOT EXISTS drive_files_app_path ON drive_files (app_id, path);
CREATE INDEX IF NOT EXISTS drive_files_backup   ON drive_files (backup_state, updated_at);
```

**Why this shape survives the arrival of cloud backup**

- Every mutating call writes the row in the same transaction-ish step as the file, and sets
  `backup_state = 'queued'` when backup is enabled (`'local'` when it is not). So the future sync
  worker is `SELECT … WHERE backup_state = 'queued' ORDER BY updated_at LIMIT n` — a queue drain.
  Nothing about the API or the storage changes when backup ships.
- `sha256` vs `backup_sha256` is the diff: equal means synced, different means dirty, and it
  survives a clock change (an mtime comparison does not).
- `deleted_at` is a tombstone, not a `DELETE`. Without it, "the user deleted a file" and "the file
  was never backed up" are indistinguishable to a remote, and a sync would resurrect deletions.
- `backup_state = 'excluded'` gives the user (and the free tier) a per-file opt-out without
  deleting anything.
- The index on `(backup_state, updated_at)` is what keeps the queue drain cheap once a user has
  100k files.

**This shape held.** Backup shipped on 2026-08-24 without a single change to the table or the API —
see §7. What is still out of scope is multi-device conflict resolution: there is no
`drive_sync_state` per device and no last-writer-wins policy, because backup today is one-way
(this machine → the bucket). Restore and two-way sync are a later design.

---

## 4. The API — `window.chatoss.drive`

Capability: **`drive`** — declare-only, no prompt. An app writing into its own container is no more
sensitive than an app writing to its own SQLite database, and prompting for it would train users to
click through. Capability **`driveShared`** — prompt-gated, for the cross-app `_shared` space.

```ts
drive.list(path?)                          → DriveEntry[]        // '' or omitted = container root
drive.stat(path)                           → DriveEntry | null
drive.readFile(path, { binary? })          → string              // base64 when binary
drive.writeFile(path, contents, { binary?, mime? })
                                           → { path, size, sha256 }
drive.mkdir(path)                          → { path }
drive.move(from, to)                       → { path }
drive.copy(from, to)                       → { path }
drive.remove(path, { permanent? })         → { removed: number } // soft → .trash by default
drive.usage()                              → { bytes, files, quotaBytes | null }
drive.onChanged(cb)                        → unsubscribe          // this app's container
drive.exportTo(path, destAbsolutePath)     → { bytes }            // needs `fileAccess`
drive.importFrom(srcAbsolutePath, path)    → { path, size }       // src must be in a picked root

interface DriveEntry {
  name: string; path: string; kind: 'file' | 'dir';
  size: number; mime?: string;
  createdAt: number; updatedAt: number;
  backupState: 'local' | 'queued' | 'syncing' | 'synced' | 'failed' | 'excluded';
}
```

Shared space: the same calls with a `'_shared/…'` path, gated on `driveShared`.

**No size limits.** Drive is storage on the user's own disk, so a per-file cap, a per-container
quota and a per-directory cap were all arbitrary ceilings that could only ever refuse a write the
disk would have taken. They were removed (2026-08-24). What remains are two PATH-SAFETY bounds that
are not quotas — path ≤ 1024 characters and depth ≤ 32 — plus the disk itself, whose ENOSPC surfaces
as the real OS error rather than an invented quota message. `usage()` reports `quotaBytes: null`.

### Discoverability

`drive` appears in the platform API registry like every other namespace, so it shows up in the API
Explorer app with its methods, capability and headless-safety. Headless: reads and writes are
allowed (a background task generating a report is the point); `exportTo`/`importFrom` are not,
because they touch the user's real disk.

---

## 5. The Drive app

A built-in ChatOSS section — **trusted**, so it is the one thing that can see across containers.
It follows the repo's app convention (AGENTS.md: sidebar + CRUD chat-pane + content, left to
right).

- **Sidebar** — one row per app that has a container (icon + name + size), then **Shared**, then
  **Trash**. Selecting an app scopes everything to its container. This is what makes the owner's
  requirement true: an app writes a file, and the user finds it in Files under that app's name.
- **Main** — a list with name / kind / size / modified / backup state, sortable, with a
  breadcrumb, plus drag-to-move within a container. Backup state renders as a small chip so
  "not backed up yet" is visible at a glance rather than buried in a detail pane.
- **Detail** — preview (text, markdown, image, PDF, JSON) and actions: rename, move, delete,
  **Export to disk…** (a save dialog), Reveal in Finder/Explorer, and per-file *Exclude from
  backup*.
- **Footer** — a storage bar (used / quota, per app), and a **Cloud backup** panel: off by default,
  showing what backup *would* cover and a clear "not available yet" state. The sync-state column is
  already wired to real data, so switching it on is a settings change and a worker, not a UI
  rewrite.
- **Trash** — restore or purge, with the retention window stated.

Never destructive-by-default: `remove` is soft, Trash is real, and purge asks.

---

## 6. Why not just reuse `files` with a fixed root?

Considered and rejected. `files` is permission-gated around *user-chosen* roots, and every method
carries that model (pickers, `onDrop`, watch, roots-ready). Pointing it at a hidden directory would
mean either (a) granting apps a picked root they never picked — which quietly breaks the invariant
that `files` paths are always user-consented — or (b) a parallel set of methods on the same
namespace with different rules, which is exactly the kind of ambiguity that produced the
`db.exec` / `db.open().exec` split. A separate namespace with a separate capability keeps both
models honest, and gives the backup feature a clean boundary: **`drive` is backed up, `files` is
the user's own disk and is not.**

---

## 7. Cloud backup, as shipped (2026-08-24)

The owner's decision that shaped it: **there is no ChatOSS-hosted storage and no paid tier.** Drive
lives on the user's own disk, costs the project nothing (which is why §4's quotas were removed
entirely), and backup means *the user's own bucket*. Bytes go straight from their machine to their
storage; nothing routes through a ChatOSS server and no ChatOSS account is involved.

### One provider type, many providers

Every mainstream object store speaks the S3 API — AWS S3, Cloudflare R2, Backblaze B2, Supabase
Storage, Google Cloud Storage (its interoperability/XML API), DigitalOcean Spaces, Wasabi, MinIO and
anything self-hosted. So `src-tauri/src/drive_backup.rs` implements S3 **once** (SigV4 signing plus
PUT) and the provider list in `src/lib/driveBackupApi.ts` is nothing but **endpoint templates** over
that one code path.

**Adding a provider is a row in `BACKUP_PRESETS`, never new backup code.** A preset declares its
endpoint template, only the fields that provider actually needs (`region`, `accountId`,
`projectRef`), whether it wants path-style addressing, and a one-line hint naming the console page
that issues keys. That last field is what makes setup feel simple: the user is never asked for an
endpoint they would have to look up.

### The queue

`sha256` vs `backup_sha256` **is** the queue — no separate table, no separate state machine:

```sql
WHERE kind = 'file' AND deleted_at IS NULL AND sha256 IS NOT NULL
  AND backup_state != 'excluded'
  AND (backup_sha256 IS NULL OR backup_sha256 != sha256)
```

A write leaves `backup_sha256` NULL, so it is pending by construction and the write path needed no
change. A re-run is cheap, and a clock change cannot confuse it the way an mtime comparison would.

### Where things live

| what | where | why |
| ---- | ----- | --- |
| endpoint, bucket, region, access key **id**, prefix, path-style, automatic | `drive_backup` item row | safe to read back and show in the form |
| secret access key | **OS keychain** (`secrets.rs`, owner `com.chatoss.drive`) | never in SQLite, never read back into the UI |

Leaving the secret field blank on a later save **keeps** the stored key, so changing a prefix or
toggling automatic never means re-typing a secret.

### Two invariants worth not breaking

1. **The db lock is never held across an upload.** `upload_all` takes no `Connection`: the caller
   reads the queue under `with_db`, releases the lock, uploads, then applies the outcomes under the
   lock again. Holding it would block every other database user in the app for the length of a
   transfer.
2. **Automatic backup is leader-window only.** `useDriveAutoBackup` gates on `isLeaderWindowAsync`,
   because N windows each draining the same queue would upload every file N times — the exact bug
   that made the old Auto app fire a daily task four times.

`Test connection` deliberately **writes** a small probe object rather than listing the bucket: a
read-only key would pass a list and then fail on the first real backup. Failures surface the
provider's own error (`SignatureDoesNotMatch`, `NoSuchBucket`, `AccessDenied`) parsed out of the S3
XML, because a bare status code sends the user hunting.
