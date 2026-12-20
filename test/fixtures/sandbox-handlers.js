/**
 * Registry fixtures for the sandbox tests. The worker loads this module by
 * path and calls the handler by name, the same way production does.
 */
export const handlers = {
  noop: () => undefined,
  asyncNoop: async () => undefined,
  double: async params => ({ result: params.value * 2 }),
  doubled: async params => ({ doubled: params.value * 2 }),
  bigPayload: async () => ({ data: 'x'.repeat(2_000_000) }),
  oversizedBlob: async () => ({ blob: 'x'.repeat(4096) }),
  justUnder: async () => ({ data: 'x'.repeat(100) }),
  multibyte: async () => ({ data: 'é'.repeat(50) }),
  slow: async () => {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return { done: true };
  },
  echoInput: async params => ({ result: params.input }),
  readEnv: async () => ({
    keys: Object.keys(process.env).sort(),
    secret: process.env.X402_SANDBOX_TEST_SECRET ?? null,
    allowed: process.env.X402_SANDBOX_ALLOWED_VAR ?? null,
  }),
  exitZero: async () => {
    process.exit(0);
  },
  exitNonZero: async () => {
    process.exit(7);
  },
};
