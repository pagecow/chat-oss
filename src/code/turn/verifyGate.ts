// Post-merge verification gate — command builder (Bug A).
//
// The gate (useChat.ts, the auto-resume effect) runs
// `execCommand(verifyCommand, orch.projectRoot)` — desktop.ts's exec_command,
// which spawns a bare `sh -c` with the APP's environment. The app is launched
// from Finder, so that shell's PATH is the launchd default
// (/usr/bin:/bin:/usr/sbin:/sbin): no /usr/local/bin, no /opt/homebrew/bin,
// no nvm — `npx`/`npm` exit 127 "command not found" and the gate reports
// FAILED on every wave without ever running tsc. The orchestrator's own
// run_command goes through the user's LOGIN shell (pty.rs agent_exec) and
// works; the gate's shell does not.
//
// The fix: wrap the verify command so it first resolves a node install from
// the standard locations (any arch — tsc is pure JS) and prepends that dir to
// PATH. The tsc branch then runs the PROJECT'S OWN
// node_modules/typescript/bin/tsc through that node (no npx fetch, no arch
// mismatch); the npm test branch finds npm sitting next to the resolved node.
// The gate stays best-effort: if no node exists anywhere, the command fails
// and the gate reports it — it never blocks the resume.

/**
 * Standard install locations, probed in order (first hit wins). Exported for
 * the test (verifyGate.test.ts) to mirror the shell preamble's probe order.
 */
export const STANDARD_NODE_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] as const;

/**
 * Home-relative / glob locations. The shell loop keeps the LAST match (the
 * lexicographically newest nvm version) rather than the first, so an ancient
 * v12 install can't shadow a modern one.
 */
export const GLOB_NODE_DIRS = [
    '$HOME/.nvm/versions/node/*/bin',
    '$HOME/.volta/bin',
    '$HOME/.local/share/mise/shims',
    '$HOME/.asdf/shims',
    '$HOME/.n/bin',
] as const;

/** Every location the gate probes, in probe order. */
export const NODE_CANDIDATE_DIRS: readonly string[] = [...STANDARD_NODE_DIRS, ...GLOB_NODE_DIRS];

/**
 * POSIX-sh preamble prepended to the gate's command. Resolves a node dir
 * (PATH first, then the standard locations, then the glob locations) and
 * prepends it to PATH so `node`/`npx`/`npm` resolve in the gate's
 * launchd-default-PATH shell. Safe under `sh -c` on macOS/Linux.
 */
export const NODE_PATH_PREAMBLE = `__chatoss_node_dir=""
if command -v node >/dev/null 2>&1; then
  __chatoss_node_dir="$(dirname "$(command -v node)")"
else
  for __p in ${STANDARD_NODE_DIRS.join(' ')}; do
    if [ -x "$__p/node" ]; then __chatoss_node_dir="$__p"; break; fi
  done
  if [ -z "$__chatoss_node_dir" ]; then
    for __p in ${GLOB_NODE_DIRS.join(' ')}; do
      if [ -x "$__p/node" ]; then __chatoss_node_dir="$__p"; fi
    done
  fi
fi
if [ -n "$__chatoss_node_dir" ]; then export PATH="$__chatoss_node_dir:$PATH"; fi
`;

/**
 * The tsc branch: prefer the project's own node_modules/typescript/bin/tsc
 * (run THROUGH the resolved node — its `#!/usr/bin/env node` shebang would
 * otherwise hit the same broken PATH), falling back to npx for projects
 * without a local typescript.
 */
export const TSC_COMMAND =
    'if [ -x node_modules/typescript/bin/tsc ]; then node node_modules/typescript/bin/tsc --noEmit; else npx tsc --noEmit; fi';

/** Wrap a verify command so it survives the gate's minimal-PATH shell. */
export const wrapVerifyCommand = (command: string): string => `${NODE_PATH_PREAMBLE}${command}`;

/**
 * The command the gate actually runs for a logical verify command. On Windows
 * the gate's exec_command already runs `cmd /C` with the system PATH (node
 * installers add to it), so the POSIX preamble would only break it — the
 * launchd-PATH gap this fixes is macOS/Linux-specific. On macOS/Linux the
 * command is wrapped with the node-resolving preamble (and the tsc branch
 * prefers the project's own typescript).
 */
export const gateShellCommand = (
    logical: 'npm test' | 'npx tsc --noEmit',
    isWindows: boolean,
): string => {
    if (isWindows) return logical;
    return wrapVerifyCommand(logical === 'npm test' ? 'npm test' : TSC_COMMAND);
};

// NOTE: resolveNodeDir (the JS-side FS probe) lives in verifyGateNode.ts, not
// here — this module is imported by useChat.ts which Vite bundles for the
// browser, so it must stay dependency-free (no node:fs / node:path). The test
// (verifyGate.test.ts) imports resolveNodeDir from verifyGateNode.ts.
