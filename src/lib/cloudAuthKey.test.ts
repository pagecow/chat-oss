// Regression tests for the Supabase public client key used on /auth/v1.
//
// INCIDENT (2026-11-17): Supabase disabled the `wljvzhilmxoavlxjuhaw` project's
// legacy `anon` / `service_role` API keys ONE-WAY. Every `/auth/v1` call from
// the desktop then answered:
//
//     401 Legacy API keys are disabled
//
// which broke sign-in, sign-up and the PKCE exchange outright, and dropped
// already-signed-in users at the 1-hour access-token boundary when
// `grant_type=refresh_token` was rejected.
//
// WHAT MUST STAY TRUE (each assertion below is one of these):
//   1. The shipped default is the project's PUBLISHABLE key (`sb_publishable_…`),
//      never a legacy anon JWT (`eyJ…`, role "anon").
//   2. It stays a LITERAL in src/lib/cloud.ts. Pointing the default at
//      PROD_SUPABASE_PUBLISHABLE_KEY would throw in the temporal dead zone,
//      because that constant is declared BELOW the env-override reads.
//   3. All four `/auth/v1` calls send it on BOTH `apikey` and
//      `Authorization: Bearer`. Live probe (2026-11-17, real project):
//        apikey only        400 {"error_code":"invalid_credentials"}
//        apikey + Bearer    400 {"error_code":"invalid_credentials"}
//      400 invalid_credentials (bogus test email) is the PASS signal; a dead key
//      answers 401 — so no header shape change was needed, only the value.
//   4. The literal `import.meta.env.VITE_…` member expressions survive — Vite
//      statically substitutes that exact text, and routing through a variable
//      silently drops the dev override.
//   5. A `.env.local` on the build machine cannot quietly re-introduce the dead
//      JWT: it OVERRIDES the hardcoded pair, so a stale value there is compiled
//      into any build (and tauri build) made from that tree.
//
// Run: npx tsx src/lib/cloudAuthKey.test.ts

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getSupabaseAnonKey, getSupabasePublishableKey } from './cloud';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const cloudSrc = readFileSync(join(HERE, 'cloud.ts'), 'utf8');

// The dead key's JWT header + the project ref claim. A legacy anon JWT for this
// project always starts with this exact prefix; the publishable key never does.
const LEGACY_JWT_PREFIX = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
const PUBLISHABLE_KEY = 'sb_publishable_tVTd7fsKcYkIo4amZWQ2XQ_TnR0s9-S';

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const indexOrThrow = (haystack: string, needle: string): number => {
    const at = haystack.indexOf(needle);
    assert.notEqual(at, -1, `expected source to contain: ${needle}`);
    return at;
};

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── 1. Runtime value: the default key is the publishable key ─────────────────
// Under `npx tsx` there is no Vite env, so this exercises the HARDCODED default
// path — exactly what a clean worktree / CI build compiles in.
const key = getSupabaseAnonKey();
ok(key.startsWith('sb_publishable_'), 'shipped auth key is a publishable key (sb_publishable_…)');
ok(!key.startsWith(LEGACY_JWT_PREFIX), 'shipped auth key is NOT a legacy anon JWT');
ok(key === PUBLISHABLE_KEY, 'shipped auth key is the project publishable key');
ok(
    getSupabasePublishableKey() === key,
    'the auth key and the store REST key are the same public key (one project, one client key)',
);

// ── 2. Source: literal default, declared above every reader (no TDZ) ────────
const declAt = indexOrThrow(cloudSrc, 'const PROD_SUPABASE_ANON_KEY');
const publishableDeclAt = indexOrThrow(cloudSrc, 'const PROD_SUPABASE_PUBLISHABLE_KEY');
const firstReaderAt = indexOrThrow(cloudSrc, 'const SUPABASE_ANON_KEY =');
ok(declAt < firstReaderAt, 'PROD_SUPABASE_ANON_KEY is declared above SUPABASE_ANON_KEY');
ok(declAt < publishableDeclAt, 'PROD_SUPABASE_ANON_KEY is declared above the publishable constant');
ok(
    /const PROD_SUPABASE_ANON_KEY = 'sb_publishable_[A-Za-z0-9_-]+';/.test(cloudSrc),
    'PROD_SUPABASE_ANON_KEY is a literal publishable key (not a reference, not a JWT)',
);
ok(
    !cloudSrc.includes(`${LEGACY_JWT_PREFIX}.`),
    'cloud.ts carries no legacy anon JWT literal anywhere (the retired key stays retired)',
);
ok(
    !/const SUPABASE_ANON_KEY =[^;]*PROD_SUPABASE_PUBLISHABLE_KEY/s.test(cloudSrc),
    'SUPABASE_ANON_KEY never references PROD_SUPABASE_PUBLISHABLE_KEY (temporal dead zone at module load)',
);

// ── 3. Every /auth/v1 call sends the key on both headers ────────────────────
// Four auth endpoints: refresh_token, pkce, password, signup. A regression that
// drops `apikey` (or the Bearer) fails here instead of at a user's login.
for (const endpoint of [
    '/auth/v1/token?grant_type=refresh_token',
    '/auth/v1/token?grant_type=pkce',
    '/auth/v1/token?grant_type=password',
    '/auth/v1/signup',
]) {
    ok(count(cloudSrc, endpoint) === 1, `${endpoint} is called exactly once`);
}
ok(count(cloudSrc, 'apikey: SUPABASE_ANON_KEY') === 4, 'all four auth calls send apikey: SUPABASE_ANON_KEY');
ok(
    count(cloudSrc, 'Authorization: `Bearer ${SUPABASE_ANON_KEY}`') === 4,
    'all four auth calls send Authorization: Bearer <same key>',
);

// ── 4. The Vite override reads stay literal member expressions ──────────────
ok(
    count(cloudSrc, 'import.meta.env.VITE_SUPABASE_ANON_KEY') === 1,
    'the literal import.meta.env.VITE_SUPABASE_ANON_KEY read is intact (Vite static substitution)',
);
ok(
    count(cloudSrc, 'import.meta.env.VITE_SUPABASE_URL') === 1,
    'the literal import.meta.env.VITE_SUPABASE_URL read is intact',
);

// ── 5. A local .env.local cannot re-introduce the dead key ──────────────────
// Only checked when the file exists (it is gitignored, so CI/worktrees have
// none); when it does exist it OVERRIDES the hardcoded pair for dev AND for any
// build made from that checkout.
const envLocalPath = join(ROOT, '.env.local');
if (existsSync(envLocalPath)) {
    const envLocal = readFileSync(envLocalPath, 'utf8');
    const match = /^VITE_SUPABASE_ANON_KEY=(.*)$/m.exec(envLocal);
    if (match) {
        const override = match[1].trim();
        ok(!override.startsWith(LEGACY_JWT_PREFIX), '.env.local VITE_SUPABASE_ANON_KEY is not the retired legacy JWT');
        ok(override.startsWith('sb_publishable_'), '.env.local VITE_SUPABASE_ANON_KEY is the publishable key');
    }
}

console.log(`ok - ${n} assertions passed`);
