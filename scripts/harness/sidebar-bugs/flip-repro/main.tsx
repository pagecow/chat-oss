// FLIP scroll-flash repro — mounts the REAL useFlipReorder hook against the
// REAL CodeSidebar scroll topology (pinned rows OUTSIDE the scroller, project
// rows INSIDE nav.code-projects) and drives scroll + re-render cycles.
//
// The bug: the hook resolves ONE scroll container from the FIRST row. With
// pinned chats present the first row is a pinned row, whose ancestor chain has
// no overflow-y:auto|scroll|overlay element (aside.code-sidebar is
// overflow:hidden, body is overflow:hidden) → container = null → the fallback
// window.scrollY (0) is used for EVERY row. Scrolling nav.code-projects then
// shifts every project row's measured position by the scroll delta, and the
// next re-render animates all of them back — the reported flash.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useFlipReorder } from '/src/lib/useFlipReorder.ts';

const PINNED = ['p1', 'p2'];
const PROJECT = Array.from({ length: 20 }, (_, i) => `c${i}`);

const App: React.FC = () => {
    const [tick, setTick] = useState(0);
    // A NEW array identity every render — exactly what the sidebar does on every
    // engine tick (groups/visibleChats are re-derived per render).
    const items = [...PINNED, ...PROJECT].map((id) => ({ id }));
    useFlipReorder(items);
    return (
        <aside className="code-sidebar">
            <div className="code-pinned">
                <div className="code-pinned-list">
                    {PINNED.map((id) => (
                        <div key={id} className="conversation-row" data-conversation-id={id}>
                            {id}
                        </div>
                    ))}
                </div>
            </div>
            <nav className="code-projects">
                {PROJECT.map((id) => (
                    <div key={id} className="conversation-row" data-conversation-id={id}>
                        {id}
                    </div>
                ))}
            </nav>
            <div style={{ display: 'flex', gap: 8, padding: 8 }}>
                <button id="rerender" onClick={() => setTick((t) => t + 1)}>
                    re-render ({tick})
                </button>
                <button
                    id="scroll"
                    onClick={() => {
                        const nav = document.querySelector('nav.code-projects') as HTMLElement;
                        nav.scrollTop += 120;
                    }}
                >
                    scroll +120
                </button>
            </div>
        </aside>
    );
};

createRoot(document.getElementById('root')!).render(<App />);
