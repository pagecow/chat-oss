// Template scaffolder for the Code app's Create mode "Create new project" action.
//
// Builds a starter .aip app project on disk — a valid app.json manifest, a
// 3-column index.html (files/project sidebar → AI chat → app content), a
// style.css, and an AGENTS.md that embeds the REAL ChatOSS .aip API docs
// (the same AI_BUILD_GUIDE the Docs app ships) so an AI authoring the app
// in the Code chat knows exactly how to build .aip apps and which
// window.chatoss.* APIs exist. Nothing here is fabricated — the AGENTS.md
// content is imported verbatim from src/docs/aiGuide.ts, the canonical
// contract kept in lockstep with lib/appBridge.ts + lib/appManifest.ts.

import { AI_BUILD_GUIDE } from '../docs/aiGuide';
import { writeFileInProject, listDirectory, deletePathInProject, createDirInProject } from '../lib/desktop';
import { toSafeIdSuffix } from './kebab';
import { join } from '@tauri-apps/api/path';

// A single template file: its path (relative to the new project root) and the
// string contents to write. The kebab-case project folder name + the user's
// display name are interpolated into app.json and index.html.
export interface TemplateFile {
    path: string;
    contents: string;
}

/**
 * Build the list of template files for a new .aip app project.
 *
 * @param displayName  The human-readable app name (shown in the dock / titlebar).
 * @param folderName   The kebab-case folder name (used as the manifest id suffix).
 */
export function buildTemplateFiles(displayName: string, folderName: string): TemplateFile[] {
    // The manifest id SUFFIX is derived from the kebab folder name via the
    // shared, unit-tested toSafeIdSuffix (kebab.ts) so it can never drift from
    // the on-disk folder name. NOTE: this only affects app.json `id` — the
    // folder PATH uses `folderName` verbatim (the caller already kebab-cased it
    // via toKebab), which is what keeps "create at /parent/<folder>" and "open
    // /parent/<folder>" pointing at the same directory.
    const appId = `com.example.${toSafeIdSuffix(folderName)}`;

    return [
        {
            path: 'app.json',
            contents: buildAppJson(appId, displayName),
        },
        {
            path: 'index.html',
            contents: buildIndexHtml(displayName),
        },
        {
            path: 'style.css',
            contents: buildStyleCss(),
        },
        {
            path: 'icon.svg',
            contents: buildIconSvg(),
        },
        {
            path: 'AGENTS.md',
            contents: buildAgentsMd(displayName, appId),
        },
    ];
}

