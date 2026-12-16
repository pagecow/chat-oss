// ── The self-test diagnostics surface (postmortem card 2) ───────────────────
//
// Mounted by main.tsx instead of the normal App when `--self-test` is on argv
// (self_test_enabled). A plain log view, on purpose: this is a release-gate
// diagnostics surface, not a product surface. It runs the suite ONCE on mount
// (guarded by a window flag that is NEVER cleared — React StrictMode
// double-mounts effects in dev, and a guard that clears on cleanup never runs)
// and streams one line per step. The suite itself (src/lib/selfTest.ts) writes
// the JSON report and exits the process with the gate's code via
// self_test_finish; the Rust watchdog (src-tauri/src/self_test.rs) fails the
// run if this webview never finishes at all.

import { useEffect, useRef, useState } from 'react';
import { runSelfTestSuiteLive, selfTestFinish, selfTestLog, type SelfTestReport } from '../lib/selfTest';
import { loadBundledFixtures } from './selfTestFixtures';

/** The window flag that makes the suite run exactly once across StrictMode
 *  remounts. Never cleared — same convention as errorCapture's install flag. */
const SUITE_STARTED_FLAG = '__chatossSelfTestSuiteStarted';

/** A suite that CRASHED must fail the gate fast — write a failing report and
 *  exit 1 now, instead of leaving the Rust watchdog to fail it after 10
 *  minutes. gate_exit_code fails on any `fail` verdict, so this report is a
 *  deterministic nonzero exit. */
const failFast = (message: string): void => {
    const now = Date.now();
    const report: SelfTestReport = {
        schema: 'chatoss-self-test-report-v1',
        startedAt: now,
        finishedAt: now,
        // The crash belongs under `checks` (the suite's own positive
        // controls + crash record), never as a fake CLI result — `clis`/
        // `fixtures` stay empty so suiteExitCode's zero-live-pass /
        // zero-fixture-pass rules don't ALSO fire and muddy the reason.
        checks: [{ check: 'suite', verdict: 'fail', note: `the suite crashed: ${message}` }],
        clis: [],
        fixtures: [],
    };
    void selfTestFinish({
        reportJson: JSON.stringify(report, null, 2),
        summaryLines: [`[chatoss] self-test summary`, `  check    ${'suite'.padEnd(24)} ${'fail'.padEnd(7)} the suite crashed: ${message}`],
        exitCode: 1,
    }).catch(() => {
        /* the finish command itself failed — the watchdog will fail the run */
    });
};

export default function SelfTestApp() {
    const [lines, setLines] = useState<string[]>([]);
    const [phase, setPhase] = useState<'starting' | 'running' | 'finished'>('starting');
    const startedRef = useRef(false);

    useEffect(() => {
        const flag = window as unknown as Record<string, unknown>;
        if (flag[SUITE_STARTED_FLAG]) return;
        flag[SUITE_STARTED_FLAG] = true;
        startedRef.current = true;
        setPhase('running');
        const log = (line: string): void => {
            setLines((prev) => [...prev, `${new Date().toISOString().slice(11, 19)}  ${line}`]);
            // Mirror to the packaged app's stdout (self_test_log — a no-op
            // outside --self-test mode) so run-self-test.sh and CI see every
            // [check]/[cli]/[fixture] line live: without this, a hang left
            // stdout silent until the 10-minute watchdog fired, with no way
            // to tell which step it was stuck on.
            selfTestLog(line);
        };
        log('ChatOSS packaged-app self-test — running the real terminal pipeline against the failing configuration.');
        void runSelfTestSuiteLive(loadBundledFixtures, log)
            .then(() => {
                // self_test_finish exits the process; reaching here means the
                // finish command itself failed — surface it, the watchdog will
                // fail the run.
                setPhase('finished');
                log('The suite finished but the finish command did not exit the process — the watchdog will fail this run.');
            })
            .catch((error) => {
                const message = error instanceof Error ? error.message : String(error);
                setPhase('finished');
                log(`The suite crashed: ${message}`);
                failFast(message);
            });
    }, []);

    return (
        <div
            style={{
                fontFamily: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace',
                fontSize: 12,
                lineHeight: 1.5,
                padding: 16,
                background: '#0d1117',
                color: '#c9d1d9',
                minHeight: '100vh',
                boxSizing: 'border-box',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
            }}
        >
            <div style={{ color: '#58a6ff', fontWeight: 700, marginBottom: 8 }}>
                ChatOSS self-test {phase === 'running' ? '— running' : phase === 'finished' ? '— finished' : ''}
            </div>
            {lines.map((line, index) => (
                <div key={index}>{line}</div>
            ))}
            {phase === 'running' && <div style={{ color: '#8b949e' }}>…</div>}
        </div>
    );
}
