// The Code agent's ADVERTISED TOOL SURFACE — the schemas the engine offers the
// model, plus the single assembler that decides which ones a given turn gets.
//
// Split out of useChat.ts so it can be unit tested. useChat.ts is a React
// hook module: importing it pulls in React, the Tauri bridge, and the DB layer,
// so `assembleCodeTools` — the ONE gatekeeper for what the Code agent can do —
// had no test covering it. Everything here is pure (schemas + array assembly),
// value-imports only pure modules, and loads in a bare node/tsx process, so
// codeAgentTools.test.ts can lock the read-only and Kanban-gating invariants.
//
// The engine (useChat.ts) imports these back: the assembler for the request,
// and the *_NAME constants + read-only sets for the tool loop's dispatch and its
// hard read-only backstop. Keep the schemas here and the DISPATCH there.

import type { ToolDefinition } from '../lib/ollama';
import { codeToolDefinitions, MERGE_WORKTREE_TOOL, LEAVE_WORKTREE_TOOL } from '../lib/codeTools';
import { filterKanbanTools, kanbanToolDefinitions } from '../lib/kanbanTools';
import { ASK_QUESTION_TOOL } from '../lib/askQuestion';
import { END_CONVERSATION_TOOL } from '../lib/safety';
import { webToolDefinitions } from '../lib/webTools';
import { mcpToolDefinitions, isMcpToolName } from '../lib/mcpRuntime';
import { appToolDefinitions, isAppToolName } from '../lib/globalToolsStore';
import { UPDATE_PLAN_TOOL } from '../lib/updatePlan';
import { ORCHESTRATION_TOOL_DEFINITIONS } from '../lib/orchestratorTools';
import { LAUNCH_TOOL_DEFINITIONS } from '../lib/launchTools';
import { OFFER_FOLLOW_UP_REVIEW_TOOL, PR_RECORD_FINDINGS_TOOL, PR_REVIEW_TOOL_DEFINITIONS } from '../lib/prReviewTools';
import { AGENTS_INDEX_TOOL, READ_AGENTS_SECTION_TOOL } from '../lib/agentsIndex';
import { REPO_OUTLINE_NAME, FIND_FILES_NAME, SEARCH_FILES_NAME } from './turn/searchHandlers';
import { isCodingSurface, surfaceWants, type ChatSurface, type ToolFamily } from '../lib/chatSurfaces';
// The store's category list is the SINGLE source of truth for the schema enum
// below — importing it (rather than re-typing the list here) is what keeps the
// tool's enum and the publish form from drifting apart when a category is added.
import { STORE_CATEGORIES } from '../apps/appStoreData';

// Kanban subsets that stay allowed in read-only Plan/Ask mode. Code file tools
// that mutate are blocked the same way in read-only mode.
// Code only ever offers get_board once a board is @-attached — see the
// boardAttached guard in the assembler, which keeps Code off Kanban entirely
// until then.
export const READONLY_KANBAN_TOOLS = new Set(['get_board']);
export const MUTATING_CODE_TOOLS = new Set(['write_file', 'edit_file']);

// Read-only (Plan/Ask) escape hatch. Editing tools aren't advertised in read-only
// mode, so a compliant model would otherwise just refuse in prose ("I can't / not
// exposed to me") when the user asks for a change. Instead we advertise THIS tool in
// read-only mode and tell the model to call it for any change request — it sets
// `modeBlocked`, surfacing the one-click "Switch to Agent & run" banner (which calls
// retryInAgentMode). So the user is offered the switch instead of hitting a dead end.
export const REQUEST_AGENT_MODE_NAME = 'request_agent_mode';
const REQUEST_AGENT_MODE_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: REQUEST_AGENT_MODE_NAME,
        description:
            "Call this ONLY when you are in read-only Plan or Ask mode and the user wants a MUTATING action you cannot perform read-only — edit or create a file, run a shell command, or create/edit/move/delete/complete Kanban projects, columns, or cards. It does NOT make the change; it asks the app to offer the user a one-click switch to Agent mode, where you can carry it out. ALWAYS prefer this over refusing or suggesting another app/API. Do NOT call it for READ-ONLY work — reading files, searching, listing directories, checking model capabilities, web_search, or web_fetch are all available to you already and never require a mode switch. If you can answer with read-only tools, just do that and never call this. Pass a short `summary` of what the user wants done.",
        parameters: {
            type: 'object',
            properties: {
                summary: {
                    type: 'string',
                    description: 'Short description of the change the user wants, e.g. "add a card titled X to To Do".',
                },
            },
        },
    },
};

// 🔎 PR Review's version of the escape hatch. The Plan/Ask description above names
// "read-only Plan or Ask mode" and lists shell commands among the things it cannot
// do — both false here (PR Review has run_command, and is a different mode). A
// description that contradicts the mode reads as a bug to a literal-minded model, so
// this mode gets its own wording. Same tool name, same handler: the banner it
// raises is mode-aware (turn/toolContext.ts).
const REQUEST_AGENT_MODE_TOOL_PR_REVIEW: ToolDefinition = {
    type: 'function',
    function: {
        name: REQUEST_AGENT_MODE_NAME,
        description:
            'Call this ONLY when the user wants you to CHANGE their project — fix what the review found, edit or create a file, commit, push, or edit a Kanban board. PR Review mode never changes the project. This does NOT make the change: it asks the app to offer the user a one-click switch to Agent mode, where you can carry it out. Do NOT call it to read, search, run a read-only command, check out the PR for review, or stage and post a review — all of that is already available here. Pass a short `summary` of what the user wants done.',
        parameters: {
            type: 'object',
            properties: {
                summary: {
                    type: 'string',
                    description: 'Short description of the change the user wants, e.g. "apply the two fixes from the review".',
                },
            },
        },
    },
};

