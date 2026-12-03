import { getOAuthUrls } from '../configs/mcp';

export type ClientRedirectParams =
  | { code: string; state?: string | null }
  | { error: string; errorDescription?: string; state?: string | null };

/**
 * The only builder of redirects back to a client's `redirect_uri` (AD-54).
 * Always adds `iss` (RFC 9207, issuer from `PUBLIC_BASE_URL`) and the client's
 * `state` when one was sent; errors included. `redirectUri` must already be
 * a registered, exactly matched URI.
 */
export const buildClientRedirect = (redirectUri: string, params: ClientRedirectParams): string => {
  const url = new URL(redirectUri);
  if ('code' in params) {
    url.searchParams.set('code', params.code);
  } else {
    url.searchParams.set('error', params.error);
    if (params.errorDescription) url.searchParams.set('error_description', params.errorDescription);
  }
  if (typeof params.state === 'string' && params.state) url.searchParams.set('state', params.state);
  url.searchParams.set('iss', getOAuthUrls().issuer);
  return url.toString();
};

/** Host shown on the consent page (never a DCR-supplied URL other than the redirect). */
export const redirectHostOf = (redirectUri: string): string | null => {
  try {
    return new URL(redirectUri).host;
  } catch {
    return null;
  }
};
