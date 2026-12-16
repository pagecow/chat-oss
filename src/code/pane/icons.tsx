import React from 'react';

// Every inline SVG glyph the Code chat pane draws. Kept in one place because they
// are pure markup with no logic — the components that use them read better without
// 15 <svg> blocks between them.

export const SendIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 13V3.5M8 3.5 4 7.5M8 3.5l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

export const StopIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="8" height="8" rx="1.6" fill="currentColor" />
    </svg>
);

export const ClipboardIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="4" y="3" width="8" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3.1v-.5A1.1 1.1 0 0 1 7.1 1.5h1.8A1.1 1.1 0 0 1 10 2.6v.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

export const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

export const ReasoningChevron: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

export const PlusIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M9 4v10M4 9h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
);

export const ImageIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="5.5" cy="6.5" r="1.1" fill="currentColor" />
        <path d="M3 11.5 6.5 8l2 2L11 7.5l2 2.2" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

export const PaperclipIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M11.5 5.5 6.7 10.3a1.5 1.5 0 1 0 2.1 2.1l4.8-4.8a3 3 0 0 0-4.2-4.2L4.3 8.3a4.5 4.5 0 0 0 6.4 6.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

export const FolderIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5h5a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4.5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

export const LayoutIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M2.5 6.5h11M6.5 6.5V13" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

export const ChevronRightIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

export const ChevronLeftIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M10 4l-4 4 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// Header glyph for the Plan card — a checklist. Exported through CodeChatPane too:
// PlanView.tsx (the drawer's Plan tab) reuses it for the same header, rather than
// duplicating the SVG.
export const PlanIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2.5 4.2 3.4 5.1 5 3.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M2.5 9.2 3.4 10.1 5 8.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M7.5 4.3h6M7.5 9.3h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// Header glyph for the command-approval card — a terminal prompt.
export const TerminalIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4.6 6.2 6.6 8l-2 1.8M8.4 10h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// A pull-request glyph for the PR Review approval card — two nodes joined by a
// branch line, the second one arrowed into the first.
export const PullRequestIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4.5" cy="3.75" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="4.5" cy="12.25" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="11.5" cy="12.25" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4.5 5.35v5.3M11.5 10.65V6.5a2 2 0 0 0-2-2H8.2M9.6 2.9 8 4.5l1.6 1.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// An app/package glyph for the Publish card — a box with an upward arrow,
// echoing "ship this app to the dock."
export const PublishIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2.5v6.5M8 2.5 5.5 5M8 2.5 10.5 5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M3 9.5v3a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 13 12.5v-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);
