import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface MenuFolder {
    id: string;
    name: string;
}

interface ConversationMenuProps {
    anchor: DOMRect;
    pinned: boolean;
    unread: boolean;
    currentFolderId: string | null;
    folders: MenuFolder[];
    onRename: () => void;
    onPin: () => void;
    onMarkUnread: () => void;
    onMove: (folderId: string | null) => void;
    onNewFolder: () => void;
    onDelete: () => void;
    onClose: () => void;
}

const MENU_WIDTH = 208;

const FolderGlyph: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.6c0-.74.6-1.35 1.35-1.35h2.2c.36 0 .7.14.96.4l.84.83h4.85c.74 0 1.35.6 1.35 1.35v5.4c0 .74-.6 1.35-1.35 1.35H3.1c-.75 0-1.35-.6-1.35-1.35V4.6Z"
            stroke="currentColor"
            strokeWidth="1.2"
        />
    </svg>
);

const CheckGlyph: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// A small popover menu for one conversation row. Rendered into <body> with fixed
// positioning so it floats above the scrolling sidebar list instead of being
// clipped by its overflow.
const ConversationMenu: React.FC<ConversationMenuProps> = ({
    anchor,
    pinned,
    unread,
    currentFolderId,
    folders,
    onRename,
    onPin,
    onMarkUnread,
    onMove,
    onNewFolder,
    onDelete,
    onClose,
}) => {
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const onPointer = (event: MouseEvent) => {
            if (ref.current && !ref.current.contains(event.target as Node)) onClose();
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [onClose]);

    // Keep the menu on screen: flip above the anchor when it would overflow the
    // bottom of the viewport.
    const estHeight = 130 + (folders.length + (currentFolderId ? 1 : 0)) * 34;
    const top = Math.min(anchor.bottom + 6, Math.max(8, window.innerHeight - estHeight - 8));
    const left = Math.max(8, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));

    return createPortal(
        <div className="row-menu" ref={ref} role="menu" style={{ top, left, width: MENU_WIDTH }}>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onRename}>
                Rename
            </button>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onPin}>
                {pinned ? 'Unpin' : 'Pin to top'}
            </button>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onMarkUnread} disabled={unread}>
                {unread ? 'Marked unread' : 'Mark as unread'}
            </button>

            <div className="row-menu-sep" />
            <div className="row-menu-label">Move to folder</div>

            {currentFolderId && (
                <button type="button" className="row-menu-item" role="menuitem" onClick={() => onMove(null)}>
                    <span className="row-menu-icon" />
                    <span className="row-menu-text">Remove from folder</span>
                </button>
            )}

            {folders.map((folder) => (
                <button
                    type="button"
                    key={folder.id}
                    className="row-menu-item"
                    role="menuitemradio"
                    aria-checked={folder.id === currentFolderId}
                    onClick={() => onMove(folder.id)}
                >
                    <span className="row-menu-icon">
                        <FolderGlyph />
                    </span>
                    <span className="row-menu-text">{folder.name}</span>
                    {folder.id === currentFolderId && (
                        <span className="row-menu-check">
                            <CheckGlyph />
                        </span>
                    )}
                </button>
            ))}

            <button type="button" className="row-menu-item" role="menuitem" onClick={onNewFolder}>
                <span className="row-menu-icon">+</span>
                <span className="row-menu-text">New folder…</span>
            </button>

            <div className="row-menu-sep" />
            <button type="button" className="row-menu-item danger" role="menuitem" onClick={onDelete}>
                Delete chat
            </button>
        </div>,
        document.body,
    );
};

export default ConversationMenu;
