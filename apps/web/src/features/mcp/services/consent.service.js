// Consent API for the OAuth hand-off (Story 8.4 contract, AD-58).
// Errors keep the server `code` so the page can show an actionable message.

export class ConsentApiError extends Error {
  constructor(message, { status, code, details, retryAfterSeconds } = {}) {
    super(message)
    this.name = 'ConsentApiError'
    this.status = status
    this.code = code
    this.details = details
    this.retryAfterSeconds = retryAfterSeconds
  }
}

const consentUrl = (requestId) => `/api/oauth/consent/${encodeURIComponent(String(requestId ?? ''))}`

const request = async (url, init) => {
  let response
  try {
    response = await fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      ...init,
      headers: { Accept: 'application/json', ...init?.headers },
    })
  } catch {
    throw new ConsentApiError('Không thể kết nối đến máy chủ.', { status: 0, code: 'NETWORK_ERROR' })
  }

  const isJson = response.headers.get('content-type')?.includes('application/json')
  const payload = isJson ? await response.json().catch(() => null) : null
  if (!response.ok) {
    const error = payload?.error ?? {}
    const retryAfter = Number(response.headers.get('retry-after'))
    throw new ConsentApiError(error.message || response.statusText || 'Yêu cầu thất bại.', {
      status: response.status,
      code: error.code,
      details: error.details,
      retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : error.details?.retryAfterSeconds,
    })
  }
  return payload
}

export const ConsentService = {
  /** `GET /api/oauth/consent/:requestId` → `data` (allowed or denied view). */
  async get(requestId) {
    const payload = await request(consentUrl(requestId), { method: 'GET' })
    return payload?.data ?? null
  },

  /** `POST` the decision; resolves to the server-built `redirectTo`. */
  async decide(requestId, { decision, password, durationDays }) {
    const body = decision === 'approve' ? { decision, password, durationDays } : { decision }
    const payload = await request(consentUrl(requestId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ework' },
      body: JSON.stringify(body),
    })
    if (typeof payload?.redirectTo !== 'string' || !payload.redirectTo) {
      throw new ConsentApiError('Máy chủ trả về phản hồi không hợp lệ.', { status: 502, code: 'BAD_RESPONSE' })
    }
    return payload.redirectTo
  },
}
