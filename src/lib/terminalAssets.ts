// OS-bundled xterm.js assets for the terminal.mount widget. A .aip app's
// sandboxed iframe has NO access to the host's node_modules, so the OS
// injects these into every app frame (alongside the bridge proxy) and the
// proxy's terminal.mount() reads them from window.__chatossXtermAssets to
// create a real terminal view bound to a spawn() session.
//
// TWO CONSUMERS inject these (mirroring the bridge proxy's one-file-two-
// consumers pattern):
//   • lib/appRuntime.ts (browser-preview srcdoc path) — appends them to the
//     assembled srcdoc as a <script> that sets window.__chatossXtermAssets.
//   • src-tauri/src/aip.rs (desktop aip:// path) — include_str!s the same
//     files and injects them into every text/html response.
//
// The files are the UMD builds (lib/xterm.js, lib/addon-fit.js) which, when
// loaded via a plain <script> tag, assign Terminal / FitAddon to the global
// scope. css/xterm.css is the terminal's stylesheet.

import xtermJs from '../../node_modules/@xterm/xterm/lib/xterm.js?raw';
import xtermCss from '../../node_modules/@xterm/xterm/css/xterm.css?raw';
import addonFitJs from '../../node_modules/@xterm/addon-fit/lib/addon-fit.js?raw';

export const XTERM_JS = xtermJs;
export const XTERM_CSS = xtermCss;
export const ADDON_FIT_JS = addonFitJs;

/**
 * A <script> tag that sets window.__chatossXtermAssets with the three sources,
 * ready for the proxy's terminal.mount() to inject as <style>/<script> tags.
 * Kept as a single string so both consumers append it verbatim. The sources
 * are JSON-stringified so the 490KB of JS (which contains `</script>`-free
 * UMD code but may contain backticks/quotes) round-trips safely.
 */
export const XTERM_ASSETS_SCRIPT = `<script data-chatoss-xterm-assets>
window.__chatossXtermAssets = ${JSON.stringify({ js: XTERM_JS, css: XTERM_CSS, fit: ADDON_FIT_JS })};
</script>`;