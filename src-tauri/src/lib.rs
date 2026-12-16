// The crate's library target — the shared home for the `chatoss` CLI binary.
//
// The desktop app (src/main.rs) keeps its inline `mod` tree; this lib exists
// so the second [[bin]] target (src/chatoss_cli/main.rs — the `chatoss`
// command) can link the SAME launch.rs implementation instead of a copy
// (two implementations of provider wiring is how the env-var contract drifts).

pub mod launch;
// The `chatoss launch` model picker (CLI-only — never called from the app's
// startup path; see the module header and AGENTS.md golden rule 11).
pub mod launch_picker;
pub mod launch_translate;