// ── The reaper-exempt self-test identity ─────────────────────────────────────
//
// Kept in its own dependency-free module ON PURPOSE. useChat.ts (the
// engine every normal launch loads) needs only this predicate for its reaper
// exemption — importing it from lib/selfTest.ts would drag the whole suite
// (headless xterm replay + the 12 bundled boot-stream fixtures, ~120KB of
// base64) into the main chunk every user parses at startup. The suite proper
// lives in lib/selfTest.ts and is code-split behind main.tsx's dynamic import.
//
// The self-test spawns through the real launch pipeline under a diagnostics
// session identity. The useChat reaper disposes terminal agents whose
// conversation id isn't a real conversation — during the hunt, probes with
// fake ids died in <1s. Anything carrying this prefix is exempt.

export const SELF_TEST_SESSION_PREFIX = 'chatoss-self-test:';

/** Is `id` a self-test diagnostics identity? Pure — the reaper exemption and
 *  the tests both use it. */
export const isSelfTestSessionId = (id: string): boolean =>
    typeof id === 'string' && id.startsWith(SELF_TEST_SESSION_PREFIX);
