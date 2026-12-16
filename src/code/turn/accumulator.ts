// Pure text-assembly rules for a Code turn's DISPLAY accumulator (`acc`) — the
// markdown string the transcript renders while the turn runs.
//
// Why these live in their own module: the turn loop appended to `acc` at ~29
// sites, each re-typing the same nested template literal
//
//     acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${note}`;
//
// and getting the separator guard right ~29 times is exactly the kind of thing
// that eventually goes wrong. It DID go wrong: a fresh streaming round appended
// its first prose chunk with a bare `acc += chunk.content`, so the prose landed
// glued to the previous round's annotation with not even a space between them
// ("— exit 1AWS credentials aren't configured…", rendered as one run-on
// paragraph). See AGENTS.md, "A new streaming round needs its OWN leading
// separator". Centralising the guard here makes that class of bug a one-line fix
// instead of a 29-site audit — and makes it unit-testable, which the inlined
// template literals were not (importing useChat.ts drags in React, the Tauri
// bridge, and the DB layer).
//
// Keep this module dependency-free so `npx tsx src/code/turn/accumulator.test.ts`
// keeps working.

/**
 * Append a block to the accumulator, separated by a blank line from whatever
 * came before — and by NOTHING when the accumulator is still empty, so a turn
 * never opens with leading blank lines.
 *
 * The emptiness test is deliberately truthiness (not `.trim()`): an accumulator
 * holding only whitespace still gets the separator, matching the behaviour every
 * inlined call site had.
 */
export function appendBlock(acc: string, block: string): string {
    return `${acc}${acc ? '\n\n' : ''}${block}`;
}

/**
 * A `⚙` transcript annotation: the one-line "this tool ran, here's the gist"
 * marker the user sees instead of a bulky tool result.
 *
 * `subject` renders as a second inline-code span before the dash — `run_command`
 * is the only caller that needs it (`⚙ \`run_command\` \`git status\` — exit 0`).
 *
 * 🔴 These lines are DISPLAY ONLY and must never be replayed to the model as
 * history: a model shown its own `⚙` lines starts imitating them instead of
 * calling tools (the confabulation bug — see AGENTS.md). `replayTurns` +
 * `stripToolAnnotations` are what keep them out of the next request.
 *
 * An empty-string `detail` still emits the dash, so a tool whose result summary
 * is genuinely blank looks the same as it always did; omit the argument entirely
 * to get a bare `⚙ \`tool\`` line.
 */
export function gearLine(tool: string, detail?: string, subject?: string): string {
    const subjectSpan = subject === undefined ? '' : ` \`${subject}\``;
    const detailSpan = detail === undefined ? '' : ` — ${detail}`;
    return `⚙ \`${tool}\`${subjectSpan}${detailSpan}`;
}
