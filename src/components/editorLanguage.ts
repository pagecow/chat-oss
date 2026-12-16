// Map a file name to a Monaco language id.
//
// Monaco ships tokenizers for far more formats than the editor used to expose.
// Keeping the mapping in a pure module means every Monaco surface (the editor,
// the Changes view, DiffView and Worktrees) gets the same highlighting and the
// table can be tested without loading Monaco or its CSS.
//
// 🔴 Use Monaco's own ids. A typo or an id Monaco does not register silently
// falls back to plain text — which is exactly how Swift and Kotlin files ended
// up looking unhighlighted while TSX worked.
//
// Monaco has no built-in TOML grammar. `.toml` therefore maps to `ini`, whose
// tokenizer handles the common `key = value` + `[table]` + comment shape
// instead of returning an unregistered id.
export const MONACO_LANGUAGES = new Set([
    'plaintext',
    'typescript',
    'javascript',
    'json',
    'html',
    'css',
    'scss',
    'less',
    'markdown',
    'mdx',
    'yaml',
    'ini',
    'xml',
    'sql',
    'shell',
    'powershell',
    'bat',
    'python',
    'ruby',
    'php',
    'perl',
    'lua',
    'r',
    'go',
    'rust',
    'java',
    'kotlin',
    'scala',
    'swift',
    'csharp',
    'cpp',
    'objective-c',
    'dart',
    'elixir',
    'clojure',
    'fsharp',
    'vb',
    'julia',
    'dockerfile',
    'graphql',
    'protobuf',
    'solidity',
    'hcl',
    'bicep',
    'handlebars',
    'twig',
    'liquid',
    'pug',
    'razor',
]);

const FILE_EXTENSIONS: Record<string, string> = {
    // TypeScript / JavaScript
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    // Systems languages
    c: 'cpp',
    cc: 'cpp',
    cpp: 'cpp',
    cxx: 'cpp',
    h: 'cpp',
    hh: 'cpp',
    hpp: 'cpp',
    hxx: 'cpp',
    cs: 'csharp',
    csx: 'csharp',
    swift: 'swift',
    m: 'objective-c',
    mm: 'objective-c',
    go: 'go',
    rs: 'rust',
    // JVM / Android
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    scala: 'scala',
    sc: 'scala',
    // Scripting
    py: 'python',
    pyi: 'python',
    rb: 'ruby',
    php: 'php',
    pl: 'perl',
    pm: 'perl',
    lua: 'lua',
    r: 'r',
    dart: 'dart',
    ex: 'elixir',
    exs: 'elixir',
    clj: 'clojure',
    cljs: 'clojure',
    cljc: 'clojure',
    edn: 'clojure',
    fs: 'fsharp',
    fsi: 'fsharp',
    fsx: 'fsharp',
    vb: 'vb',
    jl: 'julia',
    // Web
    html: 'html',
    htm: 'html',
    xhtml: 'html',
    vue: 'html',
    svelte: 'html',
    astro: 'html',
    css: 'css',
    scss: 'scss',
    sass: 'scss',
    less: 'less',
    md: 'markdown',
    markdown: 'markdown',
    mdx: 'mdx',
    // Data / config
    json: 'json',
    jsonc: 'json',
    json5: 'json',
    ipynb: 'json',
    webmanifest: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    cfg: 'ini',
    conf: 'ini',
    properties: 'ini',
    editorconfig: 'ini',
    xml: 'xml',
    svg: 'xml',
    plist: 'xml',
    xsd: 'xml',
    xsl: 'xml',
    xslt: 'xml',
    rss: 'xml',
    sql: 'sql',
    graphql: 'graphql',
    gql: 'graphql',
    proto: 'protobuf',
    sol: 'solidity',
    tf: 'hcl',
    tfvars: 'hcl',
    hcl: 'hcl',
    bicep: 'bicep',
    // Shells
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    fish: 'shell',
    ksh: 'shell',
    env: 'ini',
    ps1: 'powershell',
    psm1: 'powershell',
    psd1: 'powershell',
    bat: 'bat',
    cmd: 'bat',
    // Templates
    hbs: 'handlebars',
    handlebars: 'handlebars',
    mustache: 'handlebars',
    twig: 'twig',
    liquid: 'liquid',
    pug: 'pug',
    jade: 'pug',
    razor: 'razor',
    cshtml: 'razor',
    // Containers
    dockerfile: 'dockerfile',
    containerfile: 'dockerfile',
};

const baseName = (fileName: string): string =>
    fileName.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? fileName.toLowerCase();

// File names that Monaco keys off the whole name rather than an extension.
const FILE_NAMES: Record<string, string> = {
    dockerfile: 'dockerfile',
    containerfile: 'dockerfile',
    'cmakelists.txt': 'plaintext',
    makefile: 'plaintext',
    justfile: 'plaintext',
    gemfile: 'ruby',
    rakefile: 'ruby',
    podfile: 'ruby',
    'cargo.toml': 'ini',
    '.gitignore': 'plaintext',
    '.dockerignore': 'plaintext',
};

export const getLanguage = (fileName: string): string => {
    const base = baseName(fileName);
    if (FILE_NAMES[base]) return FILE_NAMES[base];
    // Dockerfile.dev / Containerfile.prod
    if (base.startsWith('dockerfile.')) return 'dockerfile';
    if (base.startsWith('containerfile.')) return 'dockerfile';
    // Every dotted .env variant still reads as key=value.
    if (base === '.env' || base.startsWith('.env.')) return 'ini';

    const ext = base.includes('.') ? base.split('.').pop() || '' : '';
    return FILE_EXTENSIONS[ext] || 'plaintext';
};