// Write a freshly-scaffolded .aip project to disk, then return the absolute
// project root path so the caller can open it.
//
// There are two path modes, and which one is used depends on whether the user
// named a subfolder:
//   • `folder` is a non-empty slug → create <parent>/<folder> and write the
//     template files into it (the original Create-mode behavior).
//   • `folder` is empty → the PICKED folder `parent` IS the project folder:
//     write the template files directly into it — the folder the user picks is
//     the project folder, not a subfolder, unless they name one.
//
// 🔴 CALLER CONTRACT: this scaffolder is Create mode ONLY — the "Create new
// project" action. Code mode's "New folder" action must NOT call it (or
// buildTemplateFiles): it creates a plain empty folder and writes nothing. The
// mode split lives in planNewProject (newProjectPlan.ts) and is pinned by
// newProjectPlan.test.ts.
//
// Uses the app's custom Rust commands (write_file_in_project /
// create_dir_in_project / list_directory / delete_path_in_project) confined to
// explicit real paths instead of the @tauri-apps/plugin-fs ACL, which the
// desktop runtime disallows.
//
// 🔴 The project root MUST exist on disk before any writeFileInProject call:
// write_file_in_project canonicalizes its `root` (fs::canonicalize), which FAILS
// on a path that doesn't exist yet. When a subfolder is requested, that folder
// must be created first — createDirInProject(parent, folder) creates it
// (confined to the parent). When `folder` is empty the root is the already-
// existing picked folder, so no directory needs creating.
//
// Partial-creation recovery: if the project folder already exists, inspect it.
// Empty (or only template-named files) → wipe and recreate cleanly; a folder
// holding anything else → refuse, since overwriting a user's real folder would
// be destructive. (Wiping is only possible for a named subfolder, where the
// PARENT is a safe confinement root for deletePathInProject; a directly-picked
// folder is never wiped — it is the user's own folder, so we only write into it
// when it's empty or already holds just the template files.)
export async function writeTemplateProject(
    parent: string,
    folder: string,
    files: TemplateFile[],
): Promise<string> {
    // A non-empty folder → the project lives in <parent>/<folder>. An empty
    // folder → the picked folder `parent` IS the project root (no subfolder).
    const projectRoot = folder ? await join(parent, folder) : parent;

    // Probe whether the project folder already exists so we can recover from a
    // leftover/partial scaffold instead of clobbering a real folder.
    //
    // When a subfolder is named, we list the PARENT and look for a sibling
    // named `folder` (listDirectory refuses to list a non-existent path, so
    // listing the parent is the reliable probe). When the folder IS the picked
    // location (folder === ''), it already exists by definition — we inspect it
    // directly to guard against writing into a non-empty user folder.
    let existing = false;
    if (folder) {
        try {
            const listing = await listDirectory(parent);
            existing = !!listing.entries.find(
                (e) => e.name === folder && e.isDirectory,
            );
        } catch (err) {
            // A "not found" from listing the parent means nothing is there yet —
            // the happy path. Anything else (permission error, etc.) rethrows.
            const msg = err instanceof Error ? err.message : String(err);
            if (!/not found|does not exist|no such/i.test(msg)) throw err;
        }
    } else {
        existing = true;
    }

    if (existing) {
        // It exists — inspect its contents to decide recovery vs. refusal.
        const inner = await listDirectory(projectRoot);
        if (inner.entries.length > 0) {
            const known = new Set(files.map((f) => f.path));
            const onlyTemplateFiles = inner.entries.every((e) =>
                known.has(e.name),
            );
            if (!onlyTemplateFiles) {
                if (!folder) {
                    // The picked folder itself is non-empty and holds non-template
                    // files — refuse rather than overwrite the user's folder.
                    throw new Error(
                        'The chosen folder is not empty. Pick an empty folder, or enter a project folder name to create a new subfolder inside it.',
                    );
                }
                throw new Error(
                    `A folder named "${folder}" already exists in that location and is not empty. Choose a different name or folder.`,
                );
            }
            if (folder) {
                // A leftover/partial scaffold of the SAME template inside a named
                // subfolder — wipe it (confined to the PARENT) and recreate so we
                // always write a clean set of files. A directly-picked folder is
                // never wiped: it's the user's own folder, so we just overwrite the
                // template files in place (they're all known template files).
                await deletePathInProject(parent, folder);
                existing = false;
            }
        }
    }

    if (folder) {
        // Create the project subfolder explicitly. write_file_in_project
        // canonicalizes its `root` and REQUIRES that root to already exist on
        // disk, so the folder must be created first — with the PARENT as root and
        // the folder name as the (confined) path. Idempotent: a reused empty
        // folder is a no-op. (Skipped when the picked folder IS the root.)
        await createDirInProject(parent, folder);
    }

    // Now that the project root exists, write each template file into it with
    // the project root as `root` and the file's relative path as `path`.
    for (const file of files) {
        await writeFileInProject(projectRoot, file.path, file.contents);
    }
    return projectRoot;
}

// ── app.json ────────────────────────────────────────────────────────────────
// A minimal valid manifest. Only id/name/version/description are required; the
// rest are documented-but-empty so the AI author adds exactly what the app uses.
// chatApi is included because the 3-column template is built around an in-app
// AI chat — the single most common ChatOSS app pattern (see the design guidance
// in AI_BUILD_GUIDE). The AI should remove capabilities the app doesn't use.

function buildAppJson(appId: string, displayName: string): string {
    const manifest = {
        id: appId,
        name: displayName || 'My App',
        version: '1.0.0',
        description: 'A new ChatOSS app. Replace this with what your app does.',
        icon: 'icon.svg',
        entry: 'index.html',
        capabilities: ['chatApi'],
        scopedDataKeys: [`${appId.replace(/^com\.example\./, '')}.state`],
        dataStoreRequests: [],
        toolsStoreRequests: [],
    };
    // Pretty-printed so it reads like a hand-authored manifest.
    return JSON.stringify(manifest, null, 2) + '\n';
}

// ── icon.svg ────────────────────────────────────────────────────────────────
// A simple, generic dock icon so the manifest's "icon" reference resolves to a
// real file (parseAipBytes throws if the named icon isn't in the archive). A
// rounded square with a grid glyph — a neutral "new app" placeholder the user
// is expected to replace with their own branding. Plain SVG, no dependencies.

function buildIconSvg(): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect x="16" y="16" width="96" height="96" rx="24" fill="#3b82f6"/>
  <rect x="34" y="34" width="26" height="26" rx="6" fill="#ffffff" opacity="0.9"/>
  <rect x="68" y="34" width="26" height="26" rx="6" fill="#ffffff" opacity="0.55"/>
  <rect x="34" y="68" width="26" height="26" rx="6" fill="#ffffff" opacity="0.55"/>
  <rect x="68" y="68" width="26" height="26" rx="6" fill="#ffffff" opacity="0.9"/>
