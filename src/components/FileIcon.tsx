import React from 'react';
import { fileIconKindFor } from './fileIconModel';
import './FileIcon.css';

export { fileIconKindFor } from './fileIconModel';
export type { FileIconKind } from './fileIconModel';

const FileOutline: React.FC = () => (
    <path
        d="M4 1.75h5l2 2h2.75v10.5H4zM9 1.75v2.5h2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinejoin="round"
        strokeLinecap="round"
    />
);

const Glyph: React.FC<{ children: string; size?: number }> = ({ children, size = 5.2 }) => (
    <text x="8.9" y="10.8" fill="currentColor" fontSize={size} fontWeight="700" fontFamily="system-ui, sans-serif" textAnchor="middle">
        {children}
    </text>
);

const FileIcon: React.FC<{
    name: string;
    isDirectory?: boolean;
    isOpen?: boolean;
    size?: number;
    className?: string;
}> = ({ name, isDirectory = false, isOpen = false, size = 16, className = '' }) => {
    const kind = fileIconKindFor(name, isDirectory);
    let body: React.ReactNode;
    switch (kind) {
        case 'folder':
            body = isOpen ? (
                <path d="M1.75 5V3.5c0-.7.55-1.25 1.25-1.25h3l1.5 1.5h5.25c.7 0 1.25.55 1.25 1.25V6H4.1c-.7 0-1.3.42-1.56 1.07L1.75 9.5zm0 4.5 1.03-3.1c.14-.42.53-.7.98-.7h10.5l-1.6 5.05c-.14.43-.53.72-.98.72H2.3c-.7 0-1.15-.72-.8-1.34Z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
            ) : (
                <path d="M1.75 4.75V3.5c0-.7.55-1.25 1.25-1.25h3l1.5 1.5h5.25c.7 0 1.25.55 1.25 1.25v7.5c0 .7-.55 1.25-1.25 1.25H3c-.7 0-1.25-.55-1.25-1.25z" fill="currentColor" fillOpacity=".16" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
            );
            break;
        case 'image':
            body = <><FileOutline /><rect x="5" y="6" width="7" height="5.5" rx=".7" fill="none" stroke="currentColor" strokeWidth=".9" /><circle cx="7" cy="7.8" r=".65" fill="currentColor" /><path d="m5.5 10.8 1.8-1.7 1.2 1 1.2-1.4 1.8 2.1" fill="none" stroke="currentColor" strokeWidth=".8" strokeLinejoin="round" /></>;
            break;
        case 'package':
            body = <path d="m8 2 5 2.7v6.6L8 14l-5-2.7V4.7zm-5 2.7 5 2.7 5-2.7M8 7.4V14M5.5 3.35l5 2.7" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" strokeLinecap="round" />;
            break;
        case 'git':
            body = <><FileOutline /><circle cx="6.2" cy="6.4" r="1" fill="none" stroke="currentColor" strokeWidth=".9" /><circle cx="11" cy="10.5" r="1" fill="none" stroke="currentColor" strokeWidth=".9" /><path d="M6.2 7.4v2.3c0 1 .8 1.8 1.8 1.8h2M8.5 5.3c0 1.1.9 2 2 2h.5v2.2" fill="none" stroke="currentColor" strokeWidth=".9" strokeLinecap="round" /></>;
            break;
        case 'env':
        case 'lock':
            body = <><FileOutline /><rect x="5.6" y="7.4" width="5.7" height="4.2" rx=".8" fill="none" stroke="currentColor" strokeWidth=".95" /><path d="M6.8 7.4V6.3a1.65 1.65 0 0 1 3.3 0v1.1" fill="none" stroke="currentColor" strokeWidth=".95" /></>;
            break;
        default:
            body = (
                <>
                    <FileOutline />
                    {kind === 'typescript' && <Glyph>TS</Glyph>}
                    {kind === 'javascript' && <Glyph>JS</Glyph>}
                    {kind === 'react' && <Glyph size={6}>{'</>'}</Glyph>}
                    {kind === 'json' && <Glyph size={6}>{'{}'}</Glyph>}
                    {kind === 'css' && <Glyph size={5}>#</Glyph>}
                    {kind === 'html' && <Glyph size={4.6}>{'<>'}</Glyph>}
                    {kind === 'markdown' && <Glyph size={5}>M↓</Glyph>}
                    {kind === 'rust' && <Glyph size={5.5}>R</Glyph>}
                    {kind === 'python' && <Glyph size={4.8}>PY</Glyph>}
                    {kind === 'yaml' && <Glyph size={4.6}>Y</Glyph>}
                    {kind === 'toml' && <Glyph size={5}>≡</Glyph>}
                    {kind === 'shell' && <Glyph size={5.5}>{'>_'}</Glyph>}
                    {kind === 'test' && <Glyph size={4.6}>✓</Glyph>}
                    {kind === 'file' && <path d="M5.5 7h5M5.5 9.2h5M5.5 11.4h3.2" fill="none" stroke="currentColor" strokeWidth=".8" strokeLinecap="round" opacity=".72" />}
                </>
            );
    }
    return (
        <svg
            className={`file-icon file-icon--${kind} ${className}`}
            width={size}
            height={size}
            viewBox="0 0 16 16"
            aria-hidden="true"
            focusable="false"
        >
            {body}
        </svg>
    );
};

export default FileIcon;
