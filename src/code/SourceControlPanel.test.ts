import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitStatusEntry } from '../lib/desktop';

register(new URL('../../scripts/test-css-loader.mjs', import.meta.url), import.meta.url);
const { default: SourceControlPanel } = await import('./SourceControlPanel');

const entry = (path: string, index: string, worktree: string, untracked = false): GitStatusEntry => ({
    path,
    index,
    worktree,
    conflicted: false,
    untracked,
    originalPath: null,
});

const html = renderToStaticMarkup(React.createElement(SourceControlPanel, {
    root: '/repo',
    isRepo: true,
    branch: 'main',
    entries: [
        entry('src/staged.ts', 'M', ' '),
        entry('src/edited.ts', ' ', 'M'),
        entry('new-file.ts', '?', '?', true),
    ],
    onRefresh: () => {},
    onOpenFile: () => {},
}));

assert.match(html, /aria-label="Source Control"/);
assert.match(html, /aria-label="Commit message"/);
assert.match(html, /Message \(.*Enter to commit on &quot;main&quot;\)/);
assert.match(html, /Staged Changes/);
assert.match(html, /Changes/);
assert.match(html, /Open File/);
assert.match(html, /Discard Changes/);
assert.match(html, /Stage Changes/);
assert.match(html, /Unstage Changes/);
assert.match(html, /Graph/);
assert.match(html, />U</);
assert.doesNotMatch(html, /Untracked Changes/);

// With only unstaged files the primary action says what it will do.
const unstagedOnly = renderToStaticMarkup(React.createElement(SourceControlPanel, {
    root: '/repo', isRepo: true, branch: 'main', entries: [entry('a.ts', ' ', 'M')], onRefresh: () => {}, onOpenFile: () => {},
}));
assert.match(unstagedOnly, />Commit All</);

console.log('SourceControlPanel: 13 render checks passed');
