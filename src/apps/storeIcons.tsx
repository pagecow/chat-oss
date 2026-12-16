// Shared inline icon primitives for the App Store surfaces. ChatOSS is a
// developer tool, so the store leans into Lucide's clean line aesthetic instead
// of emoji — these are the real Lucide (MIT) icon paths inlined as <svg> so
// there is no new dependency and every icon inherits currentColor (tinted per
// category in store.css).
//
// `Icon` was StoreView-local until the publish wizard moved out of StoreView
// (so Code > Create can open the same dialog); it lives here now so the view,
// the dialog and the status badge all share ONE definition.

import React from 'react';

export const Icon: React.FC<{ size?: number; className?: string; children: React.ReactNode }> = ({
    size = 16,
    className,
    children,
}) => (
    <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
    >
        {children}
    </svg>
);

// Review decision badge icon (approved / rejected / changes needed).
export const StatusIcon: React.FC<{ decision: 'approved' | 'rejected' | 'changes_needed' }> = ({ decision }) => {
    if (decision === 'approved')
        return (
            <Icon size={15} className="store-status approved">
                <path d="M20 6 9 17l-5-5" />
            </Icon>
        );
    if (decision === 'rejected')
        return (
            <Icon size={15} className="store-status rejected">
                <circle cx="12" cy="12" r="10" />
                <path d="m15 9-6 6" />
                <path d="m9 9 6 6" />
            </Icon>
        );
    return (
        <Icon size={15} className="store-status changes">
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
        </Icon>
    );
};
