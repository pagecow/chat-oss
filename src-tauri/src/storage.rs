//! Disk-use visibility and scratch garbage collection.
//!
//! ## Why this exists
//!
//! ChatOSS puts a lot of disposable data inside a project: a worktree per chat and per reviewed PR
//! (each with its own `node_modules` / `DerivedData` / `target`), and `tmp/scratch/` — the folder the
//! engine tells agents to use for "logs, captures, intermediate artifacts". Nothing measured any of it,
//! and nothing expired the scratch folder, so one real project reached ~36 GB of it without the user ever
//! being told where the space went. Two commands fix the blind half:
//!
//! * `path_sizes` — how big is this folder? (The Worktrees page shows a size per row and a total.)
//! * `scratch_prune` — delete the entries of `<project>/tmp/scratch` that nothing has touched for N days.
//!
//! ## The rules that make a recursive delete safe
//!
//! * **Confined.** `scratch_prune` takes a project root and resolves `tmp/scratch` through the crate's
//!   `confine_to_root`, which canonicalizes the target — a `tmp/scratch` that is a symlink out of the
//!   project is refused, not followed.
//! * **Only children are deleted, never the scratch folder itself**, and only its DIRECT children as
//!   whole units: an entry (file or folder) goes only if every file inside it is older than the cutoff,
//!   so a build that is still writing into a month-old `DerivedData` keeps it alive.
//! * **Symlinks are never followed.** A symlinked entry is removed as a link; the walk never descends
//!   through one, so a link to `~` or `/` cannot make the prune (or the size) wander out.
//! * **Bounded.** The size walk stops at a wall-clock budget and an entry cap and says it was
//!   `truncated`, rather than hanging the app on a pathological tree.
//! * **Off the async workers.** Every walk runs in `spawn_blocking` (scripts/check-async-blocking.mjs).

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

/// One `path_sizes` call shares this budget across all the paths it was given.
const CALL_BUDGET: Duration = Duration::from_secs(40);
/// A single tree is abandoned (and reported `truncated`) past this many entries.
const MAX_ENTRIES: u64 = 4_000_000;
/// `scratch_prune` lists at most this many removed entries back (the counts are always exact).
const MAX_LISTED: usize = 50;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PathSize {
    pub path: String,
    /// Bytes on disk (allocated blocks on Unix, like `du`; file length on Windows). None = missing/unreadable.
    pub bytes: Option<u64>,
    pub entries: u64,
    /// The walk hit the time or entry budget — `bytes` is a lower bound.
    pub truncated: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScratchEntry {
    pub name: String,
    pub bytes: u64,
}

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScratchPruneResult {
    /// `<project>/tmp/scratch` exists.
    pub exists: bool,
    pub dry_run: bool,
    /// The entries removed (or, for a dry run, that WOULD be) — capped at 50, see `removed_count`.
    pub removed: Vec<ScratchEntry>,
    pub removed_count: u64,
    pub removed_bytes: u64,
    pub kept_count: u64,
    pub kept_bytes: u64,
}

/// What a walk found.
#[derive(Default)]
struct Walk {
    bytes: u64,
    entries: u64,
    /// The newest `last_touched` of any NON-directory in the tree (a directory's own clock only moves when an
    /// entry is added or removed, so it says nothing about whether the files inside are in use).
    newest_file: Option<SystemTime>,
    /// Stopped early: `stop_if_newer_than` was exceeded.
    found_newer: bool,
    /// Stopped early: the time or entry budget ran out.
    truncated: bool,
}

/// When anything last happened to this file or folder: the newest of its modification time, its creation time
/// (where the OS records one) and — on Unix — its inode change time.
///
/// 🔴 mtime ALONE IS A CLOCK ANYONE CAN SET. `tar x`, `unzip`, `cp -p`, `rsync -t` and `git checkout` of an old blob
/// all write a brand-new file with an OLD mtime, and a prune that trusted it would delete a file seconds after an
/// agent put it there. `ctime` cannot be backdated (setting an mtime is itself a change, so it bumps ctime to now), and
/// a creation time is when the file was really made, so the newest of the three is "when did this last exist in this
/// form". The cost of being wrong the other way is only a file that lives a little longer.
fn last_touched(md: &fs::Metadata) -> Option<SystemTime> {
    let mut newest = md.modified().ok();
    let mut consider = |candidate: Option<SystemTime>| {
        if let Some(c) = candidate {
            if newest.map_or(true, |n| c > n) {
                newest = Some(c);
            }
        }
    };
    consider(md.created().ok());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let secs = md.ctime();
        if secs >= 0 {
            consider(Some(SystemTime::UNIX_EPOCH + Duration::new(secs as u64, md.ctime_nsec().clamp(0, 999_999_999) as u32)));
        }
    }
    newest
}

