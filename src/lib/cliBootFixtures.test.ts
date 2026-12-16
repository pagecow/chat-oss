// Run: npx tsx src/lib/cliBootFixtures.test.ts
//
// Replays every committed CLI boot-stream fixture (fixtures/cli-boot-streams/)
// through the headless terminal renderer — the same HeadlessTerminal the app
// feeds — byte-exact at the original PTY chunk boundaries. This is card 4 of
// the opencode-terminal-freeze postmortem: the golden-fixture half of the
// prod-parity story. The built-bundle half (the one that would have caught the
// esbuild dead-store defect) lives in scripts/prod-parity-repro.mjs; THIS test
// locks the source-level renderer so a parser/sniffer/emulation regression
// fails here instead of in a user's terminal.
//
// What each fixture exercises, per the capture variants (scripts/capture-cli-boot.py):
//   direct        — the CLI's raw boot: banner, capability queries, alt-screen
//                   switch, first TUI paint frame.
//   login-shell   — the same boot wrapped in an interactive login shell.
//   query-reply   — the boot when every terminal mode query is answered.
//   trust-dialog  — the folder-trust dialog path (claude) / whatever the CLI
//                   shows first in an untrusted dir (codex's update banner).
//   wedged-session — THE HUNT FIXTURE: the real 2026-09-01 opencode stream
//                   whose DECRQM queries wedged the production terminal.
//
// Assertions per fixture:
//   1. No throw: every chunk is written through the renderer with a BOUNDED
//      await — a wedged write (the hunt's exact failure mode: the write
//      callback never fires) fails here as a timeout instead of hanging.
//   2. The screen holds real content after the stream (the TUI/dialog painted,
//      not an empty grid).
//   3. When the stream contains a DECRQM mode query (`CSI ? Ps $ p`), the
//      renderer emits the matching mode REPORT (`CSI ? Ps ; Pm $ y`) through
//      onData — the reply is the proof the query handler ran to completion.
//      (The app's HeadlessTerminal does not wire onData, so replies are
//      observed on a second raw @xterm/headless instance — the same deep
//      import headlessTerminal.ts uses.)

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { HeadlessTerminal } from './headlessTerminal';
// The published @xterm/headless tarball has broken ESM resolution for bare
// imports (pinned the hard way — see headlessTerminal.ts), so import the real
// ESM file by path, exactly as the app does.
import { Terminal } from '@xterm/headless/lib-headless/xterm-headless.mjs';

const FIXTURES_DIR = fileURLToPath(new URL('../../fixtures/cli-boot-streams', import.meta.url));

interface FixtureChunk {
    b64: string;
    tMs: number;
}
interface Fixture {
    format: string;
    cli: string;
    cliVersion: string;
    variant: string;
    cols: number;
    rows: number;
    chunks: FixtureChunk[];
}

// A wedged write never settles — bound every await so the hunt's failure mode
// fails this test instead of hanging it (the same reason launchStuckSession
// exists: "a wedged write would hang THIS test").
const WRITE_TIMEOUT_MS = 2000;
const bounded = <T>(p: Promise<T>, what: string): Promise<T> =>
    Promise.race([
        p,
        new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`write never settled (${what}) — the write queue is wedged`)), WRITE_TIMEOUT_MS),
        ),
    ]);

// One streaming decoder per feed — the app's makeChunkDecoder pattern: PTY
// reads cap at 1024 bytes and multi-byte UTF-8 splits across chunks, so each
// chunk is decoded with { stream: true } and the decoder carries partial
// bytes into the next chunk.
const decodeChunks = (chunks: FixtureChunk[]): string[] => {
    const decoder = new TextDecoder('utf-8');
    return chunks.map((c) => decoder.decode(Buffer.from(c.b64, 'base64'), { stream: true }));
};

const DECRQM_QUERY = /\x1b\[\?[0-9;]+\$p/;
const DECRQM_REPLY = /\x1b\[\?[0-9;]+;[0-9]+\$y/;

const loadFixtures = (): Fixture[] => {
    const files = readdirSync(FIXTURES_DIR)
        .filter((name) => name.endsWith('.json'))
        .sort();
    assert.ok(files.length > 0, `no fixtures found in ${FIXTURES_DIR} — run scripts/capture-cli-boot.py first`);
    return files.map((name) => JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as Fixture);
};

const run = async () => {
    const fixtures = loadFixtures();
    console.log(`Replaying ${fixtures.length} CLI boot-stream fixtures through the headless renderer\n`);

    for (const fixture of fixtures) {
        const label = `${fixture.cli}-${fixture.variant} (v${fixture.cliVersion})`;
        const decoded = decodeChunks(fixture.chunks);
        const stream = decoded.join('');
        const hasDecrqm = DECRQM_QUERY.test(stream);

        // ── 1. The app's own HeadlessTerminal: no throw, real screen content.
        //       Content is tracked ACROSS the replay, not just at the end: a
        //       CLI that boots, paints, and then exits (claude not logged in
        //       leaves the alt screen, `?1049l`) ends on an empty grid — the
        //       paint still happened, and that is what must not regress.
        const term = new HeadlessTerminal(fixture.cols, fixture.rows);
        let maxPainted = 0;
        for (let i = 0; i < decoded.length; i += 1) {
            await bounded(term.write(decoded[i]), `${label} chunk ${i}`);
            const snapshot = await term.screen();
            const painted = snapshot.lines.filter((line) => line.trim().length > 0).length;
            if (painted > maxPainted) maxPainted = painted;
        }
        const screen = await term.screen();
        assert.equal(screen.cols, fixture.cols, `${label}: grid cols follow the fixture`);
        assert.equal(screen.rows, fixture.rows, `${label}: grid rows follow the fixture`);
        assert.ok(maxPainted > 0, `${label}: the renderer painted real content at some point in the stream`);

        // ── 2. Mode queries produce replies (observed on a raw headless
        //       instance — the same deep import the app uses).
        const replies: string[] = [];
        const raw = new Terminal({ cols: fixture.cols, rows: fixture.rows, allowProposedApi: true });
        raw.onData((data) => {
            if (DECRQM_REPLY.test(data)) replies.push(data);
        });
        for (let i = 0; i < decoded.length; i += 1) {
            await bounded(
                new Promise<void>((resolve) => raw.write(decoded[i], resolve)),
                `${label} raw chunk ${i}`,
            );
        }
        if (hasDecrqm) {
            assert.ok(
                replies.length > 0,
                `${label}: the stream carries DECRQM queries (${stream.match(DECRQM_QUERY)?.length ?? 0}) but the renderer emitted no mode reports — the query handler is broken or wedged`,
            );
        }

        console.log(
            `  ok    ${label} — ${decoded.length} chunks, ${maxPainted} painted rows` +
                (hasDecrqm ? `, ${replies.length} DECRQM replies` : ', no DECRQM queries'),
        );
    }

    console.log(`\nAll ${fixtures.length} CLI boot-stream fixtures replayed cleanly.`);
};

run().catch((err) => {
    console.error(`\ncliBootFixtures FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
