// The self-test's fixture loader: bundles the golden CLI boot captures
// (fixtures/cli-boot-streams/) INTO the packaged app via Vite's
// import.meta.glob, so the diagnostics run replays the committed fixtures —
// including the wedged-session repro — without any filesystem access.
//
// 🔴 The literal `import.meta.glob(...)` call below is what Vite statically
// replaces at build time (the type comes from vite/client via
// src/vite-env.d.ts). Under bare tsx the property does not exist and the
// loader returns [] — tests inject fixtures directly (selfTest.test.ts),
// never through this module.

import type { SelfTestFixture } from '../lib/selfTest';

export const loadBundledFixtures = (): SelfTestFixture[] => {
    try {
        const modules = import.meta.glob('../../fixtures/cli-boot-streams/*.json', {
            eager: true,
            query: '?raw',
            import: 'default',
        }) as Record<string, string>;
        return Object.entries(modules)
            .map(([, raw]) => {
                try {
                    return JSON.parse(raw) as SelfTestFixture;
                } catch {
                    return null;
                }
            })
            .filter((fixture): fixture is SelfTestFixture => fixture !== null)
            .sort((a, b) => `${a.cli}-${a.variant}`.localeCompare(`${b.cli}-${b.variant}`));
    } catch {
        return [];
    }
};