// Lets the agent SUGGEST a follow-up task. It does NOT do the work — it surfaces a chip
// in the top-right corner with a "Start" button; clicking it spins the task off into a
// new Code chat seeded with the description. Use for worthwhile work that's OUT OF SCOPE
// for the current request (a refactor, a found bug, missing tests, a cleanup) — not for
// things you can just do now.
export const PROPOSE_TASK_NAME = 'propose_task';
const PROPOSE_TASK_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: PROPOSE_TASK_NAME,
        description:
            'Create a follow-up task the user can Start in a new Code chat (appears as a clickable chip in the top-right; it does NOT run now). Use when the user wants work in another repo or a fresh conversation — e.g. implement a feature in between-music-app-ios, fix something in a sibling project, or spin off follow-up coding from this chat. Include enough detail for a fresh chat with no history. Do NOT use Kanban board tools for cross-repo work unless a board is @-attached.',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'A short imperative title, e.g. "Handle 422 on Start a new station (iOS)".' },
                description: {
                    type: 'string',
                    description:
                        'Self-contained task description — enough for a fresh chat to act without seeing this conversation.',
                },
                project: {
                    type: 'string',
                    description:
                        'Target project folder name or path from the known-projects list (e.g. "between-music-app-ios"). Omit to use the currently open Root.',
                },
                board: {
                    type: 'string',
                    description:
                        'Optional Kanban board to attach to the new task chat on Start — the board id or its exact name (e.g. "ChatOSS Backlog"). Omit if no board is needed.',
                },
                worktree: {
                    type: 'boolean',
                    description:
                        'Whether to run the task in its OWN git worktree (a separate working directory on its own branch), isolated from the main checkout. Defaults to true — worktrees keep concurrent work from clashing on the same repo. Set false to run in the main checkout instead. Ignored when the target project is not a git repo.',
                },
            },
            required: ['title', 'description'],
        },
    },
};

// 🔴 The background option's wording is load-bearing. Rust kills a background
// child that is still running at BACKGROUND_EXEC_DEFAULT_TIMEOUT_MS
// (src-tauri/src/pty.rs — 2 hours), and there is no cancel tool yet. An
// earlier description told the model to use it for "dev servers": a server
// started that way silently dies two hours in. Keep the "finishes on its own /
// not for servers" framing in sync with that constant.
const RUN_COMMAND_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: 'run_command',
        description:
            'Run a shell command in the project Root shown in system context, or in another known project folder via "cwd". Pass ONLY the command string — cwd is always the open project folder; never cd or ask the user which directory. Git/gh commands on the user allowlist run without approval. For LONG-RUNNING work that FINISHES ON ITS OWN (builds, test suites, installs, CI waits), set run_in_background: true — the command starts immediately, returns a task id, and your turn is RESUMED when it completes (check status/output with check_background_task). Do NOT give your final summary before the task finishes: end your turn with a brief note of what you are waiting for, and the engine resumes you when it completes. Not for servers or anything that must stay up: a background process still running at the timeout (2 hours by default) is killed, and there is no cancel tool yet — use the Launch/terminal surfaces for those. 🔴 Before starting a background task, check that an identical command is not ALREADY running (the engine refuses a duplicate spawn of the same command in the same folder — if you get that error, check the existing task with check_background_task and wait for it instead of retrying).',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'The shell command to run (e.g. "git status").' },
                cwd: {
                    type: 'string',
                    description:
                        'Optional: a different KNOWN project folder (name or full path from the "Other known folders" list in the system context) to run the command in instead of the open project Root. Omit to run in Root. Only folders the user has themselves opened in this app are accepted.',
                },
                run_in_background: {
                    type: 'boolean',
                    description:
                        'Optional: set true to run the command in the BACKGROUND — it starts immediately and returns a task id instead of blocking your turn. Use it for long builds, test suites, installs, CI waits: work that takes minutes and then finishes on its own. A process still running at the timeout (2 hours by default) is KILLED and there is no cancel tool yet, so do NOT use it for dev servers or anything that must stay up (use the Launch/terminal surfaces for those). Your turn is RESUMED when it completes — do not give your final summary before then; end your turn with a brief note of what you are waiting for. Check its status and captured output with check_background_task. Defaults to false (the command runs to completion and blocks your turn).',
                },
            },
            required: ['command'],
        },
    },
};

// The agent's check on a background command started with run_command's
// run_in_background option. The engine keeps the task's status + captured
// output in a registry updated by the Rust done event; the completion also
// WAKES the agent with an injected turn, so this tool is for reading the
// output and re-checking a still-running task.
export const CHECK_BACKGROUND_TASK_NAME = 'check_background_task';
const CHECK_BACKGROUND_TASK_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: CHECK_BACKGROUND_TASK_NAME,
        description:
            'Check the status and captured output of a background command started with run_command\'s run_in_background option. Pass the task id you were given. Returns running / completed / timed_out / cancelled / failed, the exit code, and the (trimmed) output captured so far. Use it when your turn is resumed after a task finished, or to read progress ONCE mid-flight. Never poll it in a loop: when the task finishes, this conversation is resumed with its result automatically, so if you have nothing else to do while it runs, end your turn.',
        parameters: {
            type: 'object',
            properties: {
                task_id: { type: 'string', description: 'The task id returned when the background command was started.' },
            },
            required: ['task_id'],
        },
    },
};

