// Unit tests for lib/redact.ts — the shared secret redactor (postmortem card 10).
//
// Run: npx tsx src/lib/redact.test.ts
//
// The fixture set is built from the card's REAL incident, with FAKE values
// everywhere: the two-day terminal-freeze hunt leaked the Apple notarization
// app-specific password because a `ps eww`-style env dump the Code agent ran as
// a tool result went into the conversation DB and the exported transcript
// untouched. These tests pin the exact shape that leaked, the false-positive
// controls that keep ordinary env dumps readable, and the byte-exactness
// invariants for PTY blob storage (which the redactor must NEVER corrupt —
// it is only ever applied to tool-result text and exported markdown, but it
// must be provably unable to mangle a base64 chunk even if handed one).

import { redactSecrets, redactionMarker } from './redact';

let failures = 0;
let checks = 0;
const check = (condition: boolean, message: string): void => {
    checks += 1;
    if (condition) {
        console.log(`  \u2713 ${message}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${message}`);
    }
};

// ── FAKE fixtures only ─────────────────────────────────────────────────────
// None of these values is real. The shapes are realistic on purpose: the
// redactor must catch what actually shows up in `ps` output, not toy data.
const FAKE_APPLE_PASSWORD = 'abcd-efgh-ijkl-mnop'; // app-specific-password shape, invented
const FAKE_GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, 36)}`;
const FAKE_GITHUB_PAT = `github_pat_${'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'.slice(0, 40)}`;
const FAKE_AWS_KEY = `AKIA${'IOSFODNN7EXAMPLE'.slice(0, 16)}`; // the canonical AWS doc example key
const FAKE_AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'; // canonical AWS doc example secret
const FAKE_SLACK_TOKEN = `xoxb${'-'}012345678901234567-012345678901234567-abcdefghijklmnopqrstuv`; // assembled at runtime so secret scanners don't flag the fixture
const FAKE_OPENAI_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCDEFGHIJ';
const FAKE_JWT =
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.R8G1SFlKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw';
const FAKE_PEM = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIICXAIBAAKBgQC0123456789abcdef+/ABCDEFGHIJKLMNOP',
    'QRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/A',
    '-----END RSA PRIVATE KEY-----',
].join('\n');
const FAKE_CERT = [
    '-----BEGIN CERTIFICATE-----',
    'MIIDdzCCAl+gAwIBAgIEZZZZZzANBgkqhkiG9w0BAQsFADBs',
    '-----END CERTIFICATE-----',
].join('\n');

// The exact shape from the incident: a `ps eww` env-dump line (run as a
// run_command tool result) carrying the notarization password among ordinary
// env vars.
const PS_ENV_DUMP_LINE =
    `  1234 ttys001    0:00.42 /bin/sh USER=tjm PATH=/usr/bin:/bin:/usr/sbin:/sbin ` +
    `APPLE_PASSWORD=${FAKE_APPLE_PASSWORD} HOME=/Users/tjm ` +
    `ANDROID_HOME=/Users/tjm/Library/Android/sdk XPC_SERVICE_NAME=0`;

console.log('redactSecrets — the incident shape: a ps env dump with APPLE_PASSWORD');
{
    const out = redactSecrets(PS_ENV_DUMP_LINE);
    check(out.includes(`APPLE_PASSWORD=${redactionMarker('env:APPLE_PASSWORD')}`), 'the APPLE_PASSWORD value is replaced by a named marker');
    check(!out.includes(FAKE_APPLE_PASSWORD), 'the fake password value is gone');
    check(out.includes('USER=tjm'), 'USER=tjm survives (short, non-secret)');
    check(out.includes('PATH=/usr/bin:/bin:/usr/sbin:/sbin'), 'PATH passes through untouched');
    check(out.includes('HOME=/Users/tjm'), 'HOME passes through untouched');
    check(out.includes('ANDROID_HOME=/Users/tjm/Library/Android/sdk'), 'ANDROID_HOME passes through untouched');
    check(out.includes('XPC_SERVICE_NAME=0'), 'XPC_SERVICE_NAME=0 passes through untouched');
}

console.log('redactSecrets — false-positive controls: ordinary text is byte-identical');
{
    const controls = [
        PS_ENV_DUMP_LINE.replace(`APPLE_PASSWORD=${FAKE_APPLE_PASSWORD} `, ''),
        'export PATH=/usr/local/bin:/usr/bin:/bin ANDROID_HOME=/Users/tj/Library/Android/sdk',
        'MAX_TOKEN=4096',
        'MAX_TOKENS=128000',
        'TOKENS_PER_MINUTE=60',
        'GITHUB_TOKEN=', // empty value — nothing to redact
        'NEXT_TOKEN="eyJhbGciOiJzZXNzaW9uIn0.dGVzdA"', // pagination cursor: opaque, not a secret
        'NextToken: abcdefghijklmno',
        'PASSWORD=${DB_PASS}', // a reference, not the literal
        'SECRET_KEY=./keys/staging', // a path, not the material
        'TOKEN=/run/secrets/github-token',
        'the password is not in this line',
        'sk-i is a short thing', // sk- under the 20-char floor
        'task-identification of the run', // sk- embedded in prose
        FAKE_CERT, // a PUBLIC certificate is not a secret
        'Bearer of bad news', // no jwt follows
    ];
    for (const control of controls) {
        check(redactSecrets(control) === control, `untouched: ${JSON.stringify(control.slice(0, 52))}`);
    }
    // A control line of ONLY ordinary env vars stays byte-identical.
    const envLine = 'USER=tjm PATH=/usr/bin:/bin HOME=/Users/tjm ANDROID_HOME=/Users/tjm/Library/Android/sdk';
    check(redactSecrets(envLine) === envLine, 'a plain env-dump line is byte-identical');
}

console.log('redactSecrets — source code is byte-identical (the tool-result path is mostly code)');
{
    // The redactor runs on EVERY Code-engine tool result before the model sees
    // it (useChat.ts toolResult verb), and `token` / `secret` / `password`
    // are everyday identifiers in lexers, auth code and type annotations. Each
    // of these once came back as `[REDACTED:env:token]` — corrupted code the
    // model could write straight back to disk. Expressions, references and
    // type annotations must pass through untouched.
    const code = [
        'const token = nextToken();',
        'let token = tokens[i];',
        '  token = lexer.next_token()',
        'self.token = token_value',
        'const secret = process.env.SECRET;',
        'SECRET_KEY = os.environ.get("SECRET_KEY")',
        'export const TOKEN = Symbol("token");',
        'this.secret = crypto.randomBytes(32)',
        'const api_key = getApiKey(user);',
        'token: TokenType;',
        'secret: Uint8Array;',
        'token: CancellationToken',
        'token: refreshToken,',
        'token = strtok(buf, ",");',
        'let token: Token = self.peek_token();',
        'Token = Union[str, bytes]',
        '"password": {"type": "string", "minLength": 8}', // a JSON schema, not a value
        'password: correcthorsebatterystaple', // a digit-free identifier shape after `: ` reads as a reference
    ];
    for (const line of code) {
        check(redactSecrets(line) === line, `code untouched: ${JSON.stringify(line)}`);
    }
    // …while the same NAMES with credential-shaped values still redact: env
    // style (ALL-CAPS, or `name=value` with no spaces) and YAML/JSON values
    // that carry digits or punctuation.
    const stillRedacted: Array<[string, string]> = [
        ['DB_PASSWORD=hunter2secret', 'env:DB_PASSWORD'],
        ['client_secret=abc123def456ghi789', 'env:client_secret'],
        ['password: hunter2secret', 'env:password'],
        ['apple_password: abcd-efgh-ijkl-mnop', 'env:apple_password'],
        ['const token = "test-token-value-1234";', 'env:token'], // a quoted literal in a secret slot IS plausibly the secret
    ];
    for (const [line, kind] of stillRedacted) {
        check(redactSecrets(line).includes(redactionMarker(kind)), `still redacted: ${JSON.stringify(line)}`);
    }
}

console.log('redactSecrets — PTY blob storage: base64 terminal chunks pass byte-identical');
{
    // The shape the terminal blob store keeps: base64, one PTY read per line
    // (see src-tauri pty.rs / terminal_output_files). The redactor is never
    // pointed at these — but it must be UNABLE to mangle them even if it were.
    const chunk1 = Buffer.from('\x1b[?1049h\x1b[?2026hchatoss: launching opencode\u2026\r\n').toString('base64');
    const chunk2 = Buffer.from('\u001b[32mok\u001b[0m \u001b[2m~ 2 files\u001b[0m\r\n').toString('base64');
    // A long deterministic base64-looking line (letters+digits only — valid base64
    // chars, no `:` and no mid-line `=`), exactly the shape a real chunk has.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let longLine = '';
    for (let i = 0; i < 512; i += 1) longLine += alphabet[i % alphabet.length];
    longLine += '==';
    const ptyBlob = [chunk1, chunk2, longLine, chunk1].join('\n');
    const out = redactSecrets(ptyBlob);
    check(out === ptyBlob, 'a base64 PTY chunk blob passes through byte-identical');
    // The dangerous near-miss: a base64 line that literally ENDS in TOKEN= (=
    // is legal only as trailing padding). The separator refuses to cross the
    // newline, so the next line must not pair with it.
    const paddedBlob = 'QU1BUExFVE9LRU4=\nYWJjZGVmZ2hpamtsbW5vcA==';
    check(redactSecrets(paddedBlob) === paddedBlob, 'a line ending in TOKEN= padding stays untouched');
    // An AKIA shape fully INSIDE a base64 run cannot match (both boundaries are
    // base64 chars) — only a whole 20-char AKIA line ever could.
    const akiaInB64 = `${'QUJDRA=='}AKIA${'IOSFODNN7EXAMPLE'.slice(0, 15)}xZW1v\n`;
    check(redactSecrets(akiaInB64) === akiaInB64, 'an AKIA run embedded mid-line in base64 stays untouched');
}

console.log('redactSecrets — token shapes');
{
    const cases: Array<[string, string]> = [
        [`ghp_ token: ${FAKE_GITHUB_TOKEN}`, 'github-token'],
        [`fine-grained: ${FAKE_GITHUB_PAT}`, 'github-token'],
        [`aws_access_key_id = ${FAKE_AWS_KEY}`, 'aws-access-key'],
        [`"AWS_SECRET_ACCESS_KEY": "${FAKE_AWS_SECRET}"`, 'env:AWS_SECRET_ACCESS_KEY'],
        [`slack: ${FAKE_SLACK_TOKEN}`, 'slack-token'],
        [`Authorization: Bearer ${FAKE_JWT}`, 'bearer-jwt'],
        [`OPENAI_API_KEY=${FAKE_OPENAI_KEY}`, 'openai-key'],
        [`curl -H "Authorization: Bearer ${FAKE_JWT}" https://api.example.com`, 'bearer-jwt'],
    ];
    for (const [input, kind] of cases) {
        const out = redactSecrets(input);
        check(out.includes(redactionMarker(kind)), `${kind} is marked`);
    }
    check(!redactSecrets(`key ${FAKE_GITHUB_TOKEN}`).includes(FAKE_GITHUB_TOKEN), 'github token value gone');
    check(!redactSecrets(`aws ${FAKE_AWS_KEY}`).includes(FAKE_AWS_KEY), 'aws key value gone');
    check(!redactSecrets(`slack ${FAKE_SLACK_TOKEN}`).includes(FAKE_SLACK_TOKEN), 'slack token value gone');
    check(!redactSecrets(`Bearer ${FAKE_JWT}`).includes(FAKE_JWT), 'bearer jwt value gone');
    check(!redactSecrets(`sk ${FAKE_OPENAI_KEY}`).includes(FAKE_OPENAI_KEY), 'openai key value gone');
    check(
        !redactSecrets(`"AWS_SECRET_ACCESS_KEY": "${FAKE_AWS_SECRET}"`).includes(FAKE_AWS_SECRET),
        'aws secret value gone',
    );
}

