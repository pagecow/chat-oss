// Run: npx tsx src/lib/terminalDegenerate.test.ts
//
// Tests the degenerate-output accumulator used by terminal sessions
// (createDegenerateAccumulator in terminalApi.ts). Feeds fake chunks and
// asserts the callback fires for repetition and incoherent patterns, and
// never fires for normal text.

let passed = 0;
let failed = 0;
function truthy(actual: any, label: string) {
    if (actual) { passed++; console.log(`  ✓ ${label}`); }
    else { failed++; console.log(`  ✗ ${label}`); }
}
function falsy(actual: any, label: string) {
    if (!actual) { passed++; console.log(`  ✓ ${label}`); }
    else { failed++; console.log(`  ✗ ${label}`); }
}

console.log('terminalDegenerate — accumulator fires on degenerate output, not on normal text');

// Inline copy of createDegenerateAccumulator (same logic as terminalApi.ts).
// We can't import it directly because terminalApi.ts has Tauri dependencies,
// so we replicate the pure accumulator logic here.
const CHECK_EVERY_CHUNKS = 20;
const ROLLING_BUFFER_SIZE = 2000;

function createDegenerateAccumulator(
    detectRep: (s: string) => { pattern: string; count: number } | null,
    detectInc: (s: string) => { scripts: number; switches: number } | null,
) {
    let buffer = '';
    let chunkCount = 0;
    let lastEpisode: { pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null = null;
    const listeners: Array<(info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void> = [];

    function feed(chunk: string) {
        buffer += chunk;
        if (buffer.length > ROLLING_BUFFER_SIZE) buffer = buffer.slice(-ROLLING_BUFFER_SIZE);
        chunkCount += 1;
        if (chunkCount % CHECK_EVERY_CHUNKS !== 0) return;
        const rep = detectRep(buffer);
        if (rep) {
            const info = { pattern: rep.pattern, count: rep.count, kind: 'repetition' as const };
            lastEpisode = info;
            listeners.forEach((cb) => cb(info));
            buffer = '';
            return;
        }
        const inc = detectInc(buffer);
        if (inc) {
            const info = { pattern: 'incoherent', count: inc.switches, kind: 'incoherent' as const };
            lastEpisode = info;
            listeners.forEach((cb) => cb(info));
            buffer = '';
        }
    }
    function subscribe(cb: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void): () => void {
        listeners.push(cb);
        return () => { const idx = listeners.indexOf(cb); if (idx >= 0) listeners.splice(idx, 1); };
    }
    function getInfo(): { pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null { return lastEpisode; }
    return { feed, subscribe, getInfo };
}

// Mock detectors — the real ones are in degenerateDetect.ts
const mockDetectRep = (s: string): { pattern: string; count: number } | null => {
    // Detect "thr " repeated 15+ times
    const m = s.match(/(thr ){15,}/);
    return m ? { pattern: 'thr ', count: (m[0].length / 4) | 0 } : null;
};
const mockDetectInc = (s: string): { scripts: number; switches: number } | null => {
    // Detect 10+ script switches (simplified)
    const scripts = s.match(/[\u0400-\u04FF\u4e00-\u9fff\u0600-\u06ff]/g);
    const latin = s.match(/[a-zA-Z]/g);
    if (scripts && latin && scripts.length > 20 && latin.length > 20) return { scripts: scripts.length, switches: 10 };
    return null;
};

// ── Test 1: repetition fires the callback ──
console.log('Test 1: repeated "thr " tokens fire the callback with kind "repetition"');
{
    let fired = false;
    let kind: string | null = null;
    const acc = createDegenerateAccumulator(mockDetectRep, mockDetectInc);
    acc.subscribe((info) => { fired = true; kind = info.kind; });
    // Feed 20 chunks of "thr " to trigger the check
    for (let i = 0; i < 20; i++) acc.feed('thr ');
    truthy(fired, 'the callback fired for repetition');
    truthy(kind === 'repetition', 'kind is "repetition"');
}

// ── Test 2: incoherent output fires the callback ──
console.log('Test 2: multilingual gibberish fires the callback with kind "incoherent"');
{
    let fired = false;
    let kind: string | null = null;
    const acc = createDegenerateAccumulator(mockDetectRep, mockDetectInc);
    acc.subscribe((info) => { fired = true; kind = info.kind; });
    // Feed 20 chunks of mixed scripts
    for (let i = 0; i < 20; i++) acc.feed('приветhello世界world');
    truthy(fired, 'the callback fired for incoherent output');
    truthy(kind === 'incoherent', 'kind is "incoherent"');
}

// ── Test 3: normal text does NOT fire ──
console.log('Test 3: normal text never fires the callback');
{
    let fired = false;
    const acc = createDegenerateAccumulator(mockDetectRep, mockDetectInc);
    acc.subscribe(() => { fired = true; });
    for (let i = 0; i < 40; i++) acc.feed('The quick brown fox jumps over the lazy dog. ');
    falsy(fired, 'normal text never fired the callback');
}

// ── Test 4: getInfo returns the last episode ──
console.log('Test 4: getInfo returns the last detected episode');
{
    const acc = createDegenerateAccumulator(mockDetectRep, mockDetectInc);
    falsy(acc.getInfo(), 'no episode before any degenerate output');
    for (let i = 0; i < 20; i++) acc.feed('thr ');
    truthy(acc.getInfo(), 'getInfo returns an episode after repetition detected');
    truthy(acc.getInfo()?.kind === 'repetition', 'the episode kind is "repetition"');
}

console.log(`\n${failed === 0 ? 'All terminalDegenerate tests passed.' : failed + ' test(s) FAILED.'}`);
if (failed > 0) process.exit(1);