import React from 'react';

interface ShowAllProps {
    hidden: number;
    expanded: boolean;
    onToggle: () => void;
}

export const ShowAll: React.FC<ShowAllProps> = ({ hidden, expanded, onToggle }) => {
    if (hidden <= 0) return null;
    return (
        <button type="button" className="show-all-btn" onClick={onToggle}>
            {expanded ? 'Show less' : `Show all (${hidden})`}
        </button>
    );
};