</svg>
`;
}

// ── index.html ──────────────────────────────────────────────────────────────
// The suggested 3-column design from the task: files/project left sidebar,
// AI chat to the right of that, app content to the right of that. The content
// column starts with explanatory text about how building a .aip app works,
// suggested design patterns, and where to find the documentation.

function buildIndexHtml(displayName: string): string {
    const name = displayName || 'My App';
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(name)}</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <main class="app-shell">
    <!-- COLUMN 1 — Files / Project (left sidebar) -->
    <aside class="col-files pane">
      <header class="pane-titlebar">
        <div>
          <span class="eyebrow">Files</span>
          <strong>${escapeHtml(name)}</strong>
        </div>
        <button class="icon-button" type="button" title="New file" aria-label="New file">+</button>
      </header>
      <nav class="file-list" aria-label="Project files">
        <div class="file-item">app.json</div>
        <div class="file-item">index.html</div>
        <div class="file-item">style.css</div>
        <div class="file-item">icon.svg</div>
        <div class="file-item">AGENTS.md</div>
      </nav>
    </aside>

    <!-- COLUMN 2 — AI chat (middle) -->
    <section class="col-chat pane">
      <header class="pane-titlebar">
        <div>
          <span class="eyebrow">AI Chat</span>
          <strong>Ask the agent</strong>
        </div>
        <select id="model-picker" class="model-picker" aria-label="Model"></select>
      </header>
      <div id="chat-log" class="chat-log" aria-live="polite">
        <p class="chat-hint">Start a conversation to build your app. The agent can read and edit these files.</p>
      </div>
      <form id="chat-form" class="chat-form">
        <textarea id="chat-input" class="chat-input" placeholder="Ask the agent to build something…" rows="2"></textarea>
        <button type="submit" class="send-button">Send</button>
      </form>
    </section>

    <!-- COLUMN 3 — App content (right) -->
    <section class="col-content pane">
      <header class="pane-titlebar">
        <div>
          <span class="eyebrow">Preview</span>
          <strong>${escapeHtml(name)}</strong>
        </div>
      </header>
      <div class="content-body">
        <h1>👋 Welcome to your new ChatOSS app</h1>
        <p>
          This is the starter template for a <strong>.aip app</strong> — a folder of
          plain HTML, CSS, and JavaScript with an <code>app.json</code> manifest, zipped
          and installed into ChatOSS. No frameworks, no build step, no npm.
        </p>

        <h2>How building a .aip app works</h2>
        <ol>
          <li>Edit the files in the left sidebar — <code>index.html</code> is the entry point, <code>style.css</code> holds your styles, and <code>app.json</code> is the manifest.</li>
          <li>The live preview (right side in Create mode, or install the .aip to run it for real) shows your app exactly as it will run in the ChatOSS sandbox.</li>
          <li>Use the AI chat (middle column) to ask an agent to build or modify features for you. The agent can read and write these files.</li>
          <li>When you're done, <strong>Publish</strong> packages the folder into a .aip and installs it in your dock.</li>
        </ol>

        <h2>Suggested design pattern</h2>
        <p>
          This template uses the standard ChatOSS three-column layout that works well for
          most project- or collection-based apps:
        </p>
        <ul>
          <li><strong>Left — files / project library:</strong> list, create, and select the things your app organizes.</li>
          <li><strong>Middle — AI chat:</strong> a model picker from <code>window.chatoss.chat.listModels()</code> plus per-project chat history, with the current project state included in the system message.</li>
          <li><strong>Right — app content / canvas:</strong> the product-specific surface. This is the only column that should fundamentally change between apps — replace it with your own UI.</li>
        </ul>
        <p>
          Small single-purpose utilities may drop the pattern, but it is the default. Keep
          a light, clean look (system-ui font, hairline borders, one accent color) and
          define dark colors under <code>@media (prefers-color-scheme: dark)</code> so
          ChatOSS Light/Dark flows through.
        </p>

        <h2>Where to find documentation</h2>
        <ul>
          <li><strong>AGENTS.md</strong> in this project contains the full ChatOSS .aip app guide — every <code>window.chatoss.*</code> API, the manifest schema, capabilities, and permissions. The AI agent reads it automatically.</li>
          <li>The <strong>Docs app</strong> in your ChatOSS dock has an API reference and a worked example (Sticky Notes) you can study and install.</li>
        </ul>

        <h2>Quick start</h2>
        <p>Try asking the AI chat: <em>"Give the left column a working project list that saves to scopedData."</em></p>
      </div>
    </section>
  </main>

  <!-- A starter script: wires the model picker from the ChatOSS chat API.
       This is a skeleton — the AI agent will flesh it out as you build. -->
  <script>
    (async function () {
      // The chat API is available because app.json declares the "chatApi" capability.
      const chat = window.chatoss && window.chatoss.chat;
      if (!chat) return;
      try {
        const models = await chat.listModels();
        const picker = document.getElementById('model-picker');
        const def = await chat.getDefaultModel();
        for (const m of models) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.name + (m.available ? '' : ' (unavailable)');
          opt.disabled = !m.available;
          if (m.id === def) opt.selected = true;
          picker.appendChild(opt);
        }
      } catch (err) {
        console.warn('Could not load models', err);
      }
    })();
  </script>
</body>
</html>
`;
}

