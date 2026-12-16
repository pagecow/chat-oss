// The four tools the Create agent gets on top of the Code toolset:
// publish_app, publish_to_store, search_docs and preview_check.
//
// Create is not a separate engine — it is `useChat({ isCreate: true })` — so
// these live with the rest of the dispatch. What makes them a group is that all
// of them are about the .aip app under construction rather than the repo: search
// its API docs, boot it to see whether it renders, install it into the dock,
// and list it in the App Store.
//
// Their read-only postures deliberately differ, and assembleCodeTools matches:
// `search_docs` is a pure read and is offered in every mode including Plan/Ask;
// `preview_check` boots the app off-screen, so it is offered outside read-only
// only; `publish_app` (dock install) and `publish_to_store` (public listing,
// charged review) are Agent-only.
//
// Extracted from the ~1,100-line if/else in useChat.ts. The impure operations —
// the docs index, the prober, the installer, the store pipeline — are injected,
// both so the tests can drive them and because previewProbe imports CSS and
// cannot be loaded in a bare `npx tsx` process at all.

import type { ToolOutcome, TurnToolContext } from './toolContext';

/** What `publish_app` gets back from the real install pipeline. */
export interface PublishOutcome {
    /** The installed app's manifest name. */
    name: string;
    /** Its reserved app id. */
    id: string;
    /** False when an existing app of the same id was updated in place. */
    fresh: boolean;
    /** The .aip filename, when the pipeline reported one. */
    fileName?: string;
    /** The GitHub repo recorded for update tracking (the folder's git origin),
     *  when one was detected. Surfaced so the model can tell the user the app
     *  will get update checks. */
    sourceRepoUrl?: string;
}

/** What `publish_to_store` gets back from the real store pipeline. */
export interface StorePublishOutcome {
    decision: 'approved' | 'changes_needed' | 'rejected';
    /** The reviewer's one-line verdict. */
    verdict: string;
    /** What to fix before approval / why it was rejected. */
    notes: string[];
    /** Present when approved: the listing's stable id. */
    appId?: string;
    /**
     * Present when approved: whether the shared cloud catalog accepted the
     * listing. 'signed-out' = saved on this device only (no session to insert
     * with); 'failed' = the cloud was unreachable.
     */
    cloudStatus?: 'published' | 'signed-out' | 'failed';
}

/** What `preview_check` gets back from booting the app off-screen. */
export interface PreviewOutcome {
    /** The full report handed to the model. */
    report: string;
    /** The one-line summary for the `⚙` annotation. */
    summary: string;
}

export interface CreateToolContext extends TurnToolContext {
    /** Search the bundled .aip docs corpus. Pure read, no approval. */
    searchDocs(query: string, limit: number): { title: string; excerpt: string }[];
    /**
     * Boot the app off-screen and report what actually rendered — the Create
     * agent's "eyes" on the real sandboxed runtime. Never throws; a failure comes
     * back as a report.
     */
    previewCheck(folder: string): Promise<PreviewOutcome>;
    /**
     * Zip, validate and install the folder as a ChatOSS app. Throws with a
     * user-facing message when the manifest/entry/size checks fail, so the model
     * can fix the app and try again.
     */
    publishApp(folder: string): Promise<PublishOutcome>;
    /**
     * Run the full App Store submission: validate the fields, verify the GitHub
     * repo is real + public, run the AI review, and — on approval — save the
     * listing locally and push it to the shared cloud catalog. Throws with a
     * user-facing message when validation or the repo check fails.
     */
    storePublish(input: { name: string; description: string; category: string; repoUrl: string }): Promise<StorePublishOutcome>;
}

/** The capability list the docs corpus actually covers, for a miss. */
const DOC_TOPICS =
    'chatApi (chat, runTurn, listModels, effort, reasoning, think, thinkLevel, thinkLevels, thinkDefault, onToken, onThinking, onToolCall), fileAccess (files, readFile, writeFile, pickFolder, openDialog, saveDialog, onDrop, listDir, list directory, directory listing, watch, file watching, watcher), fileDrop, webSearch (web, search, fetch), webview (open, mount, embed, navigate, setBounds, goBack, goForward, reload), notifications, clipboardRead/Write, hostHttp (http, request, allowlist), globalShortcut (shortcuts, register), openExternal, background (onTask, isHeadlessRun, headless, backgroundTasks), documents (pdf, docx, xlsx, pptx, jpg, png, generate, save, base64ToBytes, blocks, runs), boards (kanban, board, cards, columns, list, get, moveCard, updateCard, createCard, createColumn, done, complete, title, description), terminal (exec, spawn, pty, mount, onData, onExit, write, resize, kill, interactive, cli session, codex, claude, dev server, xterm), scopedData (set, get, delete, list, keys, private storage), data (shared, get, set, onChanged), tools (register, list), scopedTools, manifest, permissions';

