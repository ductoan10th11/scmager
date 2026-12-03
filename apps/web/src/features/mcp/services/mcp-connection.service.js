// `/api/mcp-connections` (Stories 8.11–8.12). Errors keep the server `code`
// so the tab can explain what happened. Mutations send JSON plus
// `X-Requested-With: ework` (spine Conventions).

export class McpApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message)
    this.name = 'McpApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

const BASE = '/api/mcp-connections'

const request = async (path, { method = 'GET', body } = {}) => {
  const headers = { Accept: 'application/json' }
  const init = { method, credentials: 'include', cache: 'no-store', headers }
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json'
    headers['X-Requested-With'] = 'ework'
    init.body = JSON.stringify(body ?? {})
  }
  let response
  try {
    response = await fetch(`${BASE}${path}`, init)
  } catch {
    throw new McpApiError('Không thể kết nối đến máy chủ.', { status: 0, code: 'NETWORK_ERROR' })
  }
  const isJson = response.headers.get('content-type')?.includes('application/json')
  const payload = isJson ? await response.json().catch(() => null) : null
  if (!response.ok) {
    const error = payload?.error ?? {}
    throw new McpApiError(error.message || payload?.message || response.statusText || 'Yêu cầu thất bại.', {
      status: response.status,
      code: error.code,
      details: error.details,
    })
  }
  return payload
}

const query = (params) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export const McpConnectionService = {
  /** Own view: URL, eligibility, organization switch, current connection. */
  async getMine() {
    return (await request('/mine'))?.data ?? null
  },
  /** Story 8.17: `kind` = `OAUTH` (connector, default) or `PERSONAL_KEY`. */
  async revokeMine(kind = 'OAUTH') {
    return (await request('/mine/revoke', { method: 'POST', body: { kind } }))?.data ?? null
  },
  /** Story 8.17: `{key, expiresAt, mcpUrl}`; the key is returned this once only. */
  async createPersonalKey(password) {
    return (await request('/mine/key', { method: 'POST', body: { password } }))?.data ?? null
  },
  /** `{data, pagination}` of the caller's own calls. */
  async listMyCalls({ page = 1, limit = 10 } = {}) {
    return request(`/mine/calls${query({ page, limit })}`)
  },
  /** Admin: `{data, pagination, organizations, serverEnabled}`. */
  async list({ organizationId, status = 'ACTIVE', page = 1, limit = 20 } = {}) {
    return request(`/${query({ organizationId, status, page, limit })}`)
  },
  async revoke(id) {
    return (await request(`/${encodeURIComponent(id)}/revoke`, { method: 'POST' }))?.data ?? null
  },
  async getSetting(organizationId) {
    return (await request(`/settings/${encodeURIComponent(organizationId)}`))?.data ?? null
  },
  async setEnabled(organizationId, enabled) {
    return (await request(`/settings/${encodeURIComponent(organizationId)}`, { method: 'PUT', body: { enabled } }))?.data ?? null
  },
}
