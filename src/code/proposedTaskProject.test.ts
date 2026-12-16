// 📁 The proposed-task chips must say WHICH PROJECT the task is for.
//
// User report (2026-09-10 backlog card): "In the proposed_tasks card, it need to
// show which project the proposed task is for. Right now i am looking at two
// that are proposed for two separate projects outside of the one i am in, but
// there is no way of knowing that from the card."
//
// `propose_task` supports cross-repo proposals (an optional `project` arg), and
// a Start spins a fresh chat off in THAT folder — but neither chip surface ever
// rendered the `projectRoot` it already carried, so two chips for two different
// repos were indistinguishable.
//
// Fix (source-assertion pins below so a refactor can't silently drop it):
//   • CodeSection's TaskChip (src/code/CodeSection.tsx): a target-project pill
//     in the head (folder basename, full path in its tooltip), the full path in
//     the clamped hover popover, and a "Start in <project>" tooltip on ▸ Start.
//   • The .aip-app chip (src/components/TaskChips.tsx): the same, from
//     ProposedTaskChip.projectRoot.
//
// Run: npx tsx src/code/proposedTaskProject.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const codeSection = readFileSync(join(HERE, 'CodeSection.tsx'), 'utf8');
const codeCss = readFileSync(join(HERE, 'code.css'), 'utf8');
const engineTypes = readFileSync(join(HERE, 'codeEngineTypes.ts'), 'utf8');
const taskChipsTsx = readFileSync(join(HERE, '..', 'components', 'TaskChips.tsx'), 'utf8');
const taskChipsCss = readFileSync(join(HERE, '..', 'components', 'TaskChips.css'), 'utf8');
const taskChipsStore = readFileSync(join(HERE, '..', 'lib', 'taskChipsStore.ts'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. CodeSection's TaskChip resolves the target project ───────────────────
{
    ok(
        codeSection.includes('const projectName = task.projectRoot ? baseName(task.projectRoot) : null;'),
        'TaskChip must derive the target project name from task.projectRoot (the PROJECT root the ' +
            'Start will open — never a worktree path)',
    );
    ok(
        codeSection.includes('<span className="code-task-chip-head-main">'),
        'the chip head must wrap label + project pill in .code-task-chip-head-main so a long ' +
            'project name ellipsizes before the dismiss ×',
    );
    ok(
        codeSection.includes('{projectName && (') && codeSection.includes('className="code-task-chip-project"'),
        'the chip must render a .code-task-chip-project pill whenever the task has a project',
    );
    ok(
        codeSection.includes('title={`Project: ${task.projectRoot}`}'),
        "the pill's tooltip must carry the FULL path (the pill itself truncates to the folder name)",
    );
    ok(
        codeSection.includes('<span className="code-task-chip-project-name">{projectName}</span>'),
        'the pill must render the folder name',
    );
    ok(
        codeSection.includes('title={projectName ? `Start in ${projectName}` : undefined}'),
        '▸ Start must say WHERE it starts ("Start in <project>")',
    );
    ok(
        codeSection.includes('className="code-task-chip-full-project"') &&
            codeSection.includes('Project: {task.projectRoot}'),
        'the clamped hover popover must show the full project path',
    );
    // The pill lives in the head — it must NOT sit behind the clamped-popover gate
    // (that only renders when the title/desc overflow, so a short task would lose
    // its project label again).
    const pillIdx = codeSection.indexOf('code-task-chip-project"');
    const clampedIdx = codeSection.indexOf('{clamped && (');
    ok(
        pillIdx !== -1 && clampedIdx !== -1 && pillIdx < clampedIdx,
        'the project pill must render unconditionally in the head — not inside the clamped hover block',
    );
}

// ── 2. The stylesheet must ship the pill (a class without CSS = invisible) ──
{
    ok(
        /\.code-task-chip-project \{/.test(codeCss),
        'code.css must style .code-task-chip-project (the folder-name pill)',
    );
    ok(
        /\.code-task-chip-project-name \{[\s\S]*?text-overflow: ellipsis;[\s\S]*?\}/.test(codeCss),
        'the pill name must ellipsize (long repo names must not push the dismiss × off the card)',
    );
    ok(
        /\.code-task-chip-full-project \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?\}/.test(codeCss),
        'the hover popover project line must wrap long paths',
    );
}

// ── 3. The .aip-app chip surface shows its projectRoot the same way ─────────
{
    ok(
        taskChipsTsx.includes('{chip.projectRoot && (') && taskChipsTsx.includes('className="task-chip-project"'),
        'the .aip-app chip must render a .task-chip-project row whenever projectRoot is set',
    );
    ok(
        taskChipsTsx.includes('<span className="task-chip-project-name">{baseName(chip.projectRoot)}</span>') &&
            taskChipsTsx.includes('title={`Project: ${chip.projectRoot}`}'),
        'the .aip-app chip must show the folder name with the full path in its tooltip',
    );
    ok(/\.task-chip-project \{/.test(taskChipsCss), 'TaskChips.css must style .task-chip-project');
}

// ── 4. The data path the pills render from must keep carrying the project ───
{
    const proposedTask = /export interface ProposedTask \{[\s\S]*?\n\}/.exec(engineTypes);
    ok(proposedTask, 'ProposedTask must still exist in codeEngineTypes.ts');
    ok(
        proposedTask![0].includes('projectRoot: string | null;'),
        "ProposedTask.projectRoot must stay the chip's target-project field",
    );
    ok(
        taskChipsStore.includes('projectRoot?: string;'),
        'ProposedTaskChip (.aip apps) must keep its optional projectRoot',
    );
}

console.log(`proposedTaskProject: ${n} assertions passed.`);
