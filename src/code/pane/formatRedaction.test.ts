// Unit tests for the transcript EXPORT path's secret redaction (postmortem card 10).
//
// Run: npx tsx src/code/pane/formatRedaction.test.ts
//
// `conversationToMarkdown` (src/code/pane/format.ts) is what the Code section's
// "Copy chat" button puts on the clipboard — the exact surface that leaked the
// Apple notarization password during the two-day terminal-freeze hunt. The
// write-time redactor (the Code engine's toolResult verb) protects NEW tool
// results; the export pass exists so a conversation persisted BEFORE that hook
// (or content the engine never saw as a tool result) still can't leak when the
// user pastes the whole thread into another tool.
//
// The Chat section's "Copy chat" runs the same redaction over the same
// markdown shape (its local conversationToMarkdown twin in ChatPanel.tsx) —
// that twin is a React-embedded closure, not importable here; this file pins
// the shared behavior for the importable Code-side implementation.

import type { ChatMessage } from '../../components/ChatPanel';
import { conversationToMarkdown } from './format';
import { redactionMarker } from '../../lib/redact';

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

const msg = (id: string, role: 'user' | 'assistant', content: string): ChatMessage => ({
    id,
    role,
    content,
    timestamp: 0,
});

// FAKE values only (same fixture family as src/lib/redact.test.ts).
const FAKE_APPLE_PASSWORD = 'abcd-efgh-ijkl-mnop';
const FAKE_GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, 36)}`;
const PS_ENV_DUMP_LINE =
    `exit code 0 (cwd: chat-oss)\n  1234 ttys001    0:00.42 /bin/sh USER=tjm ` +
    `PATH=/usr/bin:/bin APPLE_PASSWORD=${FAKE_APPLE_PASSWORD} HOME=/Users/tjm ` +
    `ANDROID_HOME=/Users/tjm/Library/Android/sdk`;

console.log('conversationToMarkdown — the exported transcript is redacted');
{
    const out = conversationToMarkdown('Hunt notes', [
        msg('u1', 'user', 'check the env of that process'),
        msg('a1', 'assistant', `⚙ \`run_command\` — exit 0\n\n${PS_ENV_DUMP_LINE}`),
    ]);
    check(out.includes('# Hunt notes'), 'the title survives');
    check(out.includes('## User'), 'role labels survive');
    check(out.includes(`APPLE_PASSWORD=${redactionMarker('env:APPLE_PASSWORD')}`), 'the env-dump secret is marked');
    check(!out.includes(FAKE_APPLE_PASSWORD), 'the fake password is NOT in the export');
    check(out.includes('PATH=/usr/bin:/bin'), 'ordinary PATH entries stay readable');
    check(out.includes('HOME=/Users/tjm'), 'HOME stays readable');
    check(out.includes('ANDROID_HOME=/Users/tjm/Library/Android/sdk'), 'ANDROID_HOME stays readable');
}

console.log('conversationToMarkdown — token shapes and already-redacted content');
{
    const out = conversationToMarkdown('Tokens', [
        msg('a1', 'assistant', `the repo token is ${FAKE_GITHUB_TOKEN}, be careful`),
        msg(
            'a2',
            'assistant',
            `old note: GITHUB_TOKEN=${redactionMarker('env:GITHUB_TOKEN')} (redacted at write time)`,
        ),
    ]);
    check(out.includes(redactionMarker('github-token'), ), 'the GitHub token is marked');
    check(!out.includes(FAKE_GITHUB_TOKEN), 'the token value is NOT in the export');
    check(out.includes(`GITHUB_TOKEN=${redactionMarker('env:GITHUB_TOKEN')}`), 'write-time markers round-trip exactly (idempotent)');
    check(!out.includes('[REDACTED:env:[REDACTED'), 'no double-redaction');
}

console.log('conversationToMarkdown — clean conversations export byte-identically');
{
    const messages = [
        msg('u1', 'user', 'what is the PATH in the build sandbox?'),
        msg('a1', 'assistant', 'PATH=/usr/local/bin:/usr/bin:/bin and ANDROID_HOME=/Users/tj/Library/Android/sdk'),
    ];
    const expected = [
        '# Clean chat',
        '',
        '## User',
        '',
        'what is the PATH in the build sandbox?',
        '',
        '## Assistant',
        '',
        'PATH=/usr/local/bin:/usr/bin:/bin and ANDROID_HOME=/Users/tj/Library/Android/sdk',
        '',
    ].join('\n');
    const out = conversationToMarkdown('Clean chat', messages);
    check(out === expected, 'a conversation with no secrets exports byte-identically');
}

if (failures > 0) {
    console.error(`\n${failures} of ${checks} export-redaction checks FAILED`);
    process.exit(1);
}
console.log(`\nAll ${checks} export-redaction checks passed.`);