// The PR Review briefing — the report the agent writes to the USER, in chat, before anything
// is posted — and the check that keeps it a report instead of a wall of text.
//
// 🔴 WHY THIS EXISTS. The owner ran PR Review on a real PR and got back six giant, unformatted
// paragraphs: "humans are overwhelmed by this". The prompt already asked for "the call, then the
// findings, worst first" — in prose terms a model can satisfy with paragraphs. So the format is a
// CONTRACT now, stated as an exact template with an example, and checked in code: when the final
// message of a review turn breaks it, the engine hands the model the problems and the template and
// asks for ONE rewrite (useChat.ts, the same one-shot corrective-retry shape as the stub-reply
// nudge). A prompt alone did not hold the voice rules for the posted review either; this is the
// same lesson applied to the report.
//
// 🔴 NO HOMEWORK FOR THE USER (v1.36.0). The owner does not read code: "i trust the ai to read the code
// … and post inline comments on real issues that the ai has looked into". A review handed them five
// "Questions for you (never posted)"; asked to just say whether each was an issue, the SAME model settled
// all five in four lookups (two real, three not). So the report holds only what would be posted — the
// sections mirror the posted markers (🛑 blocking, ⬆️ non-blocking, ❓ a question for the PR's AUTHOR) —
// and a section that hands the user questions, decisions or a "Not verified" list is sent back.
//
// The check is about STRUCTURE, never about content: a title heading, a verdict line, sections
// of short bullets, no paragraphs, no homework section. It only runs on a REVIEW turn's final message of some length
// (a short "Posted." or a follow-up answer in prose is not a briefing), and the retry happens at
// most once — after that the model's second version stands.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

import { countWords, splitSentences } from './prReviewLint';

export const BRIEFING_LIMITS = {
    /** Below this many words the message is not a briefing ("Posted.", a clarifying question) and is never checked. */
    minWordsToCheck: 50,
    /** What the prompt asks for. */
    bulletWords: 35,
    /** What the check refuses. */
    bulletWordsHard: 50,
    paragraphWords: 40,
    paragraphSentences: 3,
    /** Prose outside the title / verdict / closing lines. */
    proseWordsHard: 60,
    maxBullets: 8,
    maxBulletsHard: 12,
    totalWordsHard: 450,
    /** From this length a report needs section headings. */
    sectionsFromWords: 100,
} as const;

export const BRIEFING_TEMPLATE = [
    '## PR Review — owner/repo#123: <PR title>',
    '**Verdict: Approve** — <one reason, at most 20 words>',
    '',
    '### 🛑 Blocking',
    '- **`path/file.ts:42`** — <what is wrong, and when it happens> → <the fix>',
    '',
    '### ⬆️ Non-blocking',
    '- **High · `path/file.ts:10`** — <problem> → <fix>',
    '- **Low · `path/other.ts:7`** — <problem> → <fix>',
    '',
    '### ❓ Questions for the author',
    '- **`path/file.ts:30`** — <the one thing only the PR\'s author can answer, and what changes with the answer>',
    '',
    'Want me to stage these as inline comments?',
].join('\n');

/** A worked example, for the model to imitate in SHAPE (never in content). */
export const BRIEFING_EXAMPLE = [
    '## PR Review — acme/api#85: Add admin user lookup',
    '**Verdict: Comment** — one blocking bug, two smaller notes.',
    '',
    '### 🛑 Blocking',
    '- **`src/services/adminUserService.ts:142`** — a missing `role` returns every user, soft-deleted ones included → reject it or filter on `isActive`.',
    '',
    '### ⬆️ Non-blocking',
    '- **Medium · `src/routes/admin.ts:58`** — the response renames `userId` to `id` and the mobile client reads `userId` → keep both for one release.',
    '- **Low · `migrations/20261012_role_index.sql:3`** — drops `idx_users_role`, so the role filter scans the table → keep the index.',
    '',
    'Want me to stage these as inline comments?',
].join('\n');

export interface BriefingProblem {
    rule: string;
    /** What is wrong and what to do — written for the model to act on. */
    message: string;
    excerpt?: string;
}

type BlockKind = 'heading' | 'bullet' | 'paragraph';
interface Block {
    kind: BlockKind;
    text: string;
}

