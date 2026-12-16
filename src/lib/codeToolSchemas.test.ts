import assert from 'node:assert/strict';
import { codeToolDefinitions, MERGE_WORKTREE_TOOL, LEAVE_WORKTREE_TOOL, mergeWorktreeToolName, leaveWorktreeToolName } from './codeTools';

type JsonSchema = {
    properties?: Record<string, JsonSchema>;
    required?: string[];
    items?: JsonSchema;
};

const assertRequiredPropertiesExist = (schema: JsonSchema, path: string): void => {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
        assert.ok(required in properties, `${path}: required property "${required}" is not defined`);
    }
    for (const [name, property] of Object.entries(properties)) {
        assertRequiredPropertiesExist(property, `${path}.properties.${name}`);
    }
    if (schema.items) assertRequiredPropertiesExist(schema.items, `${path}.items`);
};

for (const tool of codeToolDefinitions) {
    assertRequiredPropertiesExist(tool.function.parameters as JsonSchema, tool.function.name);
}

const editFile = codeToolDefinitions.find((tool) => tool.function.name === 'edit_file');
assert.ok(editFile, 'edit_file tool exists');
assert.ok('old_string' in (editFile.function.parameters.properties ?? {}), 'edit_file advertises old_string');

// The engine-intercepted worktree tools live in this module (pure schemas; the
// hook dispatches them). Validate them with the same invariant so a future edit
// can't silently advertise a required key without a matching property (the
// Gemini-400s lesson — see AGENTS.md).
const worktreeTools = [
    { def: MERGE_WORKTREE_TOOL, name: mergeWorktreeToolName },
    { def: LEAVE_WORKTREE_TOOL, name: leaveWorktreeToolName },
];
for (const { def, name } of worktreeTools) {
    assert.equal(def.function.name, name, `${name} tool name matches its export`);
    assertRequiredPropertiesExist(def.function.parameters as JsonSchema, name);
}

console.log(`Validated ${codeToolDefinitions.length + worktreeTools.length} Code tool schemas`);