// Cancel a background command — the missing half of the durable-execution
// group (the run_command doc said "there is no cancel tool yet" since the
// feature landed). A stray background task used to be uncancellable: it kept
// its row in the Background work container and its wake was armed until it
// finished or Rust killed it at the 2-hour timeout.
export const CANCEL_BACKGROUND_TASK_NAME = 'cancel_background_task';
const CANCEL_BACKGROUND_TASK_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: CANCEL_BACKGROUND_TASK_NAME,
        description:
            'Cancel a background command started with run_command\'s run_in_background option: kills the process (its whole process group) and removes the task so it never wakes this conversation. Use it for a task you no longer need (a stray build, a wrong command), or to clean up before finishing when a task is no longer relevant. Its captured output so far is returned in the result. Canceling an unknown id is not an error.',
        parameters: {
            type: 'object',
            properties: {
                task_id: { type: 'string', description: 'The task id returned when the background command was started.' },
            },
            required: ['task_id'],
        },
    },
};

// Cancel a monitor — same gap, worse symptom: a monitor whose condition can
// never fire held the conversation in its wait state (and the wake) until the
// timeout expired, with nothing on screen naming it (fixed alongside this
// tool by the "Waiting on monitor…" row).
export const CANCEL_MONITOR_NAME = 'cancel_monitor';
const CANCEL_MONITOR_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: CANCEL_MONITOR_NAME,
        description:
            'Cancel a monitor (or all of this conversation\'s monitors) started with the monitor tool, so it never fires or times out and stops holding this conversation in its wait state. Use it for a watch you no longer need — e.g. a condition that can never match, or cleaning up stray monitors before your final summary. Omit monitor_id to cancel ALL of this conversation\'s running monitors.',
        parameters: {
            type: 'object',
            properties: {
                monitor_id: { type: 'string', description: 'Optional: the monitor id returned when it was armed. When omitted, ALL of this conversation\'s running monitors are cancelled.' },
            },
            required: [],
        },
    },
};

// The monitor primitive — a NON-BLOCKING, time-boxed, fire-once watch. The
// agent arms a condition and keeps working; the engine polls in the background
// and wakes the agent when the condition matches or the timeout expires.
export const MONITOR_NAME = 'monitor';
const MONITOR_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: MONITOR_NAME,
        description:
            'Start a NON-BLOCKING watch on a condition — it polls in the background and your turn is RESUMED when the condition matches or the timeout expires (fire-once). Use it instead of blocking your turn on a wait loop: arm it, keep working, and act when the wake arrives. Do NOT give your final summary before the monitor finishes: end your turn with a brief note of what you are waiting for. Conditions: "file_exists:<path>" (a file appears), "file_contains:<path>:<pattern>" (a file contains a pattern), "process_alive:<name>" / "process_gone:<name>" (a process is running / has exited). Paths are relative to the project root. Pass interval_ms (poll interval, default 2000) and timeout_ms (how long to watch, default 300000). Returns a monitor id immediately.',
        parameters: {
            type: 'object',
            properties: {
                condition: {
                    type: 'string',
                    description:
                        'The condition to watch, e.g. "file_exists:tmp/scratch/build.log", "file_contains:tmp/scratch/build.log:error", "process_alive:opencode", "process_gone:opencode".',
                },
                interval_ms: {
                    type: 'number',
                    description: 'Optional: how often to poll, in milliseconds (default 2000, minimum 500).',
                },
                timeout_ms: {
                    type: 'number',
                    description: 'Optional: how long to watch before giving up, in milliseconds (default 300000). You are notified either way.',
                },
            },
            required: ['condition'],
        },
    },
};

// Project memory — the engine reads MEMORY.md at the repo root at the start of
// every session and surfaces it in the project context; this tool appends a
// timestamped section so the next model/agent resumes from the lessons this
// one recorded.
export const APPEND_MEMORY_NAME = 'append_memory';
const APPEND_MEMORY_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: APPEND_MEMORY_NAME,
        description:
            'Append a durable lesson or note to this project\'s MEMORY.md (at the repo root). The engine reads this file at the start of every session and shows it to the next agent, so record anything the next session should know — gotchas, decisions, dead ends, environment quirks, "do not re-derive" notes. Pass the markdown content to append; a timestamped section is added automatically. Use it as you work (especially at the end of a debugging session), not just when asked.',
        parameters: {
            type: 'object',
            properties: {
                content: {
                    type: 'string',
                    description: 'The markdown content to append to MEMORY.md (a timestamped section is added automatically).',
                },
            },
            required: ['content'],
        },
    },
};

