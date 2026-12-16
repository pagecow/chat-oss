// The § section sign, expanded for human eyes — the "funny formatted text" card.
//
// WHY THIS EXISTS. The repo's docs, code comments, and test names cite numbered
// sections with the §N shorthand (`RELEASE.md §2`, `backgroundTasks.test.ts §9`),
// and every model that reads them copies the habit into its reply text and its
// streaming reasoning. An audit of the live store found 1,553 of the user's §
// glyphs inside `thinking` traces alone — the panel that streams in full view
// while an agent works — so transcripts are littered with a glyph the user reads
// as broken text ("there is a funny formatted text that keeps appearing. this is
// the symbal: §").
//
// Two-pronged defense, and this file is the safety net: the project-context
// prompt now tells agents to write section references in words (see
// NO_SECTION_SIGN_HINT in projectContext.ts), and this module renders any § that
// still lands in a Code transcript as the word it means. Nothing rewrites stored
// messages — this changes what the user READS, not what the model said.
//
// Scope rules:
//  • Prose text nodes only. Markdown gives code spans (`inlineCode`) and fenced
//    blocks (`code`) their own node types, so a visitor over `text` nodes never
//    touches code — by construction, not by string-sniffing. A tool line like
//    "searched `§8|§9|§10`" keeps its literal (that IS how code stays honest);
//    the surrounding sentence prose still expands.
//  • The Code section's panes only (pane/*, SubAgentTranscript, PlanView). The
//    § habit is a code-project-citation problem: an audit of every store found §
//    in code_chats replies/reasoning and one pasted doc, nowhere else.
//  • Copy/export paths are untouched — `conversationToMarkdown` and selection
//    copy keep the stored characters. This is a rendering nicety, not an edit.

type MdNode = { type?: string; value?: unknown; children?: MdNode[] };

// "§2" → "section 2"; "§§107" → "sections 107"; "§"Title"" → "section "Title"";
// a § already followed by whitespace or punctuation becomes the bare word
// ("a new §." → "a new section.").
export const expandSectionSigns = (text: string): string =>
    text.replace(/\u00a7+/g, (run: string, offset: number, whole: string) => {
        const next = whole[offset + run.length] ?? '';
        const word = run.length > 1 ? 'sections' : 'section';
        return /^[\s.,;:!?)\]]/.test(next) ? word : `${word} `;
    });

const walk = (node: MdNode): void => {
    if (node.type === 'text' && typeof node.value === 'string' && node.value.includes('\u00a7')) {
        node.value = expandSectionSigns(node.value);
        return;
    }
    if (Array.isArray(node.children)) node.children.forEach(walk);
};

// The remark plugin for the pane's ReactMarkdown call sites. Structural typing
// only — no unified/unist import needed (react-markdown's PluggableList accepts
// a zero-arg plugin returning a tree transformer).
export const remarkSectionSigns = () => (tree: MdNode): void => walk(tree);
