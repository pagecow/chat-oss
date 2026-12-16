// redact.ts — the shared secret redactor (postmortem card 10).
//
// WHY THIS EXISTS: the two-day OpenCode terminal-freeze hunt exported a
// transcript that contained the Apple notarization app-specific password,
// captured by a `ps eww`-style env dump the agent ran as a tool. The value
// landed in the conversation DB, in every later replay, and in the exported
// transcript, and had to be redacted BY HAND. Every tool-result text now
// passes through `redactSecrets()` at the ONE place the Code engine creates
// it (the `toolResult` verb in useChat.ts) — BEFORE the row is written
// — and the whole-thread export ("Copy chat") runs it again as defense in
// depth for conversations persisted before the write-path hook existed.
//
// 🔴 WHAT IT MUST NEVER TOUCH: PTY blob storage / base64 terminal chunks /
// byte-exact fixture data. It is applied to TOOL-RESULT TEXT ONLY (and the
// exported markdown), never to the terminal byte stream. Two properties make
// it structurally safe for base64 lines anyway (belt + suspenders):
//   • `:` and mid-line `=` are impossible in valid base64 (only trailing
//     padding), and the env-assignment separator refuses to cross a newline —
//     so an assignment match inside a base64 line can't happen.
//   • token shapes containing `-`/`_` (ghp_, xox-, sk-) can never occur inside
//     standard-base64 runs (those chars aren't in the alphabet), and AKIA
//     requires a non-base64 character on BOTH sides.
//
// FALSE-POSITIVE CONTROL is the design constraint: ordinary text (env dumps
// of PATH/HOME/ANDROID_HOME, pagination cursors, versions) must pass through
// byte-identical. That is enforced four ways: known-name suffixes only
// (*_PASSWORD / *_API_KEY / *_SECRET / *_TOKEN / *_ACCESS_KEY / *_SECRET_KEY
// / *_PASSWD), value plausibility (length + not purely numeric + not a
// ${VAR} reference + not a path), a small denylist of benign names that
// merely LOOK like secrets (pagination `NEXT_TOKEN`, …), and — because the
// redactor sits on the Code engine's tool-result path, where most text is
// SOURCE CODE and `token`/`secret`/`password` are everyday identifiers —
// a code-shape control on bare values: `const token = nextToken();`,
// `token: TokenType;`, `SECRET_KEY = os.environ.get("SECRET_KEY")` and
// `Token = Union[str, bytes]` are expressions and type annotations, not
// credentials, and must reach the model byte-identical (a redaction marker
// in place of code is corrupted code the model may write back to disk).
// Prefer a missed short secret over corrupting normal output — a false
// positive destroys information for every future reader of the transcript;
// a false negative only leaks if the user also shares the transcript
// elsewhere.
//
// Keep this module dependency-free and importable outside Vite (plain
// `npx tsx src/lib/redact.test.ts` must keep working).

/** Marker every redaction emits. `kind` names WHAT was removed (never the value). */
export const redactionMarker = (kind: string): string => `[REDACTED:${kind}]`;

// ── 1. PEM private-key blocks ────────────────────────────────────────────────
// `-----BEGIN RSA PRIVATE KEY-----` … `-----END PRIVATE KEY-----`. PUBLIC keys
// and CERTIFICATE blocks must pass through untouched (they are not secrets and
// appear in transcripts all the time), so the alternation is deliberately
// anchored on the literal `PRIVATE KEY` in both fences.
const PEM_PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9-]+ )*PRIVATE KEY-----[\s\S]{0,20000}?-----END (?:[A-Z0-9-]+ )*PRIVATE KEY-----/g;