// The agent's raw HTTP capability: issue a REAL request and read the REAL
// response. This is how a cloud/API failure gets REPRODUCED instead of guessed
// at from error strings — post the exact failing body, bisect fields, confirm
// the fix. Plain GETs run unasked in every mode (including read-only Plan/Ask);
// anything with method/headers/body is a live request that pauses on an
// approval card in Agent/Auto (auto-denied for sub-agents and read-only modes).
// Secrets in the RESPONSE are redacted before the result is recorded; the SSRF
// guard (public IPs only, no redirects) lives in Rust. Built into the Code
// engine only — never available to .aip apps.
export const AGENT_HTTP_REQUEST_NAME = 'agent_http_request';
const AGENT_HTTP_REQUEST_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: AGENT_HTTP_REQUEST_NAME,
        description:
            "Send an HTTP request to a live service and get back the REAL status + response body. Use this to reproduce and bisect a bug at an API/provider boundary (e.g. a cloud model's 400): send the exact failing request, then remove one field/tool at a time until the behavior flips — the response you actually got is the evidence, never the error string alone. Also use it to check a deployed service's status or hit an API endpoint that web_fetch (read-only GET text) cannot. A plain GET (no method/body/headers) runs without approval and is allowed in read-only modes; any POST/PUT/DELETE or request with custom headers/body requires the user's approval (in Agent/Auto mode). Response bodies are capped at ~12k chars and any embedded credentials are redacted.",
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'The full URL to request (https://…).' },
                method: {
                    type: 'string',
                    description: 'HTTP method. Omit for a plain GET (runs without approval). POST/PUT/PATCH/DELETE require approval.',
                },
                headers: {
                    type: 'object',
                    description: 'Optional request headers as a JSON object, e.g. {"Authorization": "Bearer …", "Content-Type": "application/json"}. Requests with custom headers require approval.',
                    additionalProperties: { type: 'string' },
                },
                body: {
                    type: 'string',
                    description: 'Optional request body (string — JSON.stringify your object yourself). Requests with a body require approval.',
                },
            },
            required: ['url'],
        },
    },
};

// Publish an app folder as an installed ChatOSS .aip. The agent calls this AFTER
// it has finished building the app (app.json + entry HTML + assets) in a folder
// of the project; the engine pauses the turn, shows the user a Publish / Cancel
// card (like the run_command approval card), and on Publish runs the REAL
// install pipeline (zip the folder → parseAipBytes → installExternalApp) so the
// app appears in the dock. Reuses every validation rule a drag-dropped .aip
// must pass (manifest, lowercase non-reserved id, icon, 20 MB cap, …). Agent
// mode only — it installs to the OS, which a read-only Plan/Ask turn must not.
export const PUBLISH_APP_NAME = 'publish_app';
const PUBLISH_APP_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: PUBLISH_APP_NAME,
        description:
            'Publish an app folder as an installed ChatOSS .aip so it appears in the user\'s dock. Call this ONLY after you have finished writing the app\'s files (app.json manifest + entry HTML + any JS/CSS/assets) into one folder of the project. The user gets a Publish / Cancel prompt — on Publish the folder is zipped, validated, and installed (same pipeline as dropping a .aip on the Apps app). Pass the folder path relative to the project root (e.g. "sticky-notes"), or "." if the whole project root IS the app. Do NOT call this for ordinary code; it is only for shipping a ChatOSS app. ChatOSS treats every published .aip app as OPEN SOURCE under the MIT license: publishing means anyone may read, remix, update, and reuse its code — tell the user this before you publish, and never publish code they asked to keep proprietary as a ChatOSS app.',
        parameters: {
            type: 'object',
            properties: {
                folder: {
                    type: 'string',
                    description:
                        'The app folder to publish, relative to the project root (e.g. "sticky-notes"). Use "." to publish the whole project root as the app. The folder\'s contents become the .aip root, so app.json must sit directly inside it.',
                },
            },
            required: ['folder'],
        },
    },
};

// Submit a finished app to the ChatOSS App Store (the public catalog). Distinct
// from publish_app: that one installs into the USER'S dock, this one lists the
// app for EVERY user, after an instant AI review. The store hosts no files, so
// the submission requires a public GitHub repo the publisher already hosts the
// .aip on. The engine pauses for a confirmation card (like publish_app) because
// the review charges the user's account and the listing is public; on confirm
// the review runs, and an approval saves + pushes the listing to the cloud.
// Agent mode only — same reasoning as publish_app's gate.
export const PUBLISH_TO_STORE_NAME = 'publish_to_store';
const PUBLISH_TO_STORE_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: PUBLISH_TO_STORE_NAME,
        description:
            'Submit a finished ChatOSS app to the ChatOSS App Store, where every user can discover and install it. This is SEPARATE from publish_app (which installs the app into the user\'s own dock): publishing to the Store runs an instant AI review and, if approved, lists the app publicly. The Store hosts NO files — the user must already host the app\'s .aip download on a PUBLIC GitHub repository, and you must pass that repository\'s link (verified live: it must exist and be public). ChatOSS requires every published app to be OPEN SOURCE under the MIT license — by publishing, the user agrees anyone may read, remix, update, and reuse the code; state this plainly before submitting and never submit an app the user wants kept proprietary. The user gets a Publish to Store / Cancel confirmation card; on confirm the review runs (its usage is charged to the user\'s ChatOSS account) and, if approved, the listing goes live. Ask the user for any of name / description / category / repo link you do not already know — never guess a repo URL. On "changes needed" or "rejected", relay the reviewer notes, fix the app, and submit again only if the user still wants it.',
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'The app name shown in the Store (max 60 characters).',
                },
                description: {
                    type: 'string',
                    description: 'What the app does and who it is for, in one or two sentences (max 500 characters).',
                },
                category: {
                    type: 'string',
                    enum: [...STORE_CATEGORIES],
                    description: 'The Store category this app belongs in.',
                },
                repoUrl: {
                    type: 'string',
                    description:
                        'The public GitHub repository page where users download the .aip — https://github.com/<owner>/<repo>. Only GitHub.com links are allowed; the repo must exist and be public.',
                },
            },
            required: ['name', 'description', 'category', 'repoUrl'],
        },
    },
};

