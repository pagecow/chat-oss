// The review gate: what is allowed to reach a teammate's PR under the user's name.
//
// 🔴 WHY A GATE AND NOT JUST A PROMPT. The 2026-09 review that embarrassed its
// owner broke rules the prompt already stated. The second one — posted after the
// prompt was rewritten — opened its review body with "CI is green at dac6638",
// summarised its own two inline comments, re-asked a question the PR description
// had already answered, and put a merge gate for ANOTHER PR in a note on this one.
// Its teammate's verdict: "restating things already in the commit or PR UI doesn't
// add any value". A model that has just read a rule still drifts back to a
// "thorough" summary when it writes; a deterministic check does not.
//
// So `pr_stage_comment` and `pr_post_review` run these rules on the exact text
// that would be posted and REFUSE it when a rule blocks. A refusal names the
// offending phrase and says what to do instead, which is cheaper than a retry
// loop of vague rejections. Two severities:
//   block — the text cannot be posted until it changes (it restates the page,
//           narrates the reviewer's process or machine, is too long, repeats an
//           existing comment, or outs itself as machine-written);
//   warn  — shown on the approval card, never refused (a condescending word, a
//           comment on a status file, a merge-order note): the user decides.
//
// The rules are deliberately PRECISE rather than broad. A false block costs the
// model a retry; a false positive on a real finding ("the build fails when …")
// would train it to write around the gate. Every pattern below has both a
// should-catch and a should-pass case in prReviewLint.test.ts — including the
// actual text of the incident.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export type LintSeverity = 'block' | 'warn';

export interface LintIssue {
    /** Stable id — the card groups by it and the tests assert on it. */
    rule: string;
    severity: LintSeverity;
    /** What is wrong and what to do instead. Written for the model to act on. */
    message: string;
    /** The offending text, trimmed. */
    excerpt?: string;
}

export type VisibleSource = 'description' | 'commit' | 'review' | 'inline' | 'conversation';

/** One thing a reader of the PR page can already see. */
export interface VisibleText {
    source: VisibleSource;
    text: string;
    author?: string;
    path?: string;
    line?: number | null;
}

export interface ReviewLintContext {
    /** This PR's number — a `#N` / `/pull/N` for any OTHER number is a reference to another PR. */
    prNumber?: number;
    /** Every path the PR changes (the file-inventory rule counts mentions). */
    filePaths: readonly string[];
    /** Everything already visible on the page: description, commits, existing reviews/comments. */
    visible: readonly VisibleText[];
    /** The full head SHA — any ≥7-character prefix of it is a restated commit. */
    headSha?: string;
    /** The inline comments staged in this review — a body that repeats one of them is refused. */
    staged?: readonly StagedLike[];
}

// ── limits ───────────────────────────────────────────────────────────────────
export const BODY_MAX_SENTENCES = 3;
export const BODY_MAX_WORDS = 70;
export const COMMENT_MAX_SENTENCES = 5;
export const COMMENT_MAX_WORDS = 110;
export const COMMENT_SOFT_SENTENCES = 3;
export const COMMENT_SOFT_WORDS = 75;
export const COMMENT_MIN_WORDS = 2;

// ── text preparation ─────────────────────────────────────────────────────────
const FENCE_RE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const CODE_TOKEN = '⟦code⟧';

/** The prose of a comment: fenced code removed, inline code collapsed to one token.
 *  Rules about WORDS run on this, so a code identifier can neither trip a phrase
 *  rule nor inflate the word count. */
export const narrativeOf = (text: string): string => text.replace(FENCE_RE, ' ').replace(INLINE_CODE_RE, CODE_TOKEN);

const ABBREVIATION_END = /\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|ex|no|fig)\.$/i;

/** Sentences of the prose: paragraph breaks and list bullets each start one. */
export const splitSentences = (text: string): string[] => {
    const out: string[] = [];
    for (const block of narrativeOf(text).split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/)) {
        const flat = block.replace(/\s+/g, ' ').trim();
        if (!flat) continue;
        const pieces = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9⟦"'([])/);
        let carry = '';
        for (const piece of pieces) {
            const joined = carry ? `${carry} ${piece}` : piece;
            if (ABBREVIATION_END.test(joined)) {
                carry = joined;
                continue;
            }
            out.push(joined);
            carry = '';
        }
        if (carry) out.push(carry);
    }
    return out;
};

export const countWords = (text: string): number => narrativeOf(text).split(/\s+/).filter(Boolean).length;

// ── similarity (restating the page, repeating a comment) ─────────────────────
const STOPWORDS = new Set(
    (
        'the and for are but not you all any can had her was one our out has have been from that this with they will ' +
        'would there their what about which when your into than them then these those some more also just only over ' +
        'such here where while should could being does did its it\'s very much most each other both after before'
    ).split(' '),
);

/** A crude suffix stripper — enough that "reads"/"read" and "committing"/"commit"
 *  count as the same word when two comments are compared. Never shown to anyone. */
const stem = (word: string): string => {
    let w = word;
    if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
    else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    // "gate"/"gated"/"gating" are one word: strip a final -e AFTER the suffix, so all three meet at "gat".
    if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
    return w;
};

export const tokensOf = (text: string): Set<string> => {
    const set = new Set<string>();
    for (const raw of narrativeOf(text).toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
        if (raw.length >= 3 && !STOPWORDS.has(raw)) set.add(stem(raw));
    }
    return set;
};

const overlap = (a: Set<string>, b: Set<string>): number => {
    let shared = 0;
    for (const token of a) if (b.has(token)) shared += 1;
    return shared;
};

/** |A∩B| / |A∪B| */
export const jaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    const shared = overlap(a, b);
    return shared / (a.size + b.size - shared);
};

/** The fraction of A's tokens that B already contains. */
export const containment = (a: Set<string>, b: Set<string>): number => (a.size === 0 ? 0 : overlap(a, b) / a.size);

// ── the rules ────────────────────────────────────────────────────────────────
const issue = (rule: string, severity: LintSeverity, message: string, excerpt?: string): LintIssue => ({
    rule,
    severity,
    message,
    ...(excerpt ? { excerpt: excerpt.trim().slice(0, 140) } : {}),
});

const firstMatch = (text: string, patterns: readonly RegExp[]): string | null => {
    for (const pattern of patterns) {
        const hit = text.match(pattern);
        if (hit) return hit[0];
    }
    return null;
};

// Real emoji only: a glyph with EMOJI presentation (✅ ❌ 🙂), or a text-style pictograph forced
// to emoji with U+FE0F (⚠️ ❤️), plus the check-mark glyphs and :shortcodes:. `\p{Extended_Pictographic}`
// alone also matches arrows like ↔ and symbols like © — which is how "A ↔ B" became unpostable.
const EMOJI_RE = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[✓✔✗✘]|(?:^|\s):[a-z0-9_+-]{2,}:(?=\s|$)/u;

