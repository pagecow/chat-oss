// Pins the Orchestrate task templates (src/code/turn/taskTemplates.ts).
//
// The templates exist so the orchestrator stops re-deriving recurring feature
// classes from scratch — the historical failure was sub-agents finishing the
// one file they were told to touch while skipping the adjacent work the feature
// needed (the .aip API's Rust backend, the Create-agent docs, tests). A rewrite
// that drops one of those guarantees must fail here.
//
// Run: npx tsx src/code/turn/taskTemplates.test.ts

import assert from 'node:assert/strict';
import { TASK_TEMPLATES_HINT, TEMPLATE_INVARIANTS, templatesPreserveInvariants } from './taskTemplates';

console.log('TASK_TEMPLATES_HINT — every template class is present');
{
    for (const heading of [
        'ChatOSS .aip API change',
        'Frontend + backend feature',
        'Bug fix',
        'Docs-only change',
        'Refactor',
    ]) {
        assert(TASK_TEMPLATES_HINT.includes(heading), `template present: ${heading}`);
    }
}

console.log('TASK_TEMPLATES_HINT — the essential invariants are preserved');
{
    assert(templatesPreserveInvariants(TASK_TEMPLATES_HINT), 'all invariant groups present');
    for (const [group, phrases] of Object.entries(TEMPLATE_INVARIANTS)) {
        assert(
            phrases.some((phrase) => TASK_TEMPLATES_HINT.includes(phrase)),
            `invariant "${group}" present in the shipped templates`,
        );
    }
}

console.log('templatesPreserveInvariants — catches a rewrite that drops a guarantee');
{
    // A templates text that lost the .aip backend/docs requirement must fail.
    // replaceAll: "Rust backend" also appears in template 2, so a single
    // replace would leave the phrase intact and the check would (correctly)
    // still pass. (Global regex — replaceAll needs lib es2021+.)
    const gutted = TASK_TEMPLATES_HINT.replace(/Rust backend/g, 'backend').replace(/Create-app agent/g, 'agent');
    assert(!templatesPreserveInvariants(gutted), 'a gutted template set fails the invariant check');
}

console.log('TASK_TEMPLATES_HINT — the .aip template names the historically-skipped pieces');
{
    // The two pieces that historically got skipped: the Rust backend and the
    // docs the Create-app agent reads. Both must be named in the .aip template.
    const aipSection = TASK_TEMPLATES_HINT.slice(TASK_TEMPLATES_HINT.indexOf('ChatOSS .aip API change'));
    assert(aipSection.includes('src-tauri'), 'names the Rust backend location');
    assert(aipSection.includes('docs/architecture.md'), 'names the architecture docs');
    assert(aipSection.includes('Create-app agent'), 'names the Create-app agent docs');
}

console.log('TASK_TEMPLATES_HINT — code templates demand tests, docs template allows none');
{
    assert(TASK_TEMPLATES_HINT.includes('a test for the new capability'), 'aip template demands a test');
    assert(TASK_TEMPLATES_HINT.includes('a regression test'), 'bug template demands a regression test');
    assert(TASK_TEMPLATES_HINT.includes('no test applicable'), 'docs template sanctions no-test');
}

console.log('taskTemplates.test.ts — all assertions passed');
