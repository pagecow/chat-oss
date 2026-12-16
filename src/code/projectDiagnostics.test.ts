import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    diagnosticsForProjectFile,
    isProjectTypeScriptFile,
    parseTypeScriptDiagnostics,
    typeScriptCheckCommand,
} from './projectDiagnostics';

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`✓ ${name}`);
};

check('the real App.tsx import error shape is parsed, not hidden by the parser', () => {
    const output = "src/App.tsx(16,1): error TS2792: Cannot find module './components/AppDock'. Did you mean to set moduleResolution? (2792)";
    const found = parseTypeScriptDiagnostics(output);
    assert.equal(found.length, 1);
    assert.equal(found[0].code, 2792);
    assert.equal(found[0].line, 16);
    assert.equal(found[0].column, 1);
    assert.match(found[0].message, /Cannot find module/);
});

check('a clean project tsc run produces no markers for App.tsx', () => {
    assert.deepEqual(diagnosticsForProjectFile('', '/repo', '/repo/src/App.tsx'), []);
});

check('a real type error in the active file becomes one diagnostic', () => {
    const output = "src/App.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";
    const found = diagnosticsForProjectFile(output, '/repo', '/repo/src/App.tsx');
    assert.equal(found.length, 1);
    assert.equal(found[0].code, 2322);
    assert.equal(found[0].severity, 'error');
});

check('errors in other files never paint the active file', () => {
    const output = "src/other.ts(9,4): error TS2304: Cannot find name 'missing'.";
    assert.deepEqual(diagnosticsForProjectFile(output, '/repo', '/repo/src/App.tsx'), []);
});

check('indented continuation lines and colon-format diagnostics are supported', () => {
    const output = 'src/App.tsx:4:5 - error TS1005: Syntax part one\n  and the explanation. (1005)';
    const found = diagnosticsForProjectFile(output, '/repo', '/repo/src/App.tsx');
    assert.equal(found.length, 1);
    assert.equal(found[0].message, 'Syntax part one and the explanation. (1005)');
});

check('Windows separators and drive-letter casing match the same file', () => {
    const output = 'src\\App.tsx(2,3): warning TS6001: Example.';
    const found = diagnosticsForProjectFile(output, 'C:\\repo', 'c:\\repo\\src\\App.tsx');
    assert.equal(found.length, 1);
});

check('only JS/TS source files use the project TypeScript check', () => {
    assert.equal(isProjectTypeScriptFile('App.tsx'), true);
    assert.equal(isProjectTypeScriptFile('main.mts'), true);
    assert.equal(isProjectTypeScriptFile('README.md'), false);
    assert.equal(isProjectTypeScriptFile('main.rs'), false);
});

check('the checker uses the local compiler and never npx/network install', () => {
    assert.match(typeScriptCheckCommand('macos'), /^\.\/node_modules\/\.bin\/tsc /);
    assert.equal(typeScriptCheckCommand('windows'), String.raw`node_modules\.bin\tsc.cmd --noEmit --pretty false`);
    assert.ok(!typeScriptCheckCommand('linux').includes('npx'));
});

check('Monaco keeps syntax checks but disables isolated semantic guessing', () => {
    const editor = readFileSync('src/components/CodeEditor.tsx', 'utf8');
    assert.match(editor, /noSemanticValidation:\s*true/);
    assert.match(editor, /noSyntaxValidation:\s*false/);
    assert.match(editor, /beforeMount=\{configureMonacoDiagnostics\}/);
    assert.match(editor, /execCommand\(typeScriptCheckCommand\(detectPlatform\(\)\), projectRoot, 30_000\)/);
    assert.match(editor, /setModelMarkers\(model, 'chatoss-project'/);
});

check('both IDE and Agent editors pass the real working root', () => {
    assert.match(readFileSync('src/code/IdeEditor.tsx', 'utf8'), /projectRoot=\{workingRoot \?\? projectRoot\}/);
    assert.match(readFileSync('src/code/WorkArea.tsx', 'utf8'), /projectRoot=\{code\.workingRoot \?\? projectRoot\}/);
});

console.log(`\nprojectDiagnostics: ${passed} checks passed`);