/**
 * `publish_app` — PAUSES for a Publish / Cancel card, then runs the real install.
 */
export async function handlePublishApp(ctx: CreateToolContext): Promise<ToolOutcome> {
    // Read-only never advertises this (Agent-only in assembleCodeTools), but
    // installing an app is a mutating OS action, so defend anyway.
    if (ctx.readOnly) {
        ctx.blockReadOnly('publish the app');
        ctx.toolResult('Read-only mode (Plan/Ask): apps cannot be published here. (publish_app was not run.)');
        return 'endTurn';
    }
    const folder = String(ctx.args.folder ?? '').trim() || '.';
    if (!ctx.projectRoot) {
        ctx.toolResult('Error: no project folder is open, so I cannot read the app folder to publish it.');
        return 'next';
    }
    // 🎼 A sub-agent has no user to confirm the install. Auto-cancel rather than
    // pause, which would strand it at 'awaiting' forever.
    if (ctx.isSubagent()) {
        ctx.toolResult(
            'Publish cancelled: you are running as an autonomous sub-agent and there is no user to confirm the install. Finish writing the app files and let the orchestrator publish.',
        );
        return 'next';
    }
    // The card reads `message.pendingPublish`, so it renders as its own block
    // rather than the amber ask_question card. NB: askUser also sets
    // pendingQuestion/questionOptions to drive the awaiting state, so both must be
    // cleared afterwards — clearing only pendingPublish let the render fall
    // through to pendingQuestion and left the amber card stuck open.
    ctx.patch({ pendingPublish: { folder } });
    const answer = await ctx.askUser(
        `Publish "${folder}" as a ChatOSS app? This zips the folder and installs it into your dock.`,
        ['Publish', 'Cancel'],
    );
    ctx.patch({ pendingQuestion: undefined, questionOptions: undefined, pendingPublish: undefined });
    ctx.setRunning();
    if (answer === null) {
        ctx.toolResult('(Cancelled — the user stopped.)');
        return 'endTurn';
    }
    // Anything other than an explicit Publish is a cancel — including free text
    // typed instead of pressing a button, which is a redirect and must reach the
    // model verbatim (the same treatment a declined command gets).
    const isPublish =
        answer.trim().toLowerCase() === 'publish' || /^(publish|yes|install|allow|ok|go)/i.test(answer.trim());
    if (!isPublish) {
        const instruction =
            answer.trim() && answer.trim().toLowerCase() !== 'cancel' ? answer.trim() : undefined;
        ctx.gear('publish_app', 'cancelled by user');
        ctx.toolResult(
            instruction
                ? `The user cancelled publishing and gave this instruction instead — treat it as their next instruction and follow it now, taking priority over publishing:\n"""\n${instruction}\n"""`
                : 'The user cancelled publishing the app. Do not publish it unless they ask again.',
        );
        return 'next';
    }
    // The real pipeline: read the folder binary-safe, zip it, validate via
    // parseAipBytes (manifest, reserved id, icon, 20 MB cap, …) and install it, so
    // the dock pill appears or updates in place. A failure is surfaced as a tool
    // result rather than thrown, so the model can fix the app and retry.
    try {
        const install = await ctx.withRunningTool('publish_app', `installing ${folder}`, () =>
            ctx.publishApp(folder),
        );
        ctx.gear(
            'publish_app',
            `${install.fresh ? 'installed' : 'updated'} "${install.name}"${
                install.fileName ? ` (as ${install.fileName})` : ''
            }`,
        );
        ctx.toolResult(
            `${
                install.fresh
                    ? `Installed "${install.name}" (${install.id}) — it's now in your dock.`
                    : `Updated "${install.name}" (${install.id}) in place — it's already in your dock.`
            } The app files are ${folder} (relative to the project root).${
                install.sourceRepoUrl
                    ? ` Its GitHub repo (${install.sourceRepoUrl}) is recorded for update checks — when the repo publishes a newer version, ChatOSS will offer the update.`
                    : ''
            }`,
        );
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.gear('publish_app', `failed: ${msg}`);
        ctx.toolResult(
            `Error publishing the app: ${msg}\nFix the app (the manifest, files, or folder) and call publish_app again if the user still wants it published.`,
        );
    }
    return 'next';
}

/**
 * `publish_to_store` — PAUSES for a Publish to Store / Cancel card, then runs
 * the real submission: validate → live GitHub check → AI review → (on approval)
 * save locally + push to the shared cloud catalog. The card exists because the
 * review charges the user's account and an approval makes the listing public.
 */
export async function handlePublishToStore(ctx: CreateToolContext): Promise<ToolOutcome> {
    // Read-only never advertises this (Agent-only in assembleCodeTools), but
    // submitting a public listing is a mutating action, so defend anyway.
    if (ctx.readOnly) {
        ctx.blockReadOnly('publish the app to the Store');
        ctx.toolResult('Read-only mode (Plan/Ask): apps cannot be published to the Store here. (publish_to_store was not run.)');
        return 'endTurn';
    }
    const name = String(ctx.args.name ?? '').trim();
    const description = String(ctx.args.description ?? '').trim();
    const category = String(ctx.args.category ?? '').trim();
    const repoUrl = String(ctx.args.repoUrl ?? '').trim();
    // The form fields the store REQUIRES. Everything else (link shape, category
    // membership, length caps) is validated by the real pipeline, whose
    // user-facing message comes back through the catch below.
    const missing = [
        !name ? 'name' : '',
        !description ? 'description' : '',
        !category ? 'category' : '',
        !repoUrl ? 'repoUrl (the app\'s public GitHub link)' : '',
    ].filter(Boolean);
    if (missing.length > 0) {
        ctx.toolResult(
            `Error: publish_to_store needs ${missing.join(', ')}. Ask the user for the missing details — never guess a repo URL.`,
        );
        return 'next';
    }
    // 🎼 A sub-agent has no user to confirm the card — and even if it did, the
    // review charges the user's account. Auto-cancel rather than pause.
    if (ctx.isSubagent()) {
        ctx.toolResult(
            'Store publish cancelled: you are running as an autonomous sub-agent, there is no user to confirm the submission, and the review is charged to their ChatOSS account. Finish the app and let the orchestrator publish it.',
        );
        return 'next';
    }
    // The card reads `message.pendingStorePublish`, so it renders as its own
    // block rather than the amber ask_question card. NB: askUser also sets
    // pendingQuestion/questionOptions to drive the awaiting state, so both must
    // be cleared afterwards — clearing only pendingStorePublish would let the
    // render fall through to pendingQuestion and leave the amber card stuck open
    // (the exact bug publish_app hit).
    ctx.patch({ pendingStorePublish: { name, category, repoUrl } });
    const answer = await ctx.askUser(
        `Submit "${name}" (${category}) to the ChatOSS App Store? The AI review runs first and its usage is charged to your ChatOSS account.`,
        ['Publish to Store', 'Cancel'],
    );
    ctx.patch({ pendingQuestion: undefined, questionOptions: undefined, pendingStorePublish: undefined });
    ctx.setRunning();
    if (answer === null) {
        ctx.toolResult('(Cancelled — the user stopped.)');
        return 'endTurn';
    }
    // Anything other than an explicit confirmation is a cancel — including free
    // text typed instead of pressing a button, which is a redirect and must
    // reach the model verbatim (same treatment as publish_app / commands).
    const isPublish =
        answer.trim().toLowerCase() === 'publish' || /^(publish|yes|submit|list|allow|ok|go)/i.test(answer.trim());
    if (!isPublish) {
        const instruction =
            answer.trim() && answer.trim().toLowerCase() !== 'cancel' ? answer.trim() : undefined;
        ctx.gear('publish_to_store', 'cancelled by user');
        ctx.toolResult(
            instruction
                ? `The user cancelled the Store publish and gave this instruction instead — treat it as their next instruction and follow it now, taking priority over publishing:\n"""\n${instruction}\n"""`
                : 'The user cancelled publishing the app to the Store. Do not submit it unless they ask again.',
        );
        return 'next';
    }
    // The real pipeline. A validation / repo / review failure is surfaced as a
    // tool result rather than thrown, so the model can fix things and retry.
    try {
        const outcome = await ctx.withRunningTool('publish_to_store', `submitting "${name}" to the store`, () =>
            ctx.storePublish({ name, description, category, repoUrl }),
        );
        const noteList =
            outcome.notes.length > 0 ? `\nNotes:\n${outcome.notes.map((note) => `- ${note}`).join('\n')}` : '';
        if (outcome.decision === 'approved') {
            if (outcome.cloudStatus === 'published') {
                ctx.gear('publish_to_store', `approved — live in the Store`);
                ctx.toolResult(
                    `The store review APPROVED "${name}" — the listing is now LIVE in the shared ChatOSS App Store for every user${
                        outcome.appId ? ` (listing id: ${outcome.appId})` : ''
                    }. The Store hosts no files; users download the .aip from ${repoUrl}.`,
                );
            } else if (outcome.cloudStatus === 'signed-out') {
                ctx.gear('publish_to_store', 'approved — saved locally (signed out)');
                ctx.toolResult(
                    `The store review APPROVED "${name}" and it was saved on this device, but the user is signed out of ChatOSS, so other users cannot see it yet. Tell the user to sign in and publish it again to share it in the Store.`,
                );
            } else {
                ctx.gear('publish_to_store', 'approved — saved locally (Store unreachable)');
                ctx.toolResult(
                    `The store review APPROVED "${name}" and it was saved on this device, but the shared Store was unreachable right now. Tell the user it will appear for other users once they reconnect and publish it again.`,
                );
            }
        } else if (outcome.decision === 'changes_needed') {
            ctx.gear('publish_to_store', 'changes needed before approval');
            ctx.toolResult(
                `The store review asked for CHANGES before approving "${name}": ${outcome.verdict}${noteList}\nAddress each note (edit the app files), then call publish_to_store again if the user still wants it listed.`,
            );
        } else {
            ctx.gear('publish_to_store', 'rejected by the store review');
            ctx.toolResult(
                `The store review REJECTED "${name}": ${outcome.verdict}${noteList}\nTell the user why it was rejected. Do not resubmit unless the user asks — and only after the rejection reason is actually fixed.`,
            );
        }
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.gear('publish_to_store', `failed: ${msg}`);
        ctx.toolResult(
            `Error publishing to the Store: ${msg}\nFix the submission (the name, description, category, or the app's public GitHub link) and call publish_to_store again if the user still wants it published.`,
        );
    }
    return 'next';
}

