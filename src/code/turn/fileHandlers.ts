// The Code file tools — read_file, file_info, list_dir, search, write_file,
// edit_file — and the three pieces of within-turn machinery wrapped around them.
//
// This is the fallthrough branch of the dispatch chain: anything not claimed by an
// earlier group is handed to the code tool executor. It is also the branch with the
// most invisible state, and all three pieces of it are load-bearing in ways that
// are not obvious from the code:
//
//   • **FileReadCache** suppresses a duplicate read WITHIN ONE assistant tool-call
//     batch, and only there. A later round asking again is a fresh request and must
//     return real content — the model is stateless per request, so a cache that
//     answered "you already read this" across rounds made `read_file` useless.
//   • **toolFold** keeps a bulky read in context for the REST OF THE TURN and folds
//     it only when a NEWER read of the same file fully covers it, or at end of turn.
//     Folding merely because the model "saw it once" erased its working set and
//     caused an endless re-read ping-pong (read half A → B's content folds → re-read
//     B → A folds → …). That fold must also invalidate the cache, or the two form a
//     dead end where both only tell the model that a hash exists.
//   • **EditRetryTracker** injects a stop-guessing directive after 3 `edit_file`
//     failures on one path, and hard-stops the batch on a fourth attempt without the
//     requested recovery read. Every failed call used to count as activity, so
//     malformed edits repeated forever.
//
// Extracted from the ~1,100-line if/else in useChat.ts. The three collaborators
// are injected as narrow interfaces so a test can drive them with plain objects.

import { capToolResult } from '../../lib/context';
import { optInt } from '../codeTurnHelpers';
import { lineFromEditError } from '../../lib/editRetryTracker';
import { supersedesRead, type FoldableRead } from '../../lib/toolFold';
import type { CodeAutonomy } from '../codeEngineTypes';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** Reads bulkier than this are worth tracking for later folding. */
const FOLD_THRESHOLD_CHARS = 2000;

/** Duplicate suppression inside ONE assistant tool-call batch. */
export interface ReadCache {
    /** The previous identical read's placeholder, or null if this one is fresh. */
    checkDuplicate(path: string, result: string): string | null;
    record(path: string, result: string, startLine?: number, endLine?: number): void;
    invalidate(path: string): void;
    get(path: string): { hash: string } | undefined;
}

/** The 3-strikes guard on repeated invalid `edit_file` calls against one path. */
export interface EditRetries {
    /** True when this failure crosses the threshold and needs a system directive. */
    recordFailure(path: string, failLine: number | null): boolean;
    recordSuccess(path: string): void;
    breakMessage(path: string): string;
}

export interface FileToolContext extends TurnToolContext {
    /** Tool names a read-only turn must refuse (write_file, edit_file, …). */
    isMutatingFileTool(toolName: string): boolean;
    /** The engine's autonomy default, read live. */
    autonomy(): CodeAutonomy;
    /** Run the call against the project's file executor. */
    executeFileTool(): Promise<string>;
    /** Files this turn's executor has actually recorded changing — ground truth. */
    recordedChanges(): readonly { path: string }[];
    readCache: ReadCache;
    editRetries: EditRetries;
    /** Reads still held in full in the request, newest last. */
    unfoldedReads: FoldableRead[];
    /** Replace the listed reads with hash markers and invalidate their cache entries. */
    foldReads(folds: FoldableRead[]): void;
    /** Where the next tool result will land in the request — the fold anchor. */
    nextToolMessageIndex(): number;
    /** Queue a system directive to be appended AFTER every result in this batch. */
    queueSystemNotice(notice: string): void;
    /** Reload the open editor buffer if the agent just changed that file. */
    reflectEdits(): void;
    /** Tell the workspace file tree which paths changed, so it re-lists them. */
    notifyFilesChanged(paths: string[]): void;
}

/**
 * The one-line `⚙` annotation for a file tool.
 *
 * Read tools return bulky content the model needs but the narrow transcript must
 * not dump, so they get a short label instead. Errors surface VERBATIM (first line
 * only): annotating an empty-query failure as "searched ``" hid what had actually
 * gone wrong from the user, which is exactly when they need to see it.
 */
export function fileToolNote(toolName: string, args: Record<string, unknown>, result: string): string {
    if (result.startsWith('Error')) return result.split('\n')[0] ?? result;
    if (toolName === 'read_file') return `read \`${String(args.path ?? '')}\``;
    if (toolName === 'file_info') return `info \`${String(args.path ?? '')}\``;
    if (toolName === 'list_dir') return `listed \`${String(args.path ?? '.')}\``;
    if (toolName === 'search') return `searched \`${String(args.query ?? '')}\``;
    // write_file / edit_file report their own outcome in a single line already.
    return result;
}

