# The Create App — Spec

> **Status: spec only — do not implement yet.** This document outlines how the
> future Create app will work, so the architecture built now leaves the right
> seams for it. It's a roadmap card, not a build task.
>
> **2026-07-16 alignment:** the runtime/install pipeline this spec assumed now
> exists (`lib/aip.ts` zip format, `lib/externalApps.ts` store,
> `AppRuntimeView`). Create's job reduces to: scaffold the folder, edit files,
> live-preview via the same runtime, then `buildAipBytes` → install/export.

## Purpose

The Create app lets users build and publish `.aip` files using **vanilla
HTML/CSS/JS** — no frameworks, no build step. It's the no-code/low-code
authoring tool for the ChatOSS app ecosystem.

## How it scaffolds an app

Create generates a standard v2 app folder:

```
my-app/
  index.html       ← entry point (Create generates a starter)
  app.json         ← manifest (Create builds from a form)
  main.js          ← vanilla JS starter
  style.css        ← vanilla CSS starter
  libs/            ← vendored library files (added by the user)
```

### The manifest form

Create presents a form that maps directly to `app.json` fields (see
`lib/appManifest.ts`):

- **id** — auto-suggested from the app name (e.g. `com.user.myapp`)
- **name, version, description** — text fields
- **capabilities** — checkboxes: terminal, chatApi, fileDrop, fileAccess
- **dataStoreRequests** — a repeater: add rows with { key, what, why }
- **toolsStoreRequests** — a repeater: add rows with { toolName, description, why }
- **scopedDataKeys, scopedTools** — tag inputs

The form validates via `validateManifest()` from `lib/appManifest.ts` — the
same function the runtime uses — so what Create produces is guaranteed valid.

## Live preview

Create renders the app in the same sandboxed iframe the app runtime uses
(`lib/appRuntime.ts` → `AppRuntimeView.tsx`), with the `window.chatoss.*` bridge
injected. This means:

- The user sees their app run **exactly as it will in production**.
- The bridge is live — they can test `window.chatoss.files.saveDialog()`,
  `window.chatoss.chat.runTurn()`, etc. in real time.
- Approval prompts fire for external-app capabilities (the Create app's preview
  is treated as an external app, so the user experiences the real approval flow).

## File editing

Create provides a simple file editor (reuse the Monaco editor from the Code
app, or a lighter textarea-based editor):

- Edit `index.html`, `main.js`, `style.css` directly.
- Add new files/folders (e.g. `libs/chart.js`, `utils/helpers.js`).
- The manifest is edited through the form, not raw JSON (but a "raw JSON" toggle
  is available for advanced users).

## Adding library files

Since apps vendor browser-pure JS libraries as files (no npm — see
`docs/architecture.md §7`), Create makes this first-class:

- **"Add library file"** — opens a native file dialog (`window.chatoss.files.
  openDialog()`), copies the selected `.js` file into the app's `libs/` folder,
  and inserts the `<script src="libs/...">` tag into `index.html` automatically.
- **Starter library set** — a curated one-click-include list of common
  libraries (jspdf, SheetJS, chart.js, marked, dayjs) bundled with Create, so
  the user doesn't have to hunt for downloads.
- The library file is vendored into the app folder — the app stays
  self-contained and portable.

## Testing in the runtime

Create has a **"Test"** button that:

1. Packs the current app folder into a `.aip` (zip).
2. Installs it into the local ChatOSS via the same import path the Apps app
   uses (`lib/aip.ts`).
3. Opens it in the real app runtime (not the preview iframe) so the user
   verifies it works end-to-end — including approval prompts, dock
   integration, and persistence.

## Publishing / exporting

Create has an **"Export .aip"** button that:

1. Validates the manifest one final time.
2. Packs the folder into a `.aip` zip.
3. Saves it via `window.chatoss.files.saveDialog()` — the user chooses where
   to save the file on disk.

The exported `.aip` can be shared with anyone and dropped into their ChatOSS
to install.

## What Create relies on from the v1 OS core

All of these are built in the v2 architecture:

| Capability | Used by Create for |
|---|---|
| `window.chatoss.files.openDialog()` | Adding library files to the app |
| `window.chatoss.files.saveDialog()` | Exporting the .aip |
| `window.chatoss.files.writeFile()` | Writing the .aip to disk |
| `window.chatoss.files.readFile()` | Reading files being edited |
| App runtime (`lib/appRuntime.ts`) | Live preview + test |
| Manifest types (`lib/appManifest.ts`) | Form generation + validation |
| `.aip` import (`lib/aip.ts`) | Test-install the app |

Create declares the `fileAccess` capability (it needs to read/write files for
authoring). Apps it generates can declare any capability — Create just fills in
the manifest from the form.

## Why no frameworks

The whole point of the v2 format is that apps are vanilla HTML/CSS/JS. Create
enforces this: it doesn't offer React/Vue/Svelte templates. The user writes
plain JavaScript that runs in a browser iframe. This keeps every `.aip`:

- **Self-contained** — no `node_modules`, no install step, no bundler.
- **Portable** — a folder you can hand to someone and it just runs.
- **Simple** — the user doesn't need to know what a build tool is.

If a user genuinely needs a framework, they can vendor its pre-built UMD bundle
into `libs/` the same way they vendor jspdf — but Create doesn't scaffold it.