// Boot the .aip app being built in the REAL sandboxed runtime (off-screen) and
// report what actually renders — the Create agent's "eyes". Create-only: it lets
// the agent confirm the app isn't a blank frame and has no console/uncaught errors
// or failed embeds (X-Frame-Options) BEFORE telling the user it works or publishing.
export const PREVIEW_CHECK_NAME = 'preview_check';
const PREVIEW_CHECK_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: PREVIEW_CHECK_NAME,
        description:
            'Boot the ChatOSS app you are building in the real sandboxed preview and report what ACTUALLY renders: whether the frame is blank, the visible text, the rendered elements, console errors, uncaught errors, and any resources or iframes that FAILED to load (e.g. a site sending X-Frame-Options that cannot be embedded). This is your only way to SEE the running app — curl and type-checks cannot. Call it after writing or changing the app files and BEFORE you tell the user it works or call publish_app, then fix anything it reports (a blank frame, an error, a failed embed) and check again. Optional "folder" (default ".") is the app folder relative to the project root.',
        parameters: {
            type: 'object',
            properties: {
                folder: {
                    type: 'string',
                    description: 'The app folder to boot, relative to the project root (e.g. "sticky-notes"). Use "." (default) if the whole project root is the app.',
                },
            },
        },
    },
};

export const SEARCH_DOCS_NAME = 'search_docs';
const SEARCH_DOCS_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SEARCH_DOCS_NAME,
        description:
            'Search the official ChatOSS documentation for the .aip app contract — capabilities, runtime API methods, content shapes, permission model, etc. Use this to look up the exact API details for any feature (e.g. "documents", "webview", "hostHttp", "background tasks", "clipboard", "terminal spawn pty", "chat runTurn effort think"). Returns the relevant section of the docs as markdown. Always search before guessing an API signature or capability name.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description:
                        'What to search for — a capability name, API method, or feature keyword (e.g. "documents generate pdf", "webview open", "background tasks", "hostHttp allowlist", "terminal spawn pty", "chat runTurn think effort").',
                },
            },
            required: ['query'],
        },
    },
};

// Kanban card 7 — structural search/index tools, computed FRESH every call
// (never a cached/AI summary — see turn/searchHandlers.ts's header for the
// no-embeddings decision this replaces). All three are read-only, so unlike
// the file/shell tools below they are advertised in EVERY mode, including
// read-only Plan/Ask — see the assembler.
const REPO_OUTLINE_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: REPO_OUTLINE_NAME,
        description:
            'Map the project\'s structure in ONE call: a directory tree (build output, node_modules, .git, and other vendor/hidden dirs are already excluded) plus the top-level symbols in each source file — exported functions/classes/interfaces/types/consts/enums for TypeScript/TSX/JS, and pub fn/struct/enum/trait/impl for Rust. Computed fresh from disk every time, so it is never stale. Use this FIRST when exploring an unfamiliar project instead of many list_dir/read_file calls. Output is capped on a large repo; pass "path" to scope to one subdirectory for full coverage of that area.',
        parameters: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description: 'Optional: scope the outline to this subdirectory, relative to the project root (e.g. "src/lib"). Omit for the whole project.',
                },
                project: {
                    type: 'string',
                    description:
                        'Optional: outline a DIFFERENT project you have opened before in this app instead of the current one (read-only). Give its folder name.',
                },
            },
        },
    },
};

const FIND_FILES_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: FIND_FILES_NAME,
        description:
            'Find files by name or glob pattern without shelling out to find/ls — e.g. "*.test.ts", "src/**/*.tsx", "{*.ts,*.tsx}". Supports * (one path segment), ** (any depth, including zero), ? (one character), [...]/[!...] character classes, and {a,b,c} brace alternation. A pattern with no "/" matches the file\'s basename at any depth. Results are capped on a large repo; narrow the glob or pass "path" to scope to one subdirectory.',
        parameters: {
            type: 'object',
            properties: {
                glob: {
                    type: 'string',
                    description: 'Glob pattern to match file paths against, e.g. "*.test.ts", "src/**/*.tsx", or "{*.ts,*.tsx}".',
                },
                path: {
                    type: 'string',
                    description: 'Optional: restrict the search to this subdirectory, relative to the project root.',
                },
                project: {
                    type: 'string',
                    description:
                        'Optional: search a DIFFERENT project you have opened before in this app instead of the current one (read-only). Give its folder name.',
                },
            },
            required: ['glob'],
        },
    },
};

const SEARCH_FILES_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SEARCH_FILES_NAME,
        description:
            'Search file CONTENTS for a text string or regex across the project, reported GROUPED BY FILE with hit counts — every matched file\'s name and count, not just lines from the first file or two. Use this for a broad "where is X used/defined" question across many files; use search (or read_file) for line-level context inside ONE file you already know. Case-insensitive by default. Narrow with "path" and/or "glob" (e.g. glob: "*.ts") on a big repo.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Text or regex to search for across file contents.' },
                path: {
                    type: 'string',
                    description: 'Optional: restrict the search to this subdirectory, relative to the project root.',
                },
                glob: {
                    type: 'string',
                    description: 'Optional: restrict the search to files matching this glob, e.g. "*.ts" or "src/**/*.tsx" (same syntax as find_files).',
                },
                case_sensitive: {
                    type: 'boolean',
                    description: 'Optional: match case-sensitively. Defaults to false (case-insensitive).',
                },
                project: {
                    type: 'string',
                    description:
                        'Optional: search a DIFFERENT project you have opened before in this app instead of the current one (read-only). Give its folder name.',
                },
            },
            required: ['query'],
        },
    },
};

