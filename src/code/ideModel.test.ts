// Unit tests for src/code/ideModel.ts — run with `npx tsx src/code/ideModel.test.ts`.
import {
    agentEditOwnsEditor,
    agentEditsOpenTabs,
    clampIdeChatW,
    clampIdeSidebarW,
    clearUnviewed,
    closeOtherTabsIn,
    closeSavedTabsIn,
    activeAfterBulkClose,
    closeTabIn,
    decorationsFor,
    diskChanged,
    freshAgentEdits,
    gitLetterFor,
    ideColumnLayoutFor,
    ideMinimapVisible,
    IDE_MINIMAP_AUTO_MIN,
    nextIdeMinimapMode,
    IDE_CHAT_MIN,
    IDE_EDITOR_MIN,
    IDE_SIDEBAR_W,
    IDE_SIDEBAR_MIN,
    IDE_SIDEBAR_MAX,
    IDE_SIDE_BY_SIDE_MIN,
    makeTab,
    markUnviewed,
    neighborTabPath,
    nextFollowOnRunEnd,
    nextFollowOnTabClick,
    pruneUnviewed,
    revertedTab,
    savedTab,
    tabDecorationFor,
    takeDiskVersion,
    upsertTab,
    withContent,
} from './ideModel';
import type { GitStatusEntry } from '../lib/desktop';

const join = (root: string, rel: string) => `${root}/${rel}`;
const entry = (path: string, worktree = ' ', index = ' ', extra: Partial<GitStatusEntry> = {}): GitStatusEntry => ({
    path,
    index,
    worktree,
    conflicted: false,
    untracked: false,
    originalPath: null,
    ...extra,
});

let passed = 0;
const ok = (name: string, cond: boolean) => {
    if (!cond) throw new Error(`FAIL: ${name}`);
    passed += 1;
};

// ── tabs ─────────────────────────────────────────────────────────────────────
{
    const a = makeTab('/p/a.ts', 'const a = 1;\n');
    const b = makeTab('/p/b.ts', 'const b = 2;\n');
    let tabs = upsertTab([], a);
    tabs = upsertTab(tabs, b);
    ok('upsert appends', tabs.length === 2 && tabs[1].path === '/p/b.ts');
    const edited = withContent(tabs[0], 'const a = 10;\n');
    tabs = upsertTab(tabs, edited);
    ok('upsert replaces in place', tabs.length === 2 && tabs[0].content === 'const a = 10;\n' && tabs[0].unsaved);
    ok('name is the basename', a.name === 'a.ts');

    ok('neighbor after closing first is the one to the right', neighborTabPath(tabs, '/p/a.ts') === '/p/b.ts');
    ok('neighbor after closing last is the one to the left', neighborTabPath(tabs, '/p/b.ts') === '/p/a.ts');
    ok('closing the only tab leaves no neighbor', neighborTabPath([a], '/p/a.ts') === null);
    ok('closeTabIn removes exactly that path', closeTabIn(tabs, '/p/a.ts').length === 1 && closeTabIn(tabs, '/p/a.ts')[0].path === '/p/b.ts');
}

// ── dirty / disk semantics ───────────────────────────────────────────────────
{
    const tab = makeTab('/p/a.ts', 'one\n');
    ok('fresh tab is clean', !tab.unsaved && !tab.changedOnDisk);

    // An agent edit on a clean buffer: adopt it; baseline stays so the Changes
    // view still shows the diff; nothing is "unsaved".
    const agentEdit = diskChanged(tab, 'two\n');
    ok('clean buffer adopts the agent edit', agentEdit.content === 'two\n' && agentEdit.disk === 'two\n');
    ok('agent edit is not unsaved and baseline is kept', !agentEdit.unsaved && agentEdit.baseline === 'one\n' && !agentEdit.changedOnDisk);

    // The user typed: unsaved, and a later agent edit must NOT clobber it.
    const typed = withContent(tab, 'mine\n');
    ok('typing marks unsaved', typed.unsaved);
    const conflict = diskChanged(typed, 'theirs\n');
    ok('dirty buffer keeps the typed content', conflict.content === 'mine\n' && conflict.disk === 'theirs\n');
    ok('dirty buffer flags the conflict', conflict.changedOnDisk && conflict.unsaved);

    // The agent writing EXACTLY what the user typed settles the conflict: the
    // buffer agrees with disk, so the tab must stop reading as unsaved.
    const agree = diskChanged(typed, 'mine\n');
    ok('an agent write equal to the buffer clears unsaved', !agree.unsaved && !agree.changedOnDisk && agree.content === 'mine\n');

    const saved = savedTab(typed);
    ok('save clears unsaved and re-baselines', !saved.unsaved && saved.disk === 'mine\n' && saved.baseline === 'mine\n');

    const reverted = revertedTab(diskChanged(typed, 'theirs\n'));
    ok('revert puts the baseline back and clears the conflict', reverted.content === 'one\n' && !reverted.changedOnDisk);
    ok('revert adopts the baseline as disk (no phantom unsaved dot)', reverted.disk === 'one\n' && !reverted.unsaved);
    const tookDisk = takeDiskVersion(diskChanged(typed, 'theirs\n'));
    ok('use-disk adopts the disk version cleanly', tookDisk.content === 'theirs\n' && !tookDisk.unsaved && !tookDisk.changedOnDisk);
}

