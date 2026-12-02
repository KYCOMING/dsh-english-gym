import { readBody, sendJson } from '#host/http.js'

export function createWeeklyRoutes({ weekly, sseHub }) {
  return [
    {
      method: 'GET',
      path: '/weekly/status',
      handler: async ({ res }) => sendJson(res, 200, await weekly.getStatus({ sync: true })),
    },
    {
      method: 'GET',
      path: '/weekly/reports',
      handler: async ({ url, res }) => {
        const limit = Number(url.searchParams.get('limit') || 20)
        return sendJson(res, 200, await weekly.listReports({ limit }))
      },
    },
    {
      method: 'GET',
      path: '/weekly/report',
      handler: ({ url, res }) => {
        const id = url.searchParams.get('id') || ''
        return sendJson(res, 200, weekly.getReport(id))
      },
    },
    {
      method: 'GET',
      path: '/weekly/stream',
      handler: ({ req, res }) => {
        sseHub.attach(req, res, {
          initialEvent: 'init',
          initialData: weekly.getQuickSummary(),
        })
      },
    },
    {
      method: 'POST',
      path: '/weekly/subscribe',
      handler: async ({ res }) => sendJson(res, 200, await weekly.subscribe()),
    },
    {
      method: 'POST',
      path: '/weekly/unsubscribe',
      handler: async ({ res }) => sendJson(res, 200, await weekly.unsubscribe()),
    },
    {
      method: 'POST',
      path: '/weekly/generate',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(
          res,
          200,
          await weekly.generateReport({
            trigger: 'manual',
            days: body && body.days,
          }),
        )
      },
    },
    {
      method: 'POST',
      path: '/weekly/enrich',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await weekly.enrichReport(body && body.id))
      },
    },
    {
      method: 'POST',
      path: '/weekly/read',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, weekly.markRead({ id: (body && body.id) || '' }))
      },
    },
    {
      method: 'POST',
      path: '/weekly/delete',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        if (body && body.id) {
          return sendJson(res, 200, weekly.removeReport(body.id))
        }
        return sendJson(res, 200, weekly.clearAll())
      },
    },
  ]
}