const SELF_REFERENCE_PATTERNS: readonly RegExp[] = [
    /\bas an? (?:ai|assistant|language model|bot)\b/i,
    /\bi(?:'m| am) an? (?:ai|bot|assistant|language model)\b/i,
    /\b(?:ai|llm|machine)[- ]generated\b/i,
    /\bautomated (?:review|comment)s?\b/i,
    /\b(?:generated|written|reviewed|drafted) (?:by|with|using) (?:an? )?(?:ai|llm|chatoss|claude|chatgpt|copilot)\b/i,
];

// Past-tense, first-person SINGULAR, about the reviewer's own work. "we" is usually the team or
// the system ("when we run two instances", "the job we ran"), and "read"/"run" are as often
// present tense ("I read this as…") — those were the false positives that made good findings
// unpostable, so they are out; `ran`/`'ve run` are unambiguous.
const PROCESS_PATTERNS: readonly RegExp[] = [
    /\bi(?:'ve| have)\s+(?:also\s+|now\s+|just\s+|already\s+)?(?:verified|checked|confirmed|reviewed|run|tested|tried|looked|read|gone|walked|traced|reproduced|inspected|audited|double-checked|cross-checked|fetched|pulled|cloned)\b/i,
    /\bi\s+(?:also\s+|now\s+|just\s+|already\s+)?(?:verified|checked|confirmed|reviewed|ran|tested|tried|looked|went|walked|traced|reproduced|inspected|audited|double-checked|cross-checked|fetched|pulled|cloned)\b/i,
    /\b(?:after|upon|during) (?:my |our )?(?:review|reviewing|reading|testing|inspection)\b/i,
    /\bin (?:my|our) (?:review|reviewing|reading|testing|inspection)\b/i,
    /\breviewed (?:at|against|on) (?:commit|head|sha)\b/i,
    /(?:^|[.!?]\s+)(?:verified|checked|confirmed|tested|reproduced|traced|inspected|reviewed|audited)(?:\s+(?:the|that|this|it|all|each|every|both|with|against|on|via|using|by)\b|\s*[:,—-])/i,
    /\breviewed\s+(?:all\s+)?(?:\d+|the)\s+(?:changed\s+)?files?\b/i,
    /\b(?:as part of|in the course of) (?:this|my|the) review\b/i,
    /\b(?:i |we )?(?:could not|couldn'?t|was(?:n'?t| not) able to|am unable to|unable to|can'?t) (?:verify|confirm|reproduce)\b/i,
    /\bi (?:could not|couldn'?t|was(?:n'?t| not) able to|am unable to|can'?t) (?:run|test)\b/i,
];

// `passing` followed by an object is the VERB ("this workflow is passing the NPM_TOKEN to a step"),
// not a status — so it only counts when nothing is being passed (a determiner, an
// identifier_with_underscores or `NAME=value` follows it).
const PASSING = '(?:green|successful|succeeding|passed(?!\\s+(?:through|to|into|along|down|up|by|around|over)\\b)|passing(?!\\s+(?:the|a|an|its|their|this|that|these|those|⟦code⟧|\\w+_\\w+|\\w+=)))';
const CI_GREEN_PATTERNS: readonly RegExp[] = [
    new RegExp(`\\b(?:ci|checks?|pipeline|workflow|builds?)\\b[\\s\\w'’-]{0,24}\\b(?:is|are|was|were|looks?|stays?|remains?|came back)\\s+(?:all\\s+)?${PASSING}`, 'i'),
    /\b(?:green|passing)\s+(?:ci|build|checks?|pipeline)\b/i,
    /\ball\s+(?:the\s+)?(?:checks?|tests?|ci)\s+(?:are\s+|is\s+)?(?:pass(?:ing|ed)?|green|succe(?:ss|eded)?)\b/i,
    /\bci\s+(?:is\s+)?green\b/i,
    /\b(?:checks?|ci)\s+(?:all\s+)?(?:pass(?:ed)?|succeed(?:ed)?)\b/i,
];

const CI_RED_PATTERNS: readonly RegExp[] = [
    /\b(?:ci|checks?|pipeline|workflow|builds?)\b[\s\w'’-]{0,24}\b(?:is|are|was|were|looks?|stays?|remains?|came back)\s+(?:all\s+)?(?:red|failing|failed)\b/i,
    /\b(?:red|failing)\s+(?:ci|build|checks?|pipeline)\b/i,
];

/** A specific test passing is a finding about that test; only a body restates status. */
const TESTS_GREEN_PATTERNS: readonly RegExp[] = [
    /\b(?:lint(?:ing)?|type-?check(?:ing)?|tsc|eslint|prettier)\b[\s\w'’,&-]{0,24}\b(?:clean|green|ok|fine|passes|passed|passing)\b/i,
    /\b(?:the\s+)?(?:build|pipeline|ci|checks?)\s+(?:looks?|seems?|appears?)\s+(?:good|fine|healthy|ok|okay|clean|green)\b/i,
    /\bgreen\s+(?:across|everywhere|all)\b/i,
    /\btests?\b[\s\w'’-]{0,16}\b(?:is|are|was|were|all)\s+(?:green|passing|passed)\b/i,
    /\btests?\s+(?:pass|passed|passing|succeed(?:ed)?)\b/i,
    /\ball\s+tests\b/i,
];

const ENV_STRONG_PATTERNS: readonly RegExp[] = [
    /\bon my (?:machine|laptop|computer|end|box|setup)\b/i,
    /\bmy (?:local|laptop|machine|environment|setup|sandbox)\b/i,
    /\bstale (?:test )?(?:db|database)\b/i,
    /\btest (?:db|database) (?:was|is|had|has) (?:stale|out of date|not migrated|empty)\b/i,
    /\bmigrations? (?:weren'?t|were not|haven'?t been|have not been|hadn'?t been|not) (?:yet )?(?:applied|run)\b/i,
    /\b(?:needed|had|have) to (?:run|apply) (?:the )?migrations?\b/i,
    /\bdocker(?:-compose)? (?:isn'?t|wasn'?t|is not|was not) (?:running|up)\b/i,
];

const ENV_WEAK_PATTERNS: readonly RegExp[] = [
    /\blocally\b/i,
    /\blocal (?:environment|setup|env|db|database|machine|checkout)\b/i,
    /\bnode_modules\b/i,
    /\b(?:npm|pnpm|yarn) (?:ci|install)\b/i,
    /\bdocker(?:-compose)?\b/i,
];

const OWN_COMMENT_POINTER_PATTERNS: readonly RegExp[] = [
    /\b(?:see|read|check)\s+(?:my\s+|the\s+)?(?:inline|below|above|comments?|notes?|threads?)\b/i,
    /\b(?:comments?|notes?|findings?|threads?|details|more)\s+(?:are\s+)?(?:inline|below|above|attached)\b/i,
    /\b(?:one|two|three|four|five|six|\d+)\s+(?:non-?blocking\s+|minor\s+|small\s+|inline\s+|low\s+)*(?:comments?|notes?|nits?|suggestions?|findings?|items?)\s+(?:inline|below|above|here)\b/i,
    /\binline\s+(?:comments?|notes?)\b/i,
    /\bleft\s+(?:a\s+|some\s+|two\s+|three\s+)?(?:comments?|notes?)\b/i,
    /\bi\s+(?:left|added|posted|made|wrote|put)\s+(?:\d+|one|two|three|four|five|six|a\s+few|some|several)\s+(?:inline\s+|non-?blocking\s+)*(?:comments?|notes?|suggestions?|nits?)\b/i,
];

const FILLER_PATTERNS: readonly RegExp[] = [
    /^(?:great|nice|good|awesome|excellent|love (?:this|it)|thanks|thank you|well done|looks (?:good|great))\b/i,
    /\b(?:hope (?:this|that) helps|let me know if|happy to help|feel free to)\b/i,
];

const CONDESCENDING_PATTERNS: readonly RegExp[] = [
    /\b(?:obviously|clearly|trivially|of course|needless to say|as everyone knows|as you (?:know|should))\b/i,
    /\b(?:you|your)\s+(?:forgot|failed|missed|should have|shouldn'?t have|didn'?t|did not|never)\b/i,
    /\bwhy (?:didn'?t|did you|would you|not just)\b/i,
    /\bjust (?:use|do|add|remove|call|make|change)\b/i,
];

const CROSS_PR_PATTERNS: readonly RegExp[] = [
    /\b(?:must|should|shall|cannot|can'?t)\s+(?:not\s+)?(?:be\s+)?(?:merged?|deployed|shipped|released|landed)\b[^.]{0,80}\b(?:until|before|after)\b/i,
    /\bmerge[- ]order\b/i,
    /#\d+\s+(?:must|should)\b[^.]{0,40}\b(?:until|before|after|first)\b/i,
];

const RESTATES_PR_RE =
    /^\s*(?:(?:this|the)\s+(?:pr|pull request|change(?:s)?|patch|diff)|this)\s+(?:adds?|introduces?|implements?|removes?|updates?|changes?|refactors?|fixes|migrates?|moves?|renames?|replaces?|bumps?|touches)\b/im;
/** A body sentence that opens on a bare present-tense verb ("Touches the API and the migration.") is
 *  describing the diff; comments are checked by RESTATES_PR_RE / DIFF_RESTATE_RE instead. */
const BODY_DESCRIBES_DIFF_RE = /(?:^|[.!?]\s+)(?:touches|adds|introduces|implements|removes|updates|refactors|migrates|renames|replaces|bumps)\s+(?:the\s+|a\s+|an\s+)?[\w-]+/im;

const DIFF_RESTATE_RE = /^\s*this\s+(?:line|function|block|call|import|change)\s+(?:adds?|changes?|removes?|sets?|renames?|calls?|imports?|returns?|introduces?)\b/i;

const VERDICT_ONLY_RE =
    /^\s*(?:approv(?:e|ed|ing|al)|lgtm|looks good(?: to me)?|ship it|nice(?: work| job)?|great(?: work| job)?|good(?: work| job)?|well done|thanks!?|thank you!?)(?:[\s.,!]*(?:approv(?:e|ed|ing)|lgtm|looks good|to me|nice(?: work| job)?|great(?: work| job)?|good(?: work| job)?|well done|thanks|thank you))*[\s.,!]*$/i;

const PLACEHOLDER_RE = /\[(?:elided|truncated)[^\]]*\]|…\s*\[elided|<\s*\d+\s*chars>/i;
// An UNFILLED template variable — `{{filter}}`, `{{ name }}` — in PROSE. Not `${{ github.event.x }}`
// (GitHub Actions: a `$` before it, a dot inside), not Helm `{{ .Values.x }}`, not anything in backticks
// (the narrative has code collapsed): those are what script-injection and templating findings QUOTE,
// and blocking them made such findings unpostable.
const UNFILLED_TEMPLATE_RE = /(?:^|[^$\w])\{\{\s*[A-Za-z_]\w*\s*\}\}/;

const PROCESS_ARTIFACT_PATH_RE = /(?:^|\/)(?:planning|plans?|decisions?|adr|retros?|runbooks?|checklists?|status|\.ai)(?:\/|$)|(?:^|\/)(?:CHANGELOG|STATUS|TODO|PLAN|NOTES)(?:\.[a-z]+)?$/i;

/** A short comment that says nothing: "Fix this.", "Same here.", "nit", "+1". Two or three real words
 *  ("Unused import.") are a perfectly good nit and pass. */
const LOW_VALUE_COMMENT_RE = /^\W*(?:please\s+)?(?:fix(?:\s+(?:this|it|that))?|same(?:\s+(?:here|as above))?|ditto|nit|nits?|\+1|this|that|here|todo|why|why\?|hmm+|\?+|again|see above|as above|update(?:\s+this)?|change(?:\s+this)?)\W*$/i;

const HEADING_RE = /^\s{0,3}#{1,6}\s/m;
const TABLE_RE = /^\s*\|.*\|\s*$/m;
const RULE_LINE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m;
const BOLD_HEADING_RE = /^\s*\*\*[^*\n]{2,40}:?\*\*:?\s*$/m;
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+/gm;

const SHA_TOKEN_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;

const baseName = (path: string): string => path.split('/').pop() ?? path;

/** Words that make a reference to another PR a GATE: ordering, deploy, dependency. */
const GATE_WORD_RE = /\b(?:merge|merged|merging|deploy|deployed|deploying|ship|shipped|release|released|land|landed|blocked|blocking|blocks|depends?|dependent|dependency|before|until|first|after|wait|waiting|gate|gated|hold off|hold-up|prerequisite|prereq)\b/i;

/** The first reference to a pull request OTHER than this one (`#84`, `org/repo#84`, `…/pull/84`, or "the other repo"), or null. */
const otherPrReference = (text: string, current: number | undefined): string | null => {
    const spoken = text.match(/\b(?:the\s+)?(?:other|another|separate|sibling|upstream|downstream|infra|companion)\s+(?:repo|repository|pr|pull request|service|project)\b/i);
    if (spoken) return spoken[0];
    for (const match of text.matchAll(/(?:^|[^\w/&])((?:[\w.-]+\/[\w.-]+)?#(\d+))\b|\/pull\/(\d+)\b/g)) {
        const number = Number(match[2] ?? match[3]);
        if (!Number.isFinite(number) || number === current) continue;
        // A bare `#123` inside a hex colour or an HTML entity is not a PR (…`&#39;`, `#fff`): the \d+ and the guard above handle both.
        return (match[1] ?? match[0]).trim();
    }
    return null;
};

// ── the constitution's rules (lib/prReviewConstitution.ts) ───────────────────────────
// Added after the owner asked for a "never make the reviewer look stupid" constitution. Each
// rule below enforces a line of it that a machine CAN check; the rest is held by the model.

/** A sentence that opens with a summary or a verdict instead of the point. */
const SUMMARY_OPENER_RE =
    /(?:^|[.!?]\s+|\n\s*(?:[-*+]\s+)?)(?:overall\s*[,:—-]|overall\s+(?:this|the\s+(?:pr|change|patch|implementation|approach)|it|i|looks?|seems?|good|great|solid|nice|fine)\b|in\s+(?:summary|conclusion|short)\s*[,:—]|to\s+(?:summari[sz]e|sum\s+up|recap|conclude)\s*[,:—]|tl;?\s?dr\b|all\s+in\s+all\b|in\s+a\s+nutshell\b|bottom\s+line\s*[,:—]|long\s+story\s+short\b|on\s+the\s+whole\s*,|summary\s*[:—-])/i;

/** Throat-clearing: the first words should be the finding. */
const PREAMBLE_RE =
    /(?:^|[.!?]\s+|\n\s*(?:[-*+]\s+)?)(?:i\s+(?:just\s+)?(?:noticed|saw|spotted|found|wanted\s+to|want\s+to|would\s+like\s+to|think|feel|believe|guess|suppose|wonder|was\s+wondering)\b|i'd\s+like\s+to\b|i(?:'d|\s+would)\s+(?:suggest|recommend|consider|say|probably|maybe|prefer|argue|lean)\b|just\s+(?:a|an|wanted|want|noting|flagging|mentioning|pointing|checking|curious)\b|(?:a\s+)?(?:couple|few)\s+(?:of\s+)?(?:small\s+|quick\s+|minor\s+)?(?:things|notes|comments|thoughts|points|observations|nits)\b|quick\s+(?:note|thought|comment|question)\b|small\s+(?:note|thing|nit)\b|one\s+(?:small\s+|quick\s+|more\s+)?(?:thing|note)\b|heads[- ]up\b|fyi\b|btw\b|by\s+the\s+way\b|side\s+note\b|not\s+(?:sure|certain)\s+(?:if|whether|why|that)\b|(?:it(?:'s|\s+is)\s+)?(?:probably\s+|maybe\s+)?worth\s+(?:noting|mentioning|pointing\s+out|a\s+look)\b|it\s+might\s+be\s+worth\b|curious\s+(?:if|whether|why|about)\b|wondering\s+(?:if|whether|why)\b)/i;

/** Phrases that read as machine-written: refused. */
const AI_TELL_BLOCK_RE =
    /(?:^|[.!?]\s+|\n\s*(?:[-*+]\s+)?)(?:furthermore|moreover|additionally|in\s+addition)\s*[,:]|\b(?:it\s+should\s+be\s+noted|it\s+is\s+important\s+to\s+(?:note|remember|understand)|please\s+(?:note|be\s+aware)|delv(?:e|es|ed|ing)\s+(?:into|deeper))\b/i;
/** Words a colleague rarely writes: a warning. */
const AI_TELL_WARN_RE =
    /\b(?:utili[sz](?:e|es|ing)|leverag(?:e|es|ing)|robust(?:ness)?|comprehensive(?:ly)?|seamless(?:ly)?|ensure\s+that|in\s+order\s+to|best\s+practices?|streamlin(?:e|es|ing)|empower(?:s|ing)?|elevat(?:e|es|ing))\b/i;

/** Hedging: a finding is stated, or it stays in chat. */
const HEDGE_RE =
    /\b(?:maybe|perhaps|possibly|might\s+want\s+to|may\s+want\s+to|could\s+potentially|it\s+would\s+be\s+(?:nice|good|great|better)\s+(?:if|to)|would\s+be\s+(?:nice|good|great)\s+to|not\s+(?:100%\s+)?sure|kind\s+of|sort\s+of|probably\s+should|should\s+probably|i\s+guess|i\s+suppose)\b/i;

/** What a formatter, a linter or CI already enforces. */
const STYLE_NIT_RE =
    /\b(?:indent(?:ation)?|trailing\s+(?:white)?space|semicolons?|line[- ]length|import\s+order|sort(?:ed)?\s+imports|prettier|eslint|formatting|whitespace|blank\s+lines?|newline\s+at\s+(?:the\s+)?(?:end|eof)|naming\s+convention|camel\s?case|snake[_ ]case)\b/i;

/** Advice that fits any PR: "consider adding tests", "add docs". */
const GENERIC_ADVICE_RE =
    /\b(?:consider|maybe|perhaps|might\s+want\s+to|may\s+want\s+to|should|could|needs?\s+to|let'?s|please)\s+(?:also\s+)?(?:add(?:ing)?|writ(?:e|ing)|includ(?:e|ing))\s+(?:some\s+|more\s+|a\s+few\s+|unit\s+|integration\s+|better\s+)?(?:tests?|test\s+coverage|docs?|documentation|comments?|logging|logs?|error\s+handling|validation|jsdoc|docstrings?)\b(?!\s+(?:for|covering|that|to\s+cover|around|when|where))|(?:^|[.!?]\s+)add\s+(?:more\s+|some\s+)?(?:tests?|docs|documentation|comments|logging)\s*[.!]?\s*$/i;

/** A comment is a few plain sentences, not a report: labelled templates ("**Problem:** … **Fix:** …"). */
const LABELLED_TEMPLATE_RE =
    /\*\*\s*(?:problem|issue|fix|suggestion|suggested\s+fix|impact|why|severity|recommendation|summary|note|observation|finding|description|solution|explanation|rationale)s?\s*:?\s*\*\*\s*:?/gi;

/** Words that make a sentence a finding about the code. A finding goes on its line — never in the body. */
const DEFECT_WORD_RE =
    /\b(?:bugs?|breaks?|broken|crash(?:es|ed|ing)?|fails?|failing|failed|leaks?|leaking|races?|racy|deadlocks?|off-by-one|injection|vulnerab\w+|unsafe|insecure|incorrect(?:ly)?|wrong(?:ly)?|missing|forgot(?:ten)?|never\s+(?:called|used|closed|released|awaited)|dead\s+code|regress\w+|overflow\w*|unhandled|swallow\w*|throws?|undefined|n\+1|(?:doesn'?t|does\s+not|don'?t|do\s+not|won'?t|will\s+not|never)\s+(?:handle|check|validate|cover|close|release|guard|await|escape|sanitize|limit|retry)|(?:can|could|will|would|may|might)\s+(?:throw|fail|crash|leak|deadlock|break|error|500|corrupt|overflow|hang|block|return\s+(?:null|the\s+wrong|stale))|no\s+(?:check|validation|guard|index|lock|timeout|test)s?|without\s+(?:a\s+|an\s+|any\s+)?(?:check|guard|index|lock|transaction|validation|await|timeout)|race\s+condition|stale)\b/i;

const PATH_LINE_RE = /(?<![\w./-])[\w./-]+\.[A-Za-z]{1,6}:\d+\b|#L\d+\b/;

/** No review text is anywhere near this long (a comment is ~110 words, a body ~70): past it the length rule refuses
 *  the text before any other rule runs, so a runaway tool argument can never make the lint — which runs on the
 *  UI thread — scan megabytes. */
export const MAX_LINT_CHARS = 8000;

/** Backticked identifiers, lower-cased: what two texts share when they are about the same code. */
const identifiersOf = (text: string): Set<string> => {
    const set = new Set<string>();
    for (const match of text.matchAll(/`([^`\n]{3,80})`/g)) set.add(match[1].trim().toLowerCase());
    return set;
};

/** A sentence that ends in a question mark. Code is collapsed first, so a ternary or `a?.b` never counts. */
const questionSentences = (text: string): string[] => splitSentences(text).filter((sentence) => /\?["')\]’”]*\s*$/.test(sentence));

/** Inline code as plain words (`foo.bar()` → foo_bar), so two sentences about DIFFERENT identifiers do not
 *  look alike. The normal tokenizer collapses every `code` span into one token — right for comparing a
 *  comment with the page, wrong for "does this comment say the same thing twice". */
const codeAsWords = (text: string): string => text.replace(/`([^`\n]+)`/g, (_match, code: string) => ` ${code.replace(/[^A-Za-z0-9_]+/g, '_')} `);

/** Two sentences of the SAME text that make the same point. */
const repeatedSentences = (sentences: readonly string[]): [string, string] | null => {
    // Pairwise, so cap it: a text with more sentences than this is refused by the length rules anyway.
    if (sentences.length > 40) return null;
    const sets = sentences.map(tokensOf);
    for (let i = 0; i < sentences.length; i += 1) {
        for (let j = i + 1; j < sentences.length; j += 1) {
            const [a, b] = [sets[i], sets[j]];
            if (a.size < 4 || b.size < 4) continue;
            const [small, large] = a.size <= b.size ? [a, b] : [b, a];
            if (jaccard(a, b) >= 0.6 || (small.size >= 5 && containment(small, large) >= 0.8)) return [sentences[i], sentences[j]];
        }
    }
    return null;
};

/** Every rule id this file can emit. Pinned by prReviewLint.test.ts (the ids in the source and the ids the
 *  constitution says enforce it must all be listed here). */
export const LINT_RULE_IDS: readonly string[] = [
    'emoji', 'self-reference', 'process-narration', 'ci-status', 'environment', 'sha', 'own-comment-pointer', 'cross-pr-gate',
    'filler', 'tone', 'placeholder', 'verdict-only', 'body-length', 'body-structure', 'restates-pr', 'file-inventory',
    'restates-page', 'too-short', 'comment-length', 'restates-diff', 'process-artifact', 'duplicate',
    'summary-opener', 'preamble', 'ai-tell', 'repeats-itself', 'open-question', 'question-research', 'finding-in-body', 'body-repeats-comment',
    'comment-structure', 'style-nit', 'generic-advice', 'hedge', 'low-severity', 'comment-count', 'question-shape', 'stated-not-asked',
];

/** The rules that can only WARN: they never turn a comment down, they put a note on the approval card for the user
 *  to weigh. Every other id in LINT_RULE_IDS can refuse (some only in a review body, or only for the clear cases).
 *  prReviewLint.test.ts derives this from the source, so moving a rule between warn and block without updating the
 *  list fails the test. The Settings panel reads it to say honestly which constitution rules the app refuses and
 *  which it only flags. */
export const LINT_WARN_ONLY_IDS: readonly string[] = [
    'filler', 'tone', 'process-artifact', 'restates-diff', 'style-nit', 'generic-advice', 'hedge', 'low-severity', 'comment-count',
];

/** Rules both the review body and an inline comment answer to. */
const sharedRules = (full: string, narrative: string, scope: 'body' | 'comment', ctx: ReviewLintContext): LintIssue[] => {
    const out: LintIssue[] = [];
    const body = scope === 'body';

    const emoji = full.match(EMOJI_RE);
    if (emoji) {
        out.push(
            issue(
                'emoji',
                'block',
                'No emoji or check-mark glyphs in the text — they read as machine-written. (Each inline comment\'s 🛑 / ⬆️ / ❓ marker is added by the app from its severity: never type it.)',
                emoji[0],
            ),
        );
    }

    const self = firstMatch(narrative, SELF_REFERENCE_PATTERNS);
    if (self) out.push(issue('self-reference', 'block', 'Nothing may reveal the review was machine-written. Cut it.', self));

    const process = firstMatch(narrative, PROCESS_PATTERNS);
    if (process) {
        out.push(
            issue(
                'process-narration',
                'block',
                'Do not narrate your process ("I checked / ran / verified…"). State the behaviour instead: "This fails when X", not "I reproduced X".',
                process,
            ),
        );
    }

    // "health checks are green as soon as the port opens" is about the RUNTIME, not the PR's CI.
    const ciText = narrative.replace(/\bhealth[- ]?checks?\b/gi, 'healthprobe');
    const green = firstMatch(ciText, CI_GREEN_PATTERNS) ?? (body ? firstMatch(ciText, TESTS_GREEN_PATTERNS) : null);
    if (green) {
        out.push(
            issue(
                'ci-status',
                'block',
                'CI and check results are already shown on the PR page. Never restate them — cut this.',
                green,
            ),
        );
    }
    const red = firstMatch(ciText, CI_RED_PATTERNS);
    if (red) {
        out.push(
            issue(
                'ci-status',
                body ? 'block' : 'warn',
                body
                    ? 'A failing check is already visible on the page. Put the DIAGNOSIS on the line that causes it; do not announce the status.'
                    : 'The failing check is already visible on the page — keep only the diagnosis, not the announcement.',
                red,
            ),
        );
    }

    const envStrong = firstMatch(narrative, ENV_STRONG_PATTERNS);
    if (envStrong) {
        out.push(
            issue(
                'environment',
                'block',
                'Nothing about the reviewer\'s own machine or setup belongs in a review (local DB, installs, migrations, Docker). Local setup is table stakes, never a finding.',
                envStrong,
            ),
        );
    } else {
        const envWeak = firstMatch(narrative, ENV_WEAK_PATTERNS);
        if (envWeak) {
            out.push(
                issue(
                    'environment',
                    body ? 'block' : 'warn',
                    'This sounds like the reviewer\'s local setup. If it is a real property of the code, say it without "locally"/tooling words; otherwise cut it.',
                    envWeak,
                ),
            );
        }
    }

    const headSha = ctx.headSha?.toLowerCase();
    const shaMatches = full.match(SHA_TOKEN_RE) ?? [];
    for (const token of shaMatches) {
        const lower = token.toLowerCase();
        const isHead = Boolean(headSha) && lower.length >= 7 && headSha!.startsWith(lower);
        if (isHead || body) {
            out.push(
                issue(
                    'sha',
                    'block',
                    isHead
                        ? 'Never quote the PR\'s head commit SHA — the page already pins the review to it.'
                        : 'No commit hashes in a review body — the commits are on the page.',
                    token,
                ),
            );
            break;
        }
    }

    const pointer = firstMatch(narrative, OWN_COMMENT_POINTER_PATTERNS);
    if (pointer) {
        out.push(
            issue(
                'own-comment-pointer',
                body ? 'block' : 'warn',
                'Do not point at, count, or preview your own comments — they are right there on the page. Cut it.',
                pointer,
            ),
        );
    }

    const otherPr = otherPrReference(full, ctx.prNumber);
    const gateWord = otherPr ? firstMatch(narrative, [GATE_WORD_RE]) : null;
    const crossPr = firstMatch(narrative, CROSS_PR_PATTERNS);
    if (otherPr && gateWord && body) {
        // 2026-10: "…don't merge this until #84 is deployed" went into a review body on #85. The
        // user said it belongs on #84, or in chat — never in this review. In a COMMENT a mention
        // of another PR is legitimate ("this duplicates what #84 does"), so there it only warns.
        out.push(
            issue(
                'cross-pr-gate',
                'block',
                'A merge-order, deploy or dependency note about ANOTHER PR belongs on that PR, or in chat to the user — not in this review. Cut it.',
                otherPr,
            ),
        );
    } else if (crossPr || (otherPr && gateWord)) {
        out.push(
            issue(
                'cross-pr-gate',
                'warn',
                'A merge-order or deploy gate for ANOTHER PR belongs on that PR (or in chat to the user), not on this one.',
                crossPr ?? otherPr ?? undefined,
            ),
        );
    }

    const filler = firstMatch(narrative, FILLER_PATTERNS);
    if (filler) out.push(issue('filler', 'warn', 'Drop the pleasantries and sign-offs; say the finding.', filler));

    const tone = firstMatch(narrative, CONDESCENDING_PATTERNS);
    if (tone) {
        out.push(
            issue(
                'tone',
                'warn',
                'This can read as condescending. Talk about the code, not the person ("This needs…", not "You forgot…"; no "obviously/just/simply").',
                tone,
            ),
        );
    }

    const placeholder = full.match(PLACEHOLDER_RE) ?? narrative.match(UNFILLED_TEMPLATE_RE);
    if (placeholder) out.push(issue('placeholder', 'block', 'The text contains an unfilled or elided placeholder.', placeholder[0].trim()));

    // ── the constitution's rules ─────────────────────────────────────────────────────
    const summary = narrative.match(SUMMARY_OPENER_RE);
    if (summary) {
        out.push(
            issue(
                'summary-opener',
                'block',
                'Do not open with a summary or a verdict ("Overall…", "In summary…"). The first words are the finding.',
                summary[0].replace(/^[.!?\s\-*+]+/, ''),
            ),
        );
    }
    const preamble = narrative.match(PREAMBLE_RE);
    if (preamble) {
        out.push(
            issue(
                'preamble',
                'block',
                'Start with the point. No "I noticed / I think / just a few notes / worth noting / heads-up" — state the finding.',
                preamble[0].replace(/^[.!?\s\-*+]+/, ''),
            ),
        );
    }
    const aiTell = narrative.match(AI_TELL_BLOCK_RE);
    if (aiTell) {
        out.push(
            issue(
                'ai-tell',
                'block',
                'This reads as machine-written ("Furthermore…", "please note", "it should be noted"). Say it the way a colleague would.',
                aiTell[0].replace(/^[.!?\s\-*+]+/, ''),
            ),
        );
    } else {
        const soft = narrative.match(AI_TELL_WARN_RE);
        if (soft) out.push(issue('ai-tell', 'warn', `"${soft[0]}" is a word a colleague rarely writes — say it plainly.`, soft[0]));
    }
    const questions = questionSentences(full);
    if (questions.length > 0) {
        out.push(
            issue(
                'open-question',
                body ? 'block' : 'warn',
                body
                    ? 'Put a genuinely necessary clarifying question on the exact diff line it concerns, with its research note. The review body stays empty by default.'
                    : 'Clarifying question: the approval card must include concrete research showing where you looked and why the code cannot answer it. Never ask lazily.',
                questions[0],
            ),
        );
    }
    const again = repeatedSentences(splitSentences(codeAsWords(full)));
    if (again) out.push(issue('repeats-itself', 'block', 'This says the same thing twice. Say it once.', again[1]));

    return out;
};

const visibleTokenSets = (ctx: ReviewLintContext): Array<{ source: VisibleSource; tokens: Set<string>; item: VisibleText }> =>
    ctx.visible.map((item) => ({ source: item.source, tokens: tokensOf(item.text), item }));

const label = (item: VisibleText): string => {
    const who = item.author ? `@${item.author}` : 'someone';
    switch (item.source) {
        case 'description':
            return 'the PR description';
        case 'commit':
            return 'a commit message';
        case 'inline':
            return `${who}'s comment${item.path ? ` on ${item.path}${item.line ? `:${item.line}` : ''}` : ''}`;
        case 'review':
            return `${who}'s review`;
        default:
            return `${who}'s comment on the PR`;
    }
};

const clipSentence = (sentence: string): string => (sentence.length > 90 ? `${sentence.slice(0, 90)}…` : sentence);

/**
 * Lint a REVIEW BODY. The default body is empty (and passes): the verdict is the
 * badge and the findings are the inline comments. A body is only for a fact the
 * author does not already know that no line can carry — so it is capped at three
 * short sentences, and anything the page already says is refused.
 */
export const lintReviewBody = (body: string, ctx: ReviewLintContext): LintIssue[] => {
    const text = String(body ?? '').trim();
    if (!text) return [];
    if (text.length > MAX_LINT_CHARS) {
        return [issue('body-length', 'block', `A review body is at most ${BODY_MAX_SENTENCES} sentences / ${BODY_MAX_WORDS} words — this is ${text.length} characters. Leave the body empty and put each finding on its line.`)];
    }
    const narrative = narrativeOf(text);
    const out = sharedRules(text, narrative, 'body', ctx);

    if (VERDICT_ONLY_RE.test(text)) {
        out.push(
            issue(
                'verdict-only',
                'block',
                'A body that only restates the verdict adds nothing — the review badge already says it. Leave the body empty.',
                text,
            ),
        );
    }

    const sentences = splitSentences(text);
    const words = countWords(text);
    if (sentences.length > BODY_MAX_SENTENCES || words > BODY_MAX_WORDS) {
        out.push(
            issue(
                'body-length',
                'block',
                `A review body is at most ${BODY_MAX_SENTENCES} sentences / ${BODY_MAX_WORDS} words (this is ${sentences.length} sentences / ${words} words). Put each finding on its line as an inline comment, keep the rest in chat, and leave the body empty unless it carries a fact the author does not know.`,
            ),
        );
    }

    const heading = text.match(HEADING_RE) ?? text.match(RULE_LINE_RE) ?? text.match(BOLD_HEADING_RE) ?? text.match(TABLE_RE);
    if (heading) out.push(issue('body-structure', 'block', 'No headings, tables, rules or section labels in a review body — it is a sentence or two, not a report.', heading[0]));
    const bullets = text.match(BULLET_RE)?.length ?? 0;
    if (bullets > 3) out.push(issue('body-structure', 'block', `A review body does not need ${bullets} bullets — keep at most three short ones, or better, none.`));

    const restates = narrative.match(RESTATES_PR_RE) ?? narrative.match(BODY_DESCRIBES_DIFF_RE);
    if (restates) out.push(issue('restates-pr', 'block', 'Do not summarise what the PR does — the author wrote that and the diff shows it.', restates[0]));

    const mentioned = new Set<string>();
    const lowered = text.toLowerCase();
    for (const path of ctx.filePaths) {
        const lowerPath = path.toLowerCase();
        const name = baseName(path).toLowerCase();
        if (lowered.includes(lowerPath) || (name.includes('.') && name.length >= 4 && lowered.includes(name))) mentioned.add(path);
    }
    const inventory = narrative.match(/\b\d+\s+files?\s+(?:changed|touched|modified|updated)\b/i);
    if (mentioned.size >= 3 || inventory) {
        out.push(
            issue(
                'file-inventory',
                'block',
                'Do not list or count the changed files — the Files tab does that. Name a file only inside the finding it belongs to.',
                inventory?.[0] ?? [...mentioned].slice(0, 3).join(', '),
            ),
        );
    }

    // 🔴 A body is not for findings. A problem with specific code goes inline on its line and is
    // never mentioned again in the body (one file or one line is enough to make it a finding).
    if (!(mentioned.size >= 3 || inventory)) {
        const pathLine = text.match(PATH_LINE_RE);
        if (mentioned.size >= 1 || pathLine) {
            out.push(
                issue(
                    'finding-in-body',
                    'block',
                    'A review body does not point at code: anything about a specific file or line is an inline comment on that line. Cut it from the body.',
                    pathLine?.[0] ?? [...mentioned][0],
                ),
            );
        }
    }
    const defect = narrative.match(DEFECT_WORD_RE);
    if (defect) {
        out.push(
            issue(
                'finding-in-body',
                'block',
                'A problem with the code is a finding: it goes inline on its line, and is never repeated in the body. If no line carries it, leave it out of the review.',
                defect[0],
            ),
        );
    }
    // …and a body never repeats an inline comment staged in the same review.
    if (ctx.staged && ctx.staged.length > 0) {
        const staged = ctx.staged.map((entry) => ({ entry, tokens: tokensOf(entry.text), ids: identifiersOf(entry.text) }));
        let repeated: StagedLike | undefined;
        let excerpt = '';
        for (const sentence of sentences) {
            const tokens = tokensOf(sentence);
            if (tokens.size < 3) continue;
            const found = staged.find((s) => containment(tokens, s.tokens) >= 0.6 || sameFinding(tokens, s.tokens, 0.4));
            if (found) {
                repeated = found.entry;
                excerpt = clipSentence(sentence);
                break;
            }
        }
        if (!repeated) {
            const bodyIds = identifiersOf(text);
            for (const s of staged) {
                const shared = [...bodyIds].find((id) => s.ids.has(id));
                if (shared) {
                    repeated = s.entry;
                    excerpt = shared;
                    break;
                }
            }
        }
        if (repeated) {
            out.push(
                issue(
                    'body-repeats-comment',
                    'block',
                    `The body repeats your inline comment on ${repeated.path}:${repeated.line}. Say it once, on its line, and leave the body empty.`,
                    excerpt,
                ),
            );
        }
    }

    // Each sentence against everything the reader can already see.
    const seen = visibleTokenSets(ctx);
    for (const sentence of sentences) {
        const tokens = tokensOf(sentence);
        if (tokens.size < 5) continue;
        const hit = seen.find((entry) => containment(tokens, entry.tokens) >= 0.85);
        if (hit) {
            out.push(
                issue(
                    'restates-page',
                    'block',
                    `This repeats ${label(hit.item)}, which every reader can already see. Cut it unless you are CONTRADICTING it.`,
                    clipSentence(sentence),
                ),
            );
            break;
        }
    }
    return out;
};

export interface StagedLike {
    id: string;
    path: string;
    line: number;
    text: string;
    /** blocking | high | medium | low | question — reaches the PR only as the comment's marker. */
    severity?: string;
}

export interface InlineLintInput {
    text: string;
    path: string;
    line: number;
    /** Other comments already staged in this draft (excluding the one being edited). */
    otherStaged: readonly StagedLike[];
    /** The severity the model gave it. `question` must ask and the others must not (it picks the posted
     *  marker); a `low` one is a nit — warned about, never refused. */
    severity?: string;
    /** Required for a question: concrete sources actually checked and the
     *  unresolved ambiguity. Private to the reviewer and approval card. */
    research?: string;
}

/**
 * Lint ONE inline comment. A comment is a single finding: what is wrong (with the
 * trigger), why it matters, the fix — a few sentences, plain words. It must not
 * repeat a comment anyone has already made, nor restate the PR description.
 */
export const lintInlineComment = (input: InlineLintInput, ctx: ReviewLintContext): LintIssue[] => {
    const text = String(input.text ?? '').trim();
    if (text.length > MAX_LINT_CHARS) {
        return [issue('comment-length', 'block', `A comment is one finding in at most ${COMMENT_MAX_SENTENCES} sentences / ${COMMENT_MAX_WORDS} words — this is ${text.length} characters. Cut it to what is wrong, when it happens, and the fix.`)];
    }
    const narrative = narrativeOf(text);
    const out: LintIssue[] = [];
    const words = countWords(text);

    if (words < COMMENT_MIN_WORDS || (words < 4 && LOW_VALUE_COMMENT_RE.test(text))) {
        out.push(issue('too-short', 'block', 'Say what is wrong, when it happens, and the fix — a bare fragment is not a review comment.', text));
        return out;
    }
    out.push(...sharedRules(text, narrative, 'comment', ctx));

    // 🔎 The severity says what the comment IS — the posted marker (🛑 / ⬆️ / ❓) comes from it — so it has to
    // match the text: a question for the author asks, a finding is stated (owner, 2026-12-11: a reviewer that asks
    // what it could have looked up is the failure, not a style choice).
    const asks = questionSentences(text);
    if (input.severity === 'question' && asks.length === 0) {
        out.push(
            issue(
                'question-shape',
                'block',
                'Severity "question" is for a question to the PR\'s author, and this asks nothing. If you can state it, it is a finding: stage it as blocking, or high / medium / low. If only the author can answer it, ask it — one question, ending in "?".',
                text,
            ),
        );
    }
    if (asks.length > 0 && input.severity !== undefined && input.severity !== 'question') {
        out.push(
            issue(
                'stated-not-asked',
                'block',
                'This asks a question, so it is not a finding. Answer it yourself first — the code, its callers and consumers (other folders too), the description, existing comments, docs, history, related PRs — then state the finding, or drop it. Only when the author alone can answer it: severity "question", with a research note.',
                asks[0],
            ),
        );
    }
    if (asks.length > 0) {
        const research = input.research?.trim() ?? '';
        const sources = new Set(
            (research.match(/\b(?:pr description|description|existing comments?|comments?|surrounding code|code|diff|callers?|consumers?|documentation|docs|git history|history|tests?|schema|migration)\b/gi) ?? [])
                .map((source) => source.toLowerCase().replace(/^pr /, '').replace(/s$/, '')),
        );
        if (research.length > 1200 || countWords(research) < 12 || sources.size < 2) {
            out.push(
                issue(
                    'question-research',
                    'block',
                    'This question needs a research note: name at least two concrete kinds of sources you actually checked (for example the PR description and callers) and explain the exact ambiguity that remains. Read first; never ask to avoid investigating.',
                    research || text,
                ),
            );
        }
    }

    const sentences = splitSentences(text);
    if (sentences.length > COMMENT_MAX_SENTENCES || words > COMMENT_MAX_WORDS) {
        out.push(
            issue(
                'comment-length',
                'block',
                `A comment is one finding in at most ${COMMENT_MAX_SENTENCES} sentences / ${COMMENT_MAX_WORDS} words (this is ${sentences.length} / ${words}). Cut the background; keep what is wrong, when it happens, and the fix. Two findings are two comments.`,
            ),
        );
    } else if (sentences.length > COMMENT_SOFT_SENTENCES || words > COMMENT_SOFT_WORDS) {
        out.push(
            issue(
                'comment-length',
                'warn',
                `This is long for a review comment (${sentences.length} sentences / ${words} words); the best ones are two or three sentences.`,
            ),
        );
    }

    const restates = narrative.match(RESTATES_PR_RE);
    if (restates) out.push(issue('restates-pr', 'warn', 'Do not describe what the change does — say what is wrong with it.', restates[0]));
    const diffRestate = narrative.match(DIFF_RESTATE_RE);
    if (diffRestate) out.push(issue('restates-diff', 'warn', 'The diff already shows what the line does — say what is wrong with it.', diffRestate[0]));

    if (PROCESS_ARTIFACT_PATH_RE.test(input.path)) {
        out.push(
            issue(
                'process-artifact',
                'warn',
                `${input.path} looks like a planning/status/process file. Comment on it only when the document itself is wrong — never on a status line that CI or the PR has already overtaken.`,
            ),
        );
    }

    // 🔴 On the PROSE only: inside a ```suggestion fence a `# comment`, a `---` or a `| a | b |` line is CODE
    // (Python, YAML, shell…), and refusing it would make a legitimate suggestion unpostable.
    const prose = text.replace(FENCE_RE, ' ');
    const structure = prose.match(HEADING_RE) ?? prose.match(TABLE_RE) ?? prose.match(RULE_LINE_RE) ?? prose.match(BOLD_HEADING_RE);
    const labels = prose.match(LABELLED_TEMPLATE_RE)?.length ?? 0;
    if (structure || labels >= 2) {
        out.push(
            issue(
                'comment-structure',
                'block',
                'A comment is a few plain sentences — no headings, tables, rules or "**Problem:** / **Fix:**" templates. Say it the way you would to the author.',
                (structure?.[0] ?? prose.match(LABELLED_TEMPLATE_RE)?.[0] ?? '').trim(),
            ),
        );
    } else if (labels === 1) {
        out.push(issue('comment-structure', 'warn', 'Drop the bold label ("**Note:**"); a comment is plain sentences.', prose.match(LABELLED_TEMPLATE_RE)?.[0]));
    }
    const styleNit = narrative.match(STYLE_NIT_RE);
    if (styleNit) {
        out.push(issue('style-nit', 'warn', 'A formatter or linter should catch this — skip it unless CI does not enforce it.', styleNit[0]));
    }
    const generic = narrative.match(GENERIC_ADVICE_RE);
    if (generic) {
        out.push(issue('generic-advice', 'warn', 'This advice would fit any PR ("add tests", "add docs"). Say what is untested or undocumented HERE, or drop it.', generic[0].trim()));
    }
    const hedge = narrative.match(HEDGE_RE);
    if (hedge) {
        out.push(issue('hedge', 'warn', 'Say it plainly: either it is a verified finding (state it) or it is not posted. No "maybe / perhaps / not sure".', hedge[0]));
    }
    if (input.severity === 'low') {
        out.push(
            issue(
                'low-severity',
                'warn',
                'Low severity — a nit. The author may read a pile of nits as nitpicking: leave it out unless the user asked for nits.',
            ),
        );
    }

    const tokens = tokensOf(text);
    if (tokens.size >= 4) {
        for (const prior of input.otherStaged) {
            if (sameFinding(tokens, tokensOf(prior.text), 0.6)) {
                out.push(
                    issue(
                        'duplicate',
                        'block',
                        `This says the same thing as the comment you already staged on ${prior.path}:${prior.line}. One comment per finding — merge them or drop one.`,
                        clipSentence(text),
                    ),
                );
                break;
            }
        }
        for (const entry of visibleTokenSets(ctx)) {
            const { item } = entry;
            const samePlace = item.source === 'inline' && item.path === input.path;
            const similar = samePlace
                ? sameFinding(tokens, entry.tokens, 0.5)
                : item.source === 'inline' || item.source === 'review' || item.source === 'conversation'
                  ? sameFinding(tokens, entry.tokens, 0.7)
                  : tokens.size >= 8 && containment(tokens, entry.tokens) >= 0.85;
            if (similar) {
                out.push(
                    issue(
                        'duplicate',
                        'block',
                        item.source === 'description' || item.source === 'commit'
                            ? `This repeats ${label(item)}, which the author wrote and everyone can see. Say something it does not.`
                            : `${label(item)} already says this. Never repeat a comment — anyone's. Drop it, or add only what is new.`,
                        clipSentence(text),
                    ),
                );
                break;
            }
        }
    }
    return out;
};

/** Do these two comments make the same point? Token overlap, either way round:
 *  near-identical text (Jaccard), or a shorter comment that a longer one already
 *  contains (a rewording of the same finding). */
export const sameFinding = (a: Set<string>, b: Set<string>, jaccardAt = 0.6): boolean => {
    if (a.size < 4 || b.size < 4) return false;
    if (jaccard(a, b) >= jaccardAt) return true;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    return small.size >= 8 && containment(small, large) >= 0.75;
};

/** More inline comments than this reads as nitpicking. "Zero to four is normal" (the prompt's words). */
export const COMMENT_COUNT_WARN = 5;

/** The checks that need the WHOLE review at once (a single comment cannot know how many there are). */
export const lintReviewSet = (staged: readonly StagedLike[]): LintIssue[] =>
    staged.length > COMMENT_COUNT_WARN
        ? [
              issue(
                  'comment-count',
                  'warn',
                  `${staged.length} inline comments — a long review gets skimmed, and the author notices the nits. Keep the ones that matter (zero to four is normal) and leave the rest in chat.`,
              ),
          ]
        : [];

export const hasBlocking = (issues: readonly LintIssue[]): boolean => issues.some((entry) => entry.severity === 'block');

export const blockingOf = (issues: readonly LintIssue[]): LintIssue[] => issues.filter((entry) => entry.severity === 'block');

/** The issues as lines the model can act on. */
export const formatIssues = (issues: readonly LintIssue[]): string =>
    issues
        .map((entry) => `- [${entry.severity === 'block' ? 'MUST FIX' : 'warning'}] ${entry.message}${entry.excerpt ? ` — "${entry.excerpt}"` : ''}`)
        .join('\n');
