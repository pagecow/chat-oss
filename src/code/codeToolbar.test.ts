// Run: npx tsx src/code/codeToolbar.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/code/CodeToolbar.tsx, src/code/codeLayout.ts,
// src/code/CodeSection.tsx, src/code/code.css AND src-tauri/src/main.rs. It must
// never re-implement what it checks.
//
// What it guards (owner report, 2026-10):
//   1. "cmd+j opens the right side but I cannot type cmd+j again to auto close."
//      The drawer focuses the terminal when it opens, and xterm cancels every
//      keydown it does not act on — ⌘J included. That cancel suppressed BOTH the
//      native accelerator and the old bubble-phase window listener, so the panel
//      could never be closed from the keyboard again. The keydown listener MUST
//      therefore be registered in the CAPTURE phase (before the focused textarea
//      sees it), MUST stop propagation (so ⌘J is not typed into the shell), and
//      MUST share one guarded toggle with the native menu event (one physical
//      press = one toggle, never two cancelling toggles).
//   2. The single editor-panel toggle in the top-right corner was replaced by a
//      Claude-desktop-style row of view icons: Terminal ⌘J, Changes ⇧⌘D, Files
//      ⇧⌘F, Kanban. Clicking the icon of the view that is already open closes the
//      panel. The shortcuts must exist in the browser listener AND as native
//      accelerators (only those are reliable in the packaged app).
//   3. The project sidebar must never float over the chat, and the chat must stay
//      centered over the bottom dock with the right side closed. The layout math
//      (codeLayout.ts) must therefore always reserve the sidebar's width AND a
//      mirror image of it on the right, shrinking both together at narrow widths
//      rather than letting the chat collapse.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_TOOL_ENTRIES } from './CodeToolbar';
import {
    CHAT_MIN,
    SIDEBAR_W,
    balanceWidthFor,
    rightRoomFor,
    sidebarWidthFor,
} from './codeLayout';

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const ROOT = process.cwd();
const section = readFileSync(join(ROOT, 'src/code/CodeSection.tsx'), 'utf8');
const toolbar = readFileSync(join(ROOT, 'src/code/CodeToolbar.tsx'), 'utf8');
const ideEditor = readFileSync(join(ROOT, 'src/code/IdeEditor.tsx'), 'utf8');
// Comments are stripped before parsing the stylesheet: the rules under test
// carry long explanatory comments containing `:`/`;` in prose.
const css = readFileSync(join(ROOT, 'src/code/code.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const mainRs = readFileSync(join(ROOT, 'src-tauri/src/main.rs'), 'utf8');

/** Body of the LAST rule whose selector list matches `selector` exactly. */
function ruleBody(selector: string): string {
    const blocks: string[] = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
        const selectors = m[1].split('\n').pop()!.trim();
        if (selectors === selector) blocks.push(m[2]);
    }
    assert.ok(blocks.length > 0, `no CSS rule found for selector \`${selector}\``);
    return blocks[blocks.length - 1];
}

function declaration(selector: string, prop: string): string {
    const body = ruleBody(selector);
    const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(body);
    assert.ok(m, `\`${selector}\` has no \`${prop}\` declaration`);
    return m![1].trim();
}

console.log('codeToolbar');

// ── 1. One icon per right-side view, with the Claude-desktop shortcuts ────────
check('the toolbar has an entry per right-side view with the reference shortcuts', () => {
    const byId = Object.fromEntries(CODE_TOOL_ENTRIES.map((entry) => [entry.id, entry]));
    assert.deepEqual(Object.keys(byId).sort(), ['diff', 'editor', 'kanban', 'terminal']);
    assert.equal(byId.terminal.shortcut, '⌘J');
    assert.equal(byId.diff.shortcut, '⇧⌘D');
    assert.equal(byId.diff.label, 'Changes');
    assert.equal(byId.editor.shortcut, '⇧⌘F');
    assert.equal(byId.editor.label, 'Files');
    // Kanban is reachable by click only — no shortcut is advertised for it.
    assert.equal(byId.kanban.shortcut, undefined);
});

check('the shortcut keys the handlers listen for match the advertised ones', () => {
    for (const entry of CODE_TOOL_ENTRIES) {
        if (!entry.shortcut) {
            assert.equal(entry.key, undefined, `${entry.id} advertises no shortcut but declares a key`);
            continue;
        }
        assert.ok(entry.key, `${entry.id} advertises ${entry.shortcut} but declares no key`);
        assert.ok(
            entry.shortcut.includes(entry.key.toUpperCase()),
            `${entry.id}'s printed shortcut ${entry.shortcut} does not name its key \`${entry.key}\``,
        );
        assert.equal(
            entry.shortcut.includes('⇧'),
            Boolean(entry.shift),
            `${entry.id}'s printed shortcut ${entry.shortcut} and its shift flag disagree`,
        );
    }
});

check('the icons are the top-right cluster of the shell, replacing the single toggle', () => {
    assert.match(section, /import CodeToolbar from '\.\/CodeToolbar'/);
    const clusterAt = section.indexOf('code-window-controls-right');
    const toolbarAt = section.indexOf('<CodeToolbar');
    assert.ok(clusterAt > 0 && toolbarAt > clusterAt, 'the toolbar must render inside the top-right cluster');
    assert.ok(
        !/code-rightpanel-toggle \$\{rightOpen \? 'is-open' : ''\}/.test(section),
        'the old single editor-panel toggle must not come back — the toolbar owns that corner now',
    );
    assert.match(toolbar, /className=\{`code-tool-btn \$\{active \? 'is-active' : ''\}`\}/);
    assert.match(toolbar, /aria-pressed=\{active\}/, 'each icon must announce whether its panel is open');
});

check('IDE view drops the Files icon (the Explorer is always on screen)', () => {
    // The owner's rule: in the IDE the middle section is files, the Explorer always
    // shows them, so a Files toggle in the corner has nothing to open. ⇧⌘F still
    // collapses the sidebar — only the ICON is gone.
    assert.match(
        toolbar,
        /if \(ideMode && entry\.id === 'editor'\) return null;/,
        'CodeToolbar must not render the Files icon in IDE view',
    );
    assert.match(toolbar, /const active = ideMode && ideState/, 'the other IDE icons stay, driven by ideState');
});

check('the IDE editor strip is FILES only — Changes and Kanban live in the corner', () => {
    // The owner's report: "I don't like seeing the diff and kanban icons in the new
    // middle code section, they should just stay in the top right corner".
    assert.ok(
        !/code-ide-strip-btn[^]*?title="Changes/.test(ideEditor),
        'the Changes button must not be in the IDE editor strip (the corner cluster owns it)',
    );
    assert.ok(
        !/code-ide-strip-btn[^]*?title="Kanban"/.test(ideEditor),
        'the Kanban button must not be in the IDE editor strip',
    );
    assert.match(ideEditor, /title="Plan"/, 'the Plan affordance stays — it has no corner equivalent');
});

// ── 2. ⌘J / ⇧⌘D / ⇧⌘F: capture phase, one toggle per press, native + browser ──
check('the keydown listener runs in the CAPTURE phase (xterm cannot swallow it)', () => {
    const at = section.indexOf("window.addEventListener('keydown', onKeyDown");
    assert.ok(at > 0, 'the Right-panel shortcut listener must stay a window keydown listener');
    assert.ok(
        section.includes("window.addEventListener('keydown', onKeyDown, true)"),
        'the listener MUST be registered with `true` (capture): the drawer focuses the terminal, and ' +
            'xterm cancels keydowns in the bubble phase — that is exactly why ⌘J could open the panel ' +
            'but never close it',
    );
});

check('the shortcut handler stops the chord reaching the terminal and the browser', () => {
    const at = section.indexOf("window.addEventListener('keydown', onKeyDown, true)");
    const before = section.slice(Math.max(0, at - 2600), at);
    assert.match(before, /event\.preventDefault\(\)/, 'the chord must not also reach the browser/shell');
    assert.match(before, /event\.stopPropagation\(\)/, 'the chord must not also be typed into the terminal');
    assert.match(before, /if \(!\(event\.metaKey \|\| event\.ctrlKey\) \|\| event\.altKey \|\| event\.repeat\) return;/);
});

check('one physical press toggles ONCE even when both delivery paths fire', () => {
    assert.match(
        section,
        /const lastShortcutRef = useRef<\{ id: WorkAreaTab \| null; at: number \}>/,
        'the double-delivery guard must survive',
    );
    assert.match(section, /if \(last\.id === id && now - last\.at < 200\) return;/);
    // Every shortcut, and the native menu events, must go THROUGH the guard.
    for (const handler of ['handleToggleTerminal', 'handleToggleChanges', 'handleToggleFiles']) {
        assert.match(
            section,
            new RegExp(`const ${handler} = useCallback\\(\\(\\) => \\{\\s*shortcutOnce\\(`),
            `${handler} must route through shortcutOnce (the two-delivery guard)`,
        );
    }
    const nativeAt = section.indexOf("bind('toggle-terminal', handleToggleTerminal)");
    assert.ok(nativeAt > 0, 'the native menu listener for the terminal must stay');
    assert.match(section.slice(nativeAt, nativeAt + 240), /bind\('toggle-changes', handleToggleChanges\)/);
    assert.match(section.slice(nativeAt, nativeAt + 240), /bind\('toggle-files', handleToggleFiles\)/);
});

check('selecting the view already showing CLOSES the panel (⌘J auto-close)', () => {
    const at = section.indexOf('const togglePanel = useCallback(');
    assert.ok(at > 0, 'togglePanel must exist');
    const body = section.slice(at, at + 2800);
    assert.match(
        body,
        /if \(rightOpenRef\.current && tabRef\.current === target\) \{\s*setRightOpen\(false\);/,
        'toggling the view that is already open must close the drawer — the reported bug',
    );
    // IDE view: every icon must toggle its own surface, never only open it.
    assert.match(body, /setIdeTerminalOpen\(\(value\) => !value\)/, 'the IDE terminal icon must toggle the bottom panel');
    assert.match(body, /value === 'changes' \? null : 'changes'/, 'the IDE Changes icon must toggle the Changes view');
    assert.match(body, /setSidebarCollapsed\(\(value\) => !value\)/, 'the IDE Files icon must toggle the Explorer');
    assert.match(body, /value === 'kanban' \? null : 'kanban'/, 'the IDE Kanban icon must toggle the board');
    assert.match(body, /code\.setTab\(target\);\s*setRightOpen\(true\);/, 'any other view opens/switches the drawer');
    // The IDE view has no drawer: the same three shortcuts act on its own surfaces
    // and must return BEFORE the drawer branch (which would open a drawer that
    // isn't mounted). See the IDE view section of AGENTS.md.
    const ideAt = body.indexOf('if (ideMode) {');
    const drawerAt = body.indexOf('if (rightOpenRef.current && tabRef.current === target)');
    assert.ok(ideAt > 0 && ideAt < drawerAt, 'the IDE branch comes first and returns');
    assert.match(body.slice(ideAt, drawerAt), /setIdeTerminalOpen\(\(value\) => !value\)/, '⌘J toggles the bottom terminal in the IDE');
    assert.match(body.slice(ideAt, drawerAt), /value === 'changes' \? null : 'changes'/, '⇧⌘D toggles the Changes view in the IDE');
    assert.match(body.slice(ideAt, drawerAt), /setSidebarCollapsed\(\(value\) => !value\)/, '⇧⌘F toggles the Explorer sidebar in the IDE');
});

check('the packaged app gets native accelerators for all three shortcuts', () => {
    for (const accelerator of ['CmdOrCtrl+J', 'CmdOrCtrl+Shift+D', 'CmdOrCtrl+Shift+F']) {
        assert.ok(mainRs.includes(`.accelerator("${accelerator}")`), `main.rs is missing the ${accelerator} accelerator`);
    }
    for (const event of ['toggle-terminal', 'toggle-changes', 'toggle-files']) {
        assert.ok(
            mainRs.includes(`emit_menu_command(app, "${event}", None)`),
            `main.rs never emits "${event}", so the menu item would silently do nothing`,
        );
    }
    assert.match(mainRs, /\.item\(&toggle_changes\)/);
    assert.match(mainRs, /\.item\(&toggle_files\)/);
});

// ── 3. The sidebar is in flow; the chat stays centered over the dock ─────────
check('the stylesheet gives the shell a sidebar track and a balance track', () => {
    const template = declaration('.code-shell', 'grid-template-columns').replace(/\s+/g, ' ');
    assert.match(template, /var\(--code-sidebar-w\)/, "the shell must reserve the sidebar's own column");
    assert.match(template, /var\(--code-balance-w\)/, 'the shell must reserve the mirror column');
    assert.match(template, /minmax\(var\(--code-chat-min\), 1fr\)/, 'the chat column keeps its minimum');
    // The sidebar can no longer be an absolute overlay.
    const sidebarRule = ruleBody('.code-shell .code-sidebar');
    assert.match(sidebarRule, /grid-column: 1/, 'the sidebar must occupy the first grid track');
    assert.ok(
        !/position:\s*absolute/.test(css.split('.code-shell--sidebar-collapsed')[0].split('.code-shell .code-sidebar')[1] ?? ''),
        'the Code sidebar must not be positioned absolutely over the chat',
    );
    assert.ok(
        !/position:\s*absolute/.test(sidebarRule),
        'the Code sidebar must stay in the grid flow — never an overlay over the chat',
    );
});

check('the balance column mirrors the sidebar so the chat centers over the dock', () => {
    assert.match(
        section,
        /const balanceWidth = sidebarInFlow \? balanceWidthFor\(sidebarWidth, drawerOpen\) : 0;/,
        'CodeSection must derive the balance from the sidebar width (0 while the drawer is open)',
    );
    assert.match(
        section,
        /'--code-balance-w': ideMode \? '0px' : `\$\{balanceWidth\}px`/,
        'the balance must reach CSS (0 in the IDE view, which has no balance column)',
    );
    assert.match(
        section,
        /'--code-sidebar-w': `\$\{ideMode \? ideSidebarW : sidebarWidth\}px`/,
        'the sidebar width must reach CSS (the IDE computes its own so the editor keeps its floor)',
    );
    // At a normal window the chat column is symmetric about the window's center.
    const win = 1280;
    const sidebar = sidebarWidthFor(win, false);
    const balance = balanceWidthFor(sidebar, false);
    assert.equal(sidebar, SIDEBAR_W);
    assert.equal(balance, sidebar, 'the right gutter must equal the left one, or the chat is not centered');
    const chatLeft = sidebar;
    const chatRight = win - balance;
    assert.equal((chatLeft + chatRight) / 2, win / 2, 'the chat column must be centered on the window');
});

check('the drawer opening drops the balance and yields to the chat minimum', () => {
    assert.equal(balanceWidthFor(SIDEBAR_W, true), 0, 'an open drawer takes the right side itself');
    for (const win of [720, 900, 1024, 1180, 1280, 1600]) {
        const sidebar = sidebarWidthFor(win, true);
        const room = rightRoomFor(win, sidebar);
        assert.ok(room >= 0, `${win}px window: negative drawer room`);
        assert.ok(
            sidebar + CHAT_MIN <= win,
            `${win}px window: the sidebar (${sidebar}) plus the chat minimum exceeds the window`,
        );
        assert.ok(
            room + sidebar + CHAT_MIN <= win,
            `${win}px window: the drawer would squeeze the chat below its minimum`,
        );
    }
});

check('narrow windows shrink the sidebar and its mirror together, never the chat', () => {
    for (const win of [720, 800, 900, 1000, 1039, 1040, 1100]) {
        const sidebar = sidebarWidthFor(win, false);
        const balance = balanceWidthFor(sidebar, false);
        assert.ok(sidebar <= SIDEBAR_W, `${win}px window: the sidebar grew past its design width`);
        assert.ok(sidebar >= 0, `${win}px window: negative sidebar width`);
        assert.equal(balance, sidebar, `${win}px window: the two gutters must stay equal to stay centered`);
        const chat = win - sidebar - balance;
        assert.ok(
            chat >= CHAT_MIN,
            `${win}px window: the chat column is ${chat}px — below its ${CHAT_MIN}px minimum, so the ` +
                'composer controls would collide instead of the gutters shrinking first',
        );
        assert.equal((sidebar + (win - balance)) / 2, win / 2, `${win}px window: chat column is off-center`);
    }
    // Below the width where both gutters can coexist with the chat minimum, both
    // collapse to 0 (the chat gets the whole window) rather than overlapping it.
    assert.equal(sidebarWidthFor(400, false), 0);
    assert.equal(sidebarWidthFor(400, true), 0);
});

check('fullscreen and the Worktrees page collapse both gutter tracks', () => {
    // Two rules target .code-shell--fullscreen (the grid template and the gutter
    // vars), so collect every body before looking for declarations.
    const bodies: string[] = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
        if (m[1].split('\n').pop()!.trim() === '.code-shell--fullscreen') bodies.push(m[2]);
    }
    assert.ok(bodies.length > 0, 'no .code-shell--fullscreen rule');
    const joined = bodies.join(';');
    assert.match(joined, /grid-template-columns:\s*0 0 1fr 0/, 'fullscreen must collapse the gutter columns');
    assert.match(joined, /--code-sidebar-w:\s*0px/);
    assert.match(joined, /--code-balance-w:\s*0px/);
    const worktrees = ruleBody('.code-shell--worktrees');
    assert.match(worktrees, /--code-sidebar-w:\s*0px/);
    assert.match(worktrees, /--code-balance-w:\s*0px/);
});

console.log(`\n${passed} checks passed`);