// ── 2. Bearer JWTs ───────────────────────────────────────────────────────────
// `Authorization: Bearer <header>.<payload>.<sig>` — three dot-separated
// base64url segments of ≥ 10 chars each is the "jwt-ish" shape. The word
// itself is kept; only the credential goes.
const BEARER_JWT = /(^|[^A-Za-z0-9_.-])(Bearer[ \t]+)([A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

// ── 3. AWS access keys ───────────────────────────────────────────────────────
// `AKIA` + 16 [0-9A-Z] = exactly 20 chars. The boundary guards (a non-base64
// character on both sides) mean a match inside a valid base64 line is only
// possible if the ENTIRE 20-char line is AKIA+16 — see the header note.
const AWS_ACCESS_KEY = /(^|[^A-Za-z0-9+/=])(AKIA[0-9A-Z]{16})(?![A-Za-z0-9+/=])/g;

// ── 4. GitHub tokens ─────────────────────────────────────────────────────────
// ghp_/gho_/ghu_/ghs_/ghr_ (classic, alnum body) and github_pat_ (fine-grained).
// `_` never occurs in standard base64, so these cannot corrupt a base64 stream.
const GITHUB_TOKEN_CLASSIC = /(^|[^A-Za-z0-9_])gh[poousr]_[A-Za-z0-9]{20,}/g;
const GITHUB_TOKEN_FINEGRAINED = /(^|[^A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g;

// ── 5. Slack tokens ──────────────────────────────────────────────────────────
// xoxb-/xoxa-/xoxp-/xoxr-/xoxs- … `-` never occurs in standard base64.
const SLACK_TOKEN = /(^|[^A-Za-z0-9-])xox[baers]-[0-9A-Za-z-]{10,}/g;

// ── 6. OpenAI-style keys ─────────────────────────────────────────────────────
// `sk-…` (also sk-proj-/sk-ant-…). The leading boundary must reject word
// characters AND `-`/`_`, or prose like "task-identification" would match.
const OPENAI_KEY = /(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g;

// ── 7. Env-style assignments ─────────────────────────────────────────────────
// `NAME=value` (ps env dumps, .env files), `NAME: value` (YAML), quoted
// shell/YAML values, and JSON keys (`"api_key": "..."` — the optional quote in
// the separator bridges the key's closing quote). Case-insensitive, NAME
// ending in a credential suffix; dotted config names
// (`spring.datasource.password`) are included via the `.` in the name class.
// The separator `[ \t]*…[:=][ \t]*` deliberately does NOT cross newlines: a
// base64 line's trailing `=` padding can then never pair with the next line's
// content.
const NAME_SUFFIX = '(?:PASSWORD|PASSWD|API_KEY|ACCESS_KEY|SECRET_KEY|SECRET|TOKEN)';
const ENV_ASSIGNMENT = new RegExp(
    `(^|[^A-Za-z0-9_])` + // 1: leading boundary
        `((?:[A-Za-z_][A-Za-z0-9_.]*)?${NAME_SUFFIX})` + // 2: the NAME as written (bare `api_key` has no prefix)
        `([ \\t]*["']?[ \\t]*[:=][ \\t]*)` + // 3: separator (preserved verbatim)
        `(?:"([^"\\n]{6,})"|'([^'\\n]{6,})'|(\\S{8,}))`, // 4/5: quoted values, 6: bare
    'gi',
);

// Names that merely LOOK like credentials. Pagination cursors (AWS `NextToken`,
// GitHub `page_token`) are opaque but NOT secrets, and the model sometimes
// needs to echo one back; redacting them would corrupt ordinary API output.
const BENIGN_NAME_DENYLIST = new Set([
    'next_token',
    'nexttoken',
    'page_token',
    'pagetoken',
    'continuation_token',
    'continuationtoken',
]);

/** An env-style NAME — ALL-CAPS with digits/underscores/dots (`APPLE_PASSWORD`,
 *  `AWS_SECRET_ACCESS_KEY`): the shape of a shell env dump or a `.env` file. */
const ENV_STYLE_NAME = /^[A-Z][A-Z0-9_.]*$/;
/** A bare identifier or dotted member path (`token_value`, `process.env.SECRET`,
 *  `refreshToken`): the shape of a code REFERENCE, never of credential material. */
const IDENTIFIER_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;
/** A CamelCase type name (`TokenType`, `Uint8Array`, `CancellationToken`, `Token[]`)
 *  — the value slot of a TypeScript/Rust/Python type annotation. */
const TYPE_NAME_SHAPE = /^[A-Z][A-Za-z0-9_]*(?:\[\])?$/;
/** Code punctuation no env/YAML/JSON credential value carries but every call,
 *  index, generic, or object literal does: `nextToken()`, `tokens[i]`,
 *  `{"type": "string"}`, `Token<'a>`. */
const CODE_PUNCTUATION = /[()[\]{}<>]/;

/** The context an env-assignment match was found in. */
interface AssignmentContext {
    /** The NAME as written (`APPLE_PASSWORD`, `self.token`, `api_key`). */
    name: string;
    /** The separator as written (`=`, ` = `, `: `, `": "`). */
    separator: string;
    /** Was the value a quoted string literal? */
    quoted: boolean;
}

/** Would this VALUE, in a `*_PASSWORD`-style slot, plausibly BE the secret? */
const plausibleSecretValue = (value: string, ctx: AssignmentContext): boolean => {
    // Already redacted (idempotency: the export pass re-runs over tool results
    // that were redacted at write time — the marker must survive intact).
    if (value.startsWith('[REDACTED:')) return false;
    // Pure numbers/versions: MAX_TOKEN=4096, MAX_TOKENS="128000" (the name
    // suffix matches `MAX_TOKEN`; the value shape is what saves it).
    if (/^[\d.,]+$/.test(value)) return false;
    // Variable references, not literals: PASSWORD=${DB_PASS}, PASSWORD=%ENV%
    if (value.startsWith('$') || value.startsWith('%')) return false;
    // Filesystem paths: a config like `SECRET_KEY=./keys/staging` names a
    // FILE, not the key material.
    if (/^~\/|^\.{1,2}\//.test(value) || value.startsWith('/')) return false;
    // A quoted string literal in a secret-named slot is plausibly the secret
    // (`"api_key": "abcdefgh12345678"`, `export APPLE_PASSWORD="…"`).
    if (ctx.quoted) return true;

    // ── Bare (unquoted) values: tell CREDENTIAL MATERIAL from CODE ──────────
    // Tool results are mostly source code, where `token`, `secret` and
    // `password` are everyday identifiers (lexers, auth code, type
    // annotations). A false positive here hands the model
    // `const token = [REDACTED:env:token]` in place of `const token = nextToken();`
    // — corrupted code it may write straight back to disk. So a bare value
    // is plausible only when it is NOT code-shaped.
    let v = value;
    if (v.endsWith(';')) return false; // statement terminator: code
    if (v.endsWith(',')) v = v.slice(0, -1); // object-literal field / YAML flow item
    if (CODE_PUNCTUATION.test(v)) return false; // call / index / generic / brace
    // ALL-CAPS env names (`DB_PASSWORD=hunter2secret`) and no-whitespace
    // `name=value` assignments (env dumps, .env, .properties, CLI flags) are
    // config, not code — any remaining bare value is plausible there.
    if (ENV_STYLE_NAME.test(ctx.name) || ctx.separator === '=') return true;
    // Code-style `name = value` / `name: value` with a lower/camel-case name:
    // a CamelCase value is a type annotation, and a digit-free identifier or
    // member path is a reference — only a value with digits or punctuation
    // reads as a literal credential (`apple_password: abcd-efgh-ijkl-mnop`,
    // `password: hunter2secret`).
    if (TYPE_NAME_SHAPE.test(v)) return false;
    if (IDENTIFIER_SHAPE.test(v) && !/\d/.test(v)) return false;
    return true;
};

/**
 * Redact known secret shapes from text. Pure, synchronous, dependency-free,
 * idempotent (redacting its own output is a no-op). Never throws — worst case
 * it returns the input unchanged.
 */
export function redactSecrets(text: string): string {
    if (typeof text !== 'string' || text.length === 0) return text;
    try {
        let out = text;
        // PEM blocks first: wholesale, so their base64 body can never feed a
        // later pattern.
        out = out.replace(PEM_PRIVATE_KEY, redactionMarker('private-key'));
        out = out.replace(BEARER_JWT, (_m, boundary: string, bearerPrefix: string) => `${boundary}${bearerPrefix}${redactionMarker('bearer-jwt')}`);
        out = out.replace(AWS_ACCESS_KEY, (_m, boundary: string) => `${boundary}${redactionMarker('aws-access-key')}`);
        out = out.replace(GITHUB_TOKEN_CLASSIC, (_m, boundary: string) => `${boundary}${redactionMarker('github-token')}`);
        out = out.replace(GITHUB_TOKEN_FINEGRAINED, (_m, boundary: string) => `${boundary}${redactionMarker('github-token')}`);
        out = out.replace(SLACK_TOKEN, (_m, boundary: string) => `${boundary}${redactionMarker('slack-token')}`);
        out = out.replace(OPENAI_KEY, (_m, boundary: string) => `${boundary}${redactionMarker('openai-key')}`);
        out = out.replace(ENV_ASSIGNMENT, (match, boundary: string, name: string, separator: string, dq?: string, sq?: string, bare?: string) => {
            const value = dq ?? sq ?? bare ?? '';
            if (BENIGN_NAME_DENYLIST.has(name.toLowerCase().replace(/_/g, ''))) return match;
            if (!plausibleSecretValue(value, { name, separator, quoted: bare === undefined })) return match;
            return `${boundary}${name}${separator}${redactionMarker(`env:${name}`)}`;
        });
        return out;
    } catch {
        // A redactor must never break the tool result it is protecting.
        return text;
    }
}