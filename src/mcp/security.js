/**
 * Worker-thread sandbox for MCP tool execution (#417, #915).
 *
 * Security boundary: The worker-thread sandbox bounds heap memory, execution
 * time, and result size while stripping `process.env` for registered handlers,
 * but it is a Node.js worker thread in the same OS process — not a VM or
 * container boundary against filesystem, network, or native-addon access.
 *
 * What the sandbox protects (in worker mode):
 * - Strips parent `process.env` by default (`env: {}`) so facilitator secrets
 *   are not exposed to handlers unless explicitly allowlisted via `allowedEnv`.
 * - Bounds V8 heap memory (`resourceLimits`), execution duration (`timeoutMs`),
 *   and serialized result size (`maxPayloadSize`).
 * - Executes only named handlers from the static registry (no `eval`/`new Function`).
 * - Isolates `process.exit()` to the worker thread and rejects the call cleanly
 *   instead of terminating the parent process or hanging.
 *
 * What the sandbox does NOT protect:
 * - It is not a security boundary for untrusted code: a worker thread still
 *   has access to Node.js built-ins, the host filesystem, outbound network,
 *   and CPU/native resources. Only trusted, audited handlers belong in the
 *   sandbox registry.
 * - When called from inside an existing worker (`!isMainThread`), execution
 *   falls back to the current thread and shares that worker's environment.
 */
import { Worker, isMainThread } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpInputError } from './sanitize.js';

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_PAYLOAD_SIZE = 1024 * 1024; // 1MB
const DEFAULT_REGISTRY = fileURLToPath(new URL('./sandbox-handlers.js', import.meta.url));

/**
 * Builds the environment object passed to a sandbox worker thread.
 *
 * Returns an empty object by default so the worker does not inherit parent
 * `process.env` secrets (such as signing keys or API credentials). Only keys
 * explicitly listed in `allowedEnv` that are defined in `process.env` are
 * forwarded.
 *
 * @param {string[]} [allowedEnv] - optional allowlist of env var names to expose
 * @param {Record<string, string | undefined>} [sourceEnv=process.env] - source env map
 * @returns {Record<string, string>} filtered environment map
 */
