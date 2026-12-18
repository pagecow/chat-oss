// Run: npx tsx src/code/prReviewMode.test.ts
//
// PR Review mode's WIRING — the facts tsc cannot see, each of which fails SILENTLY
// when it breaks:
//
//   1. the mode predicates: PR Review is review-only, NOT read-only (Plan/Ask lose
//      the shell; a review needs git/gh and a targeted test run), and
//      `blocksProjectWrites` covers all three — a gate on the wrong predicate either
//      hands a review a `write_file` or strips it of the shell it needs;
//   2. MODE_OPTIONS: the order the user asked for (Ask, PR Review, Orchestrate), every
//      mode exactly once, one-line descriptions that fit the popover;
//   3. Remix coerces it away (a remix chat edits one app workspace);
//   4. the banner says what is true in this mode, not "Ask mode is read-only";
//   5. a stale approval card never survives an app restart (stripRunState);
//   6. THE CARD IS THE GATE: what it shows is exactly what gets posted, its chips are
//      the engine's own answers, and it renders as a real component;
//   7. the places a hand-written list or a render chain would drift: Settings, the
//      pane's render order, every assembleCodeTools call site, the CSS.
//
// Loading: the same asset-stub loader + fake desktop bridge the sibling tests use.

import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$|\\.(?:png|svg|jpe?g|gif)$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

const fakeInvoke = async (cmd: string): Promise<unknown> => (cmd === 'plugin:app|version' ? '0.0.0-test' : []);
(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string): string => readFileSync(join(here, '..', rel), 'utf8').replace(/\r\n/g, '\n');

/** Minimal React element walk — enough to find and click the card's buttons without a DOM. */
type El = { type: unknown; props: { children?: unknown; onClick?: () => void; className?: string } };
const walk = (node: unknown, visit: (el: El) => void): void => {
    if (Array.isArray(node)) {
        node.forEach((child) => walk(child, visit));
        return;
    }
    if (node && typeof node === 'object' && 'props' in node) {
        const el = node as El;
        visit(el);
        walk(el.props.children, visit);
    }
};