#[cfg(unix)]
fn allocated_bytes(md: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    md.blocks().saturating_mul(512)
}

#[cfg(not(unix))]
fn allocated_bytes(md: &fs::Metadata) -> u64 {
    md.len()
}

/// Walk `root` without following symlinks, summing sizes. `stop_if_newer_than` (the scratch prune's age
/// test) ends the walk the moment any file is newer than the cutoff — the entry is in use, so its exact
/// size is not worth the time.
fn walk_tree(root: &Path, deadline: Instant, stop_if_newer_than: Option<SystemTime>) -> Walk {
    let mut walk = Walk::default();
    let root_md = match fs::symlink_metadata(root) {
        Ok(md) => md,
        Err(_) => return walk,
    };
    if !root_md.is_dir() {
        // A file — or a symlink, which counts as the link itself and is never followed.
        walk.entries = 1;
        walk.bytes = allocated_bytes(&root_md);
        walk.newest_file = last_touched(&root_md);
        if let (Some(cutoff), Some(m)) = (stop_if_newer_than, walk.newest_file) {
            walk.found_newer = m > cutoff;
        }
        return walk;
    }
    #[cfg(unix)]
    let mut seen_links: std::collections::HashSet<(u64, u64)> = std::collections::HashSet::new();
    let mut stack = vec![root.to_path_buf()];
    let mut saw_file = false;
    while let Some(dir) = stack.pop() {
        let read = match fs::read_dir(&dir) {
            Ok(read) => read,
            Err(_) => continue,
        };
        for entry in read.flatten() {
            walk.entries += 1;
            if walk.entries > MAX_ENTRIES || Instant::now() > deadline {
                walk.truncated = true;
                return walk;
            }
            // `DirEntry::file_type` / `metadata` do NOT traverse a symlink.
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                stack.push(entry.path());
                continue;
            }
            let md = match entry.metadata() {
                Ok(md) => md,
                Err(_) => continue,
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                // A hard-linked file (pnpm's store, ccache) is one set of blocks however many names it has.
                if md.nlink() > 1 && !seen_links.insert((md.dev(), md.ino())) {
                    saw_file = true;
                    continue;
                }
            }
            walk.bytes = walk.bytes.saturating_add(allocated_bytes(&md));
            saw_file = true;
            if let Some(touched) = last_touched(&md) {
                if walk.newest_file.map_or(true, |n| touched > n) {
                    walk.newest_file = Some(touched);
                }
                if let Some(cutoff) = stop_if_newer_than {
                    if touched > cutoff {
                        walk.found_newer = true;
                        return walk;
                    }
                }
            }
        }
    }
    if !saw_file {
        // An empty tree: the folder's own clock is the only one there is.
        walk.newest_file = last_touched(&root_md);
        if let (Some(cutoff), Some(m)) = (stop_if_newer_than, walk.newest_file) {
            walk.found_newer = m > cutoff;
        }
    }
    walk
}

fn size_one(path: &str, deadline: Instant) -> PathSize {
    let p = Path::new(path);
    if fs::symlink_metadata(p).is_err() {
        return PathSize { path: path.to_string(), bytes: None, entries: 0, truncated: false };
    }
    if Instant::now() > deadline {
        return PathSize { path: path.to_string(), bytes: None, entries: 0, truncated: true };
    }
    let walk = walk_tree(p, deadline, None);
    PathSize { path: path.to_string(), bytes: Some(walk.bytes), entries: walk.entries, truncated: walk.truncated }
}

/// How much disk each of these folders uses. Read-only; never follows a symlink; bounded in time.
/// Returns one entry per input path, in order.
#[tauri::command]
pub async fn path_sizes(paths: Vec<String>) -> Result<Vec<PathSize>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + CALL_BUDGET;
        paths.iter().map(|p| size_one(p, deadline)).collect::<Vec<_>>()
    })
    .await
    .map_err(|e| format!("path_sizes task failed: {}", e))
}

