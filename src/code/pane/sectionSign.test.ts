// Unit tests for §-expansion in the Code pane — the "funny formatted text" card.
//
// Run: npx tsx src/code/pane/sectionSign.test.ts
//
// The fixtures below are copied VERBATIM from the user's live store (the
// messages/thinking tables of ~/Library/Application Support/com.chatoss.desktop/
// chatoss.db) — these are the exact strings that produced the complaint "there
// is a funny formatted text that keeps appearing. this is the symbal: §". The
// 1,553-hit `thinking` field is represented first, because that is where the
// stream the user actually watches carries the glyph.
//
// Second half: the prompt half of the fix (NO_SECTION_SIGN_HINT must be in the
// Code system prompt for every mode — the habit comes from the repo's own docs,
// so read-only modes and sub-agents need the rule too).

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { buildCodeSystemContent } from '../projectContext';
import { expandSectionSigns, remarkSectionSigns } from './sectionSign';

let failures = 0;
let checks = 0;
const check = (condition: boolean, message: string): void => {
    checks += 1;
    if (condition) {
        console.log(`  \u2713 ${message}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${message}`);
    }
};

// ── expandSectionSigns: the pure rendering rule ──────────────────────────────

console.log('expandSectionSigns — the glyphs a real transcript carries');
{
    // thinking-trace fixtures (the 1,553-hit field — reasoning about test files)
    check(
        expandSectionSigns('Also in §2 I access `featuredById(\'resend\')!` twice — non-null assertions; resend was verified in §1 with ok(). Fine.') ===
            'Also in section 2 I access `featuredById(\'resend\')!` twice — non-null assertions; resend was verified in section 1 with ok(). Fine.',
        'thinking: "in §2 … in §1" expands both, backticked code untouched'
    );
    check(
        expandSectionSigns('Hmm wait, maybe the problem is different: the `ok(...)` at test line 99 is the FIRST source assertion in §4, and it failed.') ===
            'Hmm wait, maybe the problem is different: the `ok(...)` at test line 99 is the FIRST source assertion in section 4, and it failed.',
        'thinking: "in §4, and it failed" expands mid-sentence'
    );
    // reply/prose fixtures (visible content)
    check(
        expandSectionSigns('`RELEASE.md` §2 now documents the Xcode gate (see below), `AGENTS.md` chip docs updated.') ===
            '`RELEASE.md` section 2 now documents the Xcode gate (see below), `AGENTS.md` chip docs updated.',
        'reply: "`RELEASE.md` §2" expands after a code span'
    );
    check(
        expandSectionSigns('— new §7/§8 pins. Failures were captured from live probes') ===
            '— new section 7/section 8 pins. Failures were captured from live probes',
        'reply: "§7/§8" expands both slashed refs'
    );
    check(
        expandSectionSigns('documented in `docs/lint-guards.md` §"Adding a new pipeline guard".') ===
            'documented in `docs/lint-guards.md` section "Adding a new pipeline guard".',
        '§ before a quoted section title expands'
    );
    check(
        expandSectionSigns('we would add Gmail in a new §. Then §4 updates.') ===
            'we would add Gmail in a new section. Then section 4 updates.',
        'standalone "a new §." → "a new section." (punctuation-followed form)'
    );
    check(
        expandSectionSigns('see 37 C.F.R. §§107 and §§2.6(a)') === 'see 37 C.F.R. sections 107 and sections 2.6(a)',
        'the double "§§" (legal plural) becomes "sections"'
    );
    check(expandSectionSigns('no glyphs here') === 'no glyphs here', 'clean text passes through untouched');
    check(
        expandSectionSigns(expandSectionSigns('in §4')) === 'in section 4',
        'idempotent — a second pass cannot double-expand'
    );
}

// ── the remark plugin: prose only, code untouched ────────────────────────────

