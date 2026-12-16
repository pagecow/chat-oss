// Project-content search and replace for the IDE activity bar.
// This is deliberately separate from app_search: the IDE needs every occurrence,
// match positions, regex/whole-word modes, and revision-checked replacement.
// All commands run on the blocking pool and remain confined to the opened root.

use regex::{Captures, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_FILE_BYTES: u64 = 2_000_000;
const MAX_FILES: usize = 10_000;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchRequest {
    root: String,
    query: String,
    #[serde(default)]
    match_case: bool,
    #[serde(default)]
    whole_word: bool,
    #[serde(default)]
    regex: bool,
    max_results: Option<usize>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchMatch {
    path: String,
    revision: String,
    line_number: usize,
    column: usize,
    end_column: usize,
    line: String,
    matched_text: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchResponse {
    matches: Vec<CodeSearchMatch>,
    truncated: bool,
    files_searched: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeReplaceFile {
    path: String,
    revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeReplaceRequest {
    root: String,
    query: String,
    replacement: String,
    #[serde(default)]
    match_case: bool,
    #[serde(default)]
    whole_word: bool,
    #[serde(default)]
    regex: bool,
    files: Vec<CodeReplaceFile>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeReplaceSkip {
    path: String,
    reason: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeReplaceResponse {
    replacements: usize,
    files_changed: usize,
    skipped: Vec<CodeReplaceSkip>,
}

fn revision_for(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn compile_query(query: &str, match_case: bool, regex: bool) -> Result<Regex, String> {
    if query.is_empty() {
        return Err("Search needs a non-empty query.".into());
    }
    let pattern = if regex { query.to_string() } else { regex::escape(query) };
    RegexBuilder::new(&pattern)
        .case_insensitive(!match_case)
        .multi_line(false)
        .dot_matches_new_line(false)
        .build()
        .map_err(|error| format!("Invalid search pattern: {error}"))
}

fn word_char(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn whole_word_match(line: &str, start: usize, end: usize) -> bool {
    let before = line[..start].chars().next_back();
    let after = line[end..].chars().next();
    before.map_or(true, |character| !word_char(character))
        && after.map_or(true, |character| !word_char(character))
}

fn utf16_column(line: &str, byte_offset: usize) -> usize {
    line[..byte_offset].encode_utf16().count() + 1
}

fn matches_in_line<'a>(
    regex: &'a Regex,
    line: &'a str,
    whole_word: bool,
) -> impl Iterator<Item = Captures<'a>> + 'a {
    regex.captures_iter(line).filter_map(move |captures| {
        let found = captures.get(0)?;
        if whole_word && !whole_word_match(line, found.start(), found.end()) {
            return None;
        }
        Some(captures)
    })
}

fn replace_text(
    text: &str,
    query: &str,
    replacement: &str,
    match_case: bool,
    whole_word: bool,
    regex_enabled: bool,
) -> Result<(String, usize), String> {
    let regex = compile_query(query, match_case, regex_enabled)?;
    let mut output = String::with_capacity(text.len());
    let mut replacements = 0;
    for raw_line in text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let ending = &raw_line[line.len()..];
        let mut cursor = 0;
        for captures in matches_in_line(&regex, line, whole_word) {
            let found = captures.get(0).expect("capture zero always exists");
            output.push_str(&line[cursor..found.start()]);
            if regex_enabled {
                captures.expand(replacement, &mut output);
            } else {
                output.push_str(replacement);
            }
            cursor = found.end();
            replacements += 1;
        }
        output.push_str(&line[cursor..]);
        output.push_str(ending);
    }
    // split_inclusive yields no item for an empty string, which is correct: an
    // empty file cannot contain a non-empty query.
    Ok((output, replacements))
}

fn search_file(
    path: &Path,
    text: &str,
    regex: &Regex,
    whole_word: bool,
    limit: usize,
) -> Vec<CodeSearchMatch> {
    let path_string = path.to_string_lossy().to_string();
    let revision = revision_for(text);
    let mut matches = Vec::new();
    for (index, raw_line) in text.split_inclusive('\n').enumerate() {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        for captures in matches_in_line(regex, line, whole_word) {
            let found = captures.get(0).expect("capture zero always exists");
            matches.push(CodeSearchMatch {
                path: path_string.clone(),
                revision: revision.clone(),
                line_number: index + 1,
                column: utf16_column(line, found.start()),
                end_column: utf16_column(line, found.end()),
                line: line.to_string(),
                matched_text: found.as_str().to_string(),
            });
            if matches.len() >= limit {
                return matches;
            }
        }
    }
    matches
}

fn search_root(root: &Path, req: &CodeSearchRequest) -> Result<CodeSearchResponse, String> {
    let regex = compile_query(&req.query, req.match_case, req.regex)?;
    let limit = req.max_results.unwrap_or(1000).clamp(1, 1000);
    let mut stack = vec![root.to_path_buf()];
    let mut matches = Vec::new();
    let mut files_searched = 0;
    let mut truncated = false;

    while let Some(directory) = stack.pop() {
        let read = match fs::read_dir(&directory) {
            Ok(read) => read,
            Err(_) => continue,
        };
        for entry in read {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            let name = entry.file_name().to_string_lossy().to_string();
            let file_type = match entry.file_type() {
                Ok(kind) => kind,
                Err(_) => continue,
            };
            if file_type.is_symlink() || crate::should_skip_entry(&name, file_type.is_dir()) {
                continue;
            }
            if file_type.is_dir() {
                stack.push(entry.path());
                continue;
            }
            if !file_type.is_file() || files_searched >= MAX_FILES {
                if files_searched >= MAX_FILES {
                    truncated = true;
                }
                continue;
            }
            let path = entry.path();
            if fs::metadata(&path).map(|metadata| metadata.len() > MAX_FILE_BYTES).unwrap_or(true) {
                continue;
            }
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            if bytes.iter().take(8192).any(|byte| *byte == 0) {
                continue;
            }
            let text = match String::from_utf8(bytes) {
                Ok(text) => text,
                Err(_) => continue,
            };
            files_searched += 1;
            let remaining = limit - matches.len();
            let mut found = search_file(&path, &text, &regex, req.whole_word, remaining);
            truncated = truncated || found.len() >= remaining;
            matches.append(&mut found);
            if matches.len() >= limit {
                truncated = true;
                break;
            }
        }
        if matches.len() >= limit {
            break;
        }
    }
    matches.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.line_number.cmp(&right.line_number))
            .then(left.column.cmp(&right.column))
    });
    Ok(CodeSearchResponse { matches, truncated, files_searched })
}

// The commands' sync cores. The tests run these, not search_root/replace_root
// directly, so they hold the root exactly as the command does:
// canonical_project_root, which on Windows is where `\\?\` gets simplified.
fn search_project(req: &CodeSearchRequest) -> Result<CodeSearchResponse, String> {
    let root = crate::canonical_project_root(&req.root)?;
    if !root.is_dir() {
        return Err("Project search root is not a folder.".into());
    }
    search_root(&root, req)
}

fn replace_project(req: &CodeReplaceRequest) -> Result<CodeReplaceResponse, String> {
    let root = crate::canonical_project_root(&req.root)?;
    replace_root(&root, req)
}

#[tauri::command]
pub async fn code_project_search(req: CodeSearchRequest) -> Result<CodeSearchResponse, String> {
    tauri::async_runtime::spawn_blocking(move || search_project(&req))
        .await
        .map_err(|error| format!("project search task failed: {error}"))?
}

fn replace_root(root: &Path, req: &CodeReplaceRequest) -> Result<CodeReplaceResponse, String> {
    let mut response = CodeReplaceResponse { replacements: 0, files_changed: 0, skipped: Vec::new() };
    for file in req.files.iter().take(1000) {
        let target = crate::confine_to_root(root, &file.path)?;
        let bytes = fs::read(&target).map_err(|error| format!("Failed to read {}: {error}", file.path))?;
        let text = String::from_utf8(bytes).map_err(|_| format!("{} is no longer a UTF-8 text file", file.path))?;
        if revision_for(&text) != file.revision {
            response.skipped.push(CodeReplaceSkip {
                path: file.path.clone(),
                reason: "Changed after the search; search again before replacing.".into(),
            });
            continue;
        }
        let (updated, replacements) = replace_text(
            &text,
            &req.query,
            &req.replacement,
            req.match_case,
            req.whole_word,
            req.regex,
        )?;
        if replacements == 0 {
            response.skipped.push(CodeReplaceSkip {
                path: file.path.clone(),
                reason: "No current matches.".into(),
            });
            continue;
        }
        crate::write_confined(root, &file.path, &updated)?;
        response.replacements += replacements;
        response.files_changed += 1;
    }
    Ok(response)
}

#[tauri::command]
pub async fn code_project_replace(req: CodeReplaceRequest) -> Result<CodeReplaceResponse, String> {
    tauri::async_runtime::spawn_blocking(move || replace_project(&req))
        .await
        .map_err(|error| format!("project replace task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(root: &Path, query: &str) -> CodeSearchRequest {
        CodeSearchRequest {
            root: root.to_string_lossy().to_string(),
            query: query.into(),
            match_case: false,
            whole_word: false,
            regex: false,
            max_results: None,
        }
    }

    fn temp_root(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("chatoss-code-search-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn finds_every_occurrence_with_utf16_columns() {
        let text = "let cat = '😀 cat cat';\nCatamaran Cat\n";
        let root = temp_root("columns");
        let path = root.join("main.ts");
        fs::write(&path, text).unwrap();
        let found = search_file(&path, text, &compile_query("cat", false, false).unwrap(), false, 100);
        assert_eq!(found.len(), 5);
        // The emoji is two UTF-16 units but only one Rust scalar: Monaco needs
        // UTF-16 columns, not UTF-8 bytes or Unicode scalar counts.
        assert_eq!((found[1].column, found[1].end_column), (15, 18));
        assert_eq!((found[2].column, found[2].end_column), (19, 22));
        // Case-insensitive search also matches the fragment in "Catamaran".
        assert_eq!((found[3].line_number, found[3].column), (2, 1));
        assert_eq!((found[4].line_number, found[4].column), (2, 11));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn whole_word_filters_identifier_fragments() {
        let text = "cat concatenate cat_cat Cat!";
        let found = search_file(Path::new("test.ts"), text, &compile_query("cat", false, false).unwrap(), true, 100);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].column, 1);
        assert_eq!(found[1].column, 25);
    }

    #[test]
    fn literal_replacement_does_not_expand_dollar_captures() {
        let (updated, count) = replace_text("a.a", ".", "$1", true, false, false).unwrap();
        assert_eq!(updated, "a$1a");
        assert_eq!(count, 1);
    }

    #[test]
    fn regex_replacement_expands_captures_and_preserves_crlf() {
        let (updated, count) = replace_text("const cat = 1;\r\ncat++;\r\n", "c(at)", "<$1>", true, false, true).unwrap();
        assert_eq!(updated, "const <at> = 1;\r\n<at>++;\r\n");
        assert_eq!(count, 2);
    }

    #[test]
    fn invalid_regex_is_an_error_not_a_empty_result() {
        assert!(compile_query("(", false, true).unwrap_err().contains("Invalid search pattern"));
    }

    #[test]
    fn project_search_skips_vendor_and_binary_files() {
        let root = temp_root("walk");
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "needle").unwrap();
        fs::write(root.join("src.ts"), "needle").unwrap();
        fs::write(root.join("binary.dat"), [0, 1, 2]).unwrap();
        let result = search_root(&root, &request(&root, "needle")).unwrap();
        assert_eq!(result.matches.len(), 1);
        assert!(result.matches[0].path.ends_with("src.ts"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn search_cap_is_reported_as_truncated() {
        let root = temp_root("cap");
        fs::write(root.join("one.txt"), "needle\nneedle\n").unwrap();
        let mut req = request(&root, "needle");
        req.max_results = Some(1);
        let result = search_root(&root, &req).unwrap();
        assert_eq!(result.matches.len(), 1);
        assert!(result.truncated);
        let _ = fs::remove_dir_all(root);
    }

    // The replace tests run the real flow: the RAW temp dir goes in as the root
    // (the command canonicalizes it), and the files replaced are the ones the
    // search previewed. They used to call replace_root with a root from a bare
    // fs::canonicalize, which on Windows keeps `\\?\` (no real root does), so
    // confine_to_root refused every file (windows-check, from 2026-12-07).
    fn previewed(dir: &Path, query: &str) -> Vec<CodeReplaceFile> {
        let preview = search_project(&request(dir, query)).unwrap();
        let mut files: Vec<CodeReplaceFile> = Vec::new();
        for found in preview.matches {
            if !files.iter().any(|file| file.path == found.path) {
                files.push(CodeReplaceFile { path: found.path, revision: found.revision });
            }
        }
        files
    }

    fn cat_to_dog(dir: &Path, files: Vec<CodeReplaceFile>) -> CodeReplaceRequest {
        CodeReplaceRequest {
            root: dir.to_string_lossy().to_string(),
            query: "cat".into(),
            replacement: "dog".into(),
            match_case: true,
            whole_word: false,
            regex: false,
            files,
        }
    }

    #[test]
    fn replace_root_writes_every_previewed_match_on_disk() {
        let dir = temp_root("replace-all");
        fs::write(dir.join("a.ts"), "cat cat\n").unwrap();
        fs::write(dir.join("b.ts"), "cat\n").unwrap();
        let files = previewed(&dir, "cat");
        assert_eq!(files.len(), 2);
        let result = replace_project(&cat_to_dog(&dir, files)).unwrap();
        assert_eq!(result.replacements, 3);
        assert_eq!(result.files_changed, 2);
        assert!(result.skipped.is_empty());
        assert_eq!(fs::read_to_string(dir.join("a.ts")).unwrap(), "dog dog\n");
        assert_eq!(fs::read_to_string(dir.join("b.ts")).unwrap(), "dog\n");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn replace_root_refuses_a_file_changed_after_the_preview() {
        let dir = temp_root("replace-stale");
        fs::write(dir.join("a.ts"), "cat\n").unwrap();
        let files = previewed(&dir, "cat");
        fs::write(dir.join("a.ts"), "agent wrote cat here\n").unwrap();
        let result = replace_project(&cat_to_dog(&dir, files)).unwrap();
        assert_eq!(result.replacements, 0);
        assert_eq!(result.files_changed, 0);
        assert_eq!(result.skipped.len(), 1);
        assert!(result.skipped[0].reason.contains("Changed after the search"));
        assert_eq!(fs::read_to_string(dir.join("a.ts")).unwrap(), "agent wrote cat here\n");
        let _ = fs::remove_dir_all(dir);
    }

    // A file whose path is past MAX_PATH: search finds it (std reads long
    // paths on Windows), so replace must reach it too. On Windows its
    // canonical path keeps `\\?\` while the root's does not, and replace used
    // to fail with "resolves outside the open project folder" (see
    // main.rs path_within). On macOS/Linux it only proves a deep path works.
    #[test]
    fn replace_reaches_a_previewed_file_past_max_path() {
        let dir = temp_root("replace-long");
        let deep = dir.join("a".repeat(120)).join("b".repeat(120));
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("deep.ts"), "cat\n").unwrap();
        let files = previewed(&dir, "cat");
        assert_eq!(files.len(), 1);
        assert!(files[0].path.len() > 260, "the test file must be past MAX_PATH: {}", files[0].path);
        let result = replace_project(&cat_to_dog(&dir, files)).unwrap();
        assert_eq!(result.files_changed, 1);
        assert_eq!(fs::read_to_string(deep.join("deep.ts")).unwrap(), "dog\n");
        let _ = fs::remove_dir_all(dir);
    }
}