/** Ask before applying a write, in the 'ask-everything' autonomy. */
async function approveWrite(ctx: FileToolContext, path: string): Promise<boolean> {
    const answer = await ctx.askUser(`Apply changes to ${path}?`, ['Approve', 'Deny']);
    ctx.patch({ pendingQuestion: undefined, questionOptions: undefined });
    ctx.setRunning();
    return answer !== null && /^(approve|yes|allow|ok)/i.test(answer.trim());
}

/** The fallthrough branch: every code file tool. */
export async function handleFileTool(ctx: FileToolContext): Promise<ToolOutcome> {
    const toolName = ctx.toolName;
    // Backstop for the filtered tool list: a read-only turn must not write, and a
    // real attempt to change the project is what earns the switch-to-Agent banner.
    if (ctx.readOnly && ctx.isMutatingFileTool(toolName)) {
        ctx.blockReadOnly();
        ctx.toolResult(`Read-only mode (Plan/Ask): files cannot be changed here. (${toolName} was not run.)`);
        return 'endTurn';
    }
    const isWrite = toolName === 'write_file' || toolName === 'edit_file';
    if (isWrite && ctx.autonomy() === 'ask-everything') {
        const path = String(ctx.args.path ?? '');
        if (!(await approveWrite(ctx, path))) {
            ctx.gear(toolName, 'declined by user');
            ctx.toolResult(
                `The user declined the change to ${path}. Do not retry it; continue or ask what to do instead.`,
            );
            return 'next';
        }
    }

    const detail = toolName === 'search' ? String(ctx.args.query ?? '') : String(ctx.args.path ?? '.');
    // 🔴 Behind withRunningTool so an executor that throws (a bridge error, a
    // permission failure) can't leave the spinner stuck on this message.
    let result = await ctx.withRunningTool(toolName, detail, () => ctx.executeFileTool());

    const path = String(ctx.args.path ?? '');
    let freshRead = false;
    if (toolName === 'read_file') {
        const dup = ctx.readCache.checkDuplicate(path, result);
        if (dup) {
            result = dup;
        } else {
            ctx.readCache.record(path, result, optInt(ctx.args, 'start_line'), optInt(ctx.args, 'end_line'));
            freshRead = true;
        }
    }
    if (toolName === 'edit_file') {
        if (result.startsWith('Error:')) {
            // The directive is QUEUED, not pushed: a system turn between tool
            // results breaks OpenRouter's tool-call pairing, so it has to land after
            // every call in this batch has been answered.
            if (ctx.editRetries.recordFailure(path, lineFromEditError(result))) {
                ctx.queueSystemNotice(ctx.editRetries.breakMessage(path));
            }
        } else {
            ctx.editRetries.recordSuccess(path);
            // The file changed underneath the cached read, so a later read of it
            // must return the new content rather than "you already read this".
            ctx.readCache.invalidate(path);
        }
    }

    // 🔴 Cap every individual result before it enters history. read_file / search /
    // list_dir can each return tens of thousands of chars, and dozens of them in one
    // turn blew the context limit (the 2.6M-token bug). Aging bounds the TOTAL; this
    // bounds each one so no single dump can dominate.
    const toolMessageIndex = ctx.nextToolMessageIndex();
    ctx.toolResult(capToolResult(result, toolName));

    if (toolName === 'read_file' && freshRead) {
        const startLine = optInt(ctx.args, 'start_line');
        const endLine = optInt(ctx.args, 'end_line');
        // Fresh content arrived: fold the older copies of this file that the new
        // read fully covers, so context holds exactly one live copy per file/range.
        ctx.foldReads(
            ctx.unfoldedReads.filter((r) => r.path === path && supersedesRead(r, startLine, endLine)),
        );
        if (result.length > FOLD_THRESHOLD_CHARS) {
            ctx.unfoldedReads.push({
                toolMessageIndex,
                path,
                startLine,
                endLine,
                hash: ctx.readCache.get(path)?.hash ?? 'unknown',
            });
        }
    }

    ctx.gear(toolName, fileToolNote(toolName, ctx.args, result));
    ctx.reflectEdits();
    // The agent may have added or edited files in this batch — nudge the workspace
    // file tree to re-list the affected (expanded) directories so new and deleted
    // files appear live, with no manual reopen.
    const changed = ctx.recordedChanges();
    if (changed.length > 0) ctx.notifyFilesChanged(changed.map((change) => change.path));
    return 'next';
}
