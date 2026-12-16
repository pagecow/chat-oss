// Run: npx tsx src/code/ideNavigation.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const editor = read('src/code/IdeEditor.tsx');
const quick = read('src/components/IdeQuickOpen.tsx');
const sidebar = read('src/code/CodeSidebar.tsx');
const section = read('src/code/CodeSection.tsx');
const project = read('src/code/IdeProjectSelector.tsx');
const tree = read('src/components/FileTree.tsx');
const css = read('src/code/ide.css');
const monaco = read('src/components/CodeEditor.tsx');
const sourceControl = read('src/code/SourceControlPanel.tsx');
const agentNotes = read('src/code/AgentNotes.tsx');

ok('Cmd/Ctrl+P is captured only while the IDE editor is mounted', /event\.metaKey \|\| event\.ctrlKey/.test(editor) && /event\.key\.toLowerCase\(\) === 'p'/.test(editor));
ok('Quick Open uses the existing root-explicit opener', /await code\.openFilePath\(path\)/.test(editor));
ok('Quick Open indexes lazily with explicit caps', /hasDesktopBridge\(\)/.test(quick) && /listDirectory\(directory\)/.test(quick) && /MAX_INDEXED_FILES = 12000/.test(quick) && /MAX_INDEXED_DIRECTORIES = 1500/.test(quick));
ok('Quick Open has focus, arrows, Enter and Escape', /inputRef\.current\?\.focus\(\)/.test(quick) && /ArrowDown/.test(quick) && /ArrowUp/.test(quick) && /Enter/.test(quick) && /Escape/.test(quick));
ok('Open Editors is the first block inside Explorer, above the file tree', sidebar.indexOf('aria-label="Explorer"') < sidebar.indexOf('<OpenEditors') && sidebar.indexOf('<OpenEditors') < sidebar.indexOf('code-explorer-tree'));
ok('the IDE activity bar switches between Explorer and project-content Search', sidebar.includes('className="code-ide-activity"') && sidebar.includes('aria-label="Search project files"') && sidebar.includes("setIdePanel('explorer')") && sidebar.includes("setIdePanel('search')"));
ok('project search opens exact matches and owns Shift+Cmd/Ctrl+F in IDE only', section.includes('onOpenSearchResult={ideMode ? handleOpenSearchResult : undefined}') && section.includes('setSearchRevealRequest({') && section.includes('searchReveal={searchRevealRequest}') && editor.includes('searchReveal={searchReveal}') && monaco.includes('searchReveal?: SearchRevealRequest | null') && monaco.includes('editor.revealRangeInCenter(range)') && section.includes('? handleShowSearch') && section.includes(': handleToggleFiles'));
ok('IDE removes the old toolbar while Agent keeps its action list', /onSelectView && !ide/.test(sidebar) && /!ide && \(\s*[\s\S]{0,600}?className="sidebar-menu code-sidebar-actions"/.test(sidebar) && !sidebar.includes('code-ide-toolbar') && !sidebar.includes('<ProjectSwitcher'));
ok('the IDE project selector is in the title bar immediately after Agent | IDE', section.indexOf('className="code-layout-toggle"') < section.indexOf('<IdeProjectSelector') && section.indexOf('<IdeProjectSelector') < section.indexOf('{!ideMode && sidebarCollapsed && ('));
ok('the project menu owns all three workspace actions', project.includes('Open folder…') && project.includes('New folder…') && project.includes('Worktrees') && project.includes('role="menuitem"'));
ok('the shared IDE header has one continuous divider', /\.code-shell--ide::before\s*\{[^}]*top:\s*35px;[^}]*left:\s*0;[^}]*right:\s*0;[^}]*height:\s*1px/.test(css) && /\.code-shell--ide \.code-sidebar\s*\{[^}]*padding:\s*36px 16px 12px 58px/.test(css));
ok('the IDE Explorer separator begins below the shared header', /\.code-shell--ide \.code-sidebar\s*\{[^}]*border-right:\s*0/.test(css) && /\.code-shell--ide \.code-sidebar::after\s*\{[^}]*top:\s*36px;[^}]*bottom:\s*0/.test(css));
ok('the IDE chat separator begins below the shared header', /\.code-shell--ide \.code-chat-pane-wrapper\s*\{[^}]*border-left:\s*0/.test(css) && /\.code-shell--ide \.code-chat-pane-wrapper::before\s*\{[^}]*top:\s*36px;[^}]*bottom:\s*0/.test(css));
ok('editor tabs and Conversations share the same 38px content row', /grid-template-rows:\s*36px 38px minmax\(0, 1fr\)/.test(css) && /\.code-ide-chats-head\s*\{[^}]*height:\s*38px;[^}]*border-bottom:\s*1px solid var\(--border\)/.test(css));
ok('the Conversations rule spans the chat column edge to edge', /\.code-ide-chats\s*\{[^}]*padding:\s*0;/.test(css) && /\.code-ide-chats-head\s*\{[^}]*padding:\s*0 8px;/.test(css) && /#code-ide-conversation-browser\s*\{[^}]*padding:\s*0 8px 6px;/.test(css));
ok('every empty shared-header region is a window drag surface', section.includes('className="window-controls" data-tauri-drag-region') && section.includes('className="code-window-controls-right" data-tauri-drag-region') && editor.includes('className="code-ide-titlebar-band" data-tauri-drag-region'));
ok('both IDE title-bar clusters centre their controls on the 36px header', /\.code-shell--ide \.window-controls\s*\{[^}]*top:\s*0;[^}]*height:\s*36px/.test(css) && /\.code-shell--ide \.code-window-controls-right\s*\{[^}]*top:\s*0;[^}]*height:\s*36px/.test(css));
ok('Agent | IDE uses a quiet selected-only background with a separator', /\.code-layout-toggle\s*\{[^}]*background:\s*transparent;/.test(css) && /\.code-layout-toggle\s*\{[^}]*border:\s*0;/.test(css) && section.includes('code-layout-toggle-separator') && /\.code-layout-toggle-btn\.active\s*\{[^}]*background:\s*var\(--surface-2/.test(css));
ok('Explorer resizing is persisted, bounded, resettable and keyboard accessible', section.includes("IDE_SIDEBAR_W_KEY = 'chatoss.code.ideSidebarWidth.v1'") && section.includes('onMouseDown={startIdeSidebarResize}') && section.includes('onDoubleClick={resetIdeSidebarWidth}') && section.includes("event.key === 'ArrowLeft'") && section.includes("event.key === 'ArrowRight'") && section.includes('aria-label="Resize Explorer sidebar"'));
ok('Open Editors cannot be squeezed by the tree', /\.code-open-editors\s*\{[^}]*flex:\s*0 0 auto;/.test(css) && /\.code-open-editors-list\s*\{[^}]*flex:\s*1 1 auto;/.test(css));
ok('Open Editors activates through the same manual-follow path', /code\.noteManualTabClick\(\)/.test(read('src/components/OpenEditors.tsx')));
ok('tab context actions use safe bulk close helpers', /code\.closeOtherTabs\(tab\.path\)/.test(editor) && /code\.closeSavedTabs\(\)/.test(editor));
ok('an unsaved single close still uses requestClose confirmation', /requestClose\(tab\.path\); closeMenu\(\)/.test(editor));
ok('Reveal in Explorer has an explicit same-active-file event', /chatoss:ide-reveal-file/.test(editor) && /window\.addEventListener\('chatoss:ide-reveal-file'/.test(tree));
ok('breadcrumbs reuse the shared path helper', /quickOpenEntryFor\(workingRoot \?\? projectRoot/.test(editor) && /aria-label="File path"/.test(editor));
ok('editor content uses flex rows rather than absolute overlap', /\.code-ide-body\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/.test(css) && /\.code-ide-monaco\s*\{\s*position:\s*relative;[^}]*flex:\s*1 1 auto/.test(css));
ok('the failed horizontal collapsed-sidebar workaround is gone', !css.includes('--code-left-corner-w') && editor.includes('code-ide-titlebar-band'));
ok('dirty tabs swap dot/X without italic filenames', /code-ide-tab\.is-unsaved:hover \.code-ide-tab-close/.test(css) && /code-ide-tab\.is-unsaved \.code-ide-tab-name\s*\{\s*font-style:\s*normal/.test(css));
ok('Monaco receives the resolved adaptive minimap preference', /minimap:\s*\{\s*enabled:\s*ideStyle && minimap/.test(monaco) && /minimap=\{minimapEnabled\}/.test(editor));
ok('Source Control has VS Code-style commit, grouped rows, file actions and Graph', sidebar.includes('aria-label="Source Control"') && sidebar.includes('<SourceControlPanel') && sourceControl.includes('Merge Conflicts') && sourceControl.includes('Staged Changes') && sourceControl.includes('gitResolveConflict') && sourceControl.includes('gitCommit') && sourceControl.includes('Commit All Changes') && sourceControl.includes('Discard Changes') && sourceControl.includes('gitGraph') && sourceControl.includes('code-source-graph'));
ok('edited files carry concise, navigable agent notes under the editor', editor.includes('<AgentNotes') && agentNotes.includes('Project connections') && agentNotes.includes('localImportSpecifiers') && agentNotes.includes('agentChangeSummary') && agentNotes.includes('agentEditStats') && agentNotes.includes('Review diff') && agentNotes.includes('onRevealRange'));
ok('Agent notes explain the actual diff and the request behind it', agentNotes.includes('snapshot.summary') && agentNotes.includes('snapshot.intent') && agentNotes.includes('Responding to your request'));
ok('editor chrome and Agent notes share one fixed left inset', /\.code-ide-editor\s*\{[^}]*--code-ide-content-inset:\s*12px;/.test(css) && /\.code-ide-tab\s*\{[^}]*padding:\s*0 8px 0 var\(--code-ide-content-inset\)/.test(css) && /\.code-ide-breadcrumbs\s*\{[^}]*padding:\s*0 var\(--code-ide-content-inset\)/.test(css) && /\.code-ide-changebar\s*\{[^}]*padding:\s*3px 6px 3px var\(--code-ide-content-inset\)/.test(css) && /\.code-agent-notes-head\s*\{[^}]*padding:\s*0 var\(--code-ide-content-inset\)/.test(css) && /\.code-agent-notes-body\s*\{[^}]*padding:\s*4px var\(--code-ide-content-inset\) 12px/.test(css) && /lineNumbersMinChars:\s*4/.test(monaco));

console.log(`\nideNavigation: ${passed} checks passed`);