// ── style.css ───────────────────────────────────────────────────────────────
// A clean, theme-aware 3-column layout. Light by default, dark via the
// prefers-color-scheme media query so ChatOSS's Light/Dark/Auto flows through.

function buildStyleCss(): string {
    return `/* ${'App styles — light by default, dark via prefers-color-scheme'} */
:root {
  --bg: #ffffff;
  --surface: #f7f7f8;
  --surface-2: #ececee;
  --border: #e2e2e6;
  --text: #1c1c1e;
  --text-2: #555;
  --muted: #888;
  --accent: #3b82f6;
  --accent-fg: #ffffff;
  --radius: 10px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #181818;
    --surface: #1f1f1f;
    --surface-2: #2a2a2a;
    --border: #2e2e2e;
    --text: #f1f1f3;
    --text-2: #b0b0b4;
    --muted: #777;
    --accent: #4f8df7;
    --accent-fg: #ffffff;
  }
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  line-height: 1.5;
}

.app-shell {
  display: grid;
  grid-template-columns: 220px 320px 1fr;
  height: 100vh;
  gap: 1px;
  background: var(--border);
}

.pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--bg);
  overflow: hidden;
}

.pane-titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.pane-titlebar strong { font-size: 13px; font-weight: 650; }
.eyebrow {
  display: block;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--muted);
}

.icon-button {
  width: 26px; height: 26px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text-2);
  font-size: 16px; line-height: 1;
  cursor: pointer;
}
.icon-button:hover { background: var(--surface-2); color: var(--text); }

/* Column 1 — files */
.file-list { padding: 6px; overflow-y: auto; }
.file-item {
  padding: 6px 8px;
  border-radius: var(--radius);
  color: var(--text-2);
  cursor: pointer;
}
.file-item:hover { background: var(--surface-2); color: var(--text); }

/* Column 2 — chat */
.chat-log { flex: 1; overflow-y: auto; padding: 12px; }
.chat-hint { color: var(--muted); margin: 0; }
.chat-form {
  display: flex; gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}
.chat-input {
  flex: 1; min-width: 0;
  resize: none;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  padding: 8px;
  font: inherit;
}
.send-button {
  padding: 0 14px;
  border: 0;
  border-radius: var(--radius);
  background: var(--accent);
  color: var(--accent-fg);
  font-weight: 600;
  cursor: pointer;
}
.send-button:hover { opacity: 0.9; }
.model-picker {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
  padding: 4px 6px;
  font: inherit;
  max-width: 150px;
}

/* Column 3 — content */
.content-body { flex: 1; overflow-y: auto; padding: 24px 28px; }
.content-body h1 { font-size: 22px; margin: 0 0 12px; }
.content-body h2 { font-size: 16px; margin: 22px 0 8px; }
.content-body p, .content-body li { color: var(--text-2); }
.content-body code {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  background: var(--surface-2);
  padding: 1px 5px;
  border-radius: 5px;
  font-size: 12px;
}
.content-body ol, .content-body ul { padding-left: 20px; }
`;
}

// ── AGENTS.md ───────────────────────────────────────────────────────────────
// The full ChatOSS .aip app guide. This is the SAME content the Docs app's
// "Build with AI" page renders (AI_BUILD_GUIDE from src/docs/aiGuide.ts), so
// the agent authoring this app sees the real, current API contract — never a
// fabricated subset. We add a short project-specific header on top.

function buildAgentsMd(displayName: string, appId: string): string {
    const header = `# ${escapeMarkdown(displayName || 'My App')} — ChatOSS .aip project

You are building a ChatOSS \`.aip\` app in the project folder \`${appId}\`.
The complete, current guide for building ChatOSS apps follows. It is the
authoritative API contract — follow it exactly and do not invent APIs that
are not documented here.

---

`;
    return header + AI_BUILD_GUIDE;
}

// ── small helpers ───────────────────────────────────────────────────────────

function escapeHtml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeMarkdown(s: string): string {
    return s.replace(/([\\`*_{}[\]()#+\-.!])/g, '\\$1');
}