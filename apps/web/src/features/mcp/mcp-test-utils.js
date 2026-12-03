// Shared fetch fake for the MCP tab/admin component tests.
import { vi } from 'vitest'

export const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export const errorResponse = (status, code, message) => jsonResponse(status, { error: { code, message } })

/**
 * `routes` maps `"METHOD /path"` (path without query) to a handler
 * `(url, init) => Response | Promise<Response>`; unknown routes → 404.
 */
export const installFetch = (routes) => {
  const fetchMock = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost')
    const key = `${init.method || 'GET'} ${url.pathname}`
    const handler = routes[key]
    if (!handler) return errorResponse(404, 'NOT_FOUND', `no route ${key}`)
    return handler(url, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

export const callsTo = (fetchMock, method, pathname) =>
  fetchMock.mock.calls.filter(([input, init = {}]) =>
    (init.method || 'GET') === method && new URL(String(input), 'http://localhost').pathname === pathname)

/** Text of the whole document (dialogs render in a portal on `body`). */
export const bodyText = () => document.body.textContent.replace(/\s+/g, ' ')

export const byTestId = (id) => document.body.querySelector(`[data-testid="${id}"]`)
export const allByTestId = (id) => [...document.body.querySelectorAll(`[data-testid="${id}"]`)]
