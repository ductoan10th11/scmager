/**
 * Injectable clock for token issuance, the refresh grace window and expiry
 * checks (tests move it instead of sleeping). Production always uses `Date.now`.
 */
let source: () => number = () => Date.now();

export const oauthNow = (): Date => new Date(source());

/** Test hook: `setOAuthClock(() => Date.now() + 31_000)`; call with no argument to reset. */
export const setOAuthClock = (next?: () => number) => {
  source = next ?? (() => Date.now());
};
