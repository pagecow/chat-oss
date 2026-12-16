// Run: npx tsx src/code/mcpReadOnlyPrompt.test.ts
//
// The "I attached an MCP server mid-conversation but the agent says it has no
// access" bug report (2026-09-15). Root cause, verified against the live app
// database: the chat was in PLAN mode. Read-only chats never advertise the MCP
// family at all (assembleCodeTools withholds it — those tools can mutate
// systems outside the project), so the agent's tool list genuinely had no
// MCP tools; the agent then improvised the WRONG explanation ("re-attach it or
// start a fresh chat"), because no hint told it that MCP is Agent-mode-only.
//
// Two surfaces now tell the truth, and this suite pins both:
//   (a) the read-only system prompt says MCP/app tools are withheld in this
//       mode, even for reads, and that request_agent_mode is the right call
//       when the user asks for one (asserted on the ASSEMBLED prompt — the
//       projectContext.ts pattern from debugTriagePrompt.test.ts);
//   (b) the context gauge's Tool providers popover shows a read-only note and
//       mode-aware toggle titles (source-assertion style, like
//       launchScroll.test.ts / byokSurfaces.test.ts) — without it, enabling a
//       provider in a read-only chat looks broken.

import { register } from 'node:module';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

// ── Stub Vite-only asset specifiers (same hook as commitFooterHint.test.ts) ──
const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

// A fake desktop bridge, installed before the modules under test load.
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

const main = async (): Promise<void> => {
    const { buildCodeSystemContent } = await import('./projectContext');

    const agentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'agent' });
    const planPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'plan' });
    const askPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'ask' });

    console.log('mcpReadOnlyPrompt — read-only prompts explain the MCP gate');
    for (const [name, prompt] of [
        ['plan', planPrompt],
        ['ask', askPrompt],
    ] as const) {
        ok(prompt.includes('MCP-server tools'), `${name}: names MCP-server tools explicitly`);
        ok(
            prompt.includes('NOT available in this read-only mode'),
            `${name}: says the whole family is NOT available in this read-only mode`,
        );
        ok(
            prompt.includes('re-attaching the server or starting a new chat will not change'),
            `${name}: pre-empts the wrong "re-attach / start a new chat" advice`,
        );
        ok(
            prompt.includes('One carve-out: connected MCP-server tools are Agent-only'),
            `${name}: carves MCP out of the "do not ask to switch just to read" rule`,
        );
        ok(
            /request_agent_mode/.test(prompt),
            `${name}: points at request_agent_mode for the one-click switch`,
        );
    }

    console.log('mcpReadOnlyPrompt — non-read-only prompts do NOT carry the carve-out');
    ok(!agentPrompt.includes('One carve-out'), 'agent prompt has no read-only carve-out text');
    ok(
        !agentPrompt.includes('NOT available in this read-only mode'),
        'agent prompt has no read-only MCP gate text (MCP tools are advertised there)',
    );

    console.log('mcpReadOnlyPrompt — the gauge popover carries the read-only note and mode-aware titles');
    const gaugeSource = readFileSync(new URL('./pane/ContextGauge.tsx', import.meta.url), 'utf8');
    // JSX wraps the note across lines — normalize whitespace before matching.
    const gaugeFlat = gaugeSource.replace(/\s+/g, ' ');
    ok(
        gaugeSource.includes('ctxpop-mcps-note--warn'),
        'ContextGauge renders a read-only warning note in the Tool providers view',
    );
    ok(
        gaugeFlat.includes('Switch to Agent, Auto, Orchestrate, or Launch mode to use them'),
        'the note names the modes where MCP tools DO reach the AI',
    );
    ok(
        gaugeSource.includes('modeReadOnly') && /mode\?: CodeMode/.test(gaugeSource),
        'the note is driven by the caller-provided effective mode, not a guess',
    );
    const footerSource = readFileSync(new URL('./pane/PaneFooter.tsx', import.meta.url), 'utf8');
    ok(
        footerSource.includes('mode={engine.mode}'),
        'PaneFooter passes the chat’s effective mode (engine.mode) into the popover',
    );

    if (failures > 0) {
        console.error(`\n${failures} mcpReadOnlyPrompt assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll mcpReadOnlyPrompt tests passed.');
};

main().catch((error) => {
    console.error(error);
    assert.fail(String(error));
    process.exit(1);
});