console.log('remarkSectionSigns — the plugin walks text nodes only');
{
    // A tiny mdast in the exact shape remark produces: a paragraph with prose +
    // an inline code span, a fenced code block, and an emphasis child.
    type TestNode = { type: string; value?: string; children?: TestNode[] };
    const tree: TestNode = {
        type: 'root',
        children: [
            {
                type: 'paragraph',
                children: [
                    { type: 'text', value: 'See §2 of ' },
                    { type: 'inlineCode', value: 'RELEASE.md §2' },
                    { type: 'text', value: ' and the ' },
                    { type: 'emphasis', children: [{ type: 'text', value: '§9 pins' }] },
                ],
            },
            { type: 'code', lang: 'bash', value: "grep '§' docs/architecture.md" } as TestNode,
        ],
    };
    remarkSectionSigns()(tree);

    const para = tree.children![0].children!;
    check(para[0].value === 'See section 2 of ', 'paragraph prose expands');
    check(para[1].value === 'RELEASE.md §2', 'inlineCode keeps its literal characters');
    check(para[3].children![0].value === 'section 9 pins', 'emphasis children expand');
    check(tree.children![1].value === "grep '§' docs/architecture.md", 'fenced code block is never touched');
}

// ── end-to-end: the REAL ReactMarkdown pipeline (parse + gfm + plugin + render)
// This is the strongest pin in the file: it invokes the same component the pane
// does, so a react-markdown upgrade that silently stops calling the plugin (or
// reshapes the AST) fails HERE, not in front of the user.

console.log('end-to-end — the real pipeline renders § as words, code keeps literals');
{
    const fixtures = [
        '`RELEASE.md` §2 now documents the Xcode gate (see below), `AGENTS.md` chip docs updated.',
        '- **`src/lib/connectCatalog.test.ts`** — new §7/§8 pins. Failures were captured from live probes.',
        "Also in §2 I access `featuredById('resend')!` twice — non-null assertions; resend was verified in §1.",
        "```bash\ngrep -rn '§' docs/architecture.md | head\n```\nTrailing prose after the fence: see §4.",
    ];
    const stripCode = (html: string): string =>
        html.replace(/<code>[\s\S]*?<\/code>/g, '<code>[literal]</code>').replace(/<pre>[\s\S]*?<\/pre>/g, '<pre>[literal]</pre>');
    for (const md of fixtures) {
        const html = renderToStaticMarkup(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            React.createElement(ReactMarkdown as any, { remarkPlugins: [remarkGfm, remarkSectionSigns] }, md)
        );
        check(!stripCode(html).includes('§'), `no § outside code/pre: ${md.slice(0, 48)}…`);
    }
    const releaseHtml = renderToStaticMarkup(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        React.createElement(ReactMarkdown as any, { remarkPlugins: [remarkGfm, remarkSectionSigns] }, fixtures[0])
    );
    check(releaseHtml.includes('section 2 now documents'), 'the release-session fixture renders "section 2"');
    check(releaseHtml.includes('<code>RELEASE.md</code>'), 'its inline code span keeps the filename literal');
}

// ── the prompt half: every Code mode carries the rule ────────────────────────

console.log('NO_SECTION_SIGN_HINT — present in the Code system prompt for every mode');
{
    const phrase = 'Never write the "§" section sign';
    const agent = buildCodeSystemContent('', 'PROJECT ROOT', true);
    const plan = buildCodeSystemContent('', 'PROJECT ROOT', true, '', { mode: 'plan' });
    const ask = buildCodeSystemContent('', 'PROJECT ROOT', true, '', { mode: 'ask' });
    const create = buildCodeSystemContent('', 'PROJECT ROOT', true, '', { isCreate: true });
    check(agent.includes(phrase), 'agent mode carries the § rule');
    check(plan.includes(phrase), 'plan (read-only) mode carries the § rule');
    check(ask.includes(phrase), 'ask (read-only) mode carries the § rule');
    check(create.includes(phrase), 'create mode carries the § rule');
    check(agent.includes('section 2 of RELEASE.md'), 'the rule shows the replacement form');
}

console.log(failures === 0 ? `\nall ${checks} assertions passed` : `\n${failures} of ${checks} FAILED`);
if (failures > 0) process.exit(1);
