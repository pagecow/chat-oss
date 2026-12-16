// react-markdown's `urlTransform` for the Code pane's assistant messages.
//
// 🔴 react-markdown 9 BLANKS every URL scheme it does not know (it keeps http, https, irc, ircs, mailto, xmpp and
// relative URLs). `chatoss-file:///src/a.ts` — the link `linkifyToolLines` writes for every
// "⚙ `read_file` — read `src/a.ts`" tool line — came out as `<a href="">`. PaneMessage's file-link handler
// (`pathFromFileHref`) then never matched, and the click did the default thing for `href=""`: it RELOADED THE WHOLE
// APP (every tool line of every agentic message was a button that restarted ChatOSS instead of opening the file in
// the editor). Our own scheme goes through untouched; everything else keeps react-markdown's default sanitising,
// so `javascript:` / `vscode:` / `data:` links are still blanked.

import { defaultUrlTransform } from 'react-markdown';

export const FILE_LINK_PREFIX = 'chatoss-file:///';

export const keepFileLinks = (url: string): string => (url.startsWith(FILE_LINK_PREFIX) ? url : defaultUrlTransform(url));