export function buildWorkerEnv(allowedEnv, sourceEnv = process.env) {
  const env = {};
  if (!Array.isArray(allowedEnv)) {
    return env;
  }
  for (const key of allowedEnv) {
    if (typeof key === 'string' && key.length > 0 && Object.hasOwn(sourceEnv, key)) {
      const value = sourceEnv[key];
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  return env;
}

/**
 * Executes a registered tool handler inside a worker thread with timeout,
 * memory limits, and a stripped environment.
 *
 * The handler is named, not passed as code. The worker loads `registryPath`
 * and calls the function exported under that name, so nothing is evaluated.
 *
 * @param {string} handlerName - name of a handler exported by the registry module
 * @param {object} params - parameters to pass to the handler
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000] - execution timeout in milliseconds
 * @param {number} [options.maxPayloadSize=1048576] - max result payload size in bytes
 * @param {string} [options.registryPath] - registry module that exports `handlers`
 * @param {string[]} [options.allowedEnv] - explicit allowlist of env vars to expose to the worker
 * @returns {Promise<object>} result from the handler
 * @throws {McpInputError} if the handler is unknown, fails, times out, or exceeds limits
 */
export async function executeInSandbox(handlerName, params, options = {}) {
  if (typeof handlerName !== 'string' || handlerName.length === 0) {
    throw new McpInputError('sandbox handler name is required', { field: 'handler' });
  }

  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxPayloadSize = MAX_PAYLOAD_SIZE,
    registryPath = DEFAULT_REGISTRY,
    allowedEnv,
  } = options;

  // If already in a worker, execute directly (for nested calls or testing).
  if (!isMainThread) {
    return executeDirectly(handlerName, params, { timeoutMs, maxPayloadSize, registryPath });
  }

  return executeInWorker(handlerName, params, {
    timeoutMs,
    maxPayloadSize,
    registryPath,
    allowedEnv,
  });
}

/**
 * Executes the named handler in a separate worker thread with a stripped
 * environment and V8 heap limits.
 */
function executeInWorker(handlerName, params, options) {
  const { allowedEnv, ...workerOptions } = options;

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./sandbox-worker.js', import.meta.url), {
      workerData: { handlerName, params, options: workerOptions },
      env: buildWorkerEnv(allowedEnv),
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 64,
        codeRangeSizeMb: 32,
      },
    });

    let completed = false;
    const timeout = setTimeout(() => {
      if (!completed) {
        completed = true;
        worker.terminate().catch(() => {});
        reject(new McpInputError('tool execution timed out', { field: 'timeout' }));
      }
    }, options.timeoutMs + 1000);

    worker.on('message', msg => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      worker.terminate().catch(() => {});

      if (msg.error) {
        if (msg.error === 'execution_timeout') {
          reject(new McpInputError('tool execution timed out', { field: 'timeout' }));
        } else if (msg.error === 'payload_too_large' || msg.message === 'payload_too_large') {
          reject(new McpInputError('tool result exceeds maximum size', { field: 'payload_size' }));
        } else if (msg.error === 'handler_not_registered') {
          reject(new McpInputError(msg.message, { field: 'handler' }));
        } else {
          reject(
            new McpInputError(`tool execution failed: ${msg.message}`, { field: 'execution' }),
          );
        }
      } else {
        resolve(msg.result);
      }
    });

    worker.on('error', err => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      reject(new McpInputError(`sandbox error: ${err.message}`, { field: 'sandbox' }));
    });

    worker.on('exit', code => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      if (code === 0) {
        reject(new McpInputError('sandbox exited before returning a result', { field: 'sandbox' }));
      } else {
        reject(new McpInputError(`sandbox exited with code ${code}`, { field: 'sandbox' }));
      }
    });
  });
}

/**
 * Looks the handler up in the registry module and returns it.
 */
async function loadHandler(handlerName, registryPath) {
  const { handlers } = await import(pathToFileURL(registryPath).href);
  const handler = handlers?.[handlerName];
  if (typeof handler !== 'function') {
    throw new McpInputError(`no sandbox handler named '${handlerName}'`, { field: 'handler' });
  }
  return handler;
}

/**
 * Executes the named handler directly with timeout enforcement (for testing or
 * when already inside a worker).
 */
async function executeDirectly(handlerName, params, options) {
  const { timeoutMs, maxPayloadSize, registryPath } = options;
  const handler = await loadHandler(handlerName, registryPath);

  const timeoutPromise = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('execution_timeout')), timeoutMs);
    timer.unref?.();
  });

  const execPromise = (async () => {
    const result = await handler(params);
    const serialized = JSON.stringify(result);
    if (serialized && Buffer.byteLength(serialized, 'utf8') > maxPayloadSize) {
      throw new Error('payload_too_large');
    }
    return result;
  })();

  return Promise.race([execPromise, timeoutPromise]);
}

/**
 * Input validation patterns for common injection attacks.
 * Order matters: more specific patterns should come before general ones.
 */
