export type FileIconKind =
    | 'folder'
    | 'typescript'
    | 'javascript'
    | 'react'
    | 'json'
    | 'css'
    | 'html'
    | 'markdown'
    | 'rust'
    | 'python'
    | 'yaml'
    | 'toml'
    | 'shell'
    | 'image'
    | 'lock'
    | 'git'
    | 'env'
    | 'package'
    | 'test'
    | 'file';

/** One pure mapping for the Explorer, tabs, Open Editors and Quick Open. Filenames
 *  win over extensions so package.json, .env and tsconfig.json don't all look alike.
 *  Kept separate from the SVG component so Node tests never import CSS/React. */
export const fileIconKindFor = (name: string, isDirectory = false): FileIconKind => {
    if (isDirectory) return 'folder';
    const lower = name.toLowerCase();
    const extension = lower.includes('.') ? (lower.split('.').pop() ?? '') : '';
    if (lower === 'package.json' || lower === 'package-lock.json') return 'package';
    if (lower === 'dockerfile' || lower === 'makefile') return 'package';
    if (lower.startsWith('.env')) return 'env';
    if (lower === '.gitignore' || lower === '.gitattributes' || lower === '.gitmodules') return 'git';
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(lower)) return 'test';
    if (extension === 'tsx' || extension === 'jsx') return 'react';
    if (['ts', 'mts', 'cts'].includes(extension) || lower === 'tsconfig.json') return 'typescript';
    if (['js', 'mjs', 'cjs'].includes(extension)) return 'javascript';
    if (extension === 'json' || extension === 'jsonc') return 'json';
    if (['css', 'scss', 'sass', 'less'].includes(extension)) return 'css';
    if (['html', 'htm'].includes(extension)) return 'html';
    if (['md', 'mdx', 'markdown'].includes(extension)) return 'markdown';
    if (extension === 'rs') return 'rust';
    if (['py', 'pyi'].includes(extension)) return 'python';
    if (['yaml', 'yml'].includes(extension)) return 'yaml';
    if (['toml', 'ini', 'conf'].includes(extension)) return 'toml';
    if (['sh', 'bash', 'zsh', 'fish', 'command'].includes(extension)) return 'shell';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'icns'].includes(extension)) return 'image';
    if (['lock', 'key', 'pem', 'p8', 'p12'].includes(extension)) return 'lock';
    return 'file';
};
