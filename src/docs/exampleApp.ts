// The Docs app's one canonical worked example — a COMPLETE, REAL .aip app.
//
// This is the single source of truth the Docs app renders, installs, and
// exports. Sticky Notes intentionally mirrors ChatOSS Kanban's product shape:
//   [ project library ] [ project-aware AI chat ] [ app-specific canvas ]
// App builders should start from this architecture and replace the right-hand
// canvas with the surface their product needs.

export interface ExampleFile {
    path: string;
    role: string;
    contents: string;
    explanation: string[];
}

export interface ExampleApp {
    id: string;
    name: string;
    fileName: string;
    files: ExampleFile[];
}

const STICKY_NOTES_APP_JSON = `{
  "id": "com.example.sticky-notes",
  "name": "Sticky Notes",
  "version": "1.0.0",
  "description": "Organize project notes by hand or with a project-aware AI agent.",
  "icon": "icon.svg",
  "capabilities": ["chatApi"],
  "scopedDataKeys": ["sticky-notes.state"]
}`;

const STICKY_NOTES_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sticky Notes</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <main class="app-shell">
    <aside class="library pane">
      <header class="library-head">
        <div>
          <span class="eyebrow">Library</span>
          <h1>Projects</h1>
        </div>
        <button id="add-project" class="icon-button" type="button" title="New project" aria-label="New project">+</button>
      </header>
      <div id="project-list" class="project-list"></div>
      <p class="library-tip">Hover a project and use its menu to rename or delete it.</p>
    </aside>

    <section class="chat-pane pane">
      <header class="pane-titlebar">
        <div>
          <span class="eyebrow">Sticky Notes Agent</span>
          <strong id="chat-project-name">Project</strong>
        </div>
        <button id="clear-chat" class="text-button" type="button">Clear chat</button>
      </header>

      <div id="chat-thread" class="chat-thread" aria-live="polite"></div>

      <form id="chat-form" class="composer">
        <textarea id="chat-input" rows="2" placeholder="Ask the agent to create, edit, move, or delete notes…"></textarea>
        <div class="composer-row">
          <label class="model-control">
            <span class="sr-only">Model</span>
            <select id="model-select" aria-label="AI model"></select>
          </label>
          <span id="chat-status" class="status">Ready</span>
          <button id="stop-chat" class="icon-button stop-button" type="button" title="Stop" aria-label="Stop" hidden>■</button>
          <button id="send-chat" class="send-button" type="submit" aria-label="Send">↑</button>
        </div>
      </form>
    </section>

    <section class="canvas">
      <header class="canvas-titlebar">
        <div>
          <span class="eyebrow">Canvas</span>
          <h2 id="canvas-title">Project</h2>
        </div>
        <div class="canvas-actions">
          <span id="note-count" class="note-count"></span>
          <button id="add-note" class="primary-button" type="button">+ New note</button>
        </div>
      </header>
      <div id="notes-grid" class="notes-grid"></div>
      <div id="empty-state" class="empty-state" hidden>
        <div class="empty-note" aria-hidden="true"></div>
        <h3>No notes yet</h3>
        <p>Create one by hand, or ask the agent in the middle pane.</p>
        <button id="empty-add" class="primary-button" type="button">Create a note</button>
      </div>
    </section>
  </main>

  <div id="modal-root" class="modal-root" hidden></div>

  <template id="note-template">
    <article class="sticky-note">
      <div class="note-topline">
        <select class="note-color" aria-label="Note color">
          <option value="yellow">Yellow</option>
          <option value="pink">Pink</option>
          <option value="blue">Blue</option>
          <option value="green">Green</option>
          <option value="purple">Purple</option>
          <option value="orange">Orange</option>
        </select>
        <button class="note-delete" type="button" title="Delete note" aria-label="Delete note">×</button>
      </div>
      <input class="note-title" type="text" maxlength="100" placeholder="Untitled" aria-label="Note title" />
      <textarea class="note-body" placeholder="Write something…" aria-label="Note body"></textarea>
      <div class="note-footer"><span class="note-updated"></span></div>
    </article>
  </template>

  <script src="main.js"></script>
</body>
</html>`;

const STICKY_NOTES_STYLE_CSS = `:root {
  color-scheme: light dark;
  --bg: #f7f7f5;
  --sidebar: #f0f0ed;
  --surface: #ffffff;
  --surface-2: #f4f4f1;
  --text: #202124;
  --muted: #72757a;
  --faint: #9aa0a6;
  --border: rgba(32, 33, 36, 0.12);
  --border-strong: rgba(32, 33, 36, 0.22);
  --accent: #1a73e8;
  --accent-hover: #1765cc;
  --shadow: 0 10px 28px rgba(32, 33, 36, 0.10);
  --yellow: #fff1a8;
  --pink: #f8c8dc;
  --blue: #cde8ff;
  --green: #d3efcf;
  --purple: #e4d4fa;
  --orange: #ffd7ad;
  font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #171817;
    --sidebar: #111211;
    --surface: #202220;
    --surface-2: #292b29;
    --text: #f1f3f1;
    --muted: #a8ada8;
    --faint: #777d77;
    --border: rgba(255, 255, 255, 0.10);
    --border-strong: rgba(255, 255, 255, 0.19);
    --accent: #8ab4f8;
    --accent-hover: #a8c7fa;
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    --yellow: #5a4c19;
    --pink: #5b3547;
    --blue: #254760;
    --green: #315137;
    --purple: #49385f;
    --orange: #62422c;
  }
}

