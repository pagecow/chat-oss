// Run: npx tsx src/components/fileTreeModel.test.ts
import assert from 'node:assert/strict';
import { ancestorDirectoriesFor, folderDecorationFor, pathWithinRoot } from './fileTreeModel';
import { fileIconKindFor } from './fileIconModel';

let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};

{
    const ancestors = ancestorDirectoriesFor('/repo', '/repo/src/code/ui/Button.tsx');
    ok('reveal lists only the file ancestors', ancestors.join('|') === '/repo/src|/repo/src/code|/repo/src/code/ui');
    ok('a root file needs no directory expansion', ancestorDirectoriesFor('/repo', '/repo/README.md').length === 0);
    ok('an outside path is never revealed into this tree', ancestorDirectoriesFor('/repo', '/other/a.ts').length === 0);
    ok('a path-prefix sibling is not an ancestor', ancestorDirectoriesFor('/repo/src', '/repo/src-other/a.ts').length === 0);
    ok('trailing separators do not corrupt the paths', ancestorDirectoriesFor('/repo/', '/repo/src/a.ts')[0] === '/repo/src');
    ok('Windows roots reveal the same ancestors', ancestorDirectoriesFor('C:\\repo', 'C:\\repo\\src\\ui\\Button.tsx').join('|') === 'C:/repo/src|C:/repo/src/ui');
    ok('path membership normalizes separators but respects boundaries', pathWithinRoot('C:\\repo', 'C:\\repo\\src\\a.ts') && !pathWithinRoot('/repo/src', '/repo/src-other/a.ts'));
}
{
    const marks = folderDecorationFor('/repo/src', {
        '/repo/src/unloaded/deep/new.ts': { unviewed: true },
        '/repo/src/a.ts': { git: 'A' },
        '/repo/src/deleted.ts': { git: 'D' },
        '/repo/src-other/not-included.ts': { git: 'U', unviewed: true },
    });
    ok('collapsed folders include unloaded agent edits', marks.unviewed === true);
    ok('folder git status uses a deterministic severity', marks.git === 'D');
    const outside = folderDecorationFor('/repo/src', { '/repo/src-other/file.ts': { unviewed: true, git: 'M' } });
    ok('path boundaries exclude similarly named sibling folders', !outside.unviewed && outside.git === undefined);
}
{
    ok('folders have their own icon', fileIconKindFor('src', true) === 'folder');
    ok('package.json is recognized before its extension', fileIconKindFor('package.json') === 'package');
    ok('environment files are recognized before extension parsing', fileIconKindFor('.env.example') === 'env');
    ok('TypeScript and TSX remain distinct', fileIconKindFor('a.ts') === 'typescript' && fileIconKindFor('a.tsx') === 'react');
    ok('tests are recognized across TS and JS', fileIconKindFor('a.test.ts') === 'test' && fileIconKindFor('a.spec.jsx') === 'test');
    ok('Rust, Markdown, images and shell files have icons', fileIconKindFor('main.rs') === 'rust' && fileIconKindFor('README.md') === 'markdown' && fileIconKindFor('icon.svg') === 'image' && fileIconKindFor('dev.sh') === 'shell');
    ok('unknown files fall back to the generic file glyph', fileIconKindFor('LICENSE') === 'file');
}

console.log(`\nfileTreeModel + FileIcon: ${passed} checks passed`);