console.log('redactSecrets — PEM private-key blocks');
{
    const out = redactSecrets(`Here is the deploy key:\n${FAKE_PEM}\nand some trailing text.`);
    check(out.includes(redactionMarker('private-key')), 'the private key block is replaced by one marker');
    check(!out.includes('MIICXAIBAAKBgQ'), 'the key body is gone');
    check(out.includes('and some trailing text.'), 'text after the block survives');
    check(!out.includes('-----BEGIN'), 'the BEGIN fence is gone');
    check(!out.includes('-----END'), 'the END fence is gone');
    // An OpenSSH variant also matches.
    const openssh = FAKE_PEM.replace(/RSA /g, 'OPENSSH ');
    check(redactSecrets(openssh).includes(redactionMarker('private-key')), 'OPENSSH PRIVATE KEY blocks match');
    // A certificate block must NOT be redacted (checked above; re-assert here).
    check(redactSecrets(FAKE_CERT) === FAKE_CERT, 'a CERTIFICATE block is untouched');
}

console.log('redactSecrets — env assignment variants');
{
    const out1 = redactSecrets(`export APPLE_PASSWORD="${FAKE_APPLE_PASSWORD}"`);
    check(out1 === `export APPLE_PASSWORD=${redactionMarker('env:APPLE_PASSWORD')}`, 'quoted shell export redacted, quotes consumed');
    const out2 = redactSecrets(`apple_password: ${FAKE_APPLE_PASSWORD.toLowerCase()}`);
    check(out2.includes(redactionMarker('env:apple_password')), 'lowercase YAML key with : separator redacted');
    const out3 = redactSecrets(`{"api_key": "abcdefgh12345678", "id": 7}`);
    check(out3.includes(redactionMarker('env:api_key')), 'JSON quoted key/value redacted');
    check(out3.includes('"id": 7'), 'the numeric neighbor field survives');
    const out4 = redactSecrets('spring.datasource.password=change-me-please');
    check(out4.includes(redactionMarker('env:spring.datasource.password')), 'dotted config name redacted');
    const out5 = redactSecrets('TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""');
    check(out5 === 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""', 'an empty quoted value is left alone');
    const out6 = redactSecrets('JWT_SECRET = super-long-fake-secret-value');
    check(out6.includes(redactionMarker('env:JWT_SECRET')), 'spaces around the separator still redact');
}

console.log('redactSecrets — idempotency and hygiene');
{
    const once = redactSecrets(PS_ENV_DUMP_LINE);
    const twice = redactSecrets(once);
    check(twice === once, 'redacting already-redacted text is a no-op (no double markers)');
    const pemOnce = redactSecrets(FAKE_PEM);
    check(redactSecrets(pemOnce) === pemOnce, 'PEM marker is stable');
    const marked = `GITHUB_TOKEN=${redactionMarker('env:GITHUB_TOKEN')} ANTHROPIC_API_KEY=${redactionMarker('env:ANTHROPIC_API_KEY')}`;
    check(redactSecrets(marked) === marked, 'a line of markers round-trips exactly');
    check(redactSecrets('') === '', 'empty string passthrough');
    check(redactSecrets('no secrets here, just prose and paths.') === 'no secrets here, just prose and paths.', 'plain prose passthrough');
}

console.log('redactSecrets — performance sanity (a large transcript)');
{
    const longText = 'Regular transcript text about terminals, builds, and git commits. '.repeat(20);
    const big = (PS_ENV_DUMP_LINE + '\n' + longText).repeat(500);
    const started = Date.now();
    const out = redactSecrets(big);
    const elapsed = Date.now() - started;
    check(out.length > 0 && !out.includes(FAKE_APPLE_PASSWORD), 'large input redacted correctly');
    check(elapsed < 2000, `redacting ~${Math.round(big.length / 1024)}KB took ${elapsed}ms (< 2s)`);
}

if (failures > 0) {
    console.error(`\n${failures} of ${checks} redact checks FAILED`);
    process.exit(1);
}
console.log(`\nAll ${checks} redact checks passed (${checks} assertions).`);