* { box-sizing: border-box; }
html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
body { background: var(--bg); color: var(--text); }
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: default; opacity: 0.55; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }

.app-shell {
  height: 100vh;
  display: grid;
  grid-template-columns: 280px minmax(400px, 460px) minmax(360px, 1fr);
  background: var(--bg);
}

.pane { min-width: 0; min-height: 0; border-right: 1px solid var(--border); }
.library { display: flex; flex-direction: column; padding: 26px 12px 14px; background: var(--sidebar); }
.library-head, .pane-titlebar, .canvas-titlebar { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.library-head { padding: 14px 8px 16px; }
.eyebrow { display: block; margin-bottom: 3px; color: var(--muted); font-size: 10px; font-weight: 700; letter-spacing: 0.11em; text-transform: uppercase; }
h1, h2, h3, p { margin: 0; }
h1 { font-size: 18px; font-weight: 650; }
h2 { font-size: 15px; font-weight: 650; }

.icon-button, .text-button, .primary-button, .send-button {
  border: 1px solid var(--border);
  background: var(--surface);
  transition: background 120ms ease, border-color 120ms ease, transform 120ms ease;
}
.icon-button:hover, .text-button:hover { background: var(--surface-2); border-color: var(--border-strong); }
.icon-button { width: 30px; height: 30px; padding: 0; border-radius: 9px; font-size: 18px; line-height: 1; }
.text-button { padding: 6px 9px; border-radius: 8px; color: var(--muted); font-size: 11px; }
.primary-button { padding: 8px 12px; border-color: var(--accent); border-radius: 9px; background: var(--accent); color: #fff; font-size: 12px; font-weight: 650; }
.primary-button:hover, .send-button:hover { background: var(--accent-hover); }

.project-list { min-height: 0; flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 3px; }
.project-row { display: flex; align-items: center; gap: 9px; width: 100%; padding: 9px 10px; border: 0; border-radius: 9px; background: transparent; text-align: left; }
.project-row:hover { background: var(--surface-2); }
.project-row.active { background: var(--surface); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05); }
.project-dot { width: 8px; height: 8px; flex: 0 0 auto; border-radius: 99px; background: var(--accent); }
.project-name { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 560; }
.project-count { color: var(--faint); font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; }
.library-tip { padding: 10px 8px 0; color: var(--faint); font-size: 10px; line-height: 1.45; }

.chat-pane { position: relative; z-index: 2; display: flex; flex-direction: column; padding: 0 16px 14px; background: var(--bg); }
.pane-titlebar { height: 56px; flex: 0 0 auto; }
.pane-titlebar strong { display: block; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.chat-thread { min-height: 0; flex: 1; overflow: auto; padding: 12px 3px 18px; }
.chat-welcome { height: 100%; display: grid; place-content: center; gap: 8px; padding: 24px; text-align: center; }
.chat-welcome h3 { font-size: 18px; font-weight: 620; }
.chat-welcome p { max-width: 320px; color: var(--muted); font-size: 13px; line-height: 1.55; }
.message { margin-bottom: 20px; }
.message-role { margin-bottom: 6px; color: var(--muted); font-size: 10px; font-weight: 750; letter-spacing: 0.08em; text-transform: uppercase; }
.message-body { font-size: 13px; line-height: 1.62; white-space: pre-wrap; word-break: break-word; }
.message.user { display: flex; flex-direction: column; align-items: flex-end; }
.message.user .message-role { align-self: flex-end; }
.message.user .message-body { max-width: 88%; padding: 9px 12px; border: 1px solid var(--border); border-radius: 14px 14px 4px 14px; background: var(--surface-2); }

.composer { flex: 0 0 auto; padding: 9px; border: 1px solid var(--border-strong); border-radius: 15px; background: var(--surface); box-shadow: 0 4px 18px rgba(32, 33, 36, 0.07); }
.composer textarea { width: 100%; max-height: 160px; padding: 3px 4px 10px; resize: none; border: 0; outline: 0; background: transparent; font-size: 13px; line-height: 1.5; }
.composer-row { display: flex; align-items: center; gap: 8px; }
.model-control { min-width: 0; }
.model-control select { max-width: 190px; height: 28px; padding: 0 26px 0 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-size: 11px; }
.status { min-width: 0; flex: 1; overflow: hidden; color: var(--muted); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.send-button { width: 30px; height: 30px; border-color: var(--accent); border-radius: 9px; background: var(--accent); color: #fff; font-size: 17px; font-weight: 700; }
.stop-button { font-size: 10px; }

.canvas { min-width: 0; min-height: 0; display: grid; grid-template-rows: 58px minmax(0, 1fr); background: var(--bg); }
.canvas-titlebar { padding: 0 20px; border-bottom: 1px solid var(--border); }
.canvas-actions { display: flex; align-items: center; gap: 12px; }
.note-count { color: var(--muted); font-size: 11px; }
.notes-grid { min-height: 0; overflow: auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); align-content: start; gap: 18px; padding: 22px; }

.sticky-note { --note: var(--yellow); min-height: 220px; display: flex; flex-direction: column; padding: 12px 13px 11px; border: 1px solid color-mix(in srgb, var(--note) 75%, var(--border-strong)); border-radius: 3px 13px 13px 13px; background: var(--note); color: var(--text); box-shadow: 0 5px 16px rgba(32, 33, 36, 0.12); transition: transform 140ms ease, box-shadow 140ms ease; }
.sticky-note:hover { transform: translateY(-2px); box-shadow: var(--shadow); }
.sticky-note[data-color="pink"] { --note: var(--pink); }
.sticky-note[data-color="blue"] { --note: var(--blue); }
.sticky-note[data-color="green"] { --note: var(--green); }
.sticky-note[data-color="purple"] { --note: var(--purple); }
.sticky-note[data-color="orange"] { --note: var(--orange); }
.note-topline { min-height: 24px; display: flex; justify-content: space-between; align-items: center; }
.note-color { width: 24px; height: 22px; opacity: 0; border: 0; background: transparent; color: transparent; cursor: pointer; }
.note-delete { width: 24px; height: 24px; opacity: 0; padding: 0; border: 0; border-radius: 7px; background: rgba(0, 0, 0, 0.07); font-size: 18px; line-height: 1; }
.sticky-note:hover .note-color, .sticky-note:focus-within .note-color, .sticky-note:hover .note-delete, .sticky-note:focus-within .note-delete { opacity: 0.65; }
.note-title, .note-body { width: 100%; border: 0; outline: 0; background: transparent; }
.note-title { padding: 4px 0 8px; font-size: 16px; font-weight: 680; }
.note-body { min-height: 116px; flex: 1; resize: none; font-size: 13px; line-height: 1.55; }
.note-footer { min-height: 16px; padding-top: 7px; color: color-mix(in srgb, currentColor 58%, transparent); font-size: 9px; text-align: right; }

.empty-state { grid-row: 2; place-self: center; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 30px; text-align: center; }
.empty-state[hidden] { display: none; }
.empty-state p { max-width: 290px; color: var(--muted); font-size: 13px; line-height: 1.5; }
.empty-note { width: 58px; height: 58px; margin-bottom: 5px; border-radius: 4px 15px 15px 15px; background: var(--yellow); box-shadow: var(--shadow); transform: rotate(-4deg); }

.project-row .row-actions { display: none; gap: 2px; }
.project-row:hover .row-actions, .project-row:focus-within .row-actions { display: inline-flex; }
.row-actions button { width: 22px; height: 22px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font-size: 13px; line-height: 1; }
.row-actions button:hover { background: var(--surface-2); color: var(--text); }
.row-actions button.danger:hover { background: color-mix(in srgb, #d93025 14%, transparent); color: #d93025; }

.modal-root { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 24px; background: rgba(0, 0, 0, 0.34); }
.modal-root[hidden] { display: none; }
.modal { width: min(420px, 100%); padding: 22px; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); box-shadow: var(--shadow); }
.modal h3 { margin-bottom: 6px; font-size: 16px; font-weight: 650; }
.modal p { margin-bottom: 14px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.modal input, .modal textarea { width: 100%; margin-bottom: 16px; padding: 9px 11px; border: 1px solid var(--border-strong); border-radius: 9px; background: var(--surface-2); font-size: 13px; outline: 0; }
.modal input:focus, .modal textarea:focus { border-color: var(--accent); }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
.modal-actions button { padding: 8px 14px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface); font-size: 12px; font-weight: 600; }
.modal-actions button:hover { background: var(--surface-2); }
.modal-actions .primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.modal-actions .primary:hover { background: var(--accent-hover); }
.modal-actions .danger { border-color: #d93025; background: #d93025; color: #fff; }
.modal-actions .danger:hover { background: #b3261e; }

@media (max-width: 1000px) {
  .app-shell { grid-template-columns: 230px minmax(350px, 420px) minmax(320px, 1fr); }
}`;

const STICKY_NOTES_MAIN_JS = `const STORAGE_KEY = 'sticky-notes.state';
const COLORS = ['yellow', 'pink', 'blue', 'green', 'purple', 'orange'];
const byId = (id) => document.getElementById(id);
const uid = (prefix) => prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

const els = {
  projectList: byId('project-list'), addProject: byId('add-project'),
  projectName: byId('chat-project-name'), canvasTitle: byId('canvas-title'),
  noteCount: byId('note-count'), notesGrid: byId('notes-grid'), empty: byId('empty-state'),
  addNote: byId('add-note'), emptyAdd: byId('empty-add'), noteTemplate: byId('note-template'),
  modalRoot: byId('modal-root'),
  chatThread: byId('chat-thread'), chatForm: byId('chat-form'), chatInput: byId('chat-input'),
  modelSelect: byId('model-select'), chatStatus: byId('chat-status'), sendChat: byId('send-chat'),
  stopChat: byId('stop-chat'), clearChat: byId('clear-chat')
};

let state = null;
let saveTimer = 0;
let controller = null;
let modelChoices = [];

function closePrompt() {
  els.modalRoot.hidden = true;
  els.modalRoot.replaceChildren();
}

function showPrompt({ title, description, value, placeholder, okLabel, onOk }) {
  closePrompt();
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.innerHTML = '<h3></h3><p></p><input type="text" /><div class="modal-actions"><button type="button" class="cancel">Cancel</button><button type="button" class="primary"></button></div>';
  modal.querySelector('h3').textContent = title;
  if (description) modal.querySelector('p').textContent = description;
  const input = modal.querySelector('input');
  input.value = value || '';
  input.placeholder = placeholder || '';
  const ok = modal.querySelector('.primary');
  ok.textContent = okLabel || 'Save';
  const commit = () => {
    const result = input.value.trim();
    closePrompt();
    onOk(result);
  };
  ok.addEventListener('click', commit);
  modal.querySelector('.cancel').addEventListener('click', closePrompt);
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } else if (event.key === 'Escape') closePrompt(); });
  els.modalRoot.append(modal);
  els.modalRoot.hidden = false;
  input.focus();
  input.select();
}

function showConfirm({ title, description, okLabel, danger, onOk }) {
  closePrompt();
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.innerHTML = '<h3></h3><p></p><div class="modal-actions"><button type="button" class="cancel">Cancel</button><button type="button" class="primary"></button></div>';
  modal.querySelector('h3').textContent = title;
  if (description) modal.querySelector('p').textContent = description;
  const ok = modal.querySelector('.primary');
  ok.textContent = okLabel || 'Confirm';
  ok.classList.toggle('danger', !!danger);
  ok.addEventListener('click', () => { closePrompt(); onOk(); });
  modal.querySelector('.cancel').addEventListener('click', closePrompt);
  els.modalRoot.append(modal);
  els.modalRoot.hidden = false;
  ok.focus();
}

function starterState() {
  const projectId = uid('project');
  const now = Date.now();
  return {
    activeProjectId: projectId,
    projects: [{
      id: projectId, name: 'Product launch', model: '', messages: [],
      notes: [
        { id: uid('note'), title: 'Launch day', body: 'Confirm the release checklist and share the announcement.', color: 'yellow', createdAt: now, updatedAt: now },
        { id: uid('note'), title: 'Customer questions', body: 'Collect the top questions for a short FAQ.', color: 'blue', createdAt: now, updatedAt: now }
      ]
    }]
  };
}

function normalizeState(value) {
  if (!value || !Array.isArray(value.projects) || value.projects.length === 0) return starterState();
  value.projects.forEach((project) => {
    if (!Array.isArray(project.notes)) project.notes = [];
    if (!Array.isArray(project.messages)) project.messages = [];
    if (typeof project.model !== 'string') project.model = '';
  });
  if (!value.projects.some((project) => project.id === value.activeProjectId)) value.activeProjectId = value.projects[0].id;
  return value;
}

function activeProject() {
  return state.projects.find((project) => project.id === state.activeProjectId) || state.projects[0];
}

function queueSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void persist(), 180);
}

async function persist() {
  clearTimeout(saveTimer);
  await window.chatoss.scopedData.set(STORAGE_KEY, state);
}

function cleanText(value, fallback) {
  const text = String(value == null ? '' : value).trim();
  return text || fallback;
}

function findProject(name) {
  const needle = cleanText(name, '').toLowerCase();
  if (!needle) return activeProject();
  const exact = state.projects.find((project) => project.name.toLowerCase() === needle);
  if (exact) return exact;
  const matches = state.projects.filter((project) => project.name.toLowerCase().includes(needle));
  return matches.length === 1 ? matches[0] : null;
}

function findNote(project, title) {
  const needle = cleanText(title, '').toLowerCase();
  const exact = project.notes.find((note) => note.title.toLowerCase() === needle);
  if (exact) return exact;
  const matches = project.notes.filter((note) => note.title.toLowerCase().includes(needle));
  return matches.length === 1 ? matches[0] : null;
}

function createProject(name) {
  const project = { id: uid('project'), name: cleanText(name, 'Untitled project'), model: activeProject()?.model || '', messages: [], notes: [] };
  state.projects.unshift(project);
  state.activeProjectId = project.id;
  queueSave(); render();
  return project;
}

function renameProject(project, name) {
  project.name = cleanText(name, project.name);
  queueSave(); render();
}

function deleteProject(project) {
  if (state.projects.length === 1) throw new Error('Keep at least one project.');
  state.projects = state.projects.filter((entry) => entry.id !== project.id);
  if (state.activeProjectId === project.id) state.activeProjectId = state.projects[0].id;
  queueSave(); render();
}

function createNote(project, input) {
  const now = Date.now();
  const note = {
    id: uid('note'), title: cleanText(input.title, 'Untitled note'),
    body: String(input.body == null ? '' : input.body),
    color: COLORS.includes(input.color) ? input.color : 'yellow', createdAt: now, updatedAt: now
  };
  project.notes.unshift(note);
  queueSave(); render();
  return note;
}

function updateNote(project, note, patch) {
  if (patch.title !== undefined) note.title = cleanText(patch.title, note.title);
  if (patch.body !== undefined) note.body = String(patch.body);
  if (patch.color !== undefined && COLORS.includes(patch.color)) note.color = patch.color;
  note.updatedAt = Date.now();
  queueSave(); render();
}

function deleteNote(project, note) {
  project.notes = project.notes.filter((entry) => entry.id !== note.id);
  queueSave(); render();
}

function moveNote(note, fromProject, toProject) {
  fromProject.notes = fromProject.notes.filter((entry) => entry.id !== note.id);
  toProject.notes.unshift(note);
  note.updatedAt = Date.now();
  queueSave(); render();
}

function projectSnapshot(project) {
  return '# Current project: ' + project.name + '\\n' +
    (project.notes.length ? project.notes.map((note, index) =>
      (index + 1) + '. ' + note.title + ' [' + note.color + ']\\n' + (note.body || '(empty)')
    ).join('\\n\\n') : '(No notes)');
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(timestamp);
}

function renderProjects() {
  els.projectList.replaceChildren();
  state.projects.forEach((project) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-row' + (project.id === state.activeProjectId ? ' active' : '');
    button.innerHTML = '<span class="project-dot"></span><span class="project-name"></span><span class="project-count"></span><span class="row-actions"><button type="button" class="rename" title="Rename" aria-label="Rename project">✎</button><button type="button" class="delete danger" title="Delete" aria-label="Delete project">🗑</button></span>';
    button.querySelector('.project-name').textContent = project.name;
    button.querySelector('.project-count').textContent = project.notes.length;
    button.addEventListener('click', (event) => {
      if (event.target.closest('.row-actions')) return;
      state.activeProjectId = project.id; queueSave(); render();
    });
    button.querySelector('.rename').addEventListener('click', (event) => {
      event.stopPropagation();
      showPrompt({
        title: 'Rename project',
        description: 'Change the project name.',
        value: project.name,
        okLabel: 'Rename',
        onOk: (name) => { if (name) renameProject(project, name); }
      });
    });
    button.querySelector('.delete').addEventListener('click', (event) => {
      event.stopPropagation();
      showConfirm({
        title: 'Delete "' + project.name + '"?',
        description: 'This removes the project and all of its notes.',
        okLabel: 'Delete',
        danger: true,
        onOk: () => { try { deleteProject(project); } catch (error) { els.chatStatus.textContent = error.message; } }
      });
    });
    els.projectList.append(button);
  });
}

