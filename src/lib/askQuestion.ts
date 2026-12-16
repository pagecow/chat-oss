// The shared "ask a clarifying question" tool. Both the Chat section (App.tsx) and
// the Kanban agent (useKanbanChat.ts) advertise this to tool-capable models so they
// can PAUSE a turn and ask the user for a missing detail instead of guessing. The
// pause/resume itself lives in each engine (it's tied to that engine's per-run
// registry); this module only owns the tool's shape, the system hint, and a small
// argument parser so both call sites behave identically.

import type { ToolDefinition } from './ollama';

export const ASK_QUESTION_NAME = 'ask_question';

export const ASK_QUESTION_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: ASK_QUESTION_NAME,
        description:
            'Ask the user ONE short clarifying question when you genuinely cannot proceed without a missing or ambiguous detail. The turn pauses until they reply, then you continue using their answer. Do not use this for things you can reasonably decide or answer yourself — only when you truly need their input.',
        parameters: {
            type: 'object',
            properties: {
                question: {
                    type: 'string',
                    description: 'The single, specific question to ask. Keep it to one sentence.',
                },
                options: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                        'Optional 2–4 suggested answers, shown to the user as one-tap choices. Provide them when the answer is a pick from a small set; omit for open-ended questions.',
                },
            },
            required: ['question'],
        },
    },
};

// Added to the system message whenever the tool is advertised, so the model knows
// when (and when not) to reach for it.
export const ASK_QUESTION_HINT =
    'If a request is ambiguous or missing a detail you genuinely need, call ask_question with one short, specific question (optionally 2–4 suggested answers) rather than guessing. The turn pauses for the user’s reply, then you continue. Use it sparingly — only when you truly cannot proceed; otherwise just answer. NEVER ask which directory, project root, cwd, or git working tree to use when the Project block already shows Root and run_command cwd — just run the command.';

export interface AskQuestionArgs {
    question: string;
    options?: string[];
}

// Defensively pull the question + optional choices out of the model's tool-call
// arguments (small local models occasionally send odd shapes).
export const parseAskQuestion = (args: Record<string, unknown> | undefined): AskQuestionArgs => {
    const question = typeof args?.question === 'string' ? args.question.trim() : '';
    const rawOptions = Array.isArray(args?.options) ? args!.options : [];
    const options = rawOptions
        .filter((option): option is string => typeof option === 'string')
        .map((option) => option.trim())
        .filter((option) => option.length > 0)
        .slice(0, 6);
    return { question, options: options.length ? options : undefined };
};
