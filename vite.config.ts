import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { readFileSync } from "node:fs";

// Honor a PORT provided by the environment (e.g. the preview harness) and bind
// strictly to it; otherwise fall back to Vite's default with normal behavior.
const envPort = process.env.PORT ? Number(process.env.PORT) : undefined;

// The build fingerprint (Settings → General → Build): which build is this
// webview actually running? Baked in at build time via `define` below, so the
// answer is the truth of the bundle, not a runtime guess. This exists because
// the opencode-terminal-freeze hunt proved dev and prod are DIFFERENT
// PROGRAMS (see docs/opencode-terminal-freeze-postmortem.md): the first
// question for any packaged-app bug is which build the user runs, and the
// Settings row answers it from a screenshot alone.
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8"));
const BUILD_TARGET = 'es2022';
const APP_VERSION = pkg.version;
// The RESOLVED Vite version (node_modules truth), falling back to the declared
// range — the fingerprint should say which bundler pipeline actually ran.
const VITE_VERSION = (() => {
    try {
        return JSON.parse(readFileSync(path.resolve(__dirname, "node_modules/vite/package.json"), "utf8")).version;
    } catch {
        return pkg.devDependencies?.vite ?? 'unknown';
    }
})();

export default defineConfig({
    plugins: [react()],
    base: './',
    define: {
        // Replaced verbatim in the bundle (and the dev server). Read via
        // src/lib/buildFingerprint.ts — never read these bare anywhere else.
        __APP_VERSION__: JSON.stringify(APP_VERSION),
        __BUILD_TARGET__: JSON.stringify(BUILD_TARGET),
        __VITE_VERSION__: JSON.stringify(VITE_VERSION),
    },
    build: {
        // 🔴 DO NOT LOWER THIS TARGET. Vite's default ('modules' → es2020 / safari14)
        // makes esbuild rewrite ES2021 logical assignment — `x ||= {}` — into
        // `x || (x = {})`, and esbuild's minifier then treats the `let x` as a
        // write-only dead store: it drops the declaration and replaces the read
        // with `void 0`, leaving `(void 0 || (x = {}))` — an assignment to an
        // UNDECLARED identifier, which throws ReferenceError in strict-mode ESM.
        // xterm.js 6 declares `enum ModeReportType` inline in requestMode() with
        // exactly that shape, so in the production bundle every DECRQM query
        // (`CSI ? Ps $ p`) threw on entry, the exception escaped xterm's write
        // loop, and the terminal's write queue was wedged for good: a Launch
        // card or Code terminal running OpenCode (the one CLI that sends DECRQM
        // at startup) showed the `chatoss: launching …` banner and nothing else,
        // in production only — dev serves ESM unlowered and was fine. es2022 is
        // native on every webview this app runs in (WKWebView ≥ Safari 15.4,
        // WebView2, current webkit2gtk), so nothing needs lowering.
        // scripts/check-bundle.mjs fails the build if the pattern ever returns.
        target: BUILD_TARGET,
        rollupOptions: {
            input: {
                // The app itself…
                main: path.resolve(__dirname, "index.html"),
                // …and the prod-parity test entry (scripts/prod-parity-repro.mjs
                // drives it through `vite preview`). It is part of the SAME
                // build so it imports the SAME minified, ES-lowered chunks the
                // app runs — that is the entire point: the harness must execute
                // the real built artifact, not the dev server's unminified ESM.
                'prod-parity': path.resolve(__dirname, "prod-parity.html"),
            },
        },
    },
    server: {
        host: true,
        port: envPort ?? 5173,
        strictPort: envPort !== undefined,
    },
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "./src"),
         },
      },
});