function renderNotes() {
  const project = activeProject();
  els.notesGrid.replaceChildren();
  project.notes.forEach((note) => {
    const card = els.noteTemplate.content.firstElementChild.cloneNode(true);
    card.dataset.color = note.color;
    const title = card.querySelector('.note-title');
    const body = card.querySelector('.note-body');
    const color = card.querySelector('.note-color');
    const updated = card.querySelector('.note-updated');
    title.value = note.title; body.value = note.body; color.value = note.color;
    updated.textContent = formatTime(note.updatedAt);
    title.addEventListener('input', () => {
      note.title = title.value; note.updatedAt = Date.now(); updated.textContent = formatTime(note.updatedAt);
      queueSave(); renderProjects();
    });
    body.addEventListener('input', () => {
      note.body = body.value; note.updatedAt = Date.now(); updated.textContent = formatTime(note.updatedAt); queueSave();
    });
    color.addEventListener('change', () => {
      note.color = color.value; note.updatedAt = Date.now(); card.dataset.color = color.value; queueSave();
    });
    card.querySelector('.note-delete').addEventListener('click', () => {
      showConfirm({
        title: 'Delete "' + (note.title || 'Untitled note') + '"?',
        okLabel: 'Delete',
        danger: true,
        onOk: () => deleteNote(project, note)
      });
    });
    els.notesGrid.append(card);
  });
  els.notesGrid.hidden = project.notes.length === 0;
  els.empty.hidden = project.notes.length !== 0;
  els.noteCount.textContent = project.notes.length + (project.notes.length === 1 ? ' note' : ' notes');
}