/// The core of `scratch_prune`, on an already-resolved scratch directory.
fn prune_scratch_dir(scratch: &Path, older_than: Duration, dry_run: bool, now: SystemTime) -> ScratchPruneResult {
    let mut result = ScratchPruneResult { exists: true, dry_run, ..Default::default() };
    let cutoff = now.checked_sub(older_than).unwrap_or(SystemTime::UNIX_EPOCH);
    let read = match fs::read_dir(scratch) {
        Ok(read) => read,
        Err(_) => return result,
    };
    // One shared budget for the whole prune; an entry the budget cannot judge is KEPT.
    let deadline = Instant::now() + Duration::from_secs(60);
    for entry in read.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let walk = walk_tree(&path, deadline, Some(cutoff));
        let stale = !walk.found_newer && !walk.truncated && walk.newest_file.is_some_and(|m| m <= cutoff);
        if !stale {
            result.kept_count += 1;
            result.kept_bytes = result.kept_bytes.saturating_add(walk.bytes);
            continue;
        }
        let removed_ok = if dry_run {
            true
        } else {
            // A symlink (even one pointing at a directory) is removed as a link; a real directory with
            // remove_dir_all, which does not follow symlinks inside it.
            match fs::symlink_metadata(&path) {
                Ok(md) if md.is_dir() => fs::remove_dir_all(&path).is_ok(),
                Ok(_) => fs::remove_file(&path).is_ok(),
                Err(_) => false,
            }
        };
        if removed_ok {
            result.removed_count += 1;
            result.removed_bytes = result.removed_bytes.saturating_add(walk.bytes);
            if result.removed.len() < MAX_LISTED {
                result.removed.push(ScratchEntry { name, bytes: walk.bytes });
            }
        } else {
            result.kept_count += 1;
            result.kept_bytes = result.kept_bytes.saturating_add(walk.bytes);
        }
    }
    result
}

