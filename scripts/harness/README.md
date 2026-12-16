# scripts/harness — kept repro and verification harnesses

Hand-run scripts that proved a specific bug or checked a specific area. They are **not** part of
`npm test`, `npm run guards` or the CI gates — those are `scripts/run-tests.mjs`, the guard scripts and
the `scripts/e2e-*.mjs` scenarios the release recipe runs. Run one when you touch the area it covers.

**Why they live here.** They used to sit in the gitignored `tmp/scratch/`. Since v1.31.9 that folder
expires (entries untouched for 21 days are deleted — AGENTS.md golden rule #12), so a harness left there
is a harness lost. Anything worth keeping goes here instead. Never put build output or real user data in
this folder.

**Common setup.** Run from anywhere inside the repo — the scripts find the repo root from their own
location. They need `npm install` and Playwright's Chromium (`npx playwright install chromium`);
`CHROMIUM_BIN=<path>` pins a browser executable when Playwright's own download does not match the
package. Screenshots and logs they write go to `tmp/scratch/` (throwaway). They run in headless
Chromium, so they do not replace checking the packaged WKWebView app (AGENTS.md).

| Script | What it checks | Run |
|---|---|---|
| `code-layout-check.mjs` | The Code shell layout (view-icon toolbar, in-flow sidebar, centered chat, ⌘J / ⇧⌘D / ⇧⌘F, no overlap at 1280 and 900 px wide) against the BUILT bundle; serves `dist/` itself. | `npm run build && node scripts/harness/code-layout-check.mjs` |
| `ide-layout-check.mjs` | The Code app's **IDE view** against the BUILT bundle (105 checks): toggle placement; Explorer/editor/chat geometry and oversized real chat drags at 1280/900/720px; the title-bar row above tabs with the sidebar expanded AND collapsed; ⌘J terminal docking; Changes/Kanban corner toggles; Explorer scrolling; right-aligned Copy chat; queued-strip/composer width equality; Monaco filling the rows left by breadcrumbs/review controls; Quick Open focus/Escape; minimap Auto/On/Off; Conversations collapse/search; non-sticky IDE prompts; and the round trip back to Agent. No bridge, so no file reads. | `npm run build && node scripts/harness/ide-layout-check.mjs` |
| `spaces-e2e.mjs` | Kanban Spaces end to end: create → filter → All → toggle → auto-join → reload → search escape → right-click edit → delete. | `PORT=5199 npm run dev`, then `node scripts/harness/spaces-e2e.mjs` |
| `repro-queue-interrupt-wake.mjs` + `fake-ollama.mjs` | A queued message interrupting a turn while a background command's wake lands: the interrupting user message must survive. Real engine, fake Ollama on :11999, fake Tauri bridge. | `node scripts/harness/fake-ollama.mjs`, `npm run dev`, then `node scripts/harness/repro-queue-interrupt-wake.mjs` |
| `remix-git-check.sh` | The REAL git commands behind the remix flow (clone → branch → import → merge → conflict → push) in a throwaway repo; git 2.23-compatible. | `bash scripts/harness/remix-git-check.sh` |
| `expo-mcp-probe.sh` | Round-trips the Expo MCP endpoint with the desktop app's saved Expo connection (initialize → tools/list). macOS only; prints counts and tool names, never the credential. | `bash scripts/harness/expo-mcp-probe.sh` |
| `launch-scroll-repro/` | Launch grid wheel handling with real xterm cards. `index.html` holds a VERBATIM SNAPSHOT of the v1.19.0 wheel handler plus the candidate that replaced it; it does not follow `LaunchPanel.tsx`. No dev server. | `node scripts/harness/launch-scroll-repro/repro.mjs` (`probe*.mjs` are geometry / event-path probes) |
| `sidebar-bugs/check-quiet-turns.mjs` | The transcript hides engine-injected wake messages and the quiet ⏳ acknowledgment. | `npm run dev`, then `node scripts/harness/sidebar-bugs/check-quiet-turns.mjs` |
| `sidebar-bugs/repro-sort.mjs` | Alphabetical project sort through "Show more", seeded with the owner's REAL chat rows. The dataset is not committed: `CODE_CHATS_META=<jsonl>`. | `npm run dev`, then `node scripts/harness/sidebar-bugs/repro-sort.mjs` |
| `sidebar-bugs/repro-flip.mjs` + `flip-repro/` | A pure scroll must not animate sidebar rows (the FLIP flash). The page mounts the real `useFlipReorder` through Vite, so it needs the dev server. | `npm run dev`, then `node scripts/harness/sidebar-bugs/repro-flip.mjs` |

**Adding one.** Keep it runnable from a fresh checkout — no absolute paths and no machine-specific browser
paths (use `CHROMIUM_BIN`) — say in its header how to run it and what it needs, and add a row above.