function renderChat() {
  const project = activeProject();
  els.chatThread.replaceChildren();
  if (!project.messages.length) {
    const welcome = document.createElement('div');
    welcome.className = 'chat-welcome';
    welcome.innerHTML = '<h3>Work with your notes</h3><p>This agent sees the selected project and has full CRUD access to its projects and notes. Try “Create three launch ideas” or “Move the FAQ note to a new Support project.”</p>';
    els.chatThread.append(welcome);
    return;
  }
  project.messages.forEach((message) => {
    const item = document.createElement('div');
    item.className = 'message ' + message.role;
    const role = document.createElement('div'); role.className = 'message-role';
    role.textContent = message.role === 'user' ? 'You' : 'Assistant';
    const body = document.createElement('div'); body.className = 'message-body'; body.textContent = message.content;
    item.append(role, body); els.chatThread.append(item);
  });
  requestAnimationFrame(() => { els.chatThread.scrollTop = els.chatThread.scrollHeight; });
}

function renderModelSelection() {
  const project = activeProject();
  const current = project.model || modelChoices.find((model) => model.available)?.id || '';
  const previousModel = project.model;
  els.modelSelect.replaceChildren();
  modelChoices.forEach((model) => {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.name + (model.source === 'local' ? ' · local' : model.source === 'custom' ? ' · your key' : ' · cloud') + (model.available ? '' : ' · unavailable');
    option.disabled = !model.available;
    els.modelSelect.append(option);
  });
  if (!modelChoices.length) {
    const option = document.createElement('option'); option.value = ''; option.textContent = 'No models available'; els.modelSelect.append(option);
  }
  project.model = modelChoices.some((model) => model.id === current && model.available) ? current : (modelChoices.find((model) => model.available)?.id || '');
  if (project.model !== previousModel) queueSave();
  els.modelSelect.value = project.model;
  els.sendChat.disabled = !project.model || !!controller;
}

