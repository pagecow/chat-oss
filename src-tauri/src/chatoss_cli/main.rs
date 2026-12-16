// The `chatoss` CLI — a second [[bin]] target of the ChatOSS Tauri crate.
//
// It ships inside ChatOSS.app/Contents/MacOS/ next to the app binary and is
// surfaced on PATH via `chatoss launch install`… no — via Settings → General →
// "Install chatoss command" (launch_install_cli in launch.rs symlinks it into
// /usr/local/bin or ~/.local/bin; a .cmd shim on Windows).
//
// Usage: `chatoss launch <opencode|claude|codex> [--model <id>]`
//
// Everything interesting lives in src/launch.rs (shared with the desktop app,
// so there is exactly one implementation of discovery + env/config building):
// this file is just the thin process entrypoint. All arg parsing, per-target
// provider wiring, and the local-server handshake are unit-tested there.

fn main() {
    let code = chat_oss::launch::cli_main(std::env::args().collect());
    std::process::exit(code);
}