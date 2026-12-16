# Security policy

ChatOSS runs an AI agent that can read and write files and run shell commands on your machine, so
security reports are taken seriously.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository. Include what you found, how to reproduce it,
and the version (Settings → About).

You should get an acknowledgement within a few days. This is a small, volunteer-maintained project, so
fix timelines are best-effort.

## Areas of particular interest

- Escaping the project-folder confinement (`confine_to_root`, the lexical JS check).
- Bypassing the command-approval policy (autonomy levels, the PR Review shell policy).
- Anything that makes the app navigate away from its own UI or load remote content with native access.
- Secrets handling (the OS keychain integration, redaction of tokens in logs and transcripts).
- The auto-updater and its signature verification.

## Secrets

Never commit API keys or signing keys. Local config belongs in `.env.local` (gitignored); see
`.env.example`. The updater's public key in `src-tauri/tauri.conf.json` is public by design.