function render() {
  const project = activeProject();
  els.projectName.textContent = project.name; els.canvasTitle.textContent = project.name;
  renderProjects(); renderNotes(); renderChat(); renderModelSelection();
}

const TOOLS = [
  { type: 'function', function: { name: 'list_projects', description: 'List all projects and note counts.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'create_project', description: 'Create and open a project.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'open_project', description: 'Open a project by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'rename_project', description: 'Rename a project.', parameters: { type: 'object', properties: { project: { type: 'string' }, name: { type: 'string' } }, required: ['project', 'name'] } } },
  { type: 'function', function: { name: 'delete_project', description: 'Delete a project and its notes.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'] } } },
  { type: 'function', function: { name: 'list_notes', description: 'Read all notes in a project. Defaults to the selected project.', parameters: { type: 'object', properties: { project: { type: 'string' } } } } },
  { type: 'function', function: { name: 'create_note', description: 'Create a note in a project. Defaults to the selected project.', parameters: { type: 'object', properties: { project: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, color: { type: 'string', enum: COLORS } }, required: ['title'] } } },
  { type: 'function', function: { name: 'update_note', description: 'Update a note by title in a project.', parameters: { type: 'object', properties: { project: { type: 'string' }, title: { type: 'string' }, new_title: { type: 'string' }, body: { type: 'string' }, color: { type: 'string', enum: COLORS } }, required: ['title'] } } },
  { type: 'function', function: { name: 'delete_note', description: 'Delete a note by title in a project.', parameters: { type: 'object', properties: { project: { type: 'string' }, title: { type: 'string' } }, required: ['title'] } } },
  { type: 'function', function: { name: 'move_note', description: 'Move a note from one project to another.', parameters: { type: 'object', properties: { title: { type: 'string' }, from_project: { type: 'string' }, to_project: { type: 'string' } }, required: ['title', 'to_project'] } } }
];

