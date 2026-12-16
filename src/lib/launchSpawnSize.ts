// The grid every Launch PTY is spawned at. Shared by the real pipeline
// (code/useLaunchTerminals.ts) and the packaged-app self-test (lib/selfTest.ts)
// so the release gate spawns each CLI at the SAME size the app does — the gate
// used to spawn at 80×24, where the launcher's own two-row banner passed as a
// "painted TUI". The golden boot-stream fixtures were captured at this size
// too (fixtures/cli-boot-streams/*.json → cols/rows), so a replay and a live
// spawn wrap identically. Dependency-free on purpose.
export const SPAWN_COLS = 120;
export const SPAWN_ROWS = 34;