// ── unviewed set ─────────────────────────────────────────────────────────────
{
    let byRoot = markUnviewed({}, '/p', ['/p/x.ts']);
    byRoot = markUnviewed(byRoot, '/p', ['/p/y.ts', '/p/x.ts']);
    ok('markUnviewed dedupes', byRoot['/p'].length === 2);
    byRoot = clearUnviewed(byRoot, '/p', '/p/x.ts');
    ok('clearUnviewed removes one', byRoot['/p'].length === 1 && byRoot['/p'][0] === '/p/y.ts');
    byRoot = clearUnviewed(byRoot, '/p', '/p/y.ts');
    ok('clearing the last entry drops the root key', byRoot['/p'] === undefined);

    byRoot = markUnviewed({}, '/p', ['/p/x.ts', '/p/y.ts']);
    ok('pruneUnviewed is a no-op outside a repo', pruneUnviewed(byRoot, '/p', false, [], join) === byRoot);
    const pruned = pruneUnviewed(byRoot, '/p', true, [entry('y.ts', 'M')], join);
    ok('pruneUnviewed keeps only files git still lists', pruned['/p'].length === 1 && pruned['/p'][0] === '/p/y.ts');
    ok('pruneUnviewed drops the root when nothing is left', pruneUnviewed(byRoot, '/p', true, [], join)['/p'] === undefined);
}

// ── decorations ──────────────────────────────────────────────────────────────
{
    ok('modified letter', gitLetterFor(entry('a', 'M')) === 'M');
    ok('added letter', gitLetterFor(entry('a', ' ', 'A')) === 'A');
    ok('deleted letter', gitLetterFor(entry('a', 'D')) === 'D');
    ok('untracked letter', gitLetterFor(entry('a', '?', '?', { untracked: true })) === '?');
    ok('conflicted letter wins', gitLetterFor(entry('a', 'U', 'U', { conflicted: true })) === 'U');
    ok('renamed letter', gitLetterFor(entry('a', ' ', 'R', { originalPath: 'old' })) === 'R');

    const decorations = decorationsFor(
        '/p',
        [entry('src/a.ts', 'M'), entry('src/b.ts', '?', '?', { untracked: true })],
        ['/p/src/a.ts', '/p/src/c.ts'],
        join,
    );
    ok('git letter mapped to the absolute path', decorations['/p/src/a.ts'].git === 'M');
    ok('unviewed merges onto the git decoration', decorations['/p/src/a.ts'].unviewed === true);
    ok('unviewed without git status still shows a dot', decorations['/p/src/c.ts'].unviewed === true && decorations['/p/src/c.ts'].git === undefined);
    ok('untouched files have no decoration', tabDecorationFor('/p/src/zz.ts', decorations).unviewed === undefined);
}