async function executeTool(call) {
  const name = call.function.name;
  const args = call.function.arguments || {};
  try {
    if (name === 'list_projects') return state.projects.map((project) => project.name + ' (' + project.notes.length + ' notes)' + (project.id === state.activeProjectId ? ' [open]' : '')).join('\\n');
    if (name === 'create_project') { const project = createProject(args.name); return 'Created and opened project "' + project.name + '".'; }
    if (name === 'open_project') {
      const project = findProject(args.name); if (!project) return 'Error: project not found or name is ambiguous.';
      state.activeProjectId = project.id; queueSave(); render(); return 'Opened project "' + project.name + '".';
    }
    if (name === 'rename_project') {
      const project = findProject(args.project); if (!project) return 'Error: project not found or name is ambiguous.';
      const old = project.name; renameProject(project, args.name); return 'Renamed project "' + old + '" to "' + project.name + '".';
    }
    if (name === 'delete_project') {
      const project = findProject(args.project); if (!project) return 'Error: project not found or name is ambiguous.';
      const old = project.name; deleteProject(project); return 'Deleted project "' + old + '".';
    }
    const project = findProject(args.project || args.from_project);
    if (!project) return 'Error: project not found or name is ambiguous.';
    if (name === 'list_notes') return projectSnapshot(project);
    if (name === 'create_note') { const note = createNote(project, args); return 'Created note "' + note.title + '" in "' + project.name + '".'; }
    const note = findNote(project, args.title);
    if (!note) return 'Error: note not found or title is ambiguous.';
    if (name === 'update_note') {
      const old = note.title; updateNote(project, note, { title: args.new_title, body: args.body, color: args.color });
      return 'Updated note "' + old + '" in "' + project.name + '".';
    }
    if (name === 'delete_note') { const old = note.title; deleteNote(project, note); return 'Deleted note "' + old + '" from "' + project.name + '".'; }
    if (name === 'move_note') {
      const target = findProject(args.to_project); if (!target) return 'Error: destination project not found or name is ambiguous.';
      moveNote(note, project, target); return 'Moved note "' + note.title + '" from "' + project.name + '" to "' + target.name + '".';
    }
    return 'Error: unknown tool "' + name + '".';
  } catch (error) { return 'Error: ' + error.message; }
}

