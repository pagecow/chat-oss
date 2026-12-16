// Run: npx tsx src/components/editorLanguage.test.ts
//
// Monaco highlights only when it receives a language id it actually registers.
// The old table knew 17 extensions and returned 'plaintext' for everything else,
// which is why Swift and Kotlin files looked unhighlighted while TSX worked.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { getLanguage, MONACO_LANGUAGES } from './editorLanguage';

let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};
const eq = (name: string, actual: string, expected: string) => {
    assert.equal(actual, expected, `${name} (got ${actual})`);
    passed += 1;
    console.log(`  ✓ ${name}`);
};

console.log('editorLanguage — popular source formats map to real Monaco ids');

// The two formats the owner reported, plus their close neighbours.
eq('Swift', getLanguage('ContentView.swift'), 'swift');
eq('Swift with an uppercase extension', getLanguage('MODEL.SWIFT'), 'swift');
eq('Swift from a Windows path', getLanguage('C:\\app\\Sources\\App.swift'), 'swift');
eq('Kotlin', getLanguage('MainActivity.kt'), 'kotlin');
eq('Kotlin script', getLanguage('build.gradle.kts'), 'kotlin');
eq('Java', getLanguage('Server.java'), 'java');
eq('Scala', getLanguage('Build.scala'), 'scala');

// Systems / native languages.
eq('C', getLanguage('main.c'), 'cpp');
eq('C++ header', getLanguage('widget.hpp'), 'cpp');
eq('C#', getLanguage('Program.cs'), 'csharp');
eq('Objective-C', getLanguage('AppDelegate.m'), 'objective-c');
eq('Rust', getLanguage('main.rs'), 'rust');
eq('Go', getLanguage('server.go'), 'go');

// Scripting.
eq('Python', getLanguage('agent.py'), 'python');
eq('Ruby', getLanguage('Gemfile'), 'ruby');
eq('PHP', getLanguage('index.php'), 'php');
eq('Perl', getLanguage('script.pl'), 'perl');
eq('Lua', getLanguage('init.lua'), 'lua');
eq('R', getLanguage('plot.R'), 'r');
eq('Dart', getLanguage('main.dart'), 'dart');
eq('Elixir', getLanguage('app.ex'), 'elixir');
eq('Clojure', getLanguage('core.clj'), 'clojure');
eq('F#', getLanguage('Program.fs'), 'fsharp');
eq('Julia', getLanguage('run.jl'), 'julia');

// Web / markup.
eq('TSX still works', getLanguage('CodeSection.tsx'), 'typescript');
eq('JavaScript', getLanguage('app.js'), 'javascript');
eq('HTML', getLanguage('index.html'), 'html');
eq('Vue single-file component', getLanguage('App.vue'), 'html');
eq('Svelte component', getLanguage('App.svelte'), 'html');
eq('CSS', getLanguage('style.css'), 'css');
eq('SCSS', getLanguage('app.scss'), 'scss');
eq('Sass', getLanguage('app.sass'), 'scss');
eq('Less', getLanguage('app.less'), 'less');
eq('Markdown', getLanguage('README.md'), 'markdown');
eq('MDX', getLanguage('page.mdx'), 'mdx');

// Data / config.
eq('JSON', getLanguage('tsconfig.json'), 'json');
eq('JSON with comments', getLanguage('settings.jsonc'), 'json');
eq('YAML', getLanguage('ci.yml'), 'yaml');
eq('TOML uses the INI tokenizer Monaco ships', getLanguage('Cargo.toml'), 'ini');
eq('Plain .env', getLanguage('.env'), 'ini');
eq('Dotted .env variant', getLanguage('.env.local'), 'ini');
eq('Properties', getLanguage('gradle.properties'), 'ini');
eq('XML', getLanguage('pom.xml'), 'xml');
eq('SVG', getLanguage('icon.svg'), 'xml');
eq('Plist', getLanguage('Info.plist'), 'xml');

// Containers / shells / query languages.
eq('Dockerfile (special name)', getLanguage('Dockerfile'), 'dockerfile');
eq('Dockerfile with a suffix', getLanguage('Dockerfile.dev'), 'dockerfile');
eq('Containerfile', getLanguage('Containerfile'), 'dockerfile');
eq('Shell', getLanguage('deploy.sh'), 'shell');
eq('PowerShell', getLanguage('build.ps1'), 'powershell');
eq('Batch', getLanguage('run.bat'), 'bat');
eq('GraphQL', getLanguage('schema.graphql'), 'graphql');
eq('Protocol Buffers', getLanguage('service.proto'), 'protobuf');
eq('Solidity', getLanguage('Token.sol'), 'solidity');
eq('Terraform', getLanguage('main.tf'), 'hcl');
eq('Bicep', getLanguage('main.bicep'), 'bicep');

// Templates.
eq('Handlebars', getLanguage('card.hbs'), 'handlebars');
eq('Twig', getLanguage('page.twig'), 'twig');
eq('Liquid', getLanguage('theme.liquid'), 'liquid');
eq('Pug', getLanguage('view.pug'), 'pug');
eq('Razor', getLanguage('Index.cshtml'), 'razor');

// Fallbacks must stay deliberate, never an unregistered id.
eq('Unknown extension', getLanguage('notes.xyz'), 'plaintext');
eq('Extension-less file', getLanguage('LICENSE'), 'plaintext');
eq('Dotfile', getLanguage('.gitignore'), 'plaintext');
eq('Makefile (no Monaco grammar)', getLanguage('Makefile'), 'plaintext');

console.log('editorLanguage — every mapped id is a registered Monaco language');
const mapped = [
    'a.swift', 'a.kt', 'a.java', 'a.scala', 'a.c', 'a.cs', 'a.m', 'a.rs', 'a.go',
    'a.py', 'a.rb', 'a.php', 'a.pl', 'a.lua', 'a.r', 'a.dart', 'a.ex', 'a.clj', 'a.fs',
    'a.vb', 'a.jl', 'a.ts', 'a.js', 'a.html', 'a.css', 'a.scss', 'a.less', 'a.md',
    'a.mdx', 'a.json', 'a.yaml', 'a.toml', 'a.xml', 'a.sql', 'a.sh', 'a.ps1',
    'a.bat', 'a.graphql', 'a.proto', 'a.sol', 'a.tf', 'a.bicep', 'a.hbs', 'a.twig',
    'a.liquid', 'a.pug', 'a.cshtml', 'Dockerfile',
];
const unknown = [...new Set(mapped.map(getLanguage))].filter((id) => !MONACO_LANGUAGES.has(id));
ok(`all ${new Set(mapped.map(getLanguage)).size} mapped ids are in the allowed set (unknown: ${unknown.join(', ') || 'none'})`, unknown.length === 0);

// Guard against a Monaco upgrade silently dropping the tokenizers the owner
// reported. The package ships one directory per basic language.
const hasBasic = (id: string) => existsSync(`node_modules/monaco-editor/esm/vs/basic-languages/${id}/${id}.js`);
ok('Monaco actually ships the Swift tokenizer', hasBasic('swift'));
ok('Monaco actually ships the Kotlin tokenizer', hasBasic('kotlin'));
ok('Monaco actually ships the Dart tokenizer', hasBasic('dart'));
ok('Monaco actually ships the Solidity tokenizer', hasBasic('solidity'));

console.log(`\neditorLanguage: ${passed} checks passed`);