const HEADING = /^\s{0,3}(#{1,6})\s+(\S.*)$/;
const BULLET = /^\s*(?:[-*+•‣◦▪–]|\d+[.)])\s+(\S.*)$/;
const FENCE = /^\s*```/;

/** The report as blocks: headings, bullets (with their continuation lines), paragraphs. Fenced code is dropped. */
const parseBlocks = (text: string): Block[] => {
    const blocks: Block[] = [];
    let inFence = false;
    let open: Block | null = null;
    const close = (): void => {
        if (open) blocks.push(open);
        open = null;
    };
    for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
        if (FENCE.test(line)) {
            inFence = !inFence;
            close();
            continue;
        }
        if (inFence) continue;
        if (!line.trim()) {
            close();
            continue;
        }
        const heading = line.match(HEADING);
        if (heading) {
            close();
            blocks.push({ kind: 'heading', text: heading[2].trim() });
            continue;
        }
        const bullet = line.match(BULLET);
        if (bullet) {
            close();
            open = { kind: 'bullet', text: bullet[1].trim() };
            continue;
        }
        if (open) open.text += ` ${line.trim()}`;
        else open = { kind: 'paragraph', text: line.trim() };
    }
    close();
    return blocks;
};

const clip = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}…` : text);

/** Labels that hand the USER work — a question or a decision about code they do not read — wherever they appear in
 *  a label (the owner, v1.36.0: "i don't read code anymore, i trust the ai to read the code"). */
const HOMEWORK_RE =
    /\bquestions?\s+for\s+(?:you|the\s+user)\b|\bfor\s+you\b|\byour\s+(?:call|decision|input|review)\b|\bneeds?\s+(?:you|your)\b|\bplease\s+confirm\b|\bopen\s+questions?\b/i;
/** "Not verified" and its family — but ONLY when that is all the label says ("Not verified", "Unverified items",
 *  "Things I couldn't verify"). A FINDING says it too, about its subject: "Unverified webhook signature" is a
 *  security bug, and sending it back as homework would tell a weak model to drop it. */
const NOT_VERIFIED_LABEL_RE =
    /^[^\p{L}\p{N}]*(?:(?:things?|items?|what|claims?|points?|risks?|areas?|parts?|assumptions?)\s+(?:i|we)\s+|what(?:['\u2019]s|\s+is)\s+(?:still\s+)?|still\s+)?(?:not\s+(?:yet\s+)?(?:verified|checked|confirmed)|un(?:verified|confirmed)|(?:could|did)\s*n[o\u2019']?t\s+(?:verify|check|confirm)|unable\s+to\s+(?:verify|check|confirm))(?:\s+(?:yet|items?|claims?|points?|findings?|questions?|assumptions?|areas?|parts?|risks?|here|by\s+me))*\s*(?:\([^)]*\))?\s*(?:[:\u2014\u2013-](?:\s.*)?)?$/iu;
/** "To confirm", "Things to verify" — as the START of a label; "Fails to confirm the order" is a finding. */
const TO_DO_LABEL_RE = /^[^\p{L}\p{N}]*(?:(?:things?|items?|points?)\s+)?to\s+(?:confirm|decide|check|verify)\b/iu;
/** Section titles only: a section named just "Questions" (for whom? — only the author may get any) or "Caveats". */
const SECTION_TITLE_RE = /^[^\p{L}\p{N}]*(?:questions?|caveats?)\b/iu;
/** A bullet that asks the user to act ("Please confirm…", "Can you check…") — homework unless it sits under a
 *  section for the PR's author. */
const ASKS_USER_RE =
    /^(?:please\s+(?:confirm|check|verify|decide|look\s+at)|(?:can|could|would)\s+you\s+(?:please\s+)?(?:confirm|check|verify|decide|look|tell\s+me))\b/i;
const NAMES_AUTHOR_RE = /\bauthors?\b/i;
const TITLE_HEADING_RE = /^[^\p{L}\p{N}]*PR\s+Review\b/iu;
/** A bold lead-in: "**Not verified:** …" (the colon inside or right after the bold). */
const BOLD_LEAD_RE = /^(?:\*\*|__)(.+?)(?:\*\*|__)(:?)/;

const isHomeworkLabel = (label: string, sectionTitle: boolean): boolean =>
    HOMEWORK_RE.test(label) || NOT_VERIFIED_LABEL_RE.test(label) || TO_DO_LABEL_RE.test(label) || (sectionTitle && SECTION_TITLE_RE.test(label));

/** The label of a section — or of one bullet — that hands the user homework, or null. A section label is a heading,
 *  a bold line, or a short "Label:" line (a weak model writes it any of the three ways); a bullet counts when its bold
 *  lead-in is LABEL-shaped (ends in a colon, no code) or when it asks the user to act. Never: the title heading (it
 *  carries the PR's own title), a label that names the PR's author, or anything under a section for the author —
 *  "Questions for the author" is the one place a question belongs. */
