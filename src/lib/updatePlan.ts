// The Code agent's "live plan" tool. Unlike Kanban's plan_board (an engine-executed
// bulk board build), this is a SELF-REPORTED status list: the model calls it once up
// front with its planned steps, then again whenever a step's status changes, so the
// user watches progress live through a multi-step turn. The engine only records the
// latest snapshot (ChatMessage.plan) — it does not verify the claims, so treat it as
// informational UI, not ground truth (unlike codeExecutor.recordedChanges).

import type { ToolDefinition } from './ollama';
import type { PlanStepStatus } from '../components/ChatPanel';

export const UPDATE_PLAN_NAME = 'update_plan';

export const UPDATE_PLAN_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: UPDATE_PLAN_NAME,
        description:
            'Report your step-by-step plan for a multi-step task (3+ distinct actions) so the user can watch progress live. Call it once near the start with ALL steps listed as "pending", then call it again each time a step\'s status changes (mark it "in_progress" right before you start it, "completed" right after, "error" if it failed). Skip this entirely for a quick one- or two-step request.',
        parameters: {
            type: 'object',
            properties: {
                explanation: {
                    type: 'string',
                    description: 'Optional short note on what changed, e.g. "Starting step 2".',
                },
                steps: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            step: { type: 'string', description: 'Short label for this step, e.g. "Add login route".' },
                            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'error'] },
                        },
                        required: ['step', 'status'],
                    },
                    description: 'The FULL current plan, in order — repeat every step each call, not just the one that changed.',
                },
            },
            required: ['steps'],
        },
    },
};

export const UPDATE_PLAN_HINT =
    'For a task with 3+ distinct steps, call update_plan once up front with all steps "pending", then update statuses as you go (one "in_progress" at a time) so the user sees live progress. Skip it for a simple one- or two-step request — it is for visibility into real multi-step work, not a formality.';

export interface UpdatePlanStep {
    step: string;
    status: PlanStepStatus;
}

export interface UpdatePlanArgs {
    explanation?: string;
    steps: UpdatePlanStep[];
}

// Codex-style status names read more naturally to a model than this app's internal
// PlanStepStatus ('running'/'done') — map at the parse boundary so PlanChecklist (and
// Kanban's plan_board, which already uses the internal names) don't need to change.
const STATUS_MAP: Record<string, PlanStepStatus> = {
    pending: 'pending',
    in_progress: 'running',
    completed: 'done',
    error: 'error',
};

// Defensively pull steps out of the model's tool-call arguments (small local models
// occasionally send odd shapes) — mirrors parseAskQuestion's tolerance.
export const parseUpdatePlan = (args: Record<string, unknown> | undefined): UpdatePlanArgs => {
    const explanation = typeof args?.explanation === 'string' ? args.explanation.trim() : undefined;
    const rawSteps = Array.isArray(args?.steps) ? args!.steps : [];
    const steps = rawSteps
        .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
        .map((entry) => {
            const step = typeof entry.step === 'string' ? entry.step.trim() : '';
            const status = typeof entry.status === 'string' ? STATUS_MAP[entry.status] ?? 'pending' : 'pending';
            return { step, status };
        })
        .filter((entry) => entry.step.length > 0);
    return { explanation: explanation || undefined, steps };
};
