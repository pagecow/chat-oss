import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface KanbanRowMenuProps {
    anchor: DOMRect;
    // Label for the destructive action, e.g. "Delete project" / "Delete chat".
    deleteLabel: string;
    // Shown only for chat rows (not projects) — marks the conversation unread.
    unread?: boolean;
    onRename: () => void;
    onMarkUnread?: () => void;
    onDelete: () => void;
    onClose: () => void;
}

const MENU_WIDTH = 184;

// A small rename/delete popover for one project or chat row in the library.
// Modeled on the Chat section's ConversationMenu: rendered into <body> with fixed
// positioning so it floats above the scrolling list instead of being clipped by
// its overflow. There are no folders here, so the menu is just the two actions.
const KanbanRowMenu: React.FC<KanbanRowMenuProps> = ({ anchor, deleteLabel, unread, onRename, onMarkUnread, onDelete, onClose }) => {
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
    const estHeight = onMarkUnread ? 126 : 92;
    const top = Math.min(anchor.bottom + 6, Math.max(8, window.innerHeight - estHeight - 8));
    const left = Math.max(8, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));

    return createPortal(
        <div className="row-menu" ref={ref} role="menu" style={{ top, left, width: MENU_WIDTH }}>
            <button type="button" className="row-menu-item" role="menuitem" onClick={onRename}>
                Rename
            </button>
            {onMarkUnread && (
                <>
                    <div className="row-menu-sep" />
                    <button type="button" className="row-menu-item" role="menuitem" onClick={onMarkUnread} disabled={unread}>
                        {unread ? 'Marked unread' : 'Mark as unread'}
                    </button>
                </>
            )}
            <div className="row-menu-sep" />
            <button type="button" className="row-menu-item danger" role="menuitem" onClick={onDelete}>
                {deleteLabel}
            </button>
        </div>,
        document.body,
    );
};

export default KanbanRowMenu;
