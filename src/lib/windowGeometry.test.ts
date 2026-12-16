import assert from 'node:assert/strict';
import { hasValidGeometry } from './windowGeometry';

// Regression suite for the 0x0 ghost-window bug: a "primed" window-state record
// (placeholder geometry from open_shell_window, never overwritten by
// save_window_states because the quit went through `terminate:` and bypassed
// flush_before_quit) used to be restored as a real 0x0 window — live but
// invisible. hasValidGeometry must reject every non-positive / non-finite
// dimension so the restore path skips setSize and keeps the window's creation
// size instead.
const cases: Array<{ name: string; rec: { width: number; height: number }; want: boolean }> = [
    { name: 'real geometry', rec: { width: 1180, height: 820 }, want: true },
    { name: 'tiny but positive', rec: { width: 1, height: 1 }, want: true },
    { name: 'zero width (primed/uncaptured)', rec: { width: 0, height: 820 }, want: false },
    { name: 'zero height', rec: { width: 1180, height: 0 }, want: false },
    { name: 'fully zero (primed placeholder)', rec: { width: 0, height: 0 }, want: false },
    { name: 'negative width', rec: { width: -10, height: 820 }, want: false },
    { name: 'NaN width', rec: { width: Number.NaN, height: 820 }, want: false },
    { name: 'Infinity height', rec: { width: 1180, height: Number.POSITIVE_INFINITY }, want: false },
];

let pass = 0;
let fail = 0;
for (const c of cases) {
    try {
        assert.equal(hasValidGeometry(c.rec), c.want, c.name);
        pass++;
    } catch {
        fail++;
        console.error(`FAIL ${c.name}: expected ${c.want}, got ${hasValidGeometry(c.rec)}`);
    }
}
console.log(`windowGeometry: ${pass}/${pass + fail} ok`);
if (fail > 0) process.exit(1);