export const homeworkHeading = (text: string): string | null => {
    let underAuthorSection = false;
    for (const block of parseBlocks(text)) {
        if (block.kind === 'heading') {
            if (TITLE_HEADING_RE.test(block.text)) continue;
            underAuthorSection = NAMES_AUTHOR_RE.test(block.text);
            if (!underAuthorSection && isHomeworkLabel(block.text, true)) return block.text.trim();
            continue;
        }
        const bold = block.text.match(BOLD_LEAD_RE);
        const boldLabel = bold ? bold[1].trim() : null;
        if (block.kind === 'paragraph') {
            // A paragraph that IS its label ("**Questions for you**", "Questions for you:") titles a section.
            const bare = block.text.replace(/[*_:\s]+/g, '');
            const isTitle =
                (boldLabel !== null && bare === boldLabel.replace(/[*_:\s]+/g, '')) ||
                (boldLabel === null && /:\s*$/.test(block.text) && countWords(block.text) <= 8);
            if (isTitle) {
                const label = boldLabel ?? block.text.replace(/:\s*$/, '');
                underAuthorSection = NAMES_AUTHOR_RE.test(label);
                if (!underAuthorSection && isHomeworkLabel(label, true)) return label.trim();
                continue;
            }
        }
        const labelShaped = boldLabel !== null && (bold![2] === ':' || boldLabel.endsWith(':')) && !boldLabel.includes('`') && !NAMES_AUTHOR_RE.test(boldLabel);
        // A "**Not verified:** …" PARAGRAPH is never for the author, even right after the author's section (a BULLET
        // there may be: "- **To confirm:** does the migration run first?" asks the author).
        if (block.kind === 'paragraph' && labelShaped && isHomeworkLabel(boldLabel!, false)) return boldLabel!.replace(/:\s*$/, '').trim();
        if (underAuthorSection) continue;
        // A bold lead-in that is LABEL-shaped — "**Not verified:** …" — not a finding's own title
        // ("**Unverified webhook signature** — …", "**High · `a.ts:1`** — …").
        if (labelShaped && isHomeworkLabel(boldLabel!, false)) return boldLabel!.replace(/:\s*$/, '').trim();
        if (block.kind === 'bullet') {
            const body = (bold ? block.text.slice(bold[0].length) : block.text).replace(/^[\s\u2014\u2013:·-]+/, '');
            if (ASKS_USER_RE.test(body)) return clip(block.text);
        }
    }
    return null;
};

