import React, { useEffect, useMemo, useRef, useState } from 'react';
import ConversationStatusDot, { type ConversationStatus } from '../components/ConversationStatusDot';
import type { CodeConversation } from './types';

// The IDE sidebar is Explorer-only, so this section owns project conversation
// navigation. It can collapse to one quiet active-chat row without losing the
// running / needs-input status that the floating sidebar used to provide.
interface IdeChatListProps {
    conversations: CodeConversation[];
    activeId: string | null;
    statusOf: (conversation: CodeConversation) => ConversationStatus;
    onOpen: (conversation: CodeConversation) => void;
    onNewChat: () => void;
    projectLabel: string | null;
}

/** Five rows visible before the list scrolls (the owner's spec). */
export const IDE_CHAT_LIST_ROWS = 5;
export const IDE_CHAT_LIST_COLLAPSED_KEY = 'chatoss.code.ide.conversationsCollapsed.v1';

const loadCollapsed = (): boolean => {
    try {
        // Closed is the default; an explicit 'false' remembers that the user
        // wants the browser expanded on the next launch.
        return localStorage.getItem(IDE_CHAT_LIST_COLLAPSED_KEY) !== 'false';
    } catch {
        return true;
    }
};

const NewChatIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V7.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M11 1.9 14.1 5l-5.1 5.1H6V7L11 1.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

const IdeChatList: React.FC<IdeChatListProps> = ({ conversations, activeId, statusOf, onOpen, onNewChat, projectLabel }) => {
    const [query, setQuery] = useState('');
    const [collapsed, setCollapsed] = useState(loadCollapsed);
    const [cursor, setCursor] = useState(0);
    const normalized = query.trim().toLowerCase();
    const shown = useMemo(() => {
        if (!normalized) return conversations;
        return conversations.filter((conversation) => {
            if (conversation.title.toLowerCase().includes(normalized)) return true;
            // Unloaded SQLite stubs are title-only until opened; never touch a
            // message array that has not been read.
            if (conversation.messagesLoaded === false) return false;
            return conversation.messages.some((message) => message.content.toLowerCase().includes(normalized));
        });
    }, [conversations, normalized]);
    const activeConversation = conversations.find((conversation) => conversation.id === activeId) ?? null;

    const listRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    useEffect(() => {
        if (!activeId || collapsed) return;
        const row = listRef.current?.querySelector<HTMLElement>(`[data-chat-id="${activeId}"]`);
        row?.scrollIntoView({ block: 'nearest' });
    }, [activeId, collapsed]);
    useEffect(() => setCursor(0), [normalized]);
    useEffect(() => {
        if (collapsed) return;
        const row = listRef.current?.querySelector<HTMLElement>(`[data-chat-index="${cursor}"]`);
        row?.scrollIntoView({ block: 'nearest' });
    }, [cursor, collapsed]);

    const toggleCollapsed = () => {
        setCollapsed((previous) => {
            const next = !previous;
            try {
                localStorage.setItem(IDE_CHAT_LIST_COLLAPSED_KEY, String(next));
            } catch {
                // Non-essential display state; private storage must not break chat.
            }
            return next;
        });
    };

    const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (shown.length === 0) return;
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            setCursor((previous) => (previous + delta + shown.length) % shown.length);
            return;
        }
        if (event.key === 'Enter' && shown[cursor]) {
            event.preventDefault();
            onOpen(shown[cursor]);
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            if (query) setQuery('');
            else {
                toggleCollapsed();
                searchRef.current?.blur();
            }
        }
    };

    return (
        <section className={`code-ide-chats ${collapsed ? 'is-collapsed' : ''}`} aria-label="Conversations">
            <div className="code-ide-chats-head">
                <button
                    type="button"
                    className="code-ide-chats-toggle"
                    onClick={toggleCollapsed}
                    aria-expanded={!collapsed}
                    aria-controls="code-ide-conversation-browser"
                    title={collapsed ? 'Show conversations' : 'Hide conversations'}
                >
                    <svg className={collapsed ? '' : 'is-open'} width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                        <path d="m4 2 4 4-4 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <span>Conversations</span>
                    <span className="code-ide-chats-count">{conversations.length}</span>
                </button>
                {collapsed && activeConversation && (
                    <div className="code-ide-chats-active" title={activeConversation.title}>
                        <ConversationStatusDot status={statusOf(activeConversation)} />
                        <span>{activeConversation.title || 'New chat'}</span>
                    </div>
                )}
                <button
                    type="button"
                    className="code-ide-chats-new"
                    onClick={onNewChat}
                    title="New chat"
                    aria-label="New chat"
                >
                    <NewChatIcon />
                </button>
            </div>

            {!collapsed && (
                <div id="code-ide-conversation-browser">
                    <div className="code-ide-chats-search">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.4" />
                            <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                        </svg>
                        <input
                            ref={searchRef}
                            type="search"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            onKeyDown={onSearchKeyDown}
                            placeholder={projectLabel ? `Search ${projectLabel} chats` : 'Search chats'}
                            aria-label="Search conversations"
                            title="Up/Down to choose · Enter to open · Esc to clear or collapse"
                            aria-controls="code-ide-conversation-list"
                            aria-activedescendant={shown[cursor] ? `code-ide-chat-option-${shown[cursor].id}` : undefined}
                            spellCheck={false}
                        />
                        <span className="code-ide-chats-keyhint" aria-hidden="true">↑↓ Enter</span>
                    </div>
                    <div
                        id="code-ide-conversation-list"
                        className="code-ide-chats-list"
                        ref={listRef}
                        style={{ '--code-ide-chat-rows': IDE_CHAT_LIST_ROWS } as React.CSSProperties}
                        role="listbox"
                        aria-label="Conversations"
                    >
                        {shown.map((conversation, index) => {
                            const active = conversation.id === activeId;
                            return (
                                <button
                                    key={conversation.id}
                                    id={`code-ide-chat-option-${conversation.id}`}
                                    type="button"
                                    data-chat-id={conversation.id}
                                    data-chat-index={index}
                                    className={`code-ide-chat-row ${active ? 'is-active' : ''} ${index === cursor ? 'is-cursor' : ''}`}
                                    role="option"
                                    aria-selected={active}
                                    title={conversation.title}
                                    onMouseEnter={() => setCursor(index)}
                                    onClick={() => onOpen(conversation)}
                                >
                                    <ConversationStatusDot status={statusOf(conversation)} />
                                    <span className="code-ide-chat-title">{conversation.title || 'New chat'}</span>
                                </button>
                            );
                        })}
                        {shown.length === 0 && (
                            <div className="code-ide-chats-empty">{normalized ? 'No matching conversations' : 'No conversations yet'}</div>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
};

export default IdeChatList;