// ── layout math ──────────────────────────────────────────────────────────────
{
    ok('chat width is clamped to its floor', clampIdeChatW(100, 1400, 300) === IDE_CHAT_MIN);
    ok(
        'chat width is clamped to the room left',
        clampIdeChatW(2000, 1200, 300) === 1200 - 300 - IDE_EDITOR_MIN,
    );
    ok('a wide window keeps the preferred width', clampIdeChatW(440, 2000, 300) === 440);

    const reported = ideColumnLayoutFor(1280, 1200, false, false);
    ok('the reported oversized drag never shrinks the Explorer', reported.sidebar === IDE_SIDEBAR_W);
    ok('the chat absorbs the constraint', reported.chat === 1280 - IDE_SIDEBAR_W - IDE_EDITOR_MIN);
    ok('the editor keeps its floor', reported.editor === IDE_EDITOR_MIN);
    ok('the normal-width Explorer stays docked', !reported.sidebarOverlay);

    const narrow = ideColumnLayoutFor(900, 440, false, false);
    ok('a narrow window overlays rather than crushes the Explorer', narrow.sidebarOverlay && narrow.sidebar === 0);
    ok('narrow editor and chat remain usable', narrow.editor === 460 && narrow.chat === 440);

    const minimum = ideColumnLayoutFor(720, 2000, false, false);
    ok('the 720px window minimum still fits both visible tracks', minimum.editor === 360 && minimum.chat === 360);
    ok('tracks never overflow the window', minimum.editor + minimum.chat + minimum.sidebar === 720);

    const collapsed = ideColumnLayoutFor(1280, 2000, true, false);
    ok('a manually collapsed Explorer has no overlay', !collapsed.sidebarOverlay && collapsed.sidebar === 0);
    ok('a collapsed Explorer leaves room for the editor', collapsed.editor === IDE_EDITOR_MIN);

    const noChat = ideColumnLayoutFor(720, 440, false, true);
    ok('hiding chat keeps the Explorer docked', !noChat.sidebarOverlay && noChat.sidebar === IDE_SIDEBAR_W);
    ok('hiding chat gives its space to the editor', noChat.chat === 0 && noChat.editor === 420);
    ok('the side-by-side threshold includes every floor', IDE_SIDE_BY_SIDE_MIN === 1060);

    ok('Explorer width clamps to its existing 300px minimum', clampIdeSidebarW(20, 1280) === IDE_SIDEBAR_MIN);
    ok('Explorer width grows for long folder names', clampIdeSidebarW(440, 1440) === 440);
    ok('Explorer width respects its hard ceiling on a large monitor', clampIdeSidebarW(2000, 2400) === IDE_SIDEBAR_MAX);
    ok('Explorer drag keeps editor + chat floors at 1280px', clampIdeSidebarW(2000, 1280) === 1280 - IDE_EDITOR_MIN - IDE_CHAT_MIN);

    const widened = ideColumnLayoutFor(1440, 440, false, false, 460);
    ok('a widened Explorer owns its actual grid track', widened.sidebar === 460 && widened.sidebarWidth === 460);
    ok('widening Explorer leaves usable editor and chat tracks', widened.editor === 540 && widened.chat === 440);

    const widestDocked = ideColumnLayoutFor(1280, 440, false, false, 2000);
    ok('an oversized Explorer drag clamps instead of overflowing', widestDocked.sidebar === 520 && widestDocked.editor === 400 && widestDocked.chat === 360);
    ok('the resized tracks still sum to the window', widestDocked.sidebar + widestDocked.editor + widestDocked.chat === 1280);

    const wideOverlay = ideColumnLayoutFor(900, 440, false, false, 520);
    ok('a widened narrow-window Explorer remains an overlay', wideOverlay.sidebarOverlay && wideOverlay.sidebar === 0 && wideOverlay.sidebarWidth === 520);
    ok('the wide overlay never crushes editor or chat', wideOverlay.editor === 460 && wideOverlay.chat === 440);
    ok('the overlay keeps a dismissal gutter', clampIdeSidebarW(2000, 720) === 640);
}

// ── follow ───────────────────────────────────────────────────────────────────
{
    ok('tab click while running pauses an on follow', nextFollowOnTabClick('on', true) === 'paused');
    ok('tab click while idle leaves follow alone', nextFollowOnTabClick('on', false) === 'on');
    ok('tab click never turns an off follow on', nextFollowOnTabClick('off', true) === 'off');
    ok('run end re-arms a paused follow', nextFollowOnRunEnd('paused') === 'on');
    ok('run end leaves an off follow off', nextFollowOnRunEnd('off') === 'off');
}

