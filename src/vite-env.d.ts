/// <reference types="vite/client" />

// Cloud backend env vars (baked into the build via Vite; see .env.example).
// These are public Supabase values (safe to ship — they only identify the
// project; RLS protects the data). Read once at module load in src/lib/cloud.ts.
interface ImportMetaEnv {
    readonly VITE_SUPABASE_URL: string;
    readonly VITE_SUPABASE_ANON_KEY: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}

// Build fingerprint globals — baked in at build time by `define` in
// vite.config.ts and read via src/lib/buildFingerprint.ts (never bare
// anywhere else). Undefined outside Vite (bare node / tsx).
declare const __APP_VERSION__: string;
declare const __BUILD_TARGET__: string;
declare const __VITE_VERSION__: string;
