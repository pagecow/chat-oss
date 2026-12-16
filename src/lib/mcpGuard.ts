// mcpGuard — the pure rule deciding whether a headless run may make an MCP call
// without a prompt. The user's consent already happened at install/first-use
// (an ALWAYS grant scoped to the host or command prefix); a headless run just
// needs to re-use that grant instead of dying with "cannot ask for approval".
//
// Kept dependency-free so it's unit-testable under plain tsx.

/** A headless MCP call may proceed only when the capability is declared AND
 *  the user has an ALWAYS grant for the scope (host for httpRequest, command
 *  prefix for stdioStart). Visible runs prompt as usual; this rule only short-
 *  circuits the headless "cannot prompt" dead-end. */
export const headlessMcpAllowed = (granted: boolean, declared: boolean): boolean =>
    granted && declared;