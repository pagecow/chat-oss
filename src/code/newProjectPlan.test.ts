// "New folder" (Code mode) vs "Create new project" (Create mode) — the Code
// sidebar create action's mode split.
//
// Owner request (verbatim intent): in the Code app, selecting the sidebar's
// create action used to scaffold a template .aip project in BOTH modes — but in
// Code mode it is supposed to just create a new folder for any kind of project
// to go into. The requirements pinned here:
//
//   • Code mode — the action reads "New folder" and lives inside the ⋯ More
//     menu. The two direct rows are New chat and Open folder (no ellipsis),
//     followed by More. Its dialog creates a PLAIN directory: NO app.json,
//     NO template scaffolding, nothing written into the folder.
//   • Create mode — the More item keeps reading "Create new project" and still
//     scaffolds the .aip app template via createProjectTemplate.ts (that part
//     must NOT change).
//
// Two layers of proof:
//   1. planNewProject (newProjectPlan.ts) — the REAL mode decision, exercised
//      directly. Code mode structurally cannot produce template data (the
//      'folder' variant carries no display/idFolder fields at all).
//   2. Source wiring — CodeSection.tsx's handler must route the template
//      scaffolding (buildTemplateFiles + writeTemplateProject) through the
//      plan's 'template' branch ONLY, and the sidebar row must read "New
//      folder" and sit in the requested position.
//
// Run: npx tsx src/code/newProjectPlan.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planNewProject } from './newProjectPlan';