// merge_worktree / leave_worktree: engine-intercepted worktree tools whose
// schemas live in lib/codeTools.ts (pure + testable) and whose dispatch lives
// in the tool loop in useChat.ts. See lib/codeTools.ts for the full rationale
// (the agent MUST use these instead of hand-rolling `git worktree remove`, which
// deletes its own cwd and breaks every subsequent shell command).

// ── Tool-registry validation ─────────────────────────────────────────────────
// Every tool name the Code agent's DISPATCH CHAIN handles. This is the mirror
// of the branches in useChat.ts's tool loop (the *_NAME constants + the
// WEB_TOOL_NAMES / AGENTS_TOOL_NAMES / KANBAN_TOOL_NAMES routing sets), plus the
// file-tool switch in lib/codeTools.ts's createCodeToolExecutor and the Kanban
// executor in lib/kanbanTools.ts. MCP and app-contributed tools are matched by
// the dynamic predicates (isMcpToolName / isAppToolName), not by name, so they
// are checked separately in validateCodeToolRegistry.
//
// A tool DECLARED to the model but missing from here falls through the loop to
// the file-tool branch and comes back "Error: unknown tool <name>" with no hint
// — the same trap that shipped once in the engine service (create_card declared
// with no handler registered). Keep this set an exact mirror of the dispatch.
export const HANDLED_CODE_TOOL_NAMES: Set<string> = new Set([
    ...codeToolDefinitions.map((def) => def.function.name),
    ...kanbanToolDefinitions.map((def) => def.function.name),
    ...ORCHESTRATION_TOOL_DEFINITIONS.map((def) => def.function.name),
    ...LAUNCH_TOOL_DEFINITIONS.map((def) => def.function.name),
    ...PR_REVIEW_TOOL_DEFINITIONS.map((def) => def.function.name),
    OFFER_FOLLOW_UP_REVIEW_TOOL.function.name,
    ...webToolDefinitions.map((def) => def.function.name),
    AGENTS_INDEX_TOOL.function.name,
    READ_AGENTS_SECTION_TOOL.function.name,
    END_CONVERSATION_TOOL.function.name,
    AGENT_HTTP_REQUEST_NAME,
    ASK_QUESTION_TOOL.function.name,
    PROPOSE_TASK_NAME,
    UPDATE_PLAN_TOOL.function.name,
    REQUEST_AGENT_MODE_NAME,
    'run_command',
    CHECK_BACKGROUND_TASK_NAME,
    CANCEL_BACKGROUND_TASK_NAME,
    MONITOR_NAME,
    CANCEL_MONITOR_NAME,
    APPEND_MEMORY_NAME,
    PUBLISH_APP_NAME,
    PUBLISH_TO_STORE_NAME,
    MERGE_WORKTREE_TOOL.function.name,
    LEAVE_WORKTREE_TOOL.function.name,
    SEARCH_DOCS_NAME,
    PREVIEW_CHECK_NAME,
    REPO_OUTLINE_NAME,
    FIND_FILES_NAME,
    SEARCH_FILES_NAME,
]);

/** Advertised tool names that have no dispatch branch anywhere in the Code
 *  agent's tool loop. MCP/app-contributed tools count as handled when their
 *  dynamic name predicates match (that is exactly how the loop dispatches
 *  them). Returns [] when the registry is healthy. */
export function validateCodeToolRegistry(
    toolDefs: ToolDefinition[],
    /** A surface's own tool names, which its `surfaceTurn` executor dispatches — so
     *  they are HANDLED even though this module knows nothing about them. Without
     *  this, every migrated surface's tools would be reported as ghost tools. */
    surfaceHandled?: ReadonlySet<string>,
): string[] {
    return toolDefs
        .filter((def) => def && def.function && !HANDLED_CODE_TOOL_NAMES.has(def.function.name))
        .map((def) => def.function.name)
        .filter((name) => !isMcpToolName(name) && !isAppToolName(name))
        .filter((name) => !surfaceHandled?.has(name));
}

