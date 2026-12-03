import { readBody, sendJson } from '#host/http.js'

export function createCoachRoutes({ coach, sseHub }) {
  return [
    {
      method: 'GET',
      path: '/coach/entries',
      handler: ({ url, res }) => {
        const sessionId = url.searchParams.get('sessionId') || ''
        const scope = url.searchParams.get('scope') || 'all'
        const mode = url.searchParams.get('mode') || 'all'
        const limit = Number(url.searchParams.get('limit') || 50)
        return sendJson(res, 200, coach.listEntries({ sessionId, scope, mode, limit }))
      },
    },
    {
      method: 'GET',
      path: '/coach/stream',
      handler: ({ req, res, url }) => {
        const sessionId = url.searchParams.get('sessionId') || ''
        const release = coach.trackClient(sessionId)
        sseHub.attach(req, res, {
          initialEvent: 'init',
          initialData: coach.getSummary({ sessionId }),
          onDisconnect: release,
          meta: { sessionId: sessionId.trim() },
        })
      },
    },
    {
      method: 'POST',
      path: '/coach/read',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(
          res,
          200,
          coach.markRead({
            sessionId: (body && body.sessionId) || '',
            scope: (body && body.scope) || 'all',
          }),
        )
      },
    },
    {
      method: 'POST',
      path: '/coach/delete',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        if (body && body.id) {
          return sendJson(
            res,
            200,
            coach.removeEntry(body.id, { sessionId: (body && body.sessionId) || '' }),
          )
        }
        return sendJson(
          res,
          200,
          coach.clearAll({
            sessionId: (body && body.sessionId) || '',
            scope: (body && body.scope) || 'all',
          }),
        )
      },
    },
  ]
}