function setRunning(running) {
  els.chatInput.disabled = running; els.modelSelect.disabled = running;
  els.sendChat.disabled = running || !activeProject().model; els.stopChat.hidden = !running;
  els.chatStatus.textContent = running ? 'Working…' : 'Ready';
}

async function sendMessage(text) {
  const projectAtStart = activeProject();
  const model = projectAtStart.model;
  if (!text.trim() || !model || controller) return;
  const priorMessages = projectAtStart.messages.map((message) => ({ role: message.role, content: message.content }));
  projectAtStart.messages.push({ role: 'user', content: text.trim() });
  const assistant = { role: 'assistant', content: '' };
  projectAtStart.messages.push(assistant);
  els.chatInput.value = ''; queueSave(); renderChat();
  controller = new AbortController(); setRunning(true);

  const messages = [
    {
      role: 'system',
      content: 'You are the Sticky Notes project agent. Use tools for every requested data change; never claim success without a successful tool result. You have full project and note CRUD. Work primarily in the currently selected project, but use project tools when asked. Current state:\\n\\n' + projectSnapshot(projectAtStart) + '\\n\\nAll projects: ' + state.projects.map((project) => project.name).join(', ')
    },
    ...priorMessages,
    { role: 'user', content: text.trim() }
  ];
  let streamedReply = '';
  const annotations = [];

  try {
    const result = await window.chatoss.chat.runTurn({
      model, messages, tools: TOOLS,
      onToken: (token) => {
        streamedReply += token;
        assistant.content = [...annotations, streamedReply].filter(Boolean).join('\\n\\n');
        if (activeProject().id === projectAtStart.id) renderChat();
      },
      onToolCall: async (call) => {
        const outcome = await executeTool(call);
        annotations.push('⚙ ' + call.function.name + ' — ' + outcome);
        assistant.content = [...annotations, streamedReply].filter(Boolean).join('\\n\\n');
        if (activeProject().id === projectAtStart.id) renderChat();
        return outcome;
      },
      signal: controller.signal
    });
    assistant.content = [...annotations, streamedReply || (result.aborted ? 'Stopped.' : result.content || 'Done.')].filter(Boolean).join('\\n\\n');
    els.chatStatus.textContent = result.aborted ? 'Stopped' : 'Done';
  } catch (error) {
    assistant.content = [...annotations, streamedReply, 'Error: ' + error.message].filter(Boolean).join('\\n\\n');
    els.chatStatus.textContent = 'Could not complete the turn';
  } finally {
    controller = null; queueSave(); setRunning(false); render();
  }
}

async function loadModels() {
  try {
    modelChoices = await window.chatoss.chat.listModels();
    const defaultModel = await window.chatoss.chat.getDefaultModel();
    state.projects.forEach((project) => {
      if (!project.model && modelChoices.some((model) => model.id === defaultModel && model.available)) project.model = defaultModel;
    });
  } catch (error) {
    modelChoices = []; els.chatStatus.textContent = 'Models unavailable: ' + error.message;
  }
}

