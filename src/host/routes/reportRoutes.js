import { readBody, sendJson } from '#host/http.js'

export function createReportRoutes({ report }) {
  return [
    {
      method: 'GET',
      path: '/report',
      handler: async ({ res }) => sendJson(res, 200, await report.getReport(false)),
    },
    {
      method: 'POST',
      path: '/report/refresh',
      handler: async ({ res }) => sendJson(res, 200, await report.getReport(true)),
    },
    {
      method: 'POST',
      path: '/report/enrich',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await report.enrichReport(body || {}))
      },
    },
    {
      method: 'POST',
      path: '/report/explain',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await report.explainSentence(body || {}))
      },
    },
  ]
}
