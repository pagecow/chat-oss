// Run: npx tsx src/rootErrorBoundary.test.ts
//
// 🔴 The v1.27.0 launch crash (2026-09-22) taught the crash screen two things:
//   1. SHOW THE MESSAGE. In WKWebView `error.stack` is frames only, so the
//      owner's details box was a column of minified names with the decisive line
//      — "Minified React error #185" (an infinite re-render) — missing.
//   2. OFFER AN UPDATE. The crash was at the app root, so the dock and its
//      Update button never rendered; every user who installed 1.27.0 needed a
//      manual reinstall to reach the fix. The crash screen now updates itself.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { describeRenderError } from './RootErrorBoundary';

const here = dirname(fileURLToPath(import.meta.url));

// (1) The message comes first, whatever the engine's stack format.
{
    const webkit = new Error('Minified React error #185');
    webkit.stack = 'xr@tauri://localhost/assets/main.js:49:28499\nhA@tauri://localhost/assets/main.js:49:55399';
    const text = describeRenderError(webkit);
    assert.equal(text.split('\n')[0], 'Error: Minified React error #185', 'WebKit: the message is added above the frames');
    assert.ok(text.includes('xr@tauri://localhost'), 'WebKit: the frames are kept');

    const chrome = new Error('boom');
    const chromeText = describeRenderError(chrome);
    assert.equal(chromeText.split('\n')[0], 'Error: boom', 'Chrome: the stack already starts with the message');
    assert.equal(chromeText.split('Error: boom').length, 2, 'Chrome: the message is not repeated');

    const noStack = new Error('no frames');
    noStack.stack = '';
    assert.equal(describeRenderError(noStack), 'Error: no frames', 'no stack: the message alone');
    assert.equal(describeRenderError(null), '', 'no error: nothing');
}

// (2) The crash screen can update the app — and loads the updater only on click,
// so its render path stays dependency-free (it must render when all else fails).
{
    const source = readFileSync(join(here, 'RootErrorBoundary.tsx'), 'utf8');
    assert.ok(source.includes("await import('./lib/updateCheck')"), 'the updater is imported lazily, on click');
    assert.ok(!/^import .*updateCheck/m.test(source), 'the updater is never imported at module scope');
    assert.ok(source.includes('downloadAndInstallUpdate') && source.includes('relaunchApp'), 'it downloads, installs and relaunches');
    assert.ok(source.includes('Update ChatOSS'), 'the button is offered on the crash screen');
    assert.ok(source.includes('describeRenderError(this.state.error)'), 'the details box shows the message');
}

console.log('rootErrorBoundary tests passed.');