export interface AssembleCodeToolsOptions {
    readOnly: boolean;
    kanbanEnabled: boolean;
    boardAttached: boolean;
    webSearch: boolean;
    /** Currently does NOT affect the advertised surface — `isOpenRouter` is the gate
     *  for the client-side web tools, because only the OpenRouter proxy runs web
     *  search server-side (native Ollama Cloud still needs the client tools). Kept
     *  because callers already thread it through; codeAgentTools.test.ts locks the
     *  no-op so a future edit can't quietly widen the gate to "any cloud model". */
    isCloud: boolean;
    isOpenRouter: boolean;
    /** Create app (building a .aip): adds the preview_check "eyes" tool. */
    isCreate?: boolean;
    /** Remix app (editing an installed .aip in a git workspace): also gets
     *  search_docs + preview_check — it is .aip work against a real folder. */
    isRemix?: boolean;
    /** Orchestrate mode: adds the 5 sub-agent orchestration tools. */
    orchestrate?: boolean;
    /** 🚀 Launch mode: adds the terminal-agent tools (spawn/send/read/wait/list/
     *  answer/close/merge). Mutually exclusive with `orchestrate` in practice —
     *  a conversation has ONE mode — but the assembler doesn't enforce that,
     *  because the test asserts over every flag combination and a thrown
     *  invariant there would just be a second thing to keep in sync. */
    launch?: boolean;
    /** 🔎 PR Review mode: a REVIEW-ONLY toolset. It is deliberately not `readOnly`
     *  (Plan/Ask advertise no shell at all, and a review needs `git`/`gh` and a
     *  targeted test run), so this is its own flag: the pr_* tools are added, every
     *  tool that could change the project is withheld (file writes, memory,
     *  publish, worktree merge, MCP and app tools, task proposals), and
     *  `run_command` stays — behind lib/prReviewPolicy.ts, which refuses GitHub
     *  and repo writes outright. */
    prReview?: boolean;
    /** 🔎 This PR Review chat OWNS a parallel review (it has a prReviewBatch and is not a
     *  lane): adds offer_follow_up_review, which shows the user a box that runs another
     *  round. Only meaningful with `prReview`; a lane never gets it (prReviewBatch.ts
     *  ownsPrReview). */
    prReviewParent?: boolean;
    /**
     * 🔴 THE SURFACE'S OWN TOOLS. The engine unification collapses the app's
     * separate agent loops onto one engine, and each chat app "lists the tools
     * it needs access to" rather than inheriting the coding toolset. Connect's
     * MCP-server verbs, Models' picker CRUD and Kanban's board verbs arrive
     * here. Advertised in every mode EXCEPT read-only for a mutating surface —
     * that gate is the caller's, since only it knows which of its verbs mutate.
     */
    surfaceTools?: readonly ToolDefinition[];
    /**
     * 🔴 WHICH CHAT APP is asking. Defaults to 'code', so Code and Create are
     * byte-for-byte unchanged (their exact sets are pinned by
     * codeAgentTools.test.ts).
     *
     * For a NON-coding surface (chat / kanban / models / connect) the whole
     * repo-agent toolset is withheld: no file tools, no run_command, no
     * worktrees, no sub-agent spawning, no Launch. That is the point of the
     * unification — one LOOP, not one toolset. Handing Chat 79 tool schemas
     * would put several KB of irrelevant JSON in front of every casual
     * message, which is exactly the cost the context architecture exists to
     * control. See src/lib/chatSurfaces.ts for the family table and
     * chatSurfaces.test.ts for the guard.
     */
    surface?: ChatSurface;
}

