// Run: npx tsx src/components/modeSettings.test.ts
//
// Settings → Agents: "Modes in the mode selector" (check which modes the selector offers) and the
// "PR Review rules" panel (the constitution, readable in full, plus the user's own rules). Rendered with the
// real components through react-dom/server, clicked by calling the handlers the element tree carries, and
// pinned at the wiring points (Settings, App, Composer, the selector pill) where this kind of feature
// silently breaks: a setting that is saved but never read, a hidden mode that reaches the model as text, a
// pill that names the wrong mode.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ModeVisibilityField from './ModeVisibilityField';
import PrReviewRulesField from './PrReviewRulesField';
import ModeSelector, { MODE_OPTIONS } from '../code/pane/ModeSelector';
import type { CodeMode } from '../code/codeEngineTypes';
import { EXTRA_RULES_MAX_CHARS, EXTRA_RULES_MAX_LINES, PR_REVIEW_CONSTITUTION, enforcementOf } from '../lib/prReviewConstitution';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const ALL: CodeMode[] = MODE_OPTIONS.map((option) => option.value);
const noop = (): void => {};

/** Every element in a React tree, depth first — calling a function component once gives its element tree. */
const walk = (node: unknown, visit: (el: React.ReactElement<Record<string, unknown>>) => void): void => {
    if (Array.isArray(node)) {
        node.forEach((child) => walk(child, visit));
        return;
    }
    if (!React.isValidElement(node)) return;
    const el = node as React.ReactElement<Record<string, unknown>>;
    visit(el);
    walk(el.props.children, visit);
};
const checkboxes = (tree: unknown): Array<React.ReactElement<Record<string, unknown>>> => {
    const out: Array<React.ReactElement<Record<string, unknown>>> = [];
    walk(tree, (el) => {
        if (el.type === 'input' && el.props.type === 'checkbox') out.push(el);
    });
    return out;
};

const field = (hidden: CodeMode[], defaultMode: CodeMode, onChange: (h: CodeMode[]) => void = noop) =>
    React.createElement(ModeVisibilityField, { hidden, defaultMode, onChange });
const markup = (hidden: CodeMode[], defaultMode: CodeMode): string => renderToStaticMarkup(field(hidden, defaultMode));
const count = (text: string, needle: string): number => text.split(needle).length - 1;

