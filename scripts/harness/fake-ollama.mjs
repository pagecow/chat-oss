// Fake Ollama for a browser-level reproduction of the Code engine's queue/interrupt
// path. Serves just enough of the API (/api/version, /api/tags, /api/show, /api/chat)
// for the app to list one tools-capable model and stream replies.
//
// Turn script (by the last user message's content):
//   • "SLOW"  → stream a long reply slowly (~12s) so the turn stays live, which is
//               the "a command/AI is working" state the owner described.
//   • anything else → answer immediately with "ANSWER: <the last user text>", so the
//     test can prove WHICH user message the model actually saw.
//
// Every /api/chat request body is appended to tmp/scratch/fake-ollama-requests.jsonl
// (override with FAKE_OLLAMA_LOG) so the test can assert exactly what history the
// model was handed. Used by scripts/harness/repro-queue-interrupt-wake.mjs.
//
// Run: node scripts/harness/fake-ollama.mjs   (port: FAKE_OLLAMA_PORT, default 11999)

import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.FAKE_OLLAMA_PORT || 11999);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOG = process.env.FAKE_OLLAMA_LOG ?? join(ROOT, 'tmp/scratch/fake-ollama-requests.jsonl');
mkdirSync(dirname(LOG), { recursive: true });
writeFileSync(LOG, '');

const MODEL = 'fake-agent:latest';

const json = (res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
};

const lastUserText = (messages) => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'user') {
            const content = messages[i].content;
            return typeof content === 'string' ? content : JSON.stringify(content);
        }
    }
    return '';
};

const streamReply = async (res, chunks, delayMs) => {
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
    });
    for (const content of chunks) {
        res.write(JSON.stringify({ model: MODEL, message: { role: 'assistant', content }, done: false }) + '\n');
        await new Promise((r) => setTimeout(r, delayMs));
    }
    res.write(JSON.stringify({ model: MODEL, message: { role: 'assistant', content: '' }, done: true }) + '\n');
    res.end();
};

const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': '*',
        });
        res.end();
        return;
    }
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname === '/api/version') return json(res, { version: '0.9.9' });
    if (url.pathname === '/api/tags') {
        return json(res, {
            models: [
                {
                    name: MODEL,
                    model: MODEL,
                    modified_at: new Date().toISOString(),
                    size: 1,
                    digest: 'fakesha',
                    details: { family: 'fake', parameter_size: '1B', quantization_level: 'Q4_0' },
                    capabilities: ['completion', 'tools', 'thinking'],
                },
            ],
        });
    }
    if (url.pathname === '/api/show') {
        return json(res, {
            capabilities: ['completion', 'tools', 'thinking'],
            model_info: { 'general.context_length': 131072 },
            details: { family: 'fake', parameter_size: '1B', quantization_level: 'Q4_0' },
        });
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
        let raw = '';
        req.on('data', (chunk) => {
            raw += chunk;
        });
        req.on('end', () => {
            let body = {};
            try {
                body = JSON.parse(raw);
            } catch {
                /* ignore */
            }
            appendFileSync(LOG, JSON.stringify(body) + '\n');
            const text = lastUserText(body.messages ?? []);
            const hasToolTurn = (body.messages ?? []).some((m) => m.role === 'tool');
            if (/\bSLOWBG\b/.test(text) && !hasToolTurn) {
                // A background command: returns a task id immediately, so the turn can
                // end while the command keeps running (the wait-for-background hold).
                // Delay first so the turn is unmistakably LIVE while the next message
                // is submitted (that is what parks it in the queue).
                res.writeHead(200, {
                    'Content-Type': 'application/x-ndjson',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
                (async () => {
                    await new Promise((r) => setTimeout(r, 3000));
                    res.write(
                        JSON.stringify({ model: MODEL, message: { role: 'assistant', content: 'On it — starting the build.\n' }, done: false }) + '\n',
                    );
                    await new Promise((r) => setTimeout(r, 300));
                    res.write(
                        JSON.stringify({
                            model: MODEL,
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [
                                    { function: { name: 'run_command', arguments: { command: 'sleep 999', run_in_background: true } } },
                                ],
                            },
                            done: false,
                        }) + '\n',
                    );
                    res.write(JSON.stringify({ model: MODEL, message: { role: 'assistant', content: '' }, done: true }) + '\n');
                    res.end();
                })();
            } else if (/\bSLOWTEXT\b/.test(text)) {
                // Plain long stream: keeps the turn live with no tool involved.
                const chunks = [];
                for (let i = 1; i <= 60; i += 1) chunks.push(`working ${i}…\n`);
                void streamReply(res, chunks, 200);
            } else if (/\bSLOW\b/.test(text) && !hasToolTurn) {
                // Emit a run_command tool call and nothing else: the turn blocks inside
                // the tool (the fake bridge's agent_exec hangs until agent_kill).
                res.writeHead(200, {
                    'Content-Type': 'application/x-ndjson',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
                res.write(
                    JSON.stringify({
                        model: MODEL,
                        message: {
                            role: 'assistant',
                            content: '',
                            tool_calls: [
                                { function: { name: 'run_command', arguments: { command: 'sleep 120', run_in_background: false } } },
                            ],
                        },
                        done: false,
                    }) + '\n',
                );
                res.write(JSON.stringify({ model: MODEL, message: { role: 'assistant', content: '' }, done: true }) + '\n');
                res.end();
            } else if (hasToolTurn) {
                void streamReply(res, ['Command finished. Nothing else to do.'], 10);
            } else {
                void streamReply(res, [`ANSWER: ${text}`], 10);
            }
        });
        return;
    }
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
    res.end('{}');
});

server.listen(PORT, () => console.log(`fake ollama on http://localhost:${PORT}`));