// The turn's advertised tool list, assembled in ONE place so the request, the
// pre-send budget check, and the footer gauge all price the SAME schemas (the
// gauge once skipped tool definitions entirely — several KB of uncounted JSON
// on every request; see the invariant in lib/context.ts).
export const assembleCodeTools = (opts: AssembleCodeToolsOptions): ToolDefinition[] => {
    // Plan/Ask are read-only: only offer non-mutating tools (a hard backstop in
    // the loop blocks any mutating call the model makes anyway). Kanban tools are
    // added only when a board is attached — see the hybrid-advertising notes.
    // 🔴 Is this a coding surface at all? A non-coding surface (Chat, Kanban,
    // Models, Connect) gets NONE of the repo-agent toolset — see `surface`'s
    // note above. `coding` gates every group below that only makes sense over a
    // project folder.
    const coding = isCodingSurface(opts.surface ?? 'code');
    // 🔎 "This turn must not write to the project": Plan/Ask, and PR Review. They differ
    // in what they keep (Plan/Ask lose the shell; PR Review keeps it, policed), so
    // each group below says which of the two it follows.
    // `readOnly` DOMINATES `prReview`, exactly as it already suppresses orchestrate and
    // launch: a conversation has one mode, so both flags never arrive together — but if
    // a mis-wired call site ever sent both, the safe reading is the stricter one
    // (Plan/Ask: no shell, no GitHub), and the test sweeps every flag combination.
    const prReview = Boolean(opts.prReview) && !opts.readOnly;
    const noWrites = opts.readOnly || prReview;
    // 🔴 The two engine-owned groups below are NOT universal — they are families,
    // and a surface that did not ask for them must not get them. Missing this is
    // how the families table becomes decorative: `agent_http_request` handed to
    // the Connect agent is raw outbound HTTP nobody declared, and the .aip app
    // tools are a whole second toolset. Code/Create list both, so they are
    // unchanged; the app-to-app service runs as `'code'` and is unchanged too.
    const wants = (family: ToolFamily): boolean => surfaceWants(opts.surface ?? 'code', family);
    const codeDefs = !coding
        ? []
        : noWrites
          ? codeToolDefinitions.filter((def) => !MUTATING_CODE_TOOLS.has(def.function.name))
          : codeToolDefinitions;
    // 🔴 The Kanban SECTION gets the full board toolset, project-level verbs
    // included — it IS the projects app. Everywhere else the hybrid rule stands:
    // full CRUD only once a board is @-attached, and never create_project /
    // delete_project (a coding chat has no business restructuring the user's
    // boards). `fullBoardMode` is the flag filterKanbanTools already had for
    // exactly this caller; the assembler simply never had a surface to key it on.
    const fullBoardMode = (opts.surface ?? 'code') === 'kanban';
    const kanbanDefs =
        opts.kanbanEnabled && (opts.boardAttached || fullBoardMode)
            ? noWrites
                ? kanbanToolDefinitions.filter((def) => READONLY_KANBAN_TOOLS.has(def.function.name))
                : filterKanbanTools(kanbanToolDefinitions, { boardAttached: opts.boardAttached, fullBoardMode })
            : [];
    return [
        ...codeDefs,
        ...kanbanDefs,
        // The calling surface's own tools (see surfaceTools' note above).
        ...(opts.surfaceTools ?? []),
        ...(coding ? [AGENTS_INDEX_TOOL, READ_AGENTS_SECTION_TOOL] : []),
        // Kanban card 7 — repo_outline / find_files / search_files: read-only
        // structural search computed fresh every call, so (like agents_index)
        // they are advertised in EVERY mode, including read-only Plan/Ask.
        ...(coding ? [REPO_OUTLINE_TOOL, FIND_FILES_TOOL, SEARCH_FILES_TOOL] : []),
        // The safety end_conversation tool — advertised in EVERY mode (including
        // read-only Plan/Ask) so the model can end + reset the chat on a safety
        // violation (NSFW / companion / suicidal). See lib/safety.ts and
        // SAFETY_GUIDELINES in the system prompt. It takes no args and is
        // non-mutating, so it's safe in read-only modes.
        END_CONVERSATION_TOOL,
        // The agent's raw HTTP request tool — a plain GET is a read (allowed in
        // Plan/Ask, mirroring the web tools); mutating requests are blocked by
        // the handler in read-only modes and approval-gated otherwise.
        // 🔎 …but not in PR Review: a plain GET to ANY host needs no approval, and this is the mode fed
        // text written by strangers (a PR's description, comments and code) — a GET with data in the
        // URL is an egress channel nothing asks about. GitHub is read through the pr_* tools and a
        // read-only `gh api`, which is all a review needs from the network.
        ...(wants('http') && !prReview ? [AGENT_HTTP_REQUEST_TOOL] : []),
        // Client-side web tools ONLY for local models (cloud uses the
        // x-chatoss-web-search header / server-side tools).
        ...(opts.webSearch && !opts.isOpenRouter ? webToolDefinitions : []),
        // Live tools from the user's connected MCP servers (the Connect app)
        // + tools published by installed .aip apps. Agent mode only: both can
        // mutate systems outside this project, which read-only Plan/Ask must
        // not offer.
        // 🔎 PR Review withholds this family too: a connected GitHub MCP server carries
        // its own review-writing tools, and they would be a way to post that skips the
        // approval card. The pr_* tools are the only GitHub door in this mode.
        ...(noWrites
            ? []
            : [
                  ...(wants('mcp') ? mcpToolDefinitions() : []),
                  ...(wants('apps') ? appToolDefinitions() : []),
              ]),
        ASK_QUESTION_TOOL,
        // propose_task spins up a fresh Code chat; a review proposes nothing.
        ...(coding ? [...(prReview ? [] : [PROPOSE_TASK_TOOL]), UPDATE_PLAN_TOOL] : []),
        // Orchestrate mode advertises the 5 sub-agent tools alongside the full
        // Code toolset — it's a full-tools mode, not read-only.
        ...(coding && opts.orchestrate && !noWrites ? ORCHESTRATION_TOOL_DEFINITIONS : []),
        // 🚀 Launch mode advertises the terminal-agent tools the same way, and is
        // suppressed in read-only for the same reason: spawning a real CLI that
        // edits files on disk is about as mutating as an action gets.
        ...(coding && opts.launch && !noWrites ? LAUNCH_TOOL_DEFINITIONS : []),
        // 🔎 The review toolset itself — only in PR Review mode.
        ...(coding && prReview ? PR_REVIEW_TOOL_DEFINITIONS : []),
        // …and, in the chat that owns a parallel review, the local finding recorder +
        // follow-up box offer. Neither is available to an individual lane.
        ...(coding && prReview && opts.prReviewParent ? [PR_RECORD_FINDINGS_TOOL, OFFER_FOLLOW_UP_REVIEW_TOOL] : []),
        ...(!coding
            ? []
            : prReview
            ? // PR Review keeps the policed shell and the background/monitor tools it
              // needs for a long test run, and drops everything that writes: memory,
              // publish, worktree merge/leave. The escape hatch is its own variant.
              [
                  RUN_COMMAND_TOOL,
                  CHECK_BACKGROUND_TASK_TOOL,
                  CANCEL_BACKGROUND_TASK_TOOL,
                  MONITOR_TOOL,
                  CANCEL_MONITOR_TOOL,
                  REQUEST_AGENT_MODE_TOOL_PR_REVIEW,
              ]
            : opts.readOnly
            ? [REQUEST_AGENT_MODE_TOOL]
            : [
                  RUN_COMMAND_TOOL,
                  CHECK_BACKGROUND_TASK_TOOL,
                  CANCEL_BACKGROUND_TASK_TOOL,
                  MONITOR_TOOL,
                  CANCEL_MONITOR_TOOL,
                  APPEND_MEMORY_TOOL,
                  PUBLISH_APP_TOOL,
                  PUBLISH_TO_STORE_TOOL,
                  MERGE_WORKTREE_TOOL,
                  LEAVE_WORKTREE_TOOL,
              ]),
        // Create/Remix-only, all modes: search_docs is a pure read on the local
        // docs corpus, so it's available even in read-only Plan/Ask turns.
        ...(opts.isCreate || opts.isRemix ? [SEARCH_DOCS_TOOL] : []),
        // Create/Remix-only, Agent-mode: the preview_check "eyes" on the live app.
        ...((opts.isCreate || opts.isRemix) && !noWrites ? [PREVIEW_CHECK_TOOL] : []),
    ];
};
