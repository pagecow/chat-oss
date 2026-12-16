// 🚀 Launch-mode scrolling + the sidebar's Launch running dot.
//
// Two user-reported bugs, one file each, both reproduced in a real Chromium
// against the verbatim shipped code before the fix (tmp/scratch harness at the
// time of the fix; the assertions below pin the mechanism so a regression fails
// a test instead of a user):
//
//  1. "in 4 square view mode, i am [not] able to scroll up or down, and in
//     column view, i am [not able] to scroll left or right. scrolling on row
//     view works fine."
//     Two independent causes, proven by bisection:
//       • Squares/Rows had NO wheel handler at all — an xterm consumes the wheel
//         (xterm 6's viewport is VSCode's SmoothScrollableElement, which calls
//         preventDefault even at its own scroll edge), so a wheel over a card
//         never reached the grid. Measured: 5 × wheelDown(120) over a card
//         scrolled the grid 0px without the handler, 187px (to the clamp) with it.
//       • Columns HAD a handler, but `.launch-grid--columns` also carried
//         `scroll-snap-type: x proximity`, and Chromium re-snaps every
//         PROGRAMMATIC scrollLeft back to the nearest snap point. Measured: the
//         handler's 500px of scrollLeft landed back at 12px (the grid padding)
//         with the snap present and scrolled freely without it. One removed CSS
//         declaration flipped the behavior — that is the proof.
//     The fix is one unified capture-phase handler on the grid for every view,
//     direction-aware, falling through to the terminal's scrollback at the
//     grid's edges — plus removing the snap.
//
//  2. "there is no indication that the session is running in the left project
//     conversation" — Launch chats stream terminal agents, but the sidebar dot
//     reads runStatusById, which tracks Code sub-agent conversations only.
//     Fix: the engine mirrors launchWorkingByConversation, and the sidebar
//     consults it after runStatusById.
//
// Run: npx tsx src/code/launchScroll.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const panelTsx = readFileSync(join(HERE, 'LaunchPanel.tsx'), 'utf8');
const panelCss = readFileSync(join(HERE, 'LaunchPanel.css'), 'utf8');
const useChat = readFileSync(join(HERE, 'useChat.ts'), 'utf8');
const engineTypes = readFileSync(join(HERE, 'codeEngineTypes.ts'), 'utf8');
const sidebar = readFileSync(join(HERE, 'CodeSidebar.tsx'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. The wheel handler must be attached for EVERY view ────────────────────
// The v1.19.0 handler early-returned unless view === 'columns', which is exactly
// why Squares could not scroll vertically. The unified handler has no view gate:
{
    // Anchor on the listener attach itself and cut the effect at its cleanup —
    // a greedy [\s\S]* would swallow the neighboring resize-drag effect, which
    // legitimately still gates the drag axis on the current view.
    const effect = /const onWheel = \(event: WheelEvent\) => \{[\s\S]*?removeEventListener\('wheel', onWheel[\s\S]*?\}, \[\]\);/.exec(panelTsx);
    ok(effect, 'the LaunchPanel wheel effect must still exist (onWheel + capture attach)');
    ok(
        !/view !== 'columns'/.test(effect![0]) && !/view !== 'rows'/.test(effect![0]),
        "the wheel handler must not gate on the current view — Squares/Rows cards swallow " +
            "the wheel (xterm consumes it even at its scroll edge), so the grid can never " +
            'scroll over a card without the handler',
    );
    ok(
        effect![0].includes('capture: true, passive: false'),
        'the wheel listener must stay capture-phase + non-passive: capture runs BEFORE ' +
            "xterm's listener on the descendant viewport, and preventDefault needs passive:false",
    );
}

// ── 2. The handler must fall through at the grid's edge ─────────────────────
// Taking the wheel unconditionally would make the terminal's own scrollback
// unreachable by wheel; the chain (grid first, terminal at the edges) is the fix.
{
    ok(
        panelTsx.includes('const roomDown = grid.scrollTop + grid.clientHeight < grid.scrollHeight - 1;'),
        'the handler must compute room below (edge fall-through to terminal scrollback)',
    );
    ok(
        panelTsx.includes('if (wantX) grid.scrollLeft += deltaX;') &&
            panelTsx.includes('if (wantY) grid.scrollTop += deltaY;'),
        'the handler must scroll the grid programmatically after preventDefault',
    );
}

// ── 3. 🔴 The columns strip must NOT scroll-snap ────────────────────────────
// Measured in real Chromium: with scroll-snap-type present, programmatic
// scrollLeft increments (the only way to move the strip over an xterm) are
// re-snapped to the current card's snap point — 500px of wheel became 12px of
// movement. If the snap comes back, Columns freezes again.
{
    const rule = /\.launch-grid--columns\s*\{[^}]*\}/.exec(panelCss);
    ok(rule, '.launch-grid--columns rule must still exist');
    ok(
        !/scroll-snap-type/.test(rule![0]),
        '.launch-grid--columns must NOT declare scroll-snap-type: Chromium re-snaps ' +
            'programmatic scrollLeft to the nearest snap point, so the wheel handler\u2019s ' +
            'increments land back on the current card and the strip reads as frozen',
    );
}

// ── 4. The engine must mirror Launch working state, and the sidebar must use it
{
    ok(
        engineTypes.includes('launchWorkingByConversation: Record<string, true>;'),
        'CodeChatEngine must expose launchWorkingByConversation — the sidebar cannot derive ' +
            "Launch activity from runStatusById (that map tracks Code sub-agent conversations)",
    );
    ok(
        useChat.includes('const launchWorkingByConversation = useMemo(') &&
            useChat.includes('agents.some((agent) => !isTerminalAgentSettled(agent.status))'),
        'useChat must derive launchWorkingByConversation reactively from the Launch runtime\u2019s ' +
            'agentsByConversation (unsettled agent ⇒ working)',
    );
    ok(
        useChat.includes('launchWorkingByConversation,') &&
            /return \{[\s\S]*?runStatusById,\s*\n\s*launchWorkingByConversation,/.test(useChat),
        'useChat must return launchWorkingByConversation on the engine object, beside runStatusById',
    );
    ok(
        sidebar.includes('engine.launchWorkingByConversation[conversation.id] ? \'running\' : null'),
        "CodeSidebar must consult engine.launchWorkingByConversation — a Launch chat with live " +
            'terminal agents showed the idle dot in the project list (the user-visible bug)',
    );
}

// ── 5. The running dot must also stay lit while background tasks run ────────
// "a background job is running in this conversation but there is no indicator
// that the conversation session is still running" — a turn that ends while its
// background task keeps running left the engine's turn state idle. The registry
// snapshot (backgroundTaskList) carries conversationId + status per task.
{
    ok(
        engineTypes.includes('backgroundWorkingByConversation: Record<string, true>;'),
        'CodeChatEngine must expose backgroundWorkingByConversation — background work is not ' +
            'visible in runStatusById either',
    );
    ok(
        useChat.includes('const backgroundWorkingByConversation = useMemo(') &&
            /for \(const task of backgroundTaskList\) \{\s*\n\s*if \(task\.status === 'running'\) next\[task\.conversationId\] = true;/.test(useChat),
        'useChat must derive backgroundWorkingByConversation from the registry snapshot ' +
            '(task.status === \'running\' ⇒ conversation working)',
    );
    ok(
        useChat.includes('backgroundWorkingByConversation,'),
        'useChat must return backgroundWorkingByConversation on the engine object',
    );
    ok(
        sidebar.includes('engine.backgroundWorkingByConversation[conversation.id] ? \'running\' : null'),
        "CodeSidebar must consult engine.backgroundWorkingByConversation — a session with a live " +
            'background job (RUNNING badge in the Background work chip) showed the idle dot',
    );
    // Priority: a live turn's own status wins; Launch + background activity fill the gap.
    const chain = /const status: ConversationStatus =[\s\S]*?;\n/.exec(sidebar);
    ok(chain, 'the sidebar status chain must still exist');
    const order = ['engine.runStatusById[conversation.id]', 'engine.launchWorkingByConversation', 'engine.backgroundWorkingByConversation', 'remoteRun.get(conversation.id)'];
    const idx = order.map((needle) => chain![0].indexOf(needle));
    ok(
        idx.every((i) => i !== -1) && idx.every((i, k) => k === 0 || i > idx[k - 1]),
        'sidebar priority must be: live turn status → Launch terminal activity → background tasks → cross-window remote status',
    );
}

console.log(`launchScroll: ${n} assertions passed.`);