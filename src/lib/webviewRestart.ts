// The user-facing half of "this window's web view restarted under it".
//
// The cause and the native half live in src-tauri/src/webview_restart.rs: on macOS
// the web content process can be killed (memory pressure, a crash) and Tauri
// reloads the page silently. Everything JavaScript-side — every running agent turn,
// every orchestrator parked waiting on its sub-agents — dies at that instant, and
// before this existed the user saw only their agents stop and the app land
// somewhere else. This module turns the native record into (a) the list of chats a
// window reports as running, and (b) the notice the reloaded page shows.
//
// Pure: no Tauri, no React — loads in a bare `npx tsx` process.

/** One chat a window had running (or parked, waiting) — display data only. */
export interface WindowRun {
    /** The app section that owns it ('code', 'chat', 'kanban', 'apps', …). */
    section: string;
    id: string;
    title: string;
    status: 'running' | 'awaiting';
}

/** What Rust tells the reloaded page about its predecessor dying. */
export interface WebviewRestart {
    /** When the process died, ms since the Unix epoch. */
    atMs: number;
    /** How many times THIS window has restarted since the app launched. */
    count: number;
    /** What this window had running, as last reported — now interrupted. */
    runs: WindowRun[];
}

/** A cap on what the notice lists — a swarm of sub-agents must not make a wall of text. */
export const MAX_LISTED_RUNS = 12;
/** …and on what a window reports to Rust. */
export const MAX_REPORTED_RUNS = 40;

export interface RunSource {
    section: string;
    status: Readonly<Record<string, 'running' | 'awaiting'>>;
    titleOf: (id: string) => string | undefined;
}

const UNTITLED = 'Untitled chat';

/** Every chat that is running or parked across the window's engines, in source order,
 *  one entry per (section, id). Pure over its inputs. */
export const collectWindowRuns = (sources: readonly RunSource[]): WindowRun[] => {
    const out: WindowRun[] = [];
    const seen = new Set<string>();
    for (const source of sources) {
        for (const [id, status] of Object.entries(source.status)) {
            if (status !== 'running' && status !== 'awaiting') continue;
            const key = `${source.section}:${id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const title = (source.titleOf(id) ?? '').replace(/\s+/g, ' ').trim();
            out.push({ section: source.section, id, title: title || UNTITLED, status });
            if (out.length >= MAX_REPORTED_RUNS) return out;
        }
    }
    return out;
};

const SECTION_NAMES: Record<string, string> = {
    code: 'Code',
    chat: 'Chat',
    kanban: 'Kanban',
    apps: 'Create',
    remix: 'Remix',
    models: 'Models',
    connect: 'Connect',
};

export const sectionName = (section: string): string => SECTION_NAMES[section] ?? section;

const defaultTime = (ms: number): string =>
    new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

const clipTitle = (title: string, max = 70): string => (title.length <= max ? title : `${title.slice(0, max - 1).trimEnd()}…`);

/** The info dialog the reloaded page shows. `formatTime` is injectable for tests. */
export const describeWebviewRestart = (
    restart: WebviewRestart,
    formatTime: (ms: number) => string = defaultTime,
): { title: string; message: string } => {
    const lines: string[] = [];
    const at = restart.atMs > 0 ? ` at ${formatTime(restart.atMs)}` : '';
    lines.push(
        `This window’s web view stopped unexpectedly (usually the Mac running low on memory), so ChatOSS reloaded it${at}. Your chats, boards and files are safe, and the window came back to the screen it was on.`,
    );
    if (restart.runs.length > 0) {
        const shown = restart.runs.slice(0, MAX_LISTED_RUNS);
        const rows = shown.map(
            (run) => `• ${sectionName(run.section)} — ${clipTitle(run.title)} (${run.status === 'running' ? 'was running' : 'was waiting'})`,
        );
        const more = restart.runs.length - shown.length;
        if (more > 0) rows.push(`• …and ${more} more`);
        lines.push(
            `These were running or waiting when it happened:\n${rows.join('\n')}\n\nA chat that was in the middle of an answer lost it — send that chat a message to pick it up again. An orchestrator that was waiting on sub-agents is different: ChatOSS continues those sub-agents on its own and says so in the chat (or leaves a Resume button there if it cannot). A sub-agent’s unmerged work is still in its worktree folder.`,
        );
    }
    if (restart.count > 1) {
        lines.push(
            `This window has now restarted ${restart.count} times since ChatOSS launched. If it keeps happening, close windows you aren’t using, or quit and reopen ChatOSS.`,
        );
    }
    return { title: 'ChatOSS reloaded this window', message: lines.join('\n\n') };
};

// ── Handing the verdict to the engines ───────────────────────────────────────
//
// The ENGINES need to know whether THIS boot was a web-view restart: a parked
// orchestrator whose window just reloaded under the user is continued automatically,
// but the same park found after a quit-and-relaunch is only OFFERED (a card) — starting
// agents the user did not ask for, hours later, is not "survival", it is a surprise.
// Rust hands the record over exactly once per boot (`take_webview_restart`) and the
// restore effect in App.tsx is its only caller, so it publishes the answer here and
// the engines wait for it. Waiting is bounded and the fallback is the SAFE answer
// ("not a restart" → a card), never a guess in the other direction.

let restartVerdict: { value: WebviewRestart | null } | null = null;
const restartWaiters = new Set<(value: WebviewRestart | null) => void>();

/** Called once per boot with Rust's answer (null = a normal launch). Idempotent: the first answer stands. */
export const publishWebviewRestart = (restart: WebviewRestart | null): void => {
    if (restartVerdict) return;
    restartVerdict = { value: restart };
    for (const waiter of [...restartWaiters]) waiter(restart);
    restartWaiters.clear();
};

/** Resolves with the boot's verdict, or null if it never arrives within `timeoutMs`. */
export const whenWebviewRestartKnown = (timeoutMs = 8000): Promise<WebviewRestart | null> => {
    if (restartVerdict) return Promise.resolve(restartVerdict.value);
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            restartWaiters.delete(waiter);
            resolve(null);
        }, timeoutMs);
        const waiter = (value: WebviewRestart | null): void => {
            clearTimeout(timer);
            resolve(value);
        };
        restartWaiters.add(waiter);
    });
};

/** Test seam: forget the published verdict. */
export const resetWebviewRestartVerdictForTests = (): void => {
    restartVerdict = null;
    restartWaiters.clear();
};