const main = async (): Promise<void> => {
    const types = await import('./codeEngineTypes');
    const { isPrReviewMode, isReadOnlyMode, blocksProjectWrites, isOrchestrateMode, isLaunchMode, REMIX_MODES, coerceRemixMode } = types;
    type CodeMode = import('./codeEngineTypes').CodeMode;

    console.log('prReviewMode — the mode predicates (a Record, so a new mode cannot be left out of the table)');
    {
        const TABLE: Record<CodeMode, { readOnly: boolean; review: boolean; blocksWrites: boolean }> = {
            agent: { readOnly: false, review: false, blocksWrites: false },
            auto: { readOnly: false, review: false, blocksWrites: false },
            plan: { readOnly: true, review: false, blocksWrites: true },
            ask: { readOnly: true, review: false, blocksWrites: true },
            'pr-review': { readOnly: false, review: true, blocksWrites: true },
            orchestrate: { readOnly: false, review: false, blocksWrites: false },
            launch: { readOnly: false, review: false, blocksWrites: false },
        };
        for (const [mode, want] of Object.entries(TABLE) as Array<[CodeMode, (typeof TABLE)[CodeMode]]>) {
            eq(isReadOnlyMode(mode), want.readOnly, `isReadOnlyMode(${mode})`);
            eq(isPrReviewMode(mode), want.review, `isPrReviewMode(${mode})`);
            eq(blocksProjectWrites(mode), want.blocksWrites, `blocksProjectWrites(${mode})`);
        }
        ok(!isOrchestrateMode('pr-review') && !isLaunchMode('pr-review'), 'PR Review is neither delegating mode');
    }

    console.log('prReviewMode — MODE_OPTIONS: the order the user asked for, each mode once, one-line subs');
    {
        const { MODE_OPTIONS } = await import('./pane/ModeSelector');
        eq(
            MODE_OPTIONS.map((option) => option.value),
            ['agent', 'auto', 'plan', 'ask', 'pr-review', 'orchestrate', 'launch'],
            'PR Review sits under Ask and above Orchestrate',
        );
        const entry = MODE_OPTIONS.find((option) => option.value === 'pr-review');
        eq(entry?.name, 'PR Review', 'it is named PR Review');
        ok(new Set(MODE_OPTIONS.map((option) => option.value)).size === MODE_OPTIONS.length, 'every mode appears exactly once');
        ok(new Set(MODE_OPTIONS.map((option) => option.name)).size === MODE_OPTIONS.length, 'every label is distinct');
        for (const option of MODE_OPTIONS) {
            ok(option.sub.length > 0 && option.sub.length <= 62 && !option.sub.includes('\n'), `${option.name}'s description is one line that fits the popover (${option.sub.length} chars)`);
        }
        // The slash palette filters this list by prefix, so /pr-review (and /pr) find it.
        ok(MODE_OPTIONS.some((option) => option.value.startsWith('pr')), 'the slash palette can find it by prefix');
    }

    console.log('prReviewMode — Remix never offers it');
    eq(coerceRemixMode('pr-review'), 'agent', 'a stored pr-review mode runs as Agent in Remix');
    ok(!REMIX_MODES.includes('pr-review'), 'REMIX_MODES excludes it (the composer hides it)');

    console.log('prReviewMode — the banner is true in this mode');
    {
        const { readOnlyBanner, readOnlyBlockedMode } = await import('./turn/toolContext');
        eq(readOnlyBlockedMode('pr-review'), 'pr-review', 'the blocked mode is pr-review');
        eq(readOnlyBlockedMode('plan'), 'plan', 'plan is unchanged');
        eq(readOnlyBlockedMode('ask'), 'ask', 'ask is unchanged');
        const banner = readOnlyBanner('pr-review', 'edit the file');
        ok(/PR Review mode never changes your project/.test(banner), 'it says PR Review never changes the project');
        ok(!/read-only/i.test(banner) && !/Ask mode/.test(banner), 'and does not claim to be Ask / read-only (it has a shell)');
        ok(/Switch to Agent mode and I’ll edit the file/.test(banner), 'and offers the switch with the request');
        ok(/Plan mode is read-only/.test(readOnlyBanner('plan')) && /Ask mode is read-only/.test(readOnlyBanner('ask')), 'Plan/Ask wording is untouched');
    }

    console.log('prReviewMode — a stale approval card never survives a restart');
    {
        const { stripRunState } = await import('./storage');
        const card = { prLabel: 'o/r#1', title: 't', author: 'a', headSha: 'a'.repeat(40), verdict: 'COMMENT', body: '', comments: [], warnings: [], alreadyPosted: 0, options: ['Post review', 'Cancel'] };
        const stale = { id: 'm1', role: 'assistant', content: 'x', timestamp: 1, pendingPrReview: card, pendingQuestion: 'Post this review?', questionOptions: ['Post review', 'Cancel'] };
        const clean = { id: 'm2', role: 'assistant', content: 'y', timestamp: 2 };
        const out = stripRunState([stale, clean] as never) as unknown as Array<Record<string, unknown>>;
        ok(out[0].pendingPrReview === undefined && out[0].pendingQuestion === undefined, 'the card and its question are stripped on load');
        ok(out[0].content === 'x' && out[1] === (clean as unknown), 'content and unaffected messages are kept as-is');
        const untouched = [clean] as never;
        ok(stripRunState(untouched) === untouched, 'an array with nothing to strip is returned unchanged (no churn)');
        // 🔴 A follow-up box is NOT run state: it blocks no turn, and the user may press its
        // Start tomorrow. Stripping it on load would make the box vanish on relaunch.
        const offer = { url: 'https://github.com/o/r/pull/1', label: 'o/r#1', reviewers: [{ model: 'm', thinkLevel: 'high' }], createdAt: 3 };
        const boxed = [{ id: 'm3', role: 'assistant', content: 'Here is a box.', timestamp: 3, prReviewOffer: offer }] as never;
        ok(stripRunState(boxed) === boxed, 'a follow-up review box survives a relaunch (stripRunState keeps it)');
        const unified = [{
            id: 'm4',
            role: 'assistant',
            content: 'Unified findings',
            timestamp: 4,
            prReviewSynthesisRound: 100,
            prReviewFindings: { roundStartedAt: 100, headSha: 'a'.repeat(40), createdAt: 4, findings: [] },
        }] as never;
        ok(stripRunState(unified) === unified, 'the unified marker and canonical findings survive a relaunch');
    }

    console.log('prReviewMode — the approval card: what the user reads is what gets posted');
    {
        const { PrReviewApproval } = await import('./pane/MessageApprovals');
        const { approvalOptions, toCardComments, toPayloadComments } = await import('../lib/prReviewData');
        const HEAD = 'dac6638e993d895df9a3985496d5255ca043100d';
        const staged = [
            { id: 'c1', path: 'src/users/service.ts', line: 42, side: 'RIGHT', severity: 'blocking', text: '  `findUser` returns `null` for a soft-deleted row, so `<b>user.id</b>` throws.\nGuard it before the lookup.\n', quote: 'findUser', anchorText: 'const user = await findUser(id);', anchorKind: 'added', warnings: [] },
            { id: 'c2', path: 'src/users/routes.ts', line: 12, startLine: 10, side: 'RIGHT', severity: 'low', text: 'Is the 404 intended here?', quote: 'return', anchorText: 'return res.status(404).end();', anchorKind: 'context', warnings: ['This comment is on an unchanged line.'] },
            { id: 'c3', path: 'src/users/old.ts', line: 7, side: 'LEFT', severity: 'medium', text: 'This check is dropped — is it covered elsewhere?', quote: 'assert', anchorText: 'assert(user.active);', anchorKind: 'deleted', warnings: [] },
        ] as never;
        const { options } = approvalOptions('APPROVE');
        const card = {
            prLabel: 'acme/users#85',
            title: 'Add the users endpoint',
            author: 'alice',
            headSha: HEAD,
            verdict: 'APPROVE' as const,
            body: '',
            comments: toCardComments(staged),
            warnings: ['The review body mentions another PR.'],
            alreadyPosted: 1,
            options,
        };
        const html = renderToStaticMarkup(createElement(PrReviewApproval, { card }));

        ok(html.includes('Post review') && html.includes('acme/users#85'), 'it names the action and the PR');
        ok(html.includes('code-prreview-verdict approve') && html.includes('>Approve<'), 'the proposed verdict is shown, styled as an approval');
        ok(html.includes('dac6638') && !html.includes(HEAD), 'the head is shown as a short sha (the full one is only in the payload)');
        ok(html.includes('None — the verdict and the inline comments are the review.'), 'an empty body is shown as an empty body, not hidden');
        ok(html.includes('3 inline comments'), 'the comment count is shown');
        ok(html.includes('src/users/service.ts:42') && html.includes('src/users/routes.ts:10–12') && html.includes('src/users/old.ts:7'), 'each comment shows path:line (and the start of a range)');
        ok(html.includes('(deleted line)'), 'a comment on a deleted line says so');
        ok(html.includes('unchanged line'), 'a comment on an unchanged line says so');
        ok(html.includes('const user = await findUser(id);'), 'the line each comment sits on is shown so the user can verify the anchor');
        ok(html.includes('Non-blocking · Low') && html.includes('>Blocking<'), 'the severity of each is shown');
        ok(html.includes('This comment is on an unchanged line.') && html.includes('The review body mentions another PR.'), 'comment and card warnings are shown');
        ok(/already posted 1 review/.test(html), 'a second review from the same chat is called out');
        ok(html.includes('Nothing is sent until you click.'), 'the card says nothing is sent until the click');

        // Exactness: the card renders the same trimmed text the POST carries.
        const payload = toPayloadComments(staged);
        const firstText = payload[0].body;
        ok(firstText === firstText.trim() && /^(?:🛑|⬆️|❓) - `findUser`/u.test(firstText), 'the payload text is trimmed, behind the marker of what it is (v1.36.0)');
        ok(html.includes(firstText.split(' - ')[0]), 'and the card shows that marker — what the user approves is what is posted');
        ok(html.includes('findUser') && html.includes('Guard it before the lookup.'), "the card shows the comment's text");
        ok(!html.includes('<b>user.id</b>') && html.includes('&lt;b&gt;user.id&lt;/b&gt;'), 'text is shown as text — markup in a comment cannot become card markup');
        for (const comment of payload) {
            ok(card.comments.some((shown) => shown.posted === comment.body), `the card carries the exact text that is posted for ${comment.path}:${comment.line}`);
        }

        // The chips are the engine's own answers, in order, with the cancel last.
        const clicks: string[] = [];
        const tree = (PrReviewApproval as unknown as (props: unknown) => unknown)({ card, onAnswer: (label: string) => clicks.push(label) });
        const buttons: El[] = [];
        walk(tree, (el) => el.type === 'button' && buttons.push(el));
        eq(buttons.map((button) => button.props.children), options, 'one button per engine option, in the engine\'s order');
        ok(buttons[0].props.className?.includes('run') === true, 'the first (the proposed verdict) is the primary button');
        ok(buttons[buttons.length - 1].props.className?.includes('decline') === true, 'the last is the cancel');
        buttons.forEach((button) => button.props.onClick?.());
        eq(clicks, options, 'each button answers with its own label (the engine maps the label to the verdict)');

        // A card with a body, no options, and nothing else still has a way out.
        const bare = renderToStaticMarkup(
            createElement(PrReviewApproval, { card: { ...card, verdict: 'COMMENT', body: '  Rollout order matters: ship the migration first.  ', comments: [], warnings: [], alreadyPosted: 0, options: [] } }),
        );
        ok(bare.includes('Rollout order matters: ship the migration first.') && !bare.includes('None — the verdict'), 'a body is shown when there is one');
        ok(bare.includes('No inline comments'), 'and "no inline comments" says so');
        ok(bare.includes('>Cancel<'), 'a card with no options still offers Cancel');
        ok(!bare.includes('already posted'), 'no repeat-post warning on the first review');
    }

    console.log('prReviewMode — two reviewer conversations render side by side');
    {
        const { PrReviewWorkspace } = await import('./pane/PrReviewWorkspace');
        const batch = {
            url: 'https://github.com/o/r/pull/1',
            label: 'o/r#1',
            startedAt: 1,
            agents: [
                { conversationId: 'lane-a', model: 'model-a' },
                { conversationId: 'lane-b', model: 'model-b' },
            ],
        };
        const conversation = (id: string, model: string, content: string) => ({
            id,
            title: id,
            projectRoot: null,
            mode: 'pr-review' as const,
            prReviewParentId: 'parent',
            model,
            messages: [{ id: `${id}-reply`, role: 'assistant' as const, content, model, timestamp: 1 }],
            createdAt: 1,
            updatedAt: 1,
        });
        const engine = {
            conversations: [
                conversation('lane-a', 'model-a', 'First lane finding.'),
                conversation('lane-b', 'model-b', 'Second lane finding.'),
            ],
            runStatusById: { 'lane-a': 'running' as const },
            backgroundWorkingByConversation: {},
        } as unknown as import('./codeEngineTypes').CodeChatEngine;
        const html = renderToStaticMarkup(createElement(PrReviewWorkspace, { parentId: 'parent', batch, engine, chat: {} as never, onPreview: () => undefined }));
        eq((html.match(/code-prreview-agent is-/g) ?? []).length, 2, 'two real reviewer columns render');
        ok(html.includes('First lane finding.') && html.includes('Second lane finding.'), 'each column shows its own findings');
        ok(html.includes('Reviewing') && html.includes('Finished'), 'running and settled states are both visible');

        // 🔴 v1.34.1: a lane whose conversation was deleted said "Starting this reviewer…" forever.
        const gone = renderToStaticMarkup(
            createElement(PrReviewWorkspace, {
                parentId: 'parent',
                batch: { ...batch, agents: [...batch.agents, { conversationId: 'lane-gone', model: 'model-c' }] },
                engine,
                chat: {} as never,
                onPreview: () => undefined,
            }),
        );
        ok(!gone.includes('Starting this reviewer'), 'a deleted lane never claims to be starting');
        ok(gone.includes('Missing') && gone.includes('Run again'), 'a deleted lane says Missing and offers Run again');

        const cutOff = {
            ...conversation('lane-b', 'model-b', 'Half a finding'),
            messages: [
                { id: 'lane-b-reply', role: 'assistant' as const, content: 'Half a finding', model: 'model-b', timestamp: 1, turnLive: { start: 1, tools: 2, tokens: 10 } },
            ],
        };
        const stoppedLane = conversation('lane-a', 'model-a', 'Partial review\n\n_Stopped._');
        const settledEngine = {
            conversations: [stoppedLane, cutOff],
            runStatusById: {},
            backgroundWorkingByConversation: {},
        } as unknown as import('./codeEngineTypes').CodeChatEngine;
        const settled = renderToStaticMarkup(createElement(PrReviewWorkspace, { parentId: 'parent', batch, engine: settledEngine, chat: {} as never, onPreview: () => undefined }));
        ok(settled.includes('Stopped') && settled.includes('Interrupted'), 'a stopped lane and a cut-off lane are named as such, not "Finished"');
        eq((settled.match(/>Continue</g) ?? []).length, 2, 'both offer Continue (their transcripts are kept)');
        ok(settled.includes('0 of 2 finished'), 'neither counts as finished in the header');

        const heldEngine = {
            conversations: [conversation('lane-a', 'model-a', 'Report written; tests still running.'), conversation('lane-b', 'model-b', 'Done.')],
            runStatusById: { 'lane-a': 'running' as const },
            backgroundWorkingByConversation: { 'lane-a': true },
        } as unknown as import('./codeEngineTypes').CodeChatEngine;
        const held = renderToStaticMarkup(createElement(PrReviewWorkspace, { parentId: 'parent', batch, engine: heldEngine, chat: {} as never, onPreview: () => undefined }));
        ok(held.includes('Waiting on background work'), 'a lane held only by its background command says so instead of "Reviewing"');
    }

    console.log('prReviewMode — the places a hand-written list or a render order would drift');
    {
        const settings = src('components/SettingsModal.tsx');
        ok(/CODE_MODE_OPTIONS[^=]*=\s*MODE_OPTIONS\.map\(/.test(settings), 'Settings → Default mode is derived from MODE_OPTIONS');
        ok(!/\{ value: 'orchestrate', label:/.test(settings), 'and has no hand-written copy of the mode list');

        const pane = src('code/pane/PaneMessage.tsx');
        const card = pane.indexOf('<PrReviewApproval');
        const generic = pane.indexOf('<MessageQuestion');
        ok(card !== -1 && generic !== -1 && card < generic, 'the review card renders ahead of the generic question block (askUser sets both)');

        const engine = src('code/useChat.ts');
        ok(/startPrReview = useCallback/.test(engine) && /prReviewParentId: parentId/.test(engine), 'the setup starts linked PR Review children');
        ok(
            /withStartedPrReviewBatch\(conversation, startedBatch\)/.test(engine),
            'startPrReview attaches the batch through the shared parent patch (the one that leaves the input model alone)',
        );
        ok(
            !/model:\s*setup\.models\[\d\]/.test(engine),
            '🔴 starting a review never copies a reviewer model onto the parent — the input model stays the user\'s own choice (v1.36.4)',
        );
        ok(
            /const rounds = prReviewRounds\(convo\);\s*return buildPrReviewFollowUpContext\(\s*rounds\[rounds\.length - 1\],\s*conversationsRef\.current,\s*rounds\.slice\(0, -1\),/.test(engine),
            'the parent request rebuilds context from the latest child reports, of every round (the latest in full)',
        );
        ok(/ensureLoadedRef\.current\(agent\.conversationId\)/.test(engine), 'child findings are hydrated after a reload before a parent turn');
        // ── v1.36.0: follow-up rounds + per-reviewer effort ──
        ok(
            /const startPrReviewFollowUp = useCallback/.test(engine) &&
                /prReviewFollowUps: \[\.\.\.\(conversation\.prReviewFollowUps \?\? \[\]\), round\]/.test(engine),
            'a follow-up box starts a round appended to the SAME parent',
        );
        ok(
            /conversationsRef\.current = conversationsRef\.current\.map\(\(conversation\) =>\s*conversation\.id === parentId \? withRound\(conversation\) : conversation,/.test(engine),
            '🔴 …and seeds the ref in the same tick (a double click must find the round)',
        );
        ok(/prReviewLaneIds\(parent\)\.some\(live\)/.test(engine) && /if \(live\(parentId\)\)/.test(engine), 'a round never starts while any lane or the parent turn is live');
        ok(
            /if \(runStatusByIdRef\.current\[parentId\] === 'awaiting'\)[\s\S]{0,160}waiting for your answer/.test(engine),
            'the engine’s refusal names an awaiting parent as waiting for the user’s answer, not for a reply to finish',
        );
        ok(
            /export const prReviewFollowUpBlocked = /.test(src('code/prReviewBatch.ts')) &&
                /const blocked = prReviewFollowUpBlocked\(parent, engine\.runStatusById\)/.test(src('code/pane/PrReviewWorkspace.tsx')),
            'the follow-up box’s blocked note is the shared ladder (synthesis state before the parent run)',
        );
        ok(
            !/live\(parent\.id\)[\s\S]{0,40}\?[\s\S]{0,40}Waiting for the reply to finish/.test(src('code/pane/PrReviewWorkspace.tsx')),
            '🔴 the box no longer checks the parent’s run status first — the final review runs ON the parent, so it said "Waiting for the reply to finish…" for the whole final review after the reply had ended',
        );
        ok(/state\.state === 'started'/.test(engine) && /state\.state === 'superseded'/.test(engine), 'a used or out-of-date box is refused by the engine, not just greyed out');
        ok(/toolName === OFFER_FOLLOW_UP_REVIEW_NAME\) \{[\s\S]{0,160}handleOfferFollowUpReview\(callContext\)/.test(engine), 'the follow-up tool has a dispatch branch');
        eq((engine.match(/prReviewParent: ownsPrReview\(/g) ?? []).length, 3, 'all three tool assemblies (request, budget check, gauge) price the same tool list');
        ok(/const reviewChildIds = new Set\(prReviewLaneIds\(conversation\)\)/.test(engine), '🔴 deleting the parent takes EVERY round’s lanes (golden rule #12)');
        ok(/instructions: prReviewLaneInstructions\(batch\.url, batch\.focus, batch\.priorFindings\)/.test(engine), '"Run again" briefs a follow-up lane with its round’s focus and canonical baseline');
        eq((engine.match(/\.\.\.\((?:reviewer|agent)\.thinkLevel \? \{ thinkLevel: (?:reviewer|agent)\.thinkLevel \} : \{\}\)/g) ?? []).length, 3, 'start, follow-up start and "Run again" all hand each lane its effort');
        ok(/prReviewRoundOf\(prReviewParent, conversationId\)/.test(engine), 'a lane\'s "siblings" are its own round');
        const chatPane = src('code/CodeChatPane.tsx');
        ok(/offerSlotMessage\(turn\)/.test(chatPane) && /<PrReviewOfferSlot/.test(chatPane), 'the pane renders a box (or its round) under the turn that offered it (its slot message)');
        ok(
            /orphanedFollowUpRounds\(activeConversation, turns\)/.test(chatPane) && /orphanedPrReviewRounds\.map\(/.test(chatPane),
            'a started round no turn shows is rendered after the last message — judged on EVERY turn by the same slot rule',
        );
        ok(/<PrReviewSetup/.test(chatPane) && /<PrReviewWorkspace/.test(chatPane), 'PR Review replaces the generic welcome with setup and live review columns');
        ok(
            /const showPrReviewSetup = engine\.mode === 'pr-review' && prReviewBatch === null/.test(chatPane) &&
                /!isEmpty && showPrReviewSetup && \([\s\S]{0,160}<PrReviewSetup/.test(chatPane),
            '🔴 switching a chat that already has messages to PR Review shows the setup container above the composer (v1.36.4: it showed nowhere)',
        );
        ok(
            /embedded/.test(chatPane) && /embedded \? 'code-prreview-setup-slot' : 'code-chat-welcome code-prreview-setup-wrap'/.test(src('code/pane/PrReviewWorkspace.tsx')),
            'the embedded setup uses its own slot class, not the full-height blank-state welcome',
        );
        ok(/Final review & follow-up/.test(chatPane) && chatPane.indexOf('<PrReviewWorkspace') < chatPane.indexOf('turnWindow.visible.map'), 'the final review and follow-up thread render below the parallel findings');
        // v1.39.2: a review started MID-conversation keeps its columns where the setup form
        // stood — below the chat that was already there — instead of jumping to the top.
        ok(
            /anchorMessageId\?: string/.test(src('code/prReviewBatch.ts')) && /anchorMessageId/.test(engine),
            'the round records the last visible chat message it was started after (anchorMessageId)',
        );
        ok(
            /!prReviewAnchorId && renderFirstPrReviewRound\(turns\.length > 0\)/.test(chatPane),
            'a fresh PR Review chat (no anchor) still puts the columns at the top',
        );
        ok(
            /turn\[turn\.length - 1\]\?\.id === prReviewAnchorId &&\s*renderFirstPrReviewRound/.test(chatPane),
            'a mid-conversation review renders its columns right after the chat it was started from',
        );
        ok(
            /breakAfterPrReviewAnchor = message\.id === prReviewAnchorId/.test(chatPane),
            'the turn breaks after the anchor so the final review message lands BELOW the columns, not above them',
        );
        ok(
            /const prReviewRoundOrphaned = Boolean\(prReviewAnchorId\) && !historyPending/.test(chatPane),
            'an anchor that is merely not loaded yet (historyPending) is never mistaken for a deleted one',
        );
        ok(
            /prReviewAnchorAfterHistory && renderFirstPrReviewRound\(true\)/.test(chatPane) && /prReviewRoundOrphaned && renderFirstPrReviewRound\(false\)/.test(chatPane),
            'the anchored round renders after collapsed history, or at the end when its anchor was edited away',
        );
        const workspace = src('code/pane/PrReviewWorkspace.tsx');
        ok(/Start PR Review/.test(workspace) && /MAX_PR_REVIEW_MODELS/.test(workspace), 'the setup exposes the Start action and shared three-model cap');
        ok(/engine\.answerConversation\(agent\.conversationId, value\)/.test(workspace), 'a reviewer approval card answers its OWN conversation, not the parent');
        ok(/engine\.stop\(agent\.conversationId\)/.test(workspace), 'each reviewer can be stopped independently');
        ok(/prReviewParentRunStatus\(conversation, engine\.runStatusById\)/.test(src('code/CodeSidebar.tsx')), 'the parent status dot mirrors its reviewers (every round\'s) without changing recency');
        ok(/prReviewParentRunStatus\(conversation, activeEngine\.runStatusById\)/.test(src('code/CodeSection.tsx')), 'and so does the IDE view\'s chat list (it showed a reviewing parent as idle)');
        ok(/prReviewParentRunStatus\(c, runStatusById\)/.test(src('code/sidebarOrder.ts')), 'and the sidebar\'s running-first order');
        // v1.37.0: one automatic, retryable merge + verification pass per NEW round.
        eq((engine.match(/synthesis: newPrReviewSynthesis\(startedAt\)/g) ?? []).length, 2, 'both initial and follow-up rounds opt into final review');
        ok(/prReviewSynthesisInstructions\(currentRound, roundNumber\)/.test(engine) && /prReviewSynthesisRound: roundStartedAt/.test(engine), 'the parent runs the final-review prompt with the exact round identity');
        ok(/hiddenUserMessage: true/.test(engine) && /completedPrReviewSynthesis\(parent\.messages/.test(engine), 'the automatic turn is quiet and settles only after the rendered structured record arrives');
        ok(/status: 'pending'[\s\S]{0,100}attempts: 0/.test(src('lib/prReviewFindings.ts')), 'new rounds begin with zero attempts');
        {
            const start = engine.indexOf('const retryPrReviewSynthesis = useCallback(');
            const body = engine.slice(start, engine.indexOf('\n    );', start));
            ok(body.includes("status !== 'failed'") && body.includes("status: 'pending'") && !body.includes('startAutomationRun'), 'a failed synthesis retries explicitly without rerunning reviewers');
        }
        ok(/if \(!synthesis \|\| synthesis\.status === 'done' \|\| synthesis\.status === 'failed'\) continue;/.test(engine), 'legacy/done/failed rounds never start surprise model calls');
        ok(/prReviewFollowUpBaseline\(parent\)/.test(engine), 'a follow-up snapshots the newest non-stale canonical baseline');
        ok(/retryPrReviewSynthesis/.test(workspace) && /Final review is verifying the parallel findings/.test(workspace), 'the workspace exposes only the small final-review/retry status row');
        // v1.38.1: a fourth, setup-selected final-review model. v1.39.0: its own effort.
        ok(
            /<ReviewerRows[\s\S]{0,900}code-prreview-unified-block[\s\S]{0,900}<ReviewModelSelector/.test(workspace),
            'the setup places a separate final-review model picker beneath the 1–3 reviewer cards',
        );
        ok(/This is the final review[\s\S]{0,180}takes the original parallel review findings into account/.test(workspace), 'the picker describes the final review as accounting for the original parallel findings');
        ok(
            /aria-label="Final review reasoning effort"[\s\S]{0,200}<EffortSelector/.test(workspace),
            'the final review model has its own reasoning-effort selector, like each reviewer card',
        );
        ok(
            /effort\.effortOf\(\{ model: synthesisModel, thinkLevel: synthesisThinkLevel \}\)/.test(workspace),
            'the final review’s effort resolves through the same ladder/default as the reviewers',
        );
        ok(/engine\.startPrReview\(url, lineup, synthesisModel, synthesisLevel\)/.test(workspace), 'the chosen final-review model and effort are passed to the engine');
        ok(/rememberPrReviewUnifiedModel\(synthesisModel\)/.test(workspace), 'the final-review choice is remembered for the next setup');
        ok(/rememberPrReviewUnifiedEffort\(synthesisThinkLevel\)/.test(workspace), 'the final-review effort is remembered too — only when the user chose one');
        ok(/synthesisModel,[\s\S]{0,220}synthesis: newPrReviewSynthesis\(startedAt\)/.test(engine), 'the initial round stores its final-review model');
        ok(/\.\.\.\(anchorMessageId \? \{ anchorMessageId \} : \{\}\)/.test(engine), 'and the mid-conversation anchor (only when the chat already had messages)');
        ok(/const synthesisThinkLevel = isThinkLevel\(rawSynthesisThinkLevel\) \? rawSynthesisThinkLevel : undefined;/.test(engine) && /synthesisThinkLevel \? \{ synthesisThinkLevel \}/.test(engine), 'and its effort — a real level only, never an unknown string');
        ok(/latest\.synthesisModel \? \{ synthesisModel: latest\.synthesisModel \}/.test(engine), 'follow-up rounds inherit the latest final-review model');
        ok(/latest\.synthesisThinkLevel \? \{ synthesisThinkLevel: latest\.synthesisThinkLevel \}/.test(engine), 'and the latest final-review effort');
        ok(/transientModel: currentRound\.synthesisModel/.test(engine), 'the final-review turn runs on the round’s selected model');
        ok(/thinkLevel: currentRound\.synthesisThinkLevel/.test(engine), 'and at the round’s selected effort');
        ok(
            /prReviewDefaultSynthesis: settings\.prReviewDefaultSynthesis,/.test(src('App.tsx')) &&
                /merged\.prReviewDefaultSynthesis = normalizePrReviewSynthesisDefaults\(merged\.prReviewDefaultSynthesis\);/.test(src('App.tsx')),
            'Settings → PR Review’s final-review default is normalized on load and reaches the engines',
        );
        ok(
            /aria-label="Final review model"/.test(src('components/PrReviewDefaultsField.tsx')) &&
                /aria-label="Final review effort"/.test(src('components/PrReviewDefaultsField.tsx')),
            'Settings → PR Review has a final-review default model AND effort select',
        );
        ok(
            /prReviewSynthesisFromDefaults\([\s\S]{0,200}chat\.prReviewDefaultSynthesis/.test(workspace),
            'the setup opens with the Settings final-review default when one is set',
        );
        ok(/hasTransientModel \? \{\} : \{ model \}/.test(engine), '🔴 the final reviewer never replaces the user’s composer/input model');
        ok(/Final review waits for all reviewers to finish/.test(workspace), 'the workspace says when synthesis is waiting for incomplete reviewers');
        // v1.35.0 engine fixes for parallel lanes.
        ok(/conversationsRef\.current = conversationsRef\.current\.map\(\(conversation\) =>\s*conversation\.id === parentId \? withBatch\(conversation\) : conversation,/.test(engine), 'startPrReview seeds the ref with the batch in the same tick (a double click started six lanes)');
        ok(/&& !blocksProjectWrites\(mode\)\s*\n\s*&& !\(options as \{ __conflictResolved\?: boolean \}\)\?\.__conflictResolved/.test(engine), 'the worktree-conflict deferral (ONE pending slot) is skipped for turns that cannot write — three lanes overwrote each other\'s continuation');
        ok(/if \(target\?\.prReviewParentId \|\| target\?\.orchestratorId\) return;/.test(engine), 'the safety reset never deletes a review lane or a sub-agent');
        ok(/const conversation = conversationOwningMessage\(assistantMessageId\) \?\? activeConversation;/.test(engine), 'retryInMode acts on the chat that owns the banner, not the one on screen');
        ok(/if \(old && \(old\.messagesLoaded === false \|\| old\.messages\.length > 0\)\) return false;/.test(engine), 'Run again never replaces (deletes) a lane that is a stub or holds a single message');
        {
            const start = engine.indexOf('const continuePrReviewAgent = useCallback(');
            const body = engine.slice(start, engine.indexOf('\n    );', start));
            const claim = body.indexOf('drainInFlightRef.current.add(agentConversationId);');
            ok(start > 0 && claim > 0 && claim < body.indexOf('await ensureLoadedRef.current(agentConversationId)'), 'Continue claims the start BEFORE it reads the history (a double click used to start two turns)');
            ok(/wakeInFlightRef\.current\.has\(agentConversationId\)/.test(body) && /drainInFlightRef\.current\.has\(agentConversationId\)/.test(body), 'and a claimed start (wake or drain) makes a second Continue a no-op');
            ok((body.match(/drainInFlightRef\.current\.delete\(agentConversationId\)/g) ?? []).length === 2, 'every exit before runTurn releases the claim (read failure, unread transcript / no runner)');
            ok(/loadFailedRef\.current\.has\(agentConversationId\)/.test(body), 'and it never starts a turn on an unread transcript (runTurn replaces the messages)');
        }
        const assembleCalls = (engine.match(/assembleCodeTools\(\{/g) ?? []).length;
        const flagged = (engine.match(/prReview: isPrReviewMode\(/g) ?? []).length;
        ok(assembleCalls >= 3 && assembleCalls === flagged, `every assembleCodeTools call site passes prReview (${flagged} of ${assembleCalls}) — a new call site without it would hand PR Review the wrong tools`);
        ok(/readOnly: blocksProjectWrites\(run\.mode\)/.test(engine), 'the turn context gates handlers on blocksProjectWrites (not isReadOnlyMode)');
        ok(/isPrReviewToolName\(toolName\)/.test(engine), 'the dispatch routes pr_* tools to their handler');
        ok(/pendingPrReview: undefined/.test(engine), 'a typed message clears a pending review card');
        ok(/!isPrReviewMode\(run\.mode\) && makesCodeClaims/.test(engine), 'the claims self-check skips PR Review (its briefing describes the author\'s changes)');
        ok(/ensureScratchDir[^\n]*\n?/.test(engine) && /if \(!blocksProjectWrites\(mode\)\) void ensureScratchDir/.test(engine), 'no scratch folder is created in the user\'s project in PR Review mode');
        // Expiring scratch entries is a DELETE in the user's project — it needs the same gate, on its own line.
        ok(/if \(!blocksProjectWrites\(mode\)\) void pruneScratchForProject\(/.test(engine), 'no scratch entry is deleted from the user\'s project in PR Review / Plan / Ask mode');
        ok((engine.match(/pruneScratchForProject\(/g) ?? []).length === 1, 'the engine calls the scratch pruner from exactly one place (the gated turn start)');

        const css = src('code/code.css');
        ok(/\.mode-pr-review \.mode-dot\s*\{/.test(css), 'the mode pill has a PR Review dot');
        const start = css.indexOf('PR Review approval card');
        const end = css.indexOf('plan card', start);
        const block = css.slice(start, end);
        ok(start !== -1 && end > start && block.length > 500, 'the review-card CSS block is found');
        // Declarations only — a comment may talk about white.
        const declarations = block.replace(/\/\*[\s\S]*?\*\//g, '');
        ok(declarations.length > 400, 'the block has real declarations once comments are removed');
        // (`white-space` is a property, not a color — the lookahead keeps it out.)
        ok(!/#[0-9a-fA-F]{3,8}\b/.test(declarations) && !/\b(rgb|rgba|hsl)\(/.test(declarations) && !/\b(white|black)\b(?!-)/.test(declarations), 'the card uses theme tokens only — no hard-coded colors that break dark mode');
        ok(/\b(white|black)\b(?!-)/.test('color: white;') && !/\b(white|black)\b(?!-)/.test('white-space: pre-wrap;'), 'control: the color check catches a named color and ignores white-space');
        ok(/var\(--(green|danger|amber|muted|text|surface-2|border)/.test(declarations), 'control: the declarations really do use theme tokens');
    }

    console.log('prReviewMode — an installed .aip app can never answer the approval card');
    {
        const { needsUiAnswer } = await import('./turn/answerGuard');
        const card = { prLabel: 'o/r#1' };
        ok(needsUiAnswer([{ role: 'user' }, { role: 'assistant', pendingPrReview: card }]), 'a conversation paused on a PR review card needs a click in the app');
        ok(!needsUiAnswer([{ role: 'user' }, { role: 'assistant' }]), 'an ordinary question may still be answered through the platform API');
        ok(!needsUiAnswer([{ role: 'assistant', pendingPrReview: card }, { role: 'user' }, { role: 'assistant' }]), 'a card on an OLDER message does not pause the conversation');
        ok(!needsUiAnswer([]) && !needsUiAnswer(undefined), 'an empty or unknown conversation needs nothing');
        const engine = src('code/useChat.ts');
        ok(/opts\?\.fromApp && needsUiAnswer\(/.test(engine), 'answerConversation refuses an app-sourced answer while the card is up');
        ok(/answerConversation\(id, value, \{ fromApp: true \}\)/.test(src('App.tsx')), 'and the platform API is the caller that says it is an app');
        ok(/answerActive = useCallback\([\s\S]{0,200}answerConversation\(id, answer\)/.test(engine), 'while the pane\'s own click path passes no fromApp, so the user\'s click still works');
    }

    console.log('prReviewMode — PR Review offers no raw HTTP and no checkout-less downloads');
    {
        const { assembleCodeTools } = await import('./codeAgentTools');
        const names = new Set(assembleCodeTools({ readOnly: false, kanbanEnabled: false, boardAttached: false, webSearch: false, isCloud: false, isOpenRouter: false, prReview: true }).map((t) => t.function.name));
        ok(!names.has('agent_http_request'), 'agent_http_request is not advertised: a GET to any host needs no approval, and a mode fed attacker-written text must not have an egress channel (GitHub is read through pr_* and `gh api`)');
        const agent = new Set(assembleCodeTools({ readOnly: false, kanbanEnabled: false, boardAttached: false, webSearch: false, isCloud: false, isOpenRouter: false }).map((t) => t.function.name));
        ok(agent.has('agent_http_request'), 'control: Agent mode still has it');
    }

    console.log('prReviewMode — asking something under a review keeps the review\'s name');
    {
        const engine = src('code/useChat.ts');
        ok(
            /title:\s*history\.length === 0 && !ownsPrReview\(conversation\)\s*\?\s*\(options\?\.title \?\? createTitle\(content\)\)\s*:\s*conversation\.title/.test(engine),
            'the first message names a chat — except a PR Review chat, which is named for its pull request and whose thread starts empty (it renamed every review at its first question)',
        );
        ok(/title: `Review \$\{batch\.label\}`/.test(src('code/prReviewBatch.ts')), 'control: the review is still named for its pull request when it starts');
    }

    if (failures > 0) {
        console.error(`\n${failures} prReviewMode assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll prReviewMode tests passed.');
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
