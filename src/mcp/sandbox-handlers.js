/**
 * Handlers the MCP sandbox may run in a worker thread (#417, #787).
 *
 * The worker loads this module by path and calls the function by name. Only
 * functions declared here can run in the sandbox: the main thread sends a name,
 * never code, so a compromised or buggy caller cannot inject a function body.
 *
 * Add a handler here, then wrap it with `createSandboxedTool('name')`.
 */
export const handlers = {};
