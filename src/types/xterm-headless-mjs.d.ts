// Type declaration for the direct-path import of @xterm/headless's ESM build.
// The package's "module" field points at lib/xterm.mjs, which does not exist in
// the published tarball, so headlessTerminal.ts imports the real file by path:
//   import { Terminal } from '@xterm/headless/lib-headless/xterm-headless.mjs'
declare module '@xterm/headless/lib-headless/xterm-headless.mjs' {
    export * from '@xterm/headless';
}
