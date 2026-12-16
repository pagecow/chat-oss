// previewProbe — boot a .aip app folder in a hidden sandboxed frame, collect the
// diagnostics its injected reporter posts back (console errors/warnings, uncaught
// errors, failed resource loads, and render snapshots), then tear it down and
// summarize. This is the Create agent's "eyes": instead of guessing whether the
// app it just wrote actually renders in the real WKWebView sandbox, it can boot
// it and read back what happened. Runs entirely in the renderer (needs `document`).
//
// The probe uses the SAME runtime a docked/previewed app uses (launchApp with
// forceInline), so a blank frame, a thrown error, or an X-Frame-Options-blocked
// embed shows up here exactly as it will for the user — the layer curl/tsc could
// never see.

import { launchApp, type PreviewDiagnostic } from './appRuntime';
import { appFolderFromPath } from './appPackage';

export interface PreviewProbeResult {
    /** The app built + booted (false only when the folder can't be assembled — bad/missing manifest). */
    ok: boolean;
    /** Why assembly failed (invalid app.json, missing entry, etc.), when ok is false. */
    buildError?: string;
    /** The final snapshot judged the frame blank (no visible text, ~no elements). */
    blank: boolean;
    title: string;
    textPreview: string;
    elements: number;
    consoleErrors: string[];
    consoleWarns: string[];
    /** Uncaught errors + unhandled promise rejections. */
    pageErrors: string[];
    /** Subresources / iframes that failed to load (the X-Frame-Options / 404 signal). */
    failedResources: string[];
    /** Coarse tag census of what rendered (e.g. "main:1 h1:1 button:3 iframe:1"). */
    outline: string;
}

const MAX_ITEMS = 20;
const pushCapped = (arr: string[], value: string) => {
    if (value && !arr.includes(value) && arr.length < MAX_ITEMS) arr.push(value);
};

/**
 * Boot the app folder at `folderPath` off-screen and collect ~settleMs of
 * diagnostics. Never throws — assembly/boot failures come back as a result with
 * ok:false or an errors list.
 */
export const probeApp = async (folderPath: string, settleMs = 1900): Promise<PreviewProbeResult> => {
    const consoleErrors: string[] = [];
    const consoleWarns: string[] = [];
    const pageErrors: string[] = [];
    const failedResources: string[] = [];
    // Latest snapshot wins (async renders — e.g. a fetch-then-render home screen —
    // land in the 'settled'/'t1500' snapshot, not the first 'load' one).
    let lastSnapshot: PreviewDiagnostic | null = null;

    const onDiagnostic = (d: PreviewDiagnostic) => {
        if (d.kind === 'console') {
            if (d.level === 'error') pushCapped(consoleErrors, d.text ?? '');
            else pushCapped(consoleWarns, d.text ?? '');
        } else if (d.kind === 'error') {
            pushCapped(pageErrors, d.text ?? '');
        } else if (d.kind === 'rejection') {
            pushCapped(pageErrors, `Unhandled rejection: ${d.text ?? ''}`);
        } else if (d.kind === 'resource') {
            pushCapped(failedResources, d.text ?? '');
        } else if (d.kind === 'snapshot' && !d.error) {
            lastSnapshot = d;
        }
    };

    if (typeof document === 'undefined') {
        return {
            ok: false,
            buildError: 'Preview probe is only available in the desktop app runtime.',
            blank: true,
            title: '',
            textPreview: '',
            elements: 0,
            consoleErrors,
            consoleWarns,
            pageErrors,
            failedResources,
            outline: '',
        };
    }

    // Off-screen host with realistic dimensions so layout (and blank-detection) is
    // meaningful. opacity:0 + off-screen keeps it invisible while it still renders.
    const container = document.createElement('div');
    container.setAttribute('data-chatoss-probe', '1');
    container.style.cssText =
        'position:fixed;left:-100000px;top:0;width:1200px;height:800px;opacity:0;pointer-events:none;z-index:-1;';
    document.body.appendChild(container);

    let session: ReturnType<typeof launchApp> | null = null;
    try {
        const folder = await appFolderFromPath(folderPath);
        session = launchApp(container, folder, { forceInline: true, onDiagnostic });
    } catch (err) {
        container.remove();
        return {
            ok: false,
            buildError: err instanceof Error ? err.message : String(err),
            blank: true,
            title: '',
            textPreview: '',
            elements: 0,
            consoleErrors,
            consoleWarns,
            pageErrors,
            failedResources,
            outline: '',
        };
    }

    await new Promise<void>((resolve) => setTimeout(resolve, settleMs));

    try {
        session.close();
    } catch {
        /* ignore */
    }
    container.remove();

    const snap = lastSnapshot as PreviewDiagnostic | null;
    return {
        ok: true,
        blank: snap ? snap.blank === true : true,
        title: snap?.title ?? '',
        textPreview: snap?.textPreview ?? '',
        elements: snap?.elements ?? 0,
        consoleErrors,
        consoleWarns,
        pageErrors,
        failedResources,
        outline: snap?.outline ?? '',
    };
};

/** Render a probe result as a compact report string for the agent's tool result. */
export const formatProbeReport = (r: PreviewProbeResult): string => {
    if (!r.ok) {
        return `App failed to build — it would not load at all.\nError: ${r.buildError}\nFix app.json / the entry file, then check again.`;
    }
    const lines: string[] = [];
    if (r.blank) {
        lines.push('⚠ The app rendered a BLANK frame (no visible content). It boots but shows nothing to the user.');
    } else {
        lines.push(`App rendered. Title: ${r.title || '(none)'} · ${r.elements} elements.`);
    }
    if (r.outline) lines.push(`Rendered elements: ${r.outline}`);
    if (r.textPreview) lines.push(`Visible text (start): ${r.textPreview}`);
    if (r.pageErrors.length) lines.push(`Uncaught errors (${r.pageErrors.length}):\n${r.pageErrors.map((e) => `  • ${e}`).join('\n')}`);
    if (r.consoleErrors.length)
        lines.push(`console.error (${r.consoleErrors.length}):\n${r.consoleErrors.map((e) => `  • ${e}`).join('\n')}`);
    if (r.failedResources.length)
        lines.push(
            `Resources/iframes that FAILED to load (${r.failedResources.length}) — often X-Frame-Options blocking an embed, or a wrong path:\n${r.failedResources
                .map((e) => `  • ${e}`)
                .join('\n')}`,
        );
    if (r.consoleWarns.length) lines.push(`console.warn (${r.consoleWarns.length}): ${r.consoleWarns.slice(0, 5).join(' | ')}`);
    if (!r.pageErrors.length && !r.consoleErrors.length && !r.failedResources.length && !r.blank) {
        lines.push('No console errors, no uncaught errors, no failed resources. Looks healthy.');
    }
    return lines.join('\n');
};