const HERE = dirname(fileURLToPath(import.meta.url));
const sidebar = readFileSync(join(HERE, 'CodeSidebar.tsx'), 'utf8');
const section = readFileSync(join(HERE, 'CodeSection.tsx'), 'utf8');
const template = readFileSync(join(HERE, 'createProjectTemplate.ts'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
    assert.deepStrictEqual(actual, expected, `${msg} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    n += 1;
};

// ── 1. Code mode: a PLAIN folder plan — no template data at all ─────────────
{
    // Blank name + blank display: the picked folder itself becomes the project
    // root; nothing to create, nothing to write.
    eq(
        planNewProject({ createMode: false, parent: '/Users/me/Projects', folderInput: '', displayInput: '' }),
        { kind: 'folder', folder: '' },
        'Code mode, blank name → plain-folder plan rooted at the picked folder',
    );

    // A named folder: kebab-cased slug, still no template data.
    eq(
        planNewProject({ createMode: false, parent: '/Users/me/Projects', folderInput: 'My New App!', displayInput: '' }),
        { kind: 'folder', folder: 'my-new-app' },
        'Code mode, named folder → kebab slug in the plain-folder plan',
    );

    // The display name is IGNORED in Code mode (there is no manifest to label):
    // the same input that drives Create's app name changes nothing here.
    const withDisplay = planNewProject({
        createMode: false,
        parent: '/Users/me/Projects',
        folderInput: '',
        displayInput: 'Test test test',
    });
    eq(withDisplay, { kind: 'folder', folder: '' }, 'Code mode ignores the display name entirely');

    // Structural: the Code-mode plan has NO template-carrying fields (display /
    // idFolder) — so no caller can scaffold from it even by accident.
    eq(Object.keys(withDisplay).sort(), ['folder', 'kind'], 'Code-mode plan carries only { kind, folder }');
    ok(!('display' in withDisplay) && !('idFolder' in withDisplay), 'Code-mode plan has no manifest/template fields');
    ok(withDisplay.kind !== 'template', "Code mode can never yield the 'template' plan kind");
}

// ── 2. Create mode: the original template plan, unchanged ───────────────────
{
    // The bug-report scenario from kebab.test.ts, now via the plan function:
    // display "Test test test" + folder "test-test-test".
    eq(
        planNewProject({
            createMode: true,
            parent: '/Users/me/Projects',
            folderInput: 'test-test-test',
            displayInput: 'Test test test',
        }),
        { kind: 'template', folder: 'test-test-test', display: 'Test test test', idFolder: 'test-test-test' },
        'Create mode, named folder → template plan with display + idFolder',
    );

    // Blank folder → the picked folder IS the project root, and the manifest id
    // suffix falls back to the picked folder's basename (kebab-cased).
    eq(
        planNewProject({ createMode: true, parent: '/Users/me/Projects', folderInput: '', displayInput: '' }),
        { kind: 'template', folder: '', display: 'projects', idFolder: 'projects' },
        'Create mode, blank name → id suffix from the picked folder basename',
    );

    // A Windows-style parent path must resolve its basename across separators.
    eq(
        planNewProject({ createMode: true, parent: 'C:\\Users\\me\\My Project', folderInput: '', displayInput: '' }),
        { kind: 'template', folder: '', display: 'my-project', idFolder: 'my-project' },
        'Create mode basename handles backslash paths',
    );

    // A display name alone never forces a subfolder (folder stays ''), matching
    // the original handler: the picked folder is the project folder.
    eq(
        planNewProject({ createMode: true, parent: '/p/myapp', folderInput: '', displayInput: 'Cool App' }),
        { kind: 'template', folder: '', display: 'Cool App', idFolder: 'myapp' },
        'Create mode: display name labels the app but does not create a subfolder',
    );

    // Garbage folder-name input degrades exactly like before (toKebab → ''),
    // and downstream toSafeIdSuffix falls back to 'myapp' — never a broken id.
    eq(
        planNewProject({ createMode: true, parent: '/p/---', folderInput: '---', displayInput: '' }),
        { kind: 'template', folder: '', display: '', idFolder: '' },
        'Create mode: garbage name falls through to the existing empty-slug path',
    );
}

// ── 3. CodeSection wiring: the template path is Create-mode-gated ───────────
// The handler must branch on plan.kind: buildTemplateFiles/writeTemplateProject
// in the 'template' branch ONLY; the 'folder' branch must never write.
{
    const handler = /const handleCreateNewProject = useCallback\(async \(\) => \{[\s\S]*?\n {4}\}, \[newProjectFolder/.exec(section);
    ok(handler, 'handleCreateNewProject must still exist (plan-driven handler)');

    const body = handler![0];
    ok(body.includes('const plan = planNewProject({'), 'the handler derives its behavior from planNewProject');
    ok(
        body.includes('createMode: effectiveCreateMode'),
        'the plan is fed the current mode (effectiveCreateMode)',
    );

    const templateIdx = body.indexOf("if (plan.kind === 'template')");
    const elseIdx = body.indexOf('} else {', templateIdx);
    ok(templateIdx >= 0, "the handler must gate scaffolding behind `if (plan.kind === 'template')`");
    ok(elseIdx > templateIdx, 'the handler must have a separate Code-mode (else) branch');

    const templateBody = body.slice(templateIdx, elseIdx);
    ok(
        templateBody.includes('buildTemplateFiles') && templateBody.includes('writeTemplateProject'),
        'Create mode still scaffolds: buildTemplateFiles + writeTemplateProject in the template branch',
    );

    // The Code-mode branch runs from the else up to the shared open-the-project
    // call — it must create a folder and write NOTHING.
    const elseBody = body.slice(elseIdx, body.indexOf('openProject', elseIdx));
    ok(
        elseBody.includes('createDirInProject'),
        "Code mode must create the folder via createDirInProject (from ../lib/desktop)",
    );
    ok(
        elseBody.includes('join(newProjectParent, plan.folder)'),
        'Code mode must resolve <parent>/<folder> with join',
    );
    ok(
        !elseBody.includes('writeTemplateProject') && !elseBody.includes('buildTemplateFiles'),
        'Code mode must NEVER call the template scaffolder (no .aip files written)',
    );
    ok(!/app\.json/.test(elseBody), 'Code mode branch must not reference app.json');

    ok(
        section.includes("import { createDirInProject, hasDesktopBridge } from '../lib/desktop';"),
        'createDirInProject must be imported from ../lib/desktop',
    );
    ok(section.includes("import { join } from '@tauri-apps/api/path';"), 'join must be imported for path building');
    ok(section.includes("import { planNewProject } from './newProjectPlan';"), 'the plan module must be wired in');
}

// ── 4. Dialog copy: "New folder" in Code, "Create new project" in Create ────
{
    // Title + aria-label both switch on the mode.
    const titled = section.match(/effectiveCreateMode \? 'Create new project' : 'New folder'/g) ?? [];
    ok(titled.length >= 2, "the modal title AND aria-label must read 'New folder' in Code mode");

    // The submit button follows the same split.
    ok(
        section.includes("newProjectBusy ? 'Creating…' : effectiveCreateMode ? 'Create project' : 'Create folder'"),
        "the submit button must read 'Create folder' in Code mode",
    );

    // The Display name field (a manifest-only concept) is Create-mode only.
    const displayLabelIdx = section.indexOf('code-newproject-label">Display name');
    ok(displayLabelIdx > 0, 'the Display name field must still exist for Create mode');
    ok(
        section.slice(Math.max(0, displayLabelIdx - 400), displayLabelIdx).includes('{effectiveCreateMode && ('),
        'the Display name field must be gated to Create mode',
    );

    // The Location hint must promise no writes in Code mode.
    ok(
        section.includes('A new folder is created here when you name one — nothing is written into it.'),
        'the Code-mode dialog hint must state that nothing is written into the folder',
    );
    ok(
        section.includes('The template files are written directly here, or into a new subfolder if you named one above.'),
        'the Create-mode dialog hint must still describe the template scaffolding',
    );
}

// ── 5. CodeSidebar: label + row position ────────────────────────────────────
{
    ok(
        sidebar.includes("{isCreate ? 'Create new project' : 'New folder'}"),
        "the Code-mode sidebar row must read 'New folder' (Create keeps 'Create new project')",
    );
    ok(sidebar.includes("'Create a new empty folder for any kind of project'"), 'the Code-mode row tooltip describes a plain folder');
    ok(!sidebar.includes(": 'New project'"), "the old Code-mode 'New project' label must be gone");

    // 🔴 Both views share ONE compact action list. Only New chat and Open
    // folder (without the old ellipsis) are direct rows; the create action,
    // Worktrees, and Search live in the Claude-style ⋯ More menu.
    const idxNewChat = sidebar.indexOf('<span>New chat</span>');
    const idxOpenFolder = sidebar.indexOf('<span>Open folder</span>');
    const idxCreate = sidebar.indexOf("{isCreate ? 'Create new project' : 'New folder'}");
    const idxMore = sidebar.indexOf('<span>More</span>');
    for (const [label, idx] of [
        ['New chat', idxNewChat],
        ['Open folder', idxOpenFolder],
        ['the create action', idxCreate],
        ['the More menu', idxMore],
    ] as const) {
        ok(idx >= 0, `sidebar row ${label} must exist`);
    }
    ok(
        idxNewChat < idxOpenFolder && idxOpenFolder < idxMore,
        'direct sidebar rows must be New chat · Open folder · More ' +
            `(got ${[idxNewChat, idxOpenFolder, idxMore].join(' < ')})`,
    );
    ok(!sidebar.includes('<span>Open folder…</span>'), 'the direct Open folder row has no ellipsis');
    // The create action + Worktrees + Search live INSIDE that menu, after it.
    const idxMenu = sidebar.indexOf('className="code-sidebar-more-menu"');
    const idxWorktrees = sidebar.indexOf('Worktrees\n                                </button>');
    const idxSearch = sidebar.indexOf('Search conversations');
    ok(idxMenu > idxMore, 'the More menu panel must render from its trigger');
    ok(idxCreate > idxMenu, 'the create action must live inside the More menu');
    ok(idxWorktrees > idxMenu, 'Worktrees must live inside the More menu');
    ok(idxSearch > idxMenu, 'Search must live inside the More menu');
    ok(!sidebar.includes("searchOpen ? 'Close search' : 'Search'"), 'no separate Search row is left in the action list');
}

// ── 6. Create mode still scaffolds: the template module is intact ───────────
{
    ok(template.includes('export function buildTemplateFiles'), 'buildTemplateFiles must still exist (Create mode)');
    ok(template.includes('export async function writeTemplateProject'), 'writeTemplateProject must still exist (Create mode)');
    for (const file of ['app.json', 'index.html', 'style.css', 'icon.svg', 'AGENTS.md']) {
        ok(template.includes(`path: '${file}'`), `the .aip template must still include ${file}`);
    }
}

console.log(`\nAll ${n} newProjectPlan assertions passed.`);