// ── the mode checklist ──────────────────────────────────────────────────────
{
    const html = markup([], 'auto');
    eq(count(html, 'type="checkbox"'), ALL.length, 'one checkbox per mode — derived from MODE_OPTIONS');
    eq(count(html, 'checked=""'), ALL.length, 'defaulted to ALL checked');
    for (const option of MODE_OPTIONS) ok(html.includes(option.name) && html.includes(option.sub), `${option.name}: its name and its one-line description are shown`);
    ok(!html.includes('Show all modes'), 'nothing hidden → no "Show all" link');
    ok(/mode-check-tag[^>]*>default</.test(html), 'the default mode is tagged');
    ok(count(html, 'disabled=""') === 1, 'and ONLY the default mode is locked when everything is checked');
}
{
    const html = markup(['launch', 'orchestrate'], 'auto');
    eq(count(html, 'checked=""'), ALL.length - 2, 'hidden modes render unchecked');
    ok(html.includes('Show all modes'), 'something hidden → a one-click way back');
}
{
    // down to a single visible mode: it cannot be unchecked, whichever it is
    const hidden = ALL.filter((m) => m !== 'plan');
    const html = markup(hidden, 'plan');
    ok(count(html, 'disabled=""') === 1, 'the last visible mode is locked');
}
{
    // two visible, default 'agent': the other one is free to go
    const html = markup(ALL.filter((m) => m !== 'agent' && m !== 'plan'), 'agent');
    eq(count(html, 'disabled=""'), 1, 'only the default is locked while another can still be hidden');
}
ok(/default mode — pick another default first/.test(markup([], 'auto').replace(/&#x27;/g, "'")), 'the locked default says why, in a tooltip');

// ── clicking ────────────────────────────────────────────────────────────────
{
    let got: CodeMode[] | null = null;
    const tree = ModeVisibilityField({ hidden: [], defaultMode: 'auto', onChange: (h) => (got = h) });
    const boxes = checkboxes(tree);
    const launch = boxes[ALL.indexOf('launch')];
    (launch.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    eq(got, ['launch'], 'unchecking Launch hides exactly Launch');
    const auto = boxes[ALL.indexOf('auto')];
    ok(auto.props.disabled === true, 'the default mode\'s checkbox is disabled');
    got = null;
    (auto.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    eq(got, [], 'and even a forced click cannot hide it (the logic refuses, not just the DOM)');
}
{
    let got: CodeMode[] | null = null;
    const tree = ModeVisibilityField({ hidden: ['launch'], defaultMode: 'auto', onChange: (h) => (got = h) });
    const boxes = checkboxes(tree);
    (boxes[ALL.indexOf('launch')].props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    eq(got, [], 're-checking shows it again');
    let reset: CodeMode[] | null = null;
    const withReset = ModeVisibilityField({ hidden: ['launch', 'plan'], defaultMode: 'auto', onChange: (h) => (reset = h) });
    let button: React.ReactElement<Record<string, unknown>> | null = null;
    walk(withReset, (el) => {
        if (el.type === 'button' && el.props.className === 'mode-check-reset') button = el;
    });
    ok(button !== null, 'the "Show all modes" button exists when something is hidden');
    ((button as unknown as React.ReactElement<Record<string, unknown>>).props.onClick as () => void)();
    eq(reset, [], '…and it clears the hidden list');
}

// ── the pill names the chat's REAL mode, even when the menu does not list it ─
{
    const pill = (mode: CodeMode, allowed: CodeMode[]): string => renderToStaticMarkup(React.createElement(ModeSelector, { mode, onChange: noop, allowed }));
    ok(pill('launch', ['agent', 'auto']).includes('mode-pill-name">Launch<'), 'a chat in a hidden mode still shows its own name (it used to show the first listed mode)');
    ok(pill('launch', ['agent', 'auto']).includes('mode-launch'), 'and its own colour class');
    ok(pill('agent', ['agent', 'auto']).includes('mode-pill-name">Agent<'), 'control: a listed mode is named as before');
    ok(pill('pr-review', ALL).includes('mode-pill-name">PR Review<'), 'control: PR Review is named');
}

// ── the PR Review rules panel ───────────────────────────────────────────────
{
    const html = renderToStaticMarkup(React.createElement(PrReviewRulesField, { extraRules: '', onChange: noop })).replace(/&#x27;/g, "'");
    ok(html.includes('Never make the user look stupid'), 'titled with the constitution\'s name');
    for (const rule of PR_REVIEW_CONSTITUTION) {
        ok(html.includes(rule.rule.replace(/&/g, '&amp;')) && html.includes(rule.detail.replace(/&/g, '&amp;').replace(/"/g, '&quot;')), `rule "${rule.id}" is shown in full — the same text the prompt carries`);
    }
    // 🔴 a badge never promises more than the code does: "refused" only where the app can turn a comment down
    const kinds = PR_REVIEW_CONSTITUTION.map((r) => enforcementOf(r));
    const labels = { blocks: 'refused by the app', partial: 'partly checked by the app', flags: 'flagged by the app', model: 'held by the model' } as const;
    for (const kind of ['blocks', 'partial', 'flags', 'model'] as const) {
        const expected = kinds.filter((k) => k === kind).length;
        ok(expected > 0, `control: the real list has a "${kind}" rule`);
        eq(count(html, labels[kind]), expected, `each "${kind}" rule wears the "${labels[kind]}" badge`);
    }
    ok(!html.includes('enforced by the app'), 'nothing claims plain "enforced" any more — the app turns down some breaches and only flags others');
    ok(/can check for certain, flags what it can only suspect/.test(html), 'and the panel says so up front');
    ok(new RegExp(`maxlength="${EXTRA_RULES_MAX_CHARS}"`, 'i').test(html), 'the user\'s box is capped');
    ok(/rules-count[^>]*>0 \/ /.test(html.replace(/<!-- -->/g, '')), 'with a running count');
    // the box is capped at EXTRA_RULES_MAX_LINES rules when the prompt is built: say so while the user types
    const render = (extraRules: string): string => renderToStaticMarkup(React.createElement(PrReviewRulesField, { extraRules, onChange: noop })).replace(/<!-- -->/g, '');
    const few = render('One.\nTwo.\nThree.');
    ok(new RegExp(`rules-count">3 / ${EXTRA_RULES_MAX_LINES} rules`).test(few), 'the count shows the rules typed against the limit');
    ok(!few.includes('rules-over') && !/rules-count over/.test(few), 'and no warning while they fit');
    const many = render(Array.from({ length: EXTRA_RULES_MAX_LINES + 3 }, (_, i) => `Rule ${i}.`).join('\n'));
    ok(new RegExp(`rules-count over">${EXTRA_RULES_MAX_LINES + 3} / ${EXTRA_RULES_MAX_LINES} rules`).test(many), 'past the limit the count turns into a warning');
    ok(many.includes(`Only the first ${EXTRA_RULES_MAX_LINES} rules are used`), 'and says what happens to the rest');
    ok(render(Array.from({ length: EXTRA_RULES_MAX_LINES }, (_, i) => `Rule ${i}.`).join('\n')).includes('rules-count">'), 'control: exactly at the limit is still fine');
    let typed = '';
    const tree = PrReviewRulesField({ extraRules: '', onChange: (text) => (typed = text) });
    let area: React.ReactElement<Record<string, unknown>> | null = null;
    walk(tree, (el) => {
        if (el.type === 'textarea') area = el;
    });
    ok(area !== null, 'there is a textarea for the user\'s own rules');
    ((area as unknown as React.ReactElement<Record<string, unknown>>).props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Never mention tickets.' } });
    eq(typed, 'Never mention tickets.', 'typing reaches the setting');
}

// ── the wiring (source pins) ────────────────────────────────────────────────
{
    const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const settings = read('./SettingsModal.tsx');
    const app = read('../App.tsx');
    const composer = read('../code/pane/Composer.tsx');
    const pane = read('../code/CodeChatPane.tsx');
    const css = read('../App.css');

    ok(/<ModeVisibilityField\s+hidden=\{draft\.hiddenCodeModes \?\? \[\]\}\s+defaultMode=\{draft\.defaultCodeMode\}/.test(settings), 'Settings → Agents renders the mode checklist from the draft');
    ok(/<PrReviewRulesField\s+extraRules=\{draft\.prReviewExtraRules \?\? ''\}/.test(settings), 'and the PR Review rules panel');
    ok(/CODE_MODE_OPTIONS\.filter\(\(option\) =>\s*visibleModes\(ALL_CODE_MODE_VALUES, draft\.hiddenCodeModes, \{ keep: draft\.defaultCodeMode \}\)\.includes\(option\.value\)/.test(settings), 'the Default Code mode control only offers modes that are still in the selector');
    ok(/hiddenCodeModes: CodeMode\[\];/.test(settings) && /prReviewExtraRules: string;/.test(settings), 'both settings are part of AppSettings');

    ok(/hiddenCodeModes: \[\],\s*prReviewExtraRules: '',/.test(app), 'the defaults are "nothing hidden" and "no extra rules"');
    ok(/merged\.hiddenCodeModes = normalizeHiddenModes\(\s*merged\.hiddenCodeModes,\s*MODE_OPTIONS\.map\(\(option\) => option\.value\),\s*merged\.defaultCodeMode,\s*\);/.test(app), 'a saved value is sanitized on load (unknown modes, the default mode, "everything hidden")');
    ok(/merged\.prReviewExtraRules = sanitizeExtraRules\(merged\.prReviewExtraRules\);/.test(app), 'and so are the user\'s rules');
    ok(/hiddenCodeModes: settings\.hiddenCodeModes,\s*prReviewExtraRules: settings\.prReviewExtraRules,/.test(app), 'both reach every chat engine through the shared chat props');
    ok(/buildCodeSystemContent\(chatPropsBaseRef\.current\.systemPrompt, projectContext, true, '', \{[^}]*prReviewRules: chatPropsBaseRef\.current\.prReviewExtraRules,/.test(app), 'the installed-app prompt reads the rules through a ref (its port is built once, at mount — a closure read froze them)');
    ok(!/chatPropsBase\.prReviewExtraRules/.test(app), 'and nothing in App reads them off the closed-over object');

    ok(/visibleModes\(ALL_MODE_VALUES, hiddenModes, \{ allowed: allowedModes \}\)/.test(composer), 'the / palette offers the visible modes');
    ok(/visibleModes\(ALL_MODE_VALUES, hiddenModes, \{ allowed: allowedModes, keep: mode \}\)/.test(composer), 'the dropdown too — always keeping the current mode');
    ok(/option\.value\.startsWith\(slashQuery\) && paletteModes\.includes\(option\.value\)/.test(composer), 'the palette filters through it');
    ok(/allowed=\{selectorModes\}/.test(composer), 'and the pill gets the same list');
    // 🔴 the escape hatch: a full typed command must still be CONSUMED for a hidden mode (never sent to the model)
    ok(/const SLASH_MODE_COMMANDS = new Set\(MODE_OPTIONS\.map\(\(option\) => `\/\$\{option\.value\}`\)\);/.test(pane), 'the typed-command check still derives from EVERY mode, so /launch is never sent as a message');

    for (const name of ['mode-check-list', 'mode-check-row', 'mode-check-name', 'mode-check-sub', 'mode-check-tag', 'rules-details', 'rules-list', 'rules-badge']) {
        ok(new RegExp(`\\.${name}\\b`).test(css), `.${name} is styled`);
    }
    ok(/\.rules-badge\.partial\s*\{[^}]*var\(--amber\)/.test(css) && /\.rules-count\.over,\s*\.rules-over\s*\{[^}]*var\(--danger\)/.test(css), 'the "only flagged" badge and the over-limit count use theme tokens that exist in both themes');
    const blockStart = css.indexOf('Settings → Agents → "Modes in the mode selector"');
    const block = css.slice(blockStart, css.indexOf('.modal-footer {', blockStart));
    const declarations = block.replace(/\/\*[\s\S]*?\*\//g, '');
    ok(declarations.length > 800, 'control: the two new style blocks were found');
    ok(!/#[0-9a-fA-F]{3,8}\b/.test(declarations) && !/\b(rgb|rgba|hsl)\(/.test(declarations) && !/\b(white|black)\b(?!-)/.test(declarations), 'theme tokens only — no hard-coded colour that breaks dark mode');
}

console.log(`modeSettings: ${n} assertions passed.`);
