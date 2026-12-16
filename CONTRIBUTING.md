# Contributing to ChatOSS

Thanks for taking a look! Bug reports, fixes and ideas are welcome.

## Getting set up

```bash
npm install
npm run tauri -- dev      # desktop app (the real runtime is WKWebView/WebView2/WebKitGTK)
npm run dev               # browser-only Vite preview (some native features are unavailable)
```

You need Rust (stable), Node 20+, and a local [Ollama](https://ollama.com) for most features.
Copy `.env.example` to `.env.local` only if you want to point the app at your own Supabase project;
with it empty the app runs in local-only mode.

## Before you open a PR

- Run the type-check and guards: `npm run build` (or `npm run guards` for the quick lint checks).
- Run the tests that touch what you changed (`find src -name "*.test.ts"` lists them; they run with `tsx`).
- Keep it cross-platform: no POSIX-only shell commands, no `'/'`-splits on OS paths, and every Rust
  process spawn uses `CREATE_NO_WINDOW` on Windows.
- Default new UI to light mode and check dark mode too.
- Anything the app creates on a user's disk needs an owner, an expiry and a visible size.

## Architecture notes

[AGENTS.md](./AGENTS.md) is the long-form guide to the architecture, the agent engine and the build
and release process. It is written for coding agents but is the best map of the codebase for people too.

## License

By contributing you agree your work is released under the [MIT License](./LICENSE).