/**
 * `search_docs` — look up the exact API signature / content shape / capability
 * detail in the local .aip docs corpus. A pure read, so no approval and available
 * in every Create mode including Plan/Ask.
 */
export async function handleSearchDocs(ctx: CreateToolContext): Promise<ToolOutcome> {
    const query = String(ctx.args.query ?? '').trim();
    if (!query) {
        ctx.toolResult('Error: provide a search query.');
        return 'next';
    }
    const results = await ctx.withRunningTool('search_docs', query, async () => ctx.searchDocs(query, 3));
    ctx.gear('search_docs', `searched docs: \`${query}\``);
    ctx.toolResult(
        results.length === 0
            ? `No documentation found for "${query}". Try a different term — the docs cover: ${DOC_TOPICS}.`
            : results.map((r) => `## ${r.title}\n\n${r.excerpt}`).join('\n\n---\n\n'),
    );
    return 'next';
}

/**
 * `preview_check` — boot the app off-screen and report what actually renders.
 *
 * No approval: it's a read-only probe, and it is the only way the Create agent
 * finds out that its app throws on load or paints a blank frame.
 */
export async function handlePreviewCheck(ctx: CreateToolContext): Promise<ToolOutcome> {
    if (!ctx.projectRoot) {
        ctx.toolResult('Error: no project folder is open, so there is no app to preview-check.');
        return 'next';
    }
    const folder = String(ctx.args.folder ?? '.').trim() || '.';
    const outcome = await ctx.withRunningTool('preview_check', folder, () => ctx.previewCheck(folder));
    ctx.gear('preview_check', outcome.summary);
    ctx.toolResult(outcome.report);
    return 'next';
}
