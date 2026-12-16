import React, { useState } from 'react';
import type { Components } from 'react-markdown';
import { copyToClipboard } from '../../lib/clipboard';
import { openExternal } from '../../lib/desktop';
import { CheckIcon, ClipboardIcon } from './icons';

// Flatten a React node tree to its text, so a code block's contents can be copied.
const nodeToText = (node: React.ReactNode): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeToText).join('');
    if (React.isValidElement(node)) return nodeToText((node.props as { children?: React.ReactNode }).children);
    return '';
};

// Replaces the default <pre> in rendered Markdown with a code block that has a
// hover copy button in the top-right corner (Codex-style). Mirrors the Chat
// section's CodeBlock (see components/ChatPanel.tsx).
const CodeBlock: React.FC<React.ComponentProps<'pre'>> = ({ children, ...props }) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        const text = nodeToText(children).replace(/\n+$/, '');
        if (await copyToClipboard(text)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    return (
        <div className="code-block">
            <button
                type="button"
                className={`code-copy ${copied ? 'copied' : ''}`}
                onClick={copy}
                aria-label={copied ? 'Copied' : 'Copy code'}
            >
                {copied ? <CheckIcon /> : <ClipboardIcon />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <pre {...props}>{children}</pre>
        </div>
    );
};

// Exported: PaneMessage layers a file-link handler over this one for
// "chatoss-file://" hrefs, and falls back to it for everything else.
export const ExternalLink: React.FC<React.ComponentProps<'a'>> = ({ href, children, ...props }) => {
    const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (!href) return;
        if (/^(https?:|mailto:)/i.test(href)) {
            event.preventDefault();
            void openExternal(href);
        }
    };
    return (
        <a href={href} {...props} onClick={handleClick}>
            {children}
        </a>
    );
};

// Re-exported from CodeChatPane: PlanView.tsx (the drawer's Plan tab) and
// SubAgentTranscript.tsx render the same message content and need the same
// code-block copy button — see the PlanIcon export for the same
// cross-file-within-section pattern.
export const markdownComponents: Components = {
    pre: ({ node, ...props }) => <CodeBlock {...props} />,
    a: ({ node, ...props }) => <ExternalLink {...props} />,
    // Wrap markdown tables in a horizontal-scroll container so a wide table
    // (kept whole by .msg-body th/td word-break: keep-all) scrolls instead of
    // stretching the transcript or mid-word-breaking a narrow first column.
    table: ({ node, ...props }) => (
        <div className="msg-table-wrap">
            <table {...props} />
        </div>
    ),
};
