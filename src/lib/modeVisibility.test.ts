// Run: npx tsx src/lib/modeVisibility.test.ts
//
// Which modes the selector shows (Settings → Agents). The list under test is the REAL one
// (MODE_OPTIONS), so a mode added later is covered without touching this file.

import assert from 'node:assert/strict';
import { MODE_OPTIONS } from '../code/pane/ModeSelector';
import type { CodeMode } from '../code/codeEngineTypes';
import { REMIX_MODES } from '../code/codeEngineTypes';
import { canHideMode, normalizeHiddenModes, sanitizeHiddenModes, setModeHidden, visibleModes } from './modeVisibility';

let n = 0;
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

const ALL: CodeMode[] = MODE_OPTIONS.map((option) => option.value);
ok(ALL.length >= 7 && ALL.includes('agent') && ALL.includes('pr-review') && ALL.includes('launch'), 'control: the real list has the modes the screenshots show');

// ── sanitize: only known modes, once each, never "everything" ────────────────
eq(sanitizeHiddenModes(undefined, ALL), [], 'a missing value is nothing hidden');
eq(sanitizeHiddenModes('launch', ALL), [], 'a non-array is nothing hidden');
eq(sanitizeHiddenModes(null, ALL), [], 'null is nothing hidden');
eq(sanitizeHiddenModes(['launch', 'orchestrate'], ALL), ['launch', 'orchestrate'], 'a valid list passes through in the stored order');
eq(sanitizeHiddenModes(['launch', 'not-a-mode', 42, null, 'launch'], ALL), ['launch'], 'unknown values and duplicates are dropped');
eq(sanitizeHiddenModes([...ALL], ALL), [], 'hiding EVERY mode is a broken menu, so it reads as none hidden');
eq(sanitizeHiddenModes(ALL.slice(0, -1), ALL), ALL.slice(0, -1), 'all but one is a legitimate choice');

// ── normalize: the default mode is never stored as hidden ────────────────────
eq(normalizeHiddenModes(['auto', 'launch'], ALL, 'auto'), ['launch'], 'a hidden default is dropped from the list (new chats must start in a listed mode)');
eq(normalizeHiddenModes(['launch'], ALL, 'agent'), ['launch'], 'an ordinary hidden mode is kept');

// ── visibleModes: what the menu offers ───────────────────────────────────────
eq(visibleModes(ALL, []), ALL, 'default: every mode, in the canonical order');
eq(visibleModes(ALL, undefined), ALL, 'an absent setting is the default');
eq(visibleModes(ALL, ['launch']).includes('launch'), false, 'a hidden mode is not offered');
eq(visibleModes(ALL, ['launch', 'orchestrate']), ALL.filter((m) => m !== 'launch' && m !== 'orchestrate'), 'several hidden modes, order preserved');
eq(visibleModes(ALL, ['launch'], { keep: 'launch' }), ALL, 'the CURRENT mode stays offered even when hidden (the pill and the check mark must be right)');
eq(visibleModes(ALL, ['launch'], { keep: 'agent' }).includes('launch'), false, 'keeping another mode does not resurrect a hidden one');
eq(visibleModes(ALL, [], { allowed: REMIX_MODES }), ALL.filter((m) => REMIX_MODES.includes(m)), 'a surface restriction (Remix) still applies');
eq(visibleModes(ALL, ['plan'], { allowed: REMIX_MODES }).includes('plan'), false, 'and the user\'s choice applies inside it');
eq(visibleModes(ALL, [...REMIX_MODES], { allowed: REMIX_MODES }), ALL.filter((m) => REMIX_MODES.includes(m)), 'a surface whose every mode is hidden falls back to its own list — never an empty menu');
eq(visibleModes(ALL, [...REMIX_MODES], { allowed: REMIX_MODES, keep: 'agent' }), ALL.filter((m) => REMIX_MODES.includes(m)), 'a Remix chat whose four modes are all hidden still gets its full menu — keeping the current mode must not leave a one-item dropdown');
eq(visibleModes(ALL, ['launch'], { allowed: REMIX_MODES, keep: 'launch' }).includes('launch'), false, 'keep cannot smuggle in a mode the surface does not offer');
eq(visibleModes(ALL, [...ALL]).length > 0, true, 'even a hand-edited "hide everything" never yields an empty menu');

// ── canHideMode / setModeHidden: the two things that can never be hidden ─────
ok(!canHideMode('auto', [], ALL, 'auto'), 'the default mode cannot be hidden');
ok(canHideMode('launch', [], ALL, 'auto'), 'an ordinary mode can');
ok(canHideMode('launch', ['launch'], ALL, 'auto'), 'an already-hidden mode may always be shown again');
ok(canHideMode('agent', ALL.filter((m) => m !== 'auto' && m !== 'agent'), ALL, 'auto'), 'with two visible, the non-default may be hidden (the default stays)');
ok(!canHideMode('plan', ALL.filter((m) => m !== 'plan'), ALL, 'auto'), 'the LAST visible mode cannot be hidden, whatever it is (a menu with nothing in it)');
ok(!canHideMode('auto', ALL.filter((m) => m !== 'auto'), ALL, 'auto'), 'and the sole visible mode, when it is the default, cannot either');
eq(setModeHidden([], 'launch', true, ALL, 'auto'), ['launch'], 'hide');
eq(setModeHidden(['launch'], 'launch', false, ALL, 'auto'), [], 'show again');
eq(setModeHidden(['launch'], 'orchestrate', true, ALL, 'auto'), ['orchestrate', 'launch'], 'results keep the canonical order, however the user clicked');
eq(setModeHidden(['launch'], 'auto', true, ALL, 'auto'), ['launch'], 'hiding the default changes nothing');
eq(setModeHidden(ALL.filter((m) => m !== 'auto' && m !== 'agent'), 'agent', true, ALL, 'auto'), ALL.filter((m) => m !== 'auto'), 'hiding the second-to-last leaves exactly the default visible');
eq(setModeHidden(ALL.filter((m) => m !== 'auto'), 'auto', true, ALL, 'auto'), ALL.filter((m) => m !== 'auto'), 'hiding the last visible mode changes nothing');
eq(setModeHidden(['launch'], 'launch', true, ALL, 'auto'), ['launch'], 'hiding twice is idempotent');

// ── the invariants as a sweep: no sequence of legal clicks ever breaks the menu ──
{
    let hidden: CodeMode[] = [];
    const def: CodeMode = 'auto';
    let state = 12345;
    const rand = (): number => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
    };
    for (let i = 0; i < 400; i += 1) {
        const mode = ALL[Math.floor(rand() * ALL.length)];
        hidden = setModeHidden(hidden, mode, rand() < 0.6, ALL, def);
        const offered = visibleModes(ALL, hidden);
        if (offered.length < 1 || !offered.includes(def) || hidden.includes(def)) {
            assert.fail(`broken after click ${i}: hidden=${JSON.stringify(hidden)}`);
        }
    }
    ok(true, '400 random legal clicks never hide the default or empty the menu');
}

console.log(`modeVisibility: ${n} assertions passed.`);