/** Does this report keep the required shape? An empty list means yes. */
export const lintBriefing = (text: string): BriefingProblem[] => {
    const problems: BriefingProblem[] = [];
    // Checked at ANY length: a short report with a "Questions for you" section is still homework.
    const homework = homeworkHeading(text);
    if (homework) {
        problems.push({
            rule: 'questions-for-the-user',
            message:
                'The user does not read the code: the report holds only what you would post — never a question, a decision or a "please confirm" for them, and no "Not verified" list. Settle each item in this section yourself (the code, its callers and consumers, the other folders, the description, existing comments, history, related PRs): it becomes a verified finding in its section, or it goes. Only what the PR\'s author alone can answer goes under "### ❓ Questions for the author".',
            excerpt: clip(homework),
        });
    }
    const total = countWords(text);
    if (total < BRIEFING_LIMITS.minWordsToCheck) return problems;
    const blocks = parseBlocks(text);
    if (blocks.length === 0) return problems;
    const L = BRIEFING_LIMITS;

    if (blocks[0].kind !== 'heading') {
        problems.push({
            rule: 'no-title',
            message: 'Start with a title heading: "## PR Review — owner/repo#N: <PR title>".',
            excerpt: clip(blocks[0].text),
        });
    }
    const head = text.split('\n').slice(0, 8).join('\n');
    if (!/^[\s*_#>-]*verdict\b/im.test(head)) {
        problems.push({ rule: 'no-verdict', message: 'The second line is the verdict: "**Verdict: Approve | Comment | Request changes** — <one reason>".' });
    }

    // Prose is what overwhelms: the verdict line and the closing offer are the only paragraphs this report needs.
    const paragraphs = blocks.filter((block) => block.kind === 'paragraph');
    let proseWords = 0;
    paragraphs.forEach((block, index) => {
        const words = countWords(block.text);
        const isVerdict = /^[\s*_]*verdict\b/i.test(block.text);
        const isLast = index === paragraphs.length - 1 && words <= 30;
        if (!isVerdict && !isLast) proseWords += words;
        if (!isVerdict && !isLast && (words > L.paragraphWords || splitSentences(block.text).length > L.paragraphSentences)) {
            problems.push({
                rule: 'long-paragraph',
                message: `This is a paragraph (${words} words). Humans skim: turn it into bullets, one finding each, at most ${L.bulletWords} words.`,
                excerpt: clip(block.text),
            });
        }
    });
    if (proseWords > L.proseWordsHard && !problems.some((p) => p.rule === 'long-paragraph')) {
        problems.push({ rule: 'too-much-prose', message: `${proseWords} words of prose around the findings. Keep the verdict line and one closing line; everything else is a bullet.` });
    }

    const bullets = blocks.filter((block) => block.kind === 'bullet');
    for (const bullet of bullets) {
        const words = countWords(bullet.text);
        if (words > L.bulletWordsHard) {
            problems.push({
                rule: 'long-bullet',
                message: `This bullet is ${words} words. One finding is ONE bullet of at most ${L.bulletWords} words: severity · \`path:line\` — problem → fix.`,
                excerpt: clip(bullet.text),
            });
            break;
        }
    }
    if (bullets.length > L.maxBulletsHard) {
        problems.push({ rule: 'too-many-bullets', message: `${bullets.length} bullets. List the ${L.maxBullets} that matter most and say how many smaller ones you left out.` });
    }
    if (total > L.totalWordsHard) {
        problems.push({ rule: 'too-long', message: `${total} words. Cut the report to the findings that matter — it is a scan, not an essay.` });
    }
    const sections = blocks.filter((block, index) => block.kind === 'heading' && index > 0).length;
    if (total >= L.sectionsFromWords && sections === 0) {
        problems.push({ rule: 'no-sections', message: 'Group the bullets under section headings: ### 🛑 Blocking, ### ⬆️ Non-blocking, ### ❓ Questions for the author (only the ones that have items).' });
    }
    if (bullets.length >= 2 && !bullets.some((bullet) => bullet.text.includes('`'))) {
        problems.push({ rule: 'no-code-refs', message: 'Reference code as `path:line` in backticks so the user can jump to it.' });
    }
    return problems;
};

const DRAFT_MAX_CHARS = 6000;

/** The one corrective message the engine sends: what is wrong, the draft to rewrite, the template, the limits.
 *
 *  🔴 The draft travels INSIDE this system message, not as an extra assistant turn: the turn's replay history
 *  (replayTurns) drops system messages, so the next turn never sees — and never imitates — the paragraph
 *  version. */
export const briefingNudge = (problems: readonly BriefingProblem[], draft?: string): string => {
    // A section of questions for the user is not a FORMAT slip to reword: each item is unfinished research. The
    // rewrite round may call tools (the loop runs them like any round), so it is told to look them up first.
    const homework = problems.some((problem) => problem.rule === 'questions-for-the-user');
    return [
        '[chatoss] Your report breaks the required format. Humans skim it, so it must be a short, structured list — never paragraphs. Problems:',
        ...problems.map((problem) => `- ${problem.message}${problem.excerpt ? ` — "${problem.excerpt}"` : ''}`),
        ...(draft && draft.trim()
            ? ['', 'The report you wrote (it was NOT shown as final — rewrite it, keeping only what matters):', '<<<', draft.trim().slice(0, DRAFT_MAX_CHARS), '>>>']
            : []),
        '',
        homework
            ? 'FIRST settle every item of the section addressed to the user — look each one up with your tools (the code, its callers and consumers, the other folders, the description and comments, related PRs): it becomes a verified finding, a question for the PR\'s author (only when they alone can answer it), or it goes. THEN rewrite the report in exactly this structure and reply with ONLY the rewritten report:'
            : 'Rewrite it NOW from the same findings, in exactly this structure, and reply with ONLY the rewritten report:',
        '',
        BRIEFING_TEMPLATE,
        '',
        `Rules: the title heading first, then the verdict line, then only the sections that have items. Every finding is ONE bullet of at most ${BRIEFING_LIMITS.bulletWords} words, with \`path:line\` in backticks and problem → fix. No paragraph longer than two sentences. At most ${BRIEFING_LIMITS.maxBullets} bullets. No intro, no recap of what the PR does, nothing about CI or tests. Nothing for the user to answer, decide or check — settle it, or leave it out.`,
    ].join('\n');
};
