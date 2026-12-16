// Run: npx tsx src/code/pane/fileLinkUrl.test.ts
//
// A tool line's file link must survive react-markdown 9's URL sanitising (it used to come out as <a href="">, and a
// click RELOADED THE APP — see fileLinkUrl.ts). Renders through the REAL react-markdown, so a library upgrade that
// changes the default transform is caught too.

import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { linkifyToolLines, pathFromFileHref } from '../../lib/fileLinks';
import { FILE_LINK_PREFIX, keepFileLinks } from './fileLinkUrl';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const render = (markdown: string, transform?: (url: string) => string): string =>
    renderToStaticMarkup(React.createElement(Markdown, transform ? { urlTransform: transform } : {}, markdown));

// the bug, reproduced: without the transform the file link is blanked
ok(render('[a](chatoss-file:///src/a.ts)').includes('<a href="">'), 'react-markdown 9 blanks chatoss-file: by default (the premise of the fix)');

// with it, the link survives and the handler can read the path back out of it
{
    const html = render(linkifyToolLines('⚙ `read_file` — read `src/a b.ts`'), keepFileLinks);
    const href = /<a href="([^"]*)"/.exec(html)?.[1] ?? '';
    ok(href.startsWith(FILE_LINK_PREFIX), `a linkified tool line keeps its chatoss-file: href (${href})`);
    ok(pathFromFileHref(href.replace(/&amp;/g, '&')) === 'src/a b.ts', '…and pathFromFileHref recovers the path (spaces included)');
}

// everything else is still sanitised exactly as before
for (const [md, expected] of [
    ['[x](javascript:alert(1))', '<a href="">'],
    ['[x](vscode://file/x)', '<a href="">'],
    ['[x](data:text/html,hi)', '<a href="">'],
    ['[x](file:///etc/passwd)', '<a href="">'],
    ['[x](chatoss-file://evil/x)', '<a href="">'], // two slashes + host is not our scheme's shape
    ['[x](https://example.com/a)', '<a href="https://example.com/a">'],
    ['[x](mailto:a@b.co)', '<a href="mailto:a@b.co">'],
    ['[x](docs/readme)', '<a href="docs/readme">'],
] as const) {
    ok(render(md, keepFileLinks).includes(expected), `${md} → ${expected}`);
}

console.log(`fileLinkUrl: ${n} assertions passed.`);
