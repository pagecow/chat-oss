// 🧪 Attached-image thumbnails open a full-screen lightbox in ALL THREE panes (owner report,
// 2026-11-13: "in the Code app when i attach an image … i can tap on it to see the photo appear
// on the screen with the ability to x out of it, but in Kanban and Chat … i cannot click on it
// to zoom in … it needs to work like it does in Code everywhere").
//
// AGENTS.md golden rule 7: Chat (ChatPanel), Kanban (KanbanChatPane) and Code (CodeChatPane)
// deliberately DUPLICATE their composers rather than share one, so a composer-level feature in
// one is only ever real if it is checked in the other two. Code had `onOpenImage`; Chat and
// Kanban rendered the same thumbnail with no click handler at all. The behavior (a real click →
// a real lightbox → Esc / backdrop / × close → the thumbnail's own × only removes) is pinned in
// scripts/e2e-composer.mjs; this file pins the WIRING, which is what silently rots.
//
// Run: npx tsx src/lib/composerImageZoom.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// The JSX of ONE element, from its opening marker to its self-closing `/>`. The pane files pass
// `onOpenImage={setLightboxSrc}` to several unrelated components (every transcript message), so
// "the file contains the prop" proves nothing about the COMPOSER — the check has to look inside
// the composer's own block.
const jsxBlock = (source: string, marker: string): string => {
    const start = source.indexOf(marker);
    assert.ok(start >= 0, `marker not found: ${marker}`);
    const rest = source.slice(start);
    const end = rest.search(/\n\s*\/>/);
    assert.ok(end > 0, `no closing /> after: ${marker}`);
    return rest.slice(0, end);
};

// The thumbnail markup every composer must carry: a zoom-in cursor, the tooltip, and the click.
const THUMB_ZOOM = [
    "style={onOpenImage ? { cursor: 'zoom-in' } : undefined}",
    "title={onOpenImage ? 'View full screen' : undefined}",
    'onClick={onOpenImage ? () => onOpenImage(attachment.dataUrl) : undefined}',
];

const composers: Array<{ name: string; file: string; propsType: string }> = [
    { name: 'Code', file: 'code/pane/Composer.tsx', propsType: 'onOpenImage?: (src: string) => void;' },
    { name: 'Chat', file: 'components/ChatPanel.tsx', propsType: 'onOpenImage?: (src: string) => void;' },
    { name: 'Kanban', file: 'kanban/KanbanChatPane.tsx', propsType: 'onOpenImage?: (src: string) => void;' },
];

for (const { name, file, propsType } of composers) {
    const source = read(file);
    ok(source.includes(propsType), `${name}: the composer takes an optional onOpenImage prop`);
    for (const piece of THUMB_ZOOM) {
        ok(source.includes(piece), `${name}: the attachment thumbnail carries \`${piece.split('=')[0]}\``);
    }
    // The thumbnail's remove button must stay a separate control (clicking × must not zoom).
    ok(source.includes('className="attachment-remove"'), `${name}: the × remove button is still its own control`);
}

// Chat + Kanban: BOTH call sites of each composer pass the lightbox opener — the main input
// (the pane's own `setLightboxSrc`) and the inline edit-and-resend box (the message's
// `onOpenImage`, which the transcript's own thumbnails already use).
{
    const chat = read('components/ChatPanel.tsx');
    ok(
        jsxBlock(chat, '<Composer\n                    {...sharedComposer}').includes('onOpenImage={setLightboxSrc}'),
        'Chat: the MAIN composer opens the pane lightbox',
    );
    ok(
        /onRemoveAttachment=\{onRemoveEditAttachment\}\s*\n\s*onOpenImage=\{onOpenImage\}/.test(chat),
        'Chat: the EDIT-and-resend composer passes the message-level opener too',
    );
    ok(chat.includes('{lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}'), 'Chat: the lightbox is rendered by the pane');

    const kanban = read('kanban/KanbanChatPane.tsx');
    ok(
        jsxBlock(kanban, '<PaneComposer\n                className="kanban-chat-composer"').includes('onOpenImage={setLightboxSrc}'),
        'Kanban: the MAIN composer opens the pane lightbox',
    );
    ok(
        /onRemoveAttachment=\{edit\.onRemoveAttachment\}\s*\n\s*onOpenImage=\{onOpenImage\}/.test(kanban),
        'Kanban: the EDIT-and-resend composer passes the message-level opener too',
    );
    ok(kanban.includes('{lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}'), 'Kanban: the lightbox is rendered by the pane');

    const code = read('code/CodeChatPane.tsx');
    ok(
        jsxBlock(code, '<Composer\n                className="code-chat-composer"').includes('onOpenImage={setLightboxSrc}'),
        'Code (the reference behaviour): the main composer opens the pane lightbox',
    );
    ok(/onOpenImage=\{onOpenImage\}/.test(read('code/pane/PaneMessage.tsx')), 'Code: its edit composer passes the opener too');
}

// 🔴 Opening the lightbox from an EDIT composer must not cancel the edit. The pane cancels an
// edit on any mousedown outside the edit wrapper — and the lightbox is a sibling of the
// transcript, so closing it (backdrop, ×) would otherwise discard the user's text. The shared
// guard already exempts the portaled model/effort popovers; the lightbox joins them.
{
    const guard = read('components/EditComposerPopoverPortal.tsx');
    ok(
        guard.includes("target.closest('.model-popover, .reasoning-popover, .lightbox')"),
        'isInEditComposerPopover treats the lightbox as part of the edit',
    );
    for (const file of ['components/ChatPanel.tsx', 'kanban/KanbanChatPane.tsx', 'code/pane/PaneMessage.tsx']) {
        ok(read(file).includes('if (isInEditComposerPopover(event.target)) return;'), `${file}: the edit's outside-click handler consults that guard`);
    }
}

// 🔴 While the lightbox is up, Escape belongs to IT alone. The lightbox is opened from edit-and-resend boxes,
// whose own textarea cancels the edit on Escape; the lightbox used to listen on `document` in the BUBBLE phase,
// after React's root listener had already run the edit's handler — one Escape closed the lightbox AND discarded
// the edit if the textarea still had focus. Capture + stopPropagation makes it modal. All three copies (the
// panes deliberately duplicate the component).
{
    for (const file of ['code/pane/Lightbox.tsx', 'components/ChatPanel.tsx', 'kanban/KanbanChatPane.tsx']) {
        const source = read(file);
        const start = source.indexOf('CAPTURE phase + stopPropagation');
        ok(start > 0, `${file}: the Lightbox documents why its Escape handler is capture-phase`);
        const body = source.slice(start, start + 900);
        ok(body.includes('event.stopPropagation();'), `${file}: the Escape handler stops the event from reaching anything underneath`);
        ok(body.includes("document.addEventListener('keydown', onKey, true);"), `${file}: …registered in the CAPTURE phase`);
        ok(body.includes("document.removeEventListener('keydown', onKey, true);"), `${file}: …and removed with the same flag (a mismatched flag leaks the listener)`);
    }
}

console.log(`composerImageZoom.test — ${n} checks OK`);