/// Delete the entries of `<root>/tmp/scratch` that nothing has touched for `older_than_days`.
/// `dry_run` reports what would go without removing anything.
#[tauri::command]
pub async fn scratch_prune(root: String, older_than_days: u32, dry_run: Option<bool>) -> Result<ScratchPruneResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = crate::canonical_project_root(&root)?;
        let scratch = root_canon.join("tmp").join("scratch");
        if fs::symlink_metadata(&scratch).is_err() {
            return Ok(ScratchPruneResult { exists: false, dry_run: dry_run.unwrap_or(false), ..Default::default() });
        }
        // Canonicalizes, so a `tmp/scratch` that is a symlink out of the project is refused here.
        let confined = crate::confine_to_root(&root_canon, "tmp/scratch")?;
        if confined != scratch {
            return Err("SCRATCH_REDIRECTED: tmp/scratch does not resolve to a folder inside the project, so it was left alone.".to_string());
        }
        let days = older_than_days.max(1) as u64;
        Ok(prune_scratch_dir(&confined, Duration::from_secs(days * 86_400), dry_run.unwrap_or(false), SystemTime::now()))
    })
    .await
    .map_err(|e| format!("scratch_prune task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// A unique temp directory, removed on drop.
    struct Tmp(std::path::PathBuf);
    impl Tmp {
        fn new() -> Tmp {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("chatoss-storage-test-{}-{}-{}", std::process::id(), n, nanos));
            fs::create_dir_all(&dir).unwrap();
            // Canonical, so comparisons with canonicalized results hold (macOS /var → /private/var).
            Tmp(fs::canonicalize(&dir).unwrap())
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, bytes: usize) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![b'x'; bytes]).unwrap();
    }

    const DAY: u64 = 86_400;

    /// A clock `days` after the files in a test were written. A file can no longer be made to LOOK old by backdating its
    /// mtime — that is the point of `last_touched` (setting an mtime bumps the ctime to now) — so the tests move the clock
    /// forward instead, and make a file look RECENT by giving it an mtime just before that clock.
    fn clock(days: u64) -> SystemTime {
        SystemTime::now() + Duration::from_secs(days * DAY)
    }

    /// Give a FILE an mtime of `when` (directories cannot be opened portably, and the walk ignores their clocks anyway).
    fn touch_at(path: &Path, when: SystemTime) {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(when).unwrap();
    }

    fn far() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn sizes_a_tree_and_reports_missing_paths() {
        let tmp = Tmp::new();
        write(&tmp.path().join("a/one.bin"), 40_000);
        write(&tmp.path().join("a/b/two.bin"), 70_000);
        let sized = size_one(tmp.path().join("a").to_str().unwrap(), far());
        let bytes = sized.bytes.expect("an existing folder has a size");
        // Allocated blocks round each file UP to the block size, so the total is at least the logical size
        // and at most a block or two more per file.
        assert!(bytes >= 110_000, "counts both files (got {bytes})");
        assert!(bytes <= 110_000 + 2 * 16_384, "and not much more (got {bytes})");
        assert!(sized.entries >= 3, "files and the sub-folder are counted as entries");
        assert!(!sized.truncated);
        let missing = size_one(tmp.path().join("nope").to_str().unwrap(), far());
        assert_eq!(missing.bytes, None, "a path that does not exist has no size, not zero");
        let single = size_one(tmp.path().join("a/one.bin").to_str().unwrap(), far());
        assert!(single.bytes.unwrap() >= 40_000, "a single file is sized too");
    }

    #[test]
    fn a_blown_budget_is_reported_not_hung() {
        let tmp = Tmp::new();
        for i in 0..50 {
            write(&tmp.path().join(format!("d/f{i}")), 10);
        }
        let expired = Instant::now() - Duration::from_secs(1);
        let sized = size_one(tmp.path().join("d").to_str().unwrap(), expired);
        assert!(sized.truncated, "an exhausted budget says so");
    }

    #[cfg(unix)]
    #[test]
    fn hard_links_count_once_and_symlinks_are_never_followed() {
        let tmp = Tmp::new();
        write(&tmp.path().join("tree/original.bin"), 100_000);
        fs::hard_link(tmp.path().join("tree/original.bin"), tmp.path().join("tree/second-name.bin")).unwrap();
        // A symlink out to a big folder must contribute nothing.
        write(&tmp.path().join("outside/huge.bin"), 5_000_000);
        std::os::unix::fs::symlink(tmp.path().join("outside"), tmp.path().join("tree/link-to-outside")).unwrap();
        let sized = size_one(tmp.path().join("tree").to_str().unwrap(), far());
        let bytes = sized.bytes.unwrap();
        assert!(bytes >= 100_000, "the file is counted");
        assert!(bytes < 200_000, "but its second hard link is not counted again (got {bytes})");
        assert!(bytes < 1_000_000, "and the symlink to a 5 MB folder is not followed (got {bytes})");
    }

    #[test]
    fn prune_removes_only_entries_whose_every_file_is_old() {
        let tmp = Tmp::new();
        let scratch = tmp.path().join("tmp/scratch");
        // Everything below is judged 40 days after it was written; "recent" files get an mtime a day before that clock.
        let now = clock(40);
        let yesterday = now - Duration::from_secs(DAY);
        write(&scratch.join("old-log.txt"), 1_000);
        write(&scratch.join("new-log.txt"), 1_000);
        touch_at(&scratch.join("new-log.txt"), yesterday);
        // A folder of old files is stale…
        write(&scratch.join("old-dir/a.bin"), 2_000);
        write(&scratch.join("old-dir/deep/b.bin"), 2_000);
        // …but one file touched recently keeps the WHOLE folder (a build still writing into old DerivedData).
        write(&scratch.join("busy-dir/old.bin"), 2_000);
        write(&scratch.join("busy-dir/sub/fresh.bin"), 2_000);
        touch_at(&scratch.join("busy-dir/sub/fresh.bin"), yesterday);
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * DAY), false, now);
        assert!(result.exists);
        assert_eq!(result.removed_count, 2, "the old file and the all-old folder go: {:?}", result.removed);
        assert_eq!(result.kept_count, 2, "the new file and the busy folder stay");
        assert!(!scratch.join("old-log.txt").exists());
        assert!(!scratch.join("old-dir").exists());
        assert!(scratch.join("new-log.txt").exists());
        assert!(scratch.join("busy-dir/old.bin").exists(), "an old file inside a busy folder is NOT deleted on its own");
        assert!(scratch.exists(), "the scratch folder itself is never removed");
        assert!(result.removed_bytes >= 5_000, "what was freed is reported ({})", result.removed_bytes);
        let names: Vec<&str> = result.removed.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"old-log.txt") && names.contains(&"old-dir"));
    }

    #[test]
    fn a_file_whose_mtime_was_restored_to_an_old_date_is_still_new() {
        // `tar x`, `unzip`, `cp -p`, `rsync -t`: a brand-new file that carries its source's OLD mtime.
        let tmp = Tmp::new();
        let scratch = tmp.path().join("tmp/scratch");
        let ancient = SystemTime::now() - Duration::from_secs(400 * DAY);
        write(&scratch.join("extracted.log"), 1_000);
        write(&scratch.join("unpacked/a.bin"), 1_000);
        touch_at(&scratch.join("extracted.log"), ancient);
        touch_at(&scratch.join("unpacked/a.bin"), ancient);
        let md = fs::metadata(scratch.join("extracted.log")).unwrap();
        assert!(md.modified().unwrap() < SystemTime::now() - Duration::from_secs(300 * DAY), "setup: the mtime says it is ancient");
        assert!(
            last_touched(&md).unwrap() > SystemTime::now() - Duration::from_secs(DAY),
            "but the file was made a moment ago, and last_touched says so"
        );
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * DAY), false, SystemTime::now());
        assert_eq!(result.removed_count, 0, "nothing is deleted seconds after it was put there: {:?}", result.removed);
        assert!(scratch.join("extracted.log").exists() && scratch.join("unpacked/a.bin").exists());
        // …and both age out like any other file once enough real time has passed.
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * DAY), false, clock(30));
        assert_eq!(result.removed_count, 2, "after a month they go: {:?}", result.removed);
    }

    #[test]
    fn a_dry_run_removes_nothing_but_reports_the_same_plan() {
        let tmp = Tmp::new();
        let scratch = tmp.path().join("tmp/scratch");
        write(&scratch.join("old.txt"), 1_000);
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * DAY), true, clock(40));
        assert!(result.dry_run);
        assert_eq!(result.removed_count, 1, "it says it WOULD remove one");
        assert!(scratch.join("old.txt").exists(), "and removed nothing");
    }

    #[test]
    fn an_empty_old_folder_is_judged_by_its_own_mtime_and_a_fresh_one_is_kept() {
        let tmp = Tmp::new();
        let scratch = tmp.path().join("tmp/scratch");
        fs::create_dir_all(scratch.join("empty-new")).unwrap();
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * 86_400), false, SystemTime::now());
        assert_eq!(result.removed_count, 0, "a just-created empty folder is not stale");
        // Judged 100 days in the future, everything is stale.
        let later = SystemTime::now() + Duration::from_secs(100 * 86_400);
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * 86_400), false, later);
        assert_eq!(result.removed_count, 1, "and the same folder IS stale once enough time has passed");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_entry_is_removed_as_a_link_and_its_target_survives() {
        let tmp = Tmp::new();
        let scratch = tmp.path().join("tmp/scratch");
        fs::create_dir_all(&scratch).unwrap();
        write(&tmp.path().join("precious/data.bin"), 1_000);
        std::os::unix::fs::symlink(tmp.path().join("precious"), scratch.join("link")).unwrap();
        // Judged far in the future so the link counts as stale.
        let later = SystemTime::now() + Duration::from_secs(100 * 86_400);
        let result = prune_scratch_dir(&scratch, Duration::from_secs(21 * 86_400), false, later);
        assert_eq!(result.removed_count, 1);
        assert!(!scratch.join("link").exists(), "the link is gone");
        assert!(tmp.path().join("precious/data.bin").exists(), "what it pointed at is untouched");
    }

    #[test]
    fn a_missing_scratch_folder_is_not_an_error() {
        let tmp = Tmp::new();
        let result = prune_scratch_dir(&tmp.path().join("tmp/scratch"), Duration::from_secs(86_400), false, SystemTime::now());
        // (the command checks existence first; the helper must still not panic on a missing dir)
        assert_eq!(result.removed_count, 0);
    }
}