export const INJECTION_PATTERNS = {
  pathTraversal: /\.\.[/\\]|~[/\\]|[/\\](?:etc|proc|sys|dev|var|tmp|root|home)[/\\]/i,
  sqlInjection:
    /\b(?:union|select|insert|update|delete|drop|create|alter|exec|execute)\b.*\b(?:from|into|table|database|values|set|where)\b/i,
  scriptInjection: /<script|javascript:|on\w+\s*=/i,
  commandInjection:
    /[;&|`$(){}[\]<>]|\b(?:rm|cat|ls|cp|mv|chmod|chown|wget|curl|nc|bash|sh|python|perl|ruby|node)\b/i,
};

/**
 * Field-name tokens that mark a parameter as reaching a shell or SQL engine.
 * The SQL and command patterns only apply to those fields: free text such as a
 * description or a URL query string is neither a command line nor a statement.
 */
const SHELL_FIELD_TOKENS = new Set([
  'command',
  'commands',
  'cmd',
  'exec',
  'execute',
  'shell',
  'bash',
  'sh',
  'zsh',
  'script',
  'argv',
  'arg',
  'args',
  'program',
  'binary',
  'spawn',
  'terminal',
  'process',
  'run',
  'input',
]);
const SQL_FIELD_TOKENS = new Set([
  'sql',
  'query',
  'queries',
  'statement',
  'clause',
  'where',
  'select',
  'insert',
  'update',
  'delete',
  'drop',
  'table',
  'column',
  'db',
  'database',
]);

function fieldTokens(fieldName) {
  return String(fieldName ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function appliesToField(type, fieldName) {
  const tokens = fieldTokens(fieldName);
  if (type === 'sqlInjection') return tokens.some(token => SQL_FIELD_TOKENS.has(token));
  if (type === 'commandInjection') return tokens.some(token => SHELL_FIELD_TOKENS.has(token));
  return true;
}

/**
 * Validates input against common injection patterns.
 *
 * @param {string} value - input value to validate
 * @param {string} fieldName - name of the field (for error messages)
 * @throws {McpInputError} if injection pattern detected
 */
export function validateAgainstInjection(value, fieldName) {
  if (typeof value !== 'string') return;

  for (const [type, pattern] of Object.entries(INJECTION_PATTERNS)) {
    if (!appliesToField(type, fieldName)) continue;
    if (pattern.test(value)) {
      throw new McpInputError(`'${fieldName}' contains potentially malicious content (${type})`, {
        field: fieldName,
        injectionType: type,
      });
    }
  }
}

/**
 * Recursively validates all string values in an object against injection patterns.
 *
 * @param {object} obj - object to validate
 * @param {string} [prefix=''] - field prefix for nested objects
 * @throws {McpInputError} if injection pattern detected
 */
export function validateObjectAgainstInjection(obj, prefix = '') {
  if (!obj || typeof obj !== 'object') return;

  for (const [key, value] of Object.entries(obj)) {
    const fieldName = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      validateAgainstInjection(value, fieldName);
    } else if (typeof value === 'object' && value !== null) {
      validateObjectAgainstInjection(value, fieldName);
    }
  }
}

/**
 * Default sandbox configuration for MCP tools.
 */
export const DEFAULT_SANDBOX_CONFIG = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxPayloadSize: MAX_PAYLOAD_SIZE,
  validateInput: true,
  validateOutput: false,
};

/**
 * Creates a sandboxed tool wrapper with injection validation and timeout.
 *
 * @param {string} handlerName - name of a handler in the sandbox registry
 * @param {object} [config] - sandbox configuration
 * @returns {Function} wrapped handler
 */
export function createSandboxedTool(handlerName, config = {}) {
  const sandboxConfig = { ...DEFAULT_SANDBOX_CONFIG, ...config };

  return async params => {
    if (sandboxConfig.validateInput) {
      validateObjectAgainstInjection(params);
    }

    const result = await executeInSandbox(handlerName, params, {
      timeoutMs: sandboxConfig.timeoutMs,
      maxPayloadSize: sandboxConfig.maxPayloadSize,
      registryPath: sandboxConfig.registryPath,
      allowedEnv: sandboxConfig.allowedEnv,
    });

    if (sandboxConfig.validateOutput) {
      validateObjectAgainstInjection(result);
    }

    return result;
  };
}

export default {
  buildWorkerEnv,
  executeInSandbox,
  createSandboxedTool,
  validateAgainstInjection,
  validateObjectAgainstInjection,
  INJECTION_PATTERNS,
  DEFAULT_SANDBOX_CONFIG,
};
