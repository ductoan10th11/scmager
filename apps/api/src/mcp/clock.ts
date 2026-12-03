/**
 * Injectable clock for idempotency leases and confirm deadlines (AD-42/43):
 * tests move it instead of sleeping. Production always uses `Date.now`.
 */
let source: () => number = () => Date.now();

export const mcpNow = (): Date => new Date(source());

/** Test hook: `setMcpClock(() => Date.now() + 21_000)`; call with no argument to reset. */
export const setMcpClock = (next?: () => number) => {
  source = next ?? (() => Date.now());
};
