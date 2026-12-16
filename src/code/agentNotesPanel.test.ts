import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AgentNotes from './AgentNotes';
import type { AgentEditSnapshot } from './agentChanges';

const snapshot: AgentEditSnapshot = {
    path: '/repo/src/App.tsx',
    seq: 4,
    autoReveal: false,
    after: '',
    summary: 'Updated `helper` and `Card`; added `WelcomeBanner`.',
    intent: 'Make the empty state clearer',
    ranges: [
        { kind: 'modified', startLine: 12, endLine: 15, deletedLines: 2 },
        { kind: 'added', startLine: 30, endLine: 32 },
    ],
};

const html = renderToStaticMarkup(React.createElement(AgentNotes, {
    snapshot,
    filePath: '/repo/src/App.tsx',
    content: "import { helper } from './helper';\nimport { Card } from '../ui/Card';\n",
    projectRoot: '/repo',
    onOpenFile: async () => {},
    onRevealRange: () => {},
    onReview: () => {},
    canRevealRanges: true,
}));

assert.match(html, /aria-label="Agent notes"/);
assert.match(html, /Updated `helper` and `Card`; added `WelcomeBanner`\./);
assert.match(html, /Why/);
assert.match(html, /Responding to your request/);
assert.match(html, /Make the empty state clearer/);
assert.match(html, /\+7/);
assert.match(html, /−2/);
assert.match(html, /src\/App.tsx/);
assert.match(html, /Review diff/);
assert.match(html, /L12–15/);
assert.match(html, /L30–32/);
assert.match(html, /Project connections/);
assert.match(html, /\.\/helper/);
assert.match(html, /\.\.\/ui\/Card/);
assert.doesNotMatch(html, /changed line 12.*added lines 30/);

console.log('agentNotesPanel: 15 render checks passed');