els.addProject.addEventListener('click', () => {
  showPrompt({
    title: 'New project',
    description: 'Give the project a name.',
    placeholder: 'Project name',
    okLabel: 'Create',
    onOk: (name) => { if (name) createProject(name); }
  });
});
const addManualNote = () => createNote(activeProject(), { title: 'Untitled note', body: '', color: COLORS[activeProject().notes.length % COLORS.length] });
els.addNote.addEventListener('click', addManualNote);
els.emptyAdd.addEventListener('click', addManualNote);
els.modelSelect.addEventListener('change', () => { activeProject().model = els.modelSelect.value; queueSave(); });
els.clearChat.addEventListener('click', () => {
  if (!activeProject().messages.length) return;
  showConfirm({
    title: 'Clear this chat?',
    description: 'This removes the conversation history for the current project.',
    okLabel: 'Clear',
    danger: true,
    onOk: () => { activeProject().messages = []; queueSave(); renderChat(); }
  });
});
els.stopChat.addEventListener('click', () => controller?.abort());
els.modalRoot.addEventListener('click', (event) => { if (event.target === els.modalRoot) closePrompt(); });
window.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !els.modalRoot.hidden) closePrompt(); });
els.chatForm.addEventListener('submit', (event) => { event.preventDefault(); void sendMessage(els.chatInput.value); });
els.chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); els.chatForm.requestSubmit(); }
});
window.addEventListener('beforeunload', () => { if (state) void persist(); });

async function main() {
  const saved = await window.chatoss.scopedData.get(STORAGE_KEY);
  state = normalizeState(saved);
  await loadModels(); await persist(); render();
}

void main();`;

const STICKY_NOTES_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="paper" x1="24" y1="18" x2="104" y2="110" gradientUnits="userSpaceOnUse">
      <stop stop-color="#fff4a8"/><stop offset="1" stop-color="#f9c94f"/>
    </linearGradient>
  </defs>
  <rect x="18" y="16" width="92" height="94" rx="22" fill="url(#paper)"/>
  <path d="M79 110h9c12.15 0 22-9.85 22-22v-9L79 110Z" fill="#e7ad2f"/>
  <path d="M38 47h52M38 64h42M38 81h29" stroke="#5f521d" stroke-width="7" stroke-linecap="round" opacity=".72"/>
</svg>`;

export const STICKY_NOTES_EXAMPLE: ExampleApp = {
    id: 'com.example.sticky-notes',
    name: 'Sticky Notes',
    fileName: 'sticky-notes.aip',
    files: [
        {
            path: 'app.json', role: 'The manifest', contents: STICKY_NOTES_APP_JSON,
            explanation: [
                'The app needs only chatApi. Project data and chat histories stay private in scopedData, so no approval prompt is needed.',
                'One state key contains projects, notes, per-project chat history, and the model chosen for each project.',
            ],
        },
        {
            path: 'index.html', role: 'The three-column shell', contents: STICKY_NOTES_INDEX_HTML,
            explanation: [
                'The DOM follows the canonical ChatOSS layout: project library, AI chat, then the app-specific sticky-note canvas.',
                'Every feature is also available by hand: projects and notes never depend on the AI.',
            ],
        },
        {
            path: 'style.css', role: 'The visual system', contents: STICKY_NOTES_STYLE_CSS,
            explanation: [
                'The variables, quiet borders, sidebar, composer, and canvas proportions deliberately mirror the built-in Kanban app.',
                'prefers-color-scheme keeps the whole app in sync with ChatOSS Light, Dark, or Auto theme.',
            ],
        },
        {
            path: 'main.js', role: 'State, model picker, and CRUD agent', contents: STICKY_NOTES_MAIN_JS,
            explanation: [
                'Projects, notes, chat history, and each project’s selected model persist through scopedData.',
                'chat.listModels() supplies the in-app picker; chat.runTurn({ model }) uses that choice. Complete project and note CRUD tools operate on the currently selected project.',
            ],
        },
        {
            path: 'icon.svg', role: 'The dock icon', contents: STICKY_NOTES_ICON_SVG,
            explanation: ['A square SVG is small, scales cleanly, and becomes the app’s dock icon.'],
        },
    ],
};

export const EXAMPLES = { stickyNotes: STICKY_NOTES_EXAMPLE } as const;

export const exampleFileBytes = (app: ExampleApp): Record<string, Uint8Array> => {
    const encoder = new TextEncoder();
    return Object.fromEntries(app.files.map((file) => [file.path, encoder.encode(file.contents)]));
};

export const exampleMarkdown = (app: ExampleApp): string => {
    const parts = [
        `# ${app.name} — complete ChatOSS app`,
        '',
        `Put these files at the root of one folder. Zip the files, rename the zip to \`${app.fileName}\`, and drop it on the ChatOSS Apps app.`,
        '',
    ];
    for (const file of app.files) {
        const ext = file.path.split('.').pop() ?? '';
        parts.push(`## ${file.path}`, '', `\`\`\`${ext}`, file.contents, '\`\`\`', '');
    }
    return parts.join('\n');
};
