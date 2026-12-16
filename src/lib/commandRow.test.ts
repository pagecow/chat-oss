/**
 * CommandRow / CommandBlock tests — the run_command transcript rendering rules.
 *
 * run_command is the agent's most-used tool and its transcript line is what the
 * user stares at all day, so the rendering contract is locked here:
 *
 *   1. A single-line "⚙ `run_command` `cmd` — exit 0" line parses into a
 *      run-command segment (command + outcome).
 *   2. The heredoc form the engine ACTUALLY writes —
 *         ⚙ `run_command` `cat > .env.local <<'EOF'
 *         ...body lines...
 *         EOF
 *         echo "wrote .env.local"` — exit 0
 *      (verified against a real chatoss.db conversation, 2026-08) — is ONE
 *      block: the subject backtick opened on the ⚙ line is closed on a later
 *      line. The splitter must consume through the closing backtick + outcome.
 *   3. The declined form carries the user's free text after a blank line +
 *      "> **You:**" quote — the quote is NOT part of the command.
 *   4. Text around the blocks (prose, other tool lines, code fences) survives
 *      untouched.
 */
import assert from 'node:assert/strict';
import { splitCommandSegments, parseRunCommandLine } from './fileLinks';

let passed = 0;
const eq = (a: unknown, b: unknown, label: string) => {
    assert.deepStrictEqual(a, b, label);
    passed += 1;
    console.log(`    ok - ${label}`);
};

const kinds = (segs: { kind: string }[]) => segs.map((s) => s.kind);

// ── 1. the plain single-line form ────────────────────────────────────────────
{
    const seg = parseRunCommandLine('⚙ `run_command` `npm test` — exit 0');
    eq(seg && seg.kind, 'run-command', 'single-line parses');
    eq(seg?.command, 'npm test', 'single-line command');
    eq(seg?.outcome, 'exit 0', 'single-line outcome');
}

// ── 2. the heredoc form (real conversation shape) ────────────────────────────
{
    const heredoc = [
        "⚙ `run_command` `cat > .env.local <<'EOF'",
        'NEXT_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co',
        'NEXT_PUBLIC_SUPABASE_ANON_KEY=placeholder-anon',
        'STRIPE_SECRET_KEY=sk_test_placeholder',
        'EOF',
        'echo "wrote .env.local"` — exit 0',
    ].join('\n');
    const segs = splitCommandSegments(heredoc);
    eq(kinds(segs), ['run-command'], 'heredoc renders as ONE command block, not raw text');
    const seg = segs[0] as Extract<(typeof segs)[number], { kind: 'run-command' }>;
    eq(
        seg.command,
        "cat > .env.local <<'EOF'\nNEXT_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co\nNEXT_PUBLIC_SUPABASE_ANON_KEY=placeholder-anon\nSTRIPE_SECRET_KEY=sk_test_placeholder\nEOF\necho \"wrote .env.local\"",
        'heredoc command keeps its raw line breaks',
    );
    eq(seg.outcome, 'exit 0', 'heredoc outcome tail');
}

// ── 3. the declined form with the user's free text ───────────────────────────
{
    const line = '⚙ `run_command` — declined by user\n\n> **You:** use pnpm instead';
    const segs = splitCommandSegments(line);
    eq(kinds(segs), ['run-command', 'text'], 'declined line splits; the quote stays prose');
    const seg = segs[0] as Extract<(typeof segs)[number], { kind: 'run-command' }>;
    eq(seg.outcome, 'declined by user', 'declined outcome');
    eq((segs[1] as { text: string }).text, '\n> **You:** use pnpm instead', 'the > **You:** quote is left for markdown');
}

// ── 4. surrounding content is untouched ──────────────────────────────────────
{
    const content = [
        'Let me check that.',
        '',
        '⚙ `read_file` — read `src/App.tsx`',
        '',
        '⚙ `run_command` `git status` — exit 1',
        '',
        'Done!',
    ].join('\n');
    const segs = splitCommandSegments(content);
    eq(kinds(segs), ['text', 'run-command', 'text'], 'prose / other tool lines / prose');
    eq((segs[0] as { text: string }).text.includes('⚙ `read_file`'), true, 'file-tool line stays in the text segment');
}

// ── 5. unterminated backtick guard (truncated stream) ────────────────────────
{
    // A turn cut off mid-command: the closing backtick never arrives. Must not
    // hang or loop — fall back to per-line parsing.
    const truncated = "⚙ `run_command` `cat > .env.local <<'EOF'\nKEY=val";
    const segs = splitCommandSegments(truncated);
    eq(segs.length >= 1, true, 'truncated heredoc terminates');
    console.log(`    (truncated → kinds: ${kinds(segs).join(',')})`);
}

console.log(`\ncommandRow.test.ts: ${passed} assertions passed`);