// AGENTS.md section index — lets the Code agent read project rules by section
// instead of loading the entire file (~90k+ chars in large repos).

import { readFileInProject } from './desktop';
import type { ToolCall, ToolDefinition } from './ollama';
import { splitLines } from './codeTools';

export const AGENTS_INDEX_NAME = 'agents_index';
export const READ_AGENTS_SECTION_NAME = 'read_agents_section';

const MAX_SECTION_CHARS = 8_000;

export interface AgentsSection {
    name: string;
    startLine: number;
    endLine: number;
}

/** Parse H2 headings from AGENTS.md into section ranges (1-based line numbers). */
export function parseAgentsSections(content: string): AgentsSection[] {
    const lines = splitLines(content);
    const headings: { name: string; line: number }[] = [];
    for (let i = 0; i < lines.length; i += 1) {
        const match = /^##\s+(.+)$/.exec(lines[i].trim());
        if (match) headings.push({ name: match[1].trim(), line: i + 1 });
    }
    if (headings.length === 0) return [];
    const sections: AgentsSection[] = [];
    for (let i = 0; i < headings.length; i += 1) {
        const startLine = headings[i].line;
        const endLine = i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
        sections.push({ name: headings[i].name, startLine, endLine });
    }
    return sections;
}

export const AGENTS_INDEX_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: AGENTS_INDEX_NAME,
        description:
            'List sections in the project root AGENTS.md file (headings + line ranges). Call this instead of reading the whole file — then use read_agents_section for the parts you need.',
        parameters: { type: 'object', properties: {} },
    },
};

export const READ_AGENTS_SECTION_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: READ_AGENTS_SECTION_NAME,
        description:
            'Read one section from AGENTS.md by name (from agents_index). Returns at most ~8k characters. Use for project-specific rules before coding.',
        parameters: {
            type: 'object',
            properties: {
                section: {
                    type: 'string',
                    description: 'Section heading name (exact or substring match from agents_index).',
                },
            },
            required: ['section'],
        },
    },
};

function resolveSection(sections: AgentsSection[], query: string): AgentsSection | null {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const exact = sections.find((s) => s.name.toLowerCase() === q);
    if (exact) return exact;
    const partial = sections.filter((s) => s.name.toLowerCase().includes(q));
    if (partial.length === 1) return partial[0];
    return null;
}

/** Execute agents_index / read_agents_section against projectRoot/AGENTS.md. */
export async function executeAgentsTool(
    call: ToolCall,
    projectRoot: string | null,
): Promise<string> {
    const name = call.function?.name ?? '';
    if (!projectRoot) return 'Error: no project folder is open.';
    const agentsPath = `${projectRoot.replace(/\/$/, '')}/AGENTS.md`;
    let content: string;
    try {
        // Root-EXPLICIT read, like every executor file op. The managed-root
        // readFile is confined to whatever folder is OPEN in the app — a
        // conversation bound to a different project (e.g. spawned from a task
        // card created elsewhere) would be denied and misreport
        // "No AGENTS.md in project root", silently dropping the repo's rules.
        content = await readFileInProject(projectRoot, agentsPath);
    } catch {
        return 'No AGENTS.md in project root.';
    }

    if (name === AGENTS_INDEX_NAME) {
        const sections = parseAgentsSections(content);
        if (sections.length === 0) {
            return 'AGENTS.md exists but has no ## sections. Use read_file AGENTS.md with start_line/end_line for a small slice if needed.';
        }
        return sections.map((s) => `- ${s.name} (lines ${s.startLine}–${s.endLine})`).join('\n');
    }

    if (name === READ_AGENTS_SECTION_NAME) {
        let args: Record<string, unknown> = {};
        const raw = call.function?.arguments;
        if (raw && typeof raw === 'object') args = raw as Record<string, unknown>;
        else if (typeof raw === 'string') {
            try {
                args = JSON.parse(raw) as Record<string, unknown>;
            } catch {
                args = {};
            }
        }
        const sectionQuery = typeof args.section === 'string' ? args.section : '';
        const sections = parseAgentsSections(content);
        const match = resolveSection(sections, sectionQuery);
        if (!match) {
            const names = sections.map((s) => s.name).join(', ');
            return `Error: no section matching "${sectionQuery}". Available: ${names || '(none)'}`;
        }
        const lines = splitLines(content);
        const body = lines.slice(match.startLine - 1, match.endLine).join('\n');
        if (body.length > MAX_SECTION_CHARS) {
            return `${body.slice(0, MAX_SECTION_CHARS)}\n… [truncated — section is ${body.length} chars; use read_file with start_line/end_line for more]`;
        }
        return `## ${match.name}\n${body}`;
    }

    return `Error: unknown agents tool "${name}".`;
}

/** True when ask_question is about cwd/project root — answerable from workspace context. */
export const isWorkspaceDirectoryQuestion = (question: string): boolean =>
    /\b(which directory|what directory|project root|working directory|cwd|run git|run commands from)\b/i.test(question);
