// Pure text helpers for the Remix surfaces — the prompts the controller sends
// the remix agent, the PR-draft parser, and the display formatting the panel
// and drawer share. Dependency-free so remixUi.test.ts runs it under plain tsx.

/** "acme/my-app" instead of the full GitHub URL. */
export const shortRepo = (url: string): string => url.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/, '');

/** A path for display: the home prefix as ~, and the MIDDLE elided so the
 *  useful end (the workspace folder) stays visible — the old panel cut the
 *  path off at the end, hiding exactly the part that identifies the remix. */
export const displayPath = (path: string, max = 46): string => {
    const home = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/.exec(path)?.[0];
    const short = home ? `~${path.slice(home.length)}` : path;
    if (short.length <= max) return short;
    const tail = Math.ceil(max * 0.62);
    return `${short.slice(0, max - tail - 1)}…${short.slice(-tail)}`;
};

/** The first words of every injected (not user-typed) remix prompt — skipped
 *  when collecting "what the user asked for". */
const INJECTED_PREFIXES = ['The upstream update', 'Draft the pull-request'];

/** The hand-off the controller sends when a pull leaves conflicts. */
export const conflictPrompt = (files: string[], label?: string): string =>
    `The upstream update${label ? ` (${label})` : ''} was merged into this remix and left conflicts in:\n${files
        .map((file) => `- ${file}`)
        .join(
            '\n',
        )}\n\nResolve EVERY conflict marker by combining the upstream change with this remix's intent (never drop one side blindly). If the conflict is on app.json's "version", take upstream's version. Then stage each resolved file and finish the merge commit with \`git commit --no-edit\`. Do not leave any conflict marker behind, and do not run \`git merge\` again. When you're done, tell me to click "Apply to my ChatOSS".`;

/** Asks the remix agent to draft the PR title + description. */
export const PR_DRAFT_PROMPT =
    'Draft the pull-request title and description for this remix. Look at what changed with `git diff` against the upstream branch (and any uncommitted files) — do NOT edit any files and do NOT run git commit or git push. Reply with EXACTLY this format and nothing else:\nTITLE: <one line, under 72 characters>\nBODY:\n<a short summary of what changed and why, as a few Markdown bullet points>';

/** Split the agent's draft reply into a title and body (tolerates drift:
 *  bold labels, code fences, or no labels at all). */
export const parsePrDraft = (text: string): { title: string; body: string } => {
    const clean = text.replace(/^```[a-z]*\n?|```$/gim, '').trim();
    // `**TITLE:**` puts the colon INSIDE the bold markers — allow stars on
    // both sides of it.
    const title = /^\s*\**TITLE\**\s*:\**\s*(.+)$/im.exec(clean)?.[1]?.trim();
    const bodyMatch = /^\s*\**BODY\**\s*:\**[ \t]*\n?([\s\S]*)$/im.exec(clean);
    if (title) return { title: title.replace(/^["']|["']$/g, '').replace(/\*+$/, '').trim(), body: (bodyMatch?.[1] ?? '').trim() };
    const lines = clean.split('\n');
    const first = lines.findIndex((line) => line.trim().length > 0);
    return {
        title: (lines[first] ?? '').replace(/^#+\s*/, '').trim().slice(0, 120),
        body: lines.slice(first + 1).join('\n').trim(),
    };
};

/** The requests the user typed in a workspace's remix chats — the honest
 *  default for a PR description ("what changed"). Injected prompts (the
 *  conflict hand-off, the draft request) are skipped; one line each, newest
 *  last, at most eight. */
export const userRequestsFor = (
    engine: { conversations: Array<{ projectRoot: string | null; messages: Array<{ role: string; content: string }> }> } | null,
    folder: string,
    samePathFn: (a?: string | null, b?: string | null) => boolean,
): string[] => {
    if (!engine) return [];
    const out: string[] = [];
    for (const convo of engine.conversations) {
        if (!samePathFn(convo.projectRoot, folder)) continue;
        for (const message of convo.messages ?? []) {
            if (message.role !== 'user') continue;
            const text = message.content.trim();
            if (!text || INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix))) continue;
            const line = text.split('\n')[0].trim();
            out.push(line.length > 140 ? `${line.slice(0, 137)}…` : line);
        }
    }
    return [...new Set(out)].slice(-8);
};
