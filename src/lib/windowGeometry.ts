// Pure geometry helpers for window-state restore, kept in their OWN module (no
// Tauri imports) so they're unit-testable under `npx tsx` with no desktop bridge.
// See src/lib/windowState.ts (applyLeaderRecord / openAndPositionWindow).

export interface Geometry {
    width: number;
    height: number;
}

// A saved window-state record carries USABLE geometry only if it has a finite,
// positive width AND height. A zero (or negative / NaN / Infinity) size means
// the record was never captured for real — it's a "primed" placeholder written
// by open_shell_window ("Open in New Window" / dock right-click), which sets the
// geometry to 0 because Rust reads the real size from the WebviewWindow handle
// at quit time (save_window_states) and overwrites it. If that quit NEVER runs
// save_window_states — Dock right-click → Quit, AppleScript `quit`, and
// logout/shutdown all go straight through macOS `terminate:` and bypass
// flush_before_quit — the 0×0 primed record survives to the next launch.
// Applying it as a real 0×0 window produced a live but INVISIBLE, unraisable
// ghost that the dock menu still listed but clicking did nothing (reproduced via
// CGWindowList: an onscreen window reporting 0×0 pixels at the (40,40)
// "monitor-gone" fallback). Treat any non-positive dimension as "no geometry":
// leave the window at the size Tauri created it (then seat it on-screen) instead
// of shrinking it to nothing.
export function hasValidGeometry(rec: Geometry): boolean {
    return (
        Number.isFinite(rec.width) &&
        Number.isFinite(rec.height) &&
        rec.width > 0 &&
        rec.height > 0
    );
}