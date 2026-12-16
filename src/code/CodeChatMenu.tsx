import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface CodeChatMenuProps {
    anchor: DOMRect;
    pinned: boolean;
    unread: boolean;
    onRename: () => void;
    onTogglePin: () => void;
    onMarkUnread: () => void;
    onDelete: () => void;
    onClose: () => void;
}

const MENU_WIDTH = 184;

// The per-conversation options menu in the Code sidebar: Rename / Pin / Delete.
// Modeled on KanbanRowMenu (and the Chat section's ConversationMenu) — rendered into
// <body> with fixed positioning so it floats above the scrolling list instead of being
// clipped by its overflow, and closes on outside-click / Escape. Code has no folders,
// so the menu is just these three actions plus the pin toggle.
const CodeChatMenu: React.FC<CodeChatMenuProps> = ({ anchor, pinned, unread, onRename, onTogglePin, onMarkUnread, onDelete, onClose }) => {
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

    // Keep the menu on screen: flip above the anchor when it would overflow the bottom.
    const estHeight = 154;
    const top = Math.min(anchor.bottom + 6, Math.max(8, window.innerHeight - estHeight - 8));
    const left = Math.max(8, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));

    return createPortal(
        <div className="row-menu" ref={ref} role="menu" style={{ top, left, width: MENU_WIDTH }}>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onRename}>
                Rename
            </button>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onTogglePin}>
                {pinned ? 'Unpin' : 'Pin to top'}
            </button>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onMarkUnread} disabled={unread}>
                {unread ? 'Marked unread' : 'Mark as unread'}
            </button>
            <div className="row-menu-sep" />
            <button type="button" className="row-menu-item danger" role="menuitem" onClick={onDelete}>
                Delete chat
            </button>
        </div>,
        document.body,
    );
};

export default CodeChatMenu;
