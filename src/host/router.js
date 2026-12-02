import { admitRequest } from './auth.js'
import { sendJson } from './http.js'

/**
 * Lightweight declarative HTTP router for `/api/english-gym/*` routes.
 * Applies fail-closed DSH admission and uniform error status handling.
 */
export function createRouter({ ctx, apiPrefix, routes }) {
  const table = new Map()
  for (const r of routes) {
    if (!r || !r.method || !r.path || typeof r.handler !== 'function') continue
    table.set(`${String(r.method).toUpperCase()} ${r.path}`, r.handler)
  }

  return async function handler(req, res, peer) {
    const admission = admitRequest(ctx, req, peer)
    if (admission.rejection) return sendJson(res, admission.rejection, { error: 'unauthorized' })

    const url = new URL(req.url || '/', 'http://localhost')
    let sub = url.pathname.slice(apiPrefix.length) || '/'
    if (sub.length > 1 && sub.endsWith('/')) sub = sub.slice(0, -1)

    const method = String(req.method || 'GET').toUpperCase()
    const routeHandler = table.get(`${method} ${sub}`)
    if (!routeHandler) {
      return sendJson(res, 404, { error: 'not found', sub })
    }

    try {
      await routeHandler({ req, res, url, sub, peer: admission.peer })
    } catch (error) {
      const status = error && error.status ? error.status : 500
      return sendJson(res, status, { error: (error && error.message) || String(error) })
    }
  }
}