// ── fresh agent edits (the turn-level dedupe in useChat's reflectEdits) ──────
{
    // 🔴 Agent view must never open a tab for an agent edit: it is chat-first, and
    // a tab there pops the editor drawer open on every edit while the agent works.
    ok('agent edits open tabs in IDE view only', agentEditsOpenTabs('ide') === true && agentEditsOpenTabs('agent') === false);
}
{
    const seen = new Set<string>();
    const first = freshAgentEdits(seen, [
        { path: '/p/a.ts', after: 'a1' },
        { path: '/p/b.ts', after: 'b1' },
    ]);
    ok('first reflect reports every changed file', first.length === 2 && first[0].content === 'a1');
    for (const edit of first) seen.add(edit.path);
    const second = freshAgentEdits(seen, [
        { path: '/p/a.ts', after: 'a2' },
        { path: '/p/c.ts', after: 'c1' },
    ]);
    ok('a re-edited file is not a new event; a new file is', second.length === 1 && second[0].path === '/p/c.ts');
    ok('missing content reads as null (the IDE reads disk instead)', freshAgentEdits(new Set(), [{ path: 'x', after: undefined as unknown as string }])[0].content === null);
}

// ── who owns the editor column (the multi-chat leak, v1.32.14) ────────────────
//
// One engine runs EVERY code chat over ONE session. Before this rule a background
// chat's turn opened its files as tabs in the strip the user was reading (and
// Follow pulled the editor away mid-edit). Only the chat ON SCREEN — and the
// sub-agents IT spawned — may touch the strip.
{
    const shown = 'chat-a';
    ok('the chat on screen owns the editor', agentEditOwnsEditor({ chatId: 'chat-a' }, shown));
    ok(
        'a background chat does NOT own the editor',
        !agentEditOwnsEditor({ chatId: 'chat-b' }, shown),
    );
    ok(
        "the shown chat's own sub-agent does own it (watching an orchestrated run is the point)",
        agentEditOwnsEditor({ chatId: 'sub-1', orchestratorId: 'chat-a' }, shown),
    );
    ok(
        "ANOTHER chat's sub-agent does not (the leak in its most confusing form)",
        !agentEditOwnsEditor({ chatId: 'sub-2', orchestratorId: 'chat-b' }, shown),
    );
    ok(
        'a sub-agent of a background chat cannot claim the column via its own id',
        !agentEditOwnsEditor({ chatId: 'chat-b', orchestratorId: 'chat-c' }, shown),
    );
    ok('no chat on screen ⇒ nothing owns the column', !agentEditOwnsEditor({ chatId: 'chat-a' }, null));
    ok('an empty orchestratorId is not a match', !agentEditOwnsEditor({ chatId: 'b', orchestratorId: '' }, shown));
}

// ── minimap display preference ───────────────────────────────────────────────
{
    ok('auto minimap gives narrow editors their full width', !ideMinimapVisible('auto', IDE_MINIMAP_AUTO_MIN - 1));
    ok('auto minimap appears once the column is wide enough', ideMinimapVisible('auto', IDE_MINIMAP_AUTO_MIN));
    ok('manual on/off override the width heuristic', ideMinimapVisible('on', 360) && !ideMinimapVisible('off', 1200));
    ok('the preference cycles auto → on → off → auto', nextIdeMinimapMode(nextIdeMinimapMode(nextIdeMinimapMode('auto'))) === 'auto');
}

// ── safe tab-menu bulk actions ───────────────────────────────────────────────
{
    const dirty = { ...makeTab('/p/dirty.ts', 'disk'), content: 'typed', unsaved: true };
    const clean = makeTab('/p/clean.ts', 'clean');
    const target = makeTab('/p/target.ts', 'target');
    const others = closeOtherTabsIn([clean, dirty, target], target.path);
    ok('Close Others keeps its target and every dirty buffer', others.length === 2 && others.some((tab) => tab === dirty) && others.some((tab) => tab === target));
    const saved = closeSavedTabsIn([clean, dirty, target]);
    ok('Close Saved keeps only dirty buffers', saved.length === 1 && saved[0] === dirty);
    ok('closing the active background tab selects the requested survivor', activeAfterBulkClose(others, clean.path, target.path) === target.path);
    ok('closing everything saved leaves no false active path', activeAfterBulkClose([], target.path) === null);
}

console.log(`ideModel.test.ts: ${passed} checks passed`);
