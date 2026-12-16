// The build fingerprint — which build is this webview actually running?
//
// WHY THIS EXISTS: the opencode-terminal-freeze hunt (docs/opencode-terminal-
// freeze-postmortem.md) burned two days because dev and prod are DIFFERENT
// PROGRAMS — the dev server serves unminified, unlowered ESM, while the
// packaged app runs the esbuild-minified, ES-lowered bundle, and the defect
// only existed in the latter. Every verification path exercised the dev
// program, so the bug stayed invisible until a probe was baked into a
// production build. The first question for ANY packaged-app bug is now
// "which build does the user run?" — and Settings → General → Build answers
// it from a screenshot alone.
//
// The values are baked in at build time by `define` in vite.config.ts
// (__APP_VERSION__, __BUILD_TARGET__, __VITE_VERSION__), so they describe the
// bundle itself, not a runtime guess. Outside Vite (bare node / tsx tests)
// the globals are undefined and every field falls back to 'dev' — honest,
// never fabricated.

export interface BuildFingerprint {
    /** The app version this bundle was built from (package.json at build time). */
    appVersion: string;
    /** The esbuild target the bundle was lowered to (vite.config.ts build.target). */
    buildTarget: string;
    /** The Vite version that produced the bundle. */
    viteVersion: string;
    /** 'vite' when the define globals are present (dev server or built bundle),
     *  'dev' otherwise (bare node / tsx — not a Vite program at all). */
    source: 'vite' | 'dev';
}

export function buildFingerprint(): BuildFingerprint {
    const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
    const buildTarget = typeof __BUILD_TARGET__ === 'string' ? __BUILD_TARGET__ : 'dev';
    const viteVersion = typeof __VITE_VERSION__ === 'string' ? __VITE_VERSION__ : 'dev';
    return {
        appVersion,
        buildTarget,
        viteVersion,
        source: appVersion === 'dev' && buildTarget === 'dev' && viteVersion === 'dev' ? 'dev' : 'vite',
    };
}

/** One-line rendering for the Settings → General → Build row. */
export function buildFingerprintLine(): string {
    const fp = buildFingerprint();
    if (fp.source === 'dev') {
        return 'dev (not a Vite build — bare node/tsx)';
    }
    return `ChatOSS ${fp.appVersion} · build target ${fp.buildTarget} · Vite ${fp.viteVersion}`;